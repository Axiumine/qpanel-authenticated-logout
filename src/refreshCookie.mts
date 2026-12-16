import { verifySignedRefreshToken } from '@axiumine/koa-utils/koa/middleware/authenticatedAuthorizationHandler/verifySignedRefreshToken'
import { refreshTokenOptions } from '@axiumine/koa-utils/lib/tokenOptions'
import { GraphQLError } from 'graphql'
import type Keygrip from 'keygrip'
import type { Context } from 'koa'

import type { RefreshCookieMode } from './config.mts'

/** The cookie the refresh service sets at login and on every rotation; `setLoginCookies` of koa-utils writes it, and the signature goes in `refresh_token.sig`. */
export const REFRESH_COOKIE = 'refresh_token'

/** The same cookie under the `__Host-` prefix (`REFRESH_COOKIE_HOST_PREFIX` `true` or `migrate`), with `__Host-refresh_token.sig` for its signature. */
export const REFRESH_COOKIE_HOST = '__Host-refresh_token'

/**
 * The refresh token the request's signed cookie names, as `refresh:<uuid>`, or `undefined` when there is none to use: no cookie,
 * no signature, or a signature none of the Keygrip keys made.
 *
 * `verifySignedRefreshToken` (koa-utils) is the one place the cookie is parsed and checked, as in the refresh service. It throws
 * a `GraphQLError` for each of those cases; a logout has no use for the error, it has a session to end whatever the cookie says.
 * ⚠️ **Only that error is swallowed.** Anything else is a bug, and a logout that skipped the refresh half because of one would
 * answer `true` with the session still alive.
 */
export function readRefreshToken(ctx: Context, keygrip: Keygrip): string | undefined {
  try {
    return verifySignedRefreshToken(ctx as unknown as Parameters<typeof verifySignedRefreshToken>[0], keygrip)
  } catch (error) {
    if (error instanceof GraphQLError) return undefined

    throw error
  }
}

type CookieOptions = NonNullable<Parameters<Context['cookies']['set']>[2]>

/**
 * Expires the refresh cookie and its signature cookie, with the attributes the refresh service set them with
 * (`refreshTokenOptions` of koa-utils: httpOnly, `SameSite=Strict`, path `/`; nginx rewrites `Secure`). A cookie is removed only by a
 * `Set-Cookie` that matches the name, path and domain of the one that was set, which is why the options are the same object.
 *
 * - `off`: `refresh_token` and its signature.
 * - `host` and `migrate`: `__Host-refresh_token` and its signature as well, first. A browser keeps whichever pair a past mode left,
 *   and a logout must remove both (what `clearRefreshCookies` of koa-utils does, which that package does not export).
 *
 * ⚠️ **`signed: true` is explicit.** Koa signs by default only when `app.keys` is set, and `refresh_token.sig` is half of what a
 * browser holds: clearing one and not the other would leave a signature cookie behind.
 *
 * ⚠️ **`overwrite: true` is explicit.** Without it every call adds a `Set-Cookie` line, and a request that clears the cookie
 * again and again (an operation repeated under aliases) grows its response headers until the proxy refuses them (502).
 */
export function clearRefreshCookies(ctx: Context, mode: RefreshCookieMode): void {
  const options = { ...refreshTokenOptions, signed: true, overwrite: true } as CookieOptions

  if (mode !== 'off') ctx.cookies.set(REFRESH_COOKIE_HOST, '', options)

  ctx.cookies.set(REFRESH_COOKIE, '', options)
}
