import { throwUnauthorizedError } from '@axiumine/koa-utils/graphQL/throw/throwUnauthorizedError'
import { isValidUuidV4 } from '@axiumine/koa-utils/lib/isValidUuidV4'
import type { Keyspace } from '@axiumine/qpanel-common/session/keyspace'
import { ACCESS_TOKEN_PREFIX } from '@axiumine/qpanel-common/session/lifecycle'
import { type AccessSession, readAccessSession, type SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import type Keygrip from 'keygrip'
import type { Middleware, ParameterizedContext } from 'koa'

import type { RefreshCookieMode } from './config.mts'
import { clearRefreshCookies, readRefreshToken } from './refreshCookie.mts'

const BEARER = 'Bearer '

/** What the request carried: the access token as sent, the refresh token its signed cookie names, and the session behind the access token. */
export interface AccessState {
  /**
   * `access:<uuid>`, shaped by `parseBearerAccessToken`, or `undefined` for a request that came with the signed refresh cookie alone
   * (a client whose access token expired in a closed tab can still sign out). Never logged, never put in an error.
   */
  prefixedAccessToken: string | undefined
  /** `refresh:<uuid>` out of the signed cookie, or `undefined` when there is no cookie, no signature or a signature no key made. */
  prefixedRefreshToken: string | undefined
  /** `readAccessSession`: the admin and the claims. `undefined` means there is no access token, or no session holds it (expired, or ended). */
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
 * Reads the access token and its session, and answers the generic 401 when there is nothing to end a session with: no bearer token
 * and no signed refresh cookie.
 *
 * ⚠️ **A signed refresh cookie is enough to sign out.** A client whose access token has expired (a tab left closed for the day)
 * has the cookie and no token to send; answering 401 would leave the refresh session alive to its cap while the browser believes
 * it signed out. The request goes on with no access token, `logout` ends the login the cookie names, and `logoutAll` (which needs
 * the admin an access session names) answers 498.
 *
 * ⚠️ **A well-formed token with no session behind it is NOT refused here.** The operations decide: `logout` is idempotent and
 * still ends the refresh session the cookie names and clears the cookie, while `logoutAll` needs the admin the session names and
 * answers 498 (the client refreshes and tries again). A missing or malformed header is the one case no operation can serve, and it
 * answers the same 401 whatever was wrong with it, so a caller learns nothing about what a token should look like.
 *
 * ⚠️ **A session that cannot be read still clears the cookie.** The request ends here with a 500 and no resolver runs, so the
 * `finally` of the operations never does: a browser that asked to log out would keep a live `refresh_token`.
 */
export function authenticate(
  store: Pick<SessionStore, 'hGetAll'>,
  keys: Keyspace,
  keygrip: Keygrip,
  cookieMode: RefreshCookieMode
): Middleware<LogoutState> {
  return async (ctx, next) => {
    const prefixedAccessToken = parseBearerAccessToken(ctx.get('Authorization'))
    const prefixedRefreshToken = readRefreshToken(ctx, keygrip)

    if (prefixedAccessToken === undefined && prefixedRefreshToken === undefined) return throwUnauthorizedError()

    const session =
      prefixedAccessToken === undefined
        ? undefined
        : await readAccessSession(store, keys, prefixedAccessToken).catch((error: unknown) => {
            clearRefreshCookies(ctx, cookieMode)
            throw error
          })

    ctx.state.access = { prefixedAccessToken, prefixedRefreshToken, session }

    await next()
  }
}
