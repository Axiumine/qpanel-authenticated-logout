import { throwUnauthorizedError } from '@axiumine/koa-utils/graphQL/throw/throwUnauthorizedError'
import { isValidUuidV4 } from '@axiumine/koa-utils/lib/isValidUuidV4'
import type { Keyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import { ACCESS_TOKEN_PREFIX } from '@thedoctorweb_agency/qpanel-common/session/lifecycle'
import { type AccessSession, readAccessSession, type SessionStore } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import type { Middleware, ParameterizedContext } from 'koa'

import { clearRefreshCookie } from './refreshCookie.mts'

const BEARER = 'Bearer '

/** What the request carried: the access token as sent, and the session behind it, or `undefined` when none is left. */
export interface AccessState {
  /** `access:<uuid>`, shaped by `parseBearerAccessToken`. Never logged, never put in an error. */
  prefixedAccessToken: string
  /** `readAccessSession`: the admin and the claims. `undefined` means the token is well formed and no session holds it (expired, or ended). */
  session: AccessSession | undefined
}

/** The Koa state of every request that reached the GraphQL endpoint: `authenticate` sets it. */
export interface LogoutState {
  access: AccessState
}

export type LogoutContext = ParameterizedContext<LogoutState>

/**
 * The prefixed access token of an `Authorization: Bearer access:<uuid>` header, or `undefined` for anything else.
 *
 * ⚠️ **The suffix must be a real v4 uuid**, the only shape a login mints: checking the prefix alone would leave the rest of the
 * key a client chose. (The key is a digest of the token, so nothing here could name another key. That is no reason to let
 * arbitrary text reach Redis.)
 */
export function parseBearerAccessToken(authorization: string): string | undefined {
  if (!authorization.startsWith(`${BEARER}${ACCESS_TOKEN_PREFIX}`)) return undefined

  const token = authorization.slice(BEARER.length)

  return isValidUuidV4(token.slice(ACCESS_TOKEN_PREFIX.length)) ? token : undefined
}

/**
 * Reads the access token and its session, and answers the generic 401 when there is no token to read.
 *
 * ⚠️ **A well-formed token with no session behind it is NOT refused here.** The operations decide: `logout` is idempotent and
 * still ends the refresh session the cookie names and clears the cookie, while `logoutAll` needs the admin the session names and
 * answers 498 (the client refreshes and tries again). A missing or malformed header is the one case no operation can serve, and it
 * answers the same 401 whatever was wrong with it, so a caller learns nothing about what a token should look like.
 *
 * ⚠️ **A session that cannot be read still clears the cookie.** The request ends here with a 500 and no resolver runs, so the
 * `finally` of the operations never does: a browser that asked to log out would keep a live `refresh_token`.
 */
export function authenticate(store: Pick<SessionStore, 'hGetAll'>, keys: Keyspace): Middleware<LogoutState> {
  return async (ctx, next) => {
    const prefixedAccessToken = parseBearerAccessToken(ctx.get('Authorization'))

    if (prefixedAccessToken === undefined) return throwUnauthorizedError()

    const session = await readAccessSession(store, keys, prefixedAccessToken).catch((error: unknown) => {
      clearRefreshCookie(ctx)
      throw error
    })

    ctx.state.access = { prefixedAccessToken, session }

    await next()
  }
}
