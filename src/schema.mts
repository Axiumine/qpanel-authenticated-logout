import { throwAccessTokenExpiredOrDeleted } from '@axiumine/koa-utils/graphQL/throw/throwAccessTokenExpiredOrDeleted'
import type { Keyspace } from '@axiumine/qpanel-common/session/keyspace'
import { logoutAccessSession, logoutSession, revokeAllSessions } from '@axiumine/qpanel-common/session/revoke'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType, GraphQLSchema } from 'graphql'
import type Keygrip from 'keygrip'

import type { LogoutContext } from './auth.mts'
import type { RefreshCookieMode } from './config.mts'
import { guarded } from './errors.mts'
import { clearRefreshCookies } from './refreshCookie.mts'

/** The Redis commands the two operations use, and nothing else: every one of them on a single key. */
export type LogoutStore = Pick<SessionStore, 'hGet' | 'hGetAll' | 'hKeys' | 'hDel' | 'sMembers' | 'del'>

export interface SchemaDeps {
  store: LogoutStore
  keys: Keyspace
  /** Verifies the refresh cookie (`authenticate`). The same keys sign the cookie that `clearRefreshCookies` expires. */
  keygrip: Keygrip
  /** Which cookie names a logout clears: the mode the refresh service sets them in. */
  refreshCookieMode: RefreshCookieMode
  /** Receives the original of an unexpected error. Nothing else gets to see it. */
  onError: (error: unknown) => void
}

/**
 * The GraphQL surface of the service, on `POST /logout`:
 *
 * - `Query.ping`: `true`, for a client that wants to know that its access token reached the service. It exists because a schema
 *   needs a query root.
 * - `Mutation.logout`: ends the current session and clears the refresh cookie. Idempotent.
 * - `Mutation.logoutAll`: ends every session of the admin and clears the refresh cookie.
 *
 * ⚠️ **No operation writes the audit log or PostgreSQL**: a logout is a Redis delete (ADR-006), and the service holds no database
 * connection at all.
 */
export function createSchema({ store, keys, refreshCookieMode, onError }: SchemaDeps): GraphQLSchema {
  /**
   * Ends the session the request names, and clears the cookie whatever happens.
   *
   * With a usable cookie the refresh half comes from the signed cookie: `logoutSession` ends the access half the refresh hash
   * records, the presented access token, the refresh hash, the index field and every other key of that login's family, in the order
   * qpanel-common prescribes, so a cookie already rotated elsewhere still ends its successor. Without one,
   * `logoutAccessSession` ends the whole login from the access token alone: the access hash names its login family, and the family
   * set names every access and refresh session of it, every rotation included (one `hGetAll`, one single-key `del` per member, the
   * family key, the access key last). The account index is left to its own TTLs.
   *
   * ⚠️ **An access hash minted by qpanel-common 0.1.0 has no `familyId`**: `logoutAccessSession` ends only that hash, and the
   * refresh session it belongs to lives until its cap. Such a hash expires within 90 minutes of its login, so the gap closes by
   * itself; `logoutAll` ends the rest.
   *
   * ⚠️ **The clear is in a `finally`**: a Redis error half-way must not leave a live `refresh_token` cookie in a browser that was
   * told to log out. The error still reaches the caller, as a generic 500.
   */
  async function logout(ctx: LogoutContext): Promise<boolean> {
    const { prefixedAccessToken, prefixedRefreshToken } = ctx.state.access

    try {
      if (prefixedRefreshToken !== undefined) await logoutSession(store, keys, { prefixedRefreshToken, prefixedAccessToken })
      else if (prefixedAccessToken !== undefined) await logoutAccessSession(store, keys, prefixedAccessToken)
    } finally {
      clearRefreshCookies(ctx, refreshCookieMode)
    }

    return true
  }

  /**
   * Ends every session of the admin the access token belongs to, and clears the cookie. A token with no session behind it names
   * no admin: it answers 498, which the client answers with a refresh and a second try.
   *
   * ⚠️ **The presented access token goes first and on its own**: the index reaches only sessions that still have a refresh half,
   * so an access token whose refresh session already expired would otherwise outlive the "sign out everywhere" that was asked for.
   */
  async function logoutAll(ctx: LogoutContext): Promise<boolean> {
    const { prefixedAccessToken, session } = ctx.state.access

    if (prefixedAccessToken === undefined || session === undefined) return throwAccessTokenExpiredOrDeleted()

    try {
      await store.del(keys.session(prefixedAccessToken))
      await revokeAllSessions(store, keys, session.adminId)
    } finally {
      clearRefreshCookies(ctx, refreshCookieMode)
    }

    return true
  }

  return new GraphQLSchema({
    query: new GraphQLObjectType<unknown, LogoutContext>({
      name: 'Query',
      fields: {
        ping: { type: new GraphQLNonNull(GraphQLBoolean), description: 'Always true.', resolve: () => true }
      }
    }),
    mutation: new GraphQLObjectType<unknown, LogoutContext>({
      name: 'Mutation',
      fields: {
        logout: {
          type: new GraphQLNonNull(GraphQLBoolean),
          description:
            'Ends the current session and clears the refresh cookie. Idempotent: an expired session answers true too.',
          resolve: guarded(onError, (_source: unknown, _args: unknown, ctx: LogoutContext) => logout(ctx))
        },
        logoutAll: {
          type: new GraphQLNonNull(GraphQLBoolean),
          description: 'Ends every session of the admin and clears the refresh cookie. Needs a live access token.',
          resolve: guarded(onError, (_source: unknown, _args: unknown, ctx: LogoutContext) => logoutAll(ctx))
        }
      }
    })
  })
}
