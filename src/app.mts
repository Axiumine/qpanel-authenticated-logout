import http from 'node:http'

import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer'
import { koaMiddleware } from '@as-integrations/koa'
import { throwGraphQLError } from '@axiumine/koa-utils/graphQL/throw/throwGraphQLError'
import { createKoaErrorHandler } from '@axiumine/koa-utils/koa/createKoaErrorHandler'
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import Keygrip from 'keygrip'
import Koa, { type Middleware } from 'koa'
import bodyParser from 'koa-bodyparser'

import { authenticate, type LogoutContext, type LogoutState } from './auth.mts'
import { failureOf } from './errors.mts'
import { createSchema, type SchemaDeps } from './schema.mts'
import { singleRootField } from './singleRootField.mts'

/** The GraphQL endpoint, and the only path that is not `/health`. */
export const ENDPOINT = '/logout'

/** The health endpoint: no authentication, no datastore, nothing to leak. */
export const HEALTH_PATH = '/health'

/** The most a request body may weigh. The largest operation here is a few dozen bytes. */
export const BODY_LIMIT = '16kb'

/**
 * The most selections one operation may make, a fragment's counted every time it is spread. The largest operation here makes
 * a handful. An operation also has one root field (`singleRootField`): an alias runs a logout again, and each run is Redis calls.
 */
export const MAX_RECURSIVE_SELECTIONS = 100

export interface AppDeps extends SchemaDeps {
  /** The only commands the authentication reads sessions with. */
  store: SchemaDeps['store'] & Pick<SessionStore, 'hGetAll'>
  /** `NODE_ENV` is `development` or `test`: schema introspection is on. Otherwise it is off. */
  introspection: boolean
}

/** `middleware` for one path and no other: the rest of the stack goes on to the next one. */
function scoped<State>(path: string, middleware: Middleware<State>): Middleware<State> {
  return async (ctx, next) => {
    if (ctx.path === path) await middleware(ctx, next)
    else await next()
  }
}

/** The health answer, by the clock the caller gives (the tests move it). */
export function healthResponse(now: Date = new Date()): { status: string; timestamp: string } {
  return { status: 'OK', timestamp: now.toISOString() }
}

/**
 * Builds the Koa app, the HTTP server and Apollo, and starts Apollo, WITHOUT listening: the handles let `startService` and the
 * tests drive the server.
 *
 * The stack, in order:
 *
 * 1. the error handler: every failure becomes `{ message, description }` with the status `failureOf` says. ⚠️ Nothing of an
 *    unexpected error reaches the response (`failureOf`); the original goes to `onError`, which is the service's log.
 * 2. `GET /health`.
 * 3. `/logout`, only for POST (405 and `Allow: POST` otherwise), then only with an access token (401), then the JSON body
 *    parser, then Apollo with `csrfPrevention`. Authentication comes before the body is read: a request with no token costs one
 *    header read.
 *
 * ⚠️ **`app.keys` is the Keygrip set that verifies the refresh cookie and signs its clearing.** It is one instance for the life
 * of the app: a rotation of the key set replaces its keys (`service.mts`, qpanel-common README, "Keygrip keys").
 */
export async function createApp(deps: AppDeps) {
  const { store, keys, keygrip, introspection, refreshCookieMode, onError } = deps
  const app = new Koa<LogoutState>()
  const callback = app.callback()
  const httpServer = http.createServer((request, response) => {
    // Koa's callback answers every error itself (its `onerror`), so the promise it returns never rejects.
    void callback(request, response)
  })

  app.keys = keygrip
  // Koa prints the stack of every error it did not expose, a 401 included. The error handler below reports what is worth a line.
  app.silent = true
  app.use(
    createKoaErrorHandler({
      statusOf: (error) => failureOf(error).status,
      bodyOf: (error) => {
        const { message, description } = failureOf(error)

        return { message, description }
      },
      report: (error) => {
        if (failureOf(error).status >= 500) onError(error)
      }
    }) as Middleware<LogoutState>
  )

  app.use((ctx, next) => {
    if (ctx.path !== HEALTH_PATH) return next()

    ctx.status = 200
    ctx.body = healthResponse()

    return undefined
  })

  app.use(
    scoped(ENDPOINT, (ctx, next) => {
      if (ctx.method === 'POST') return next()

      ctx.set('Allow', 'POST')

      return throwGraphQLError(405, 'Method Not Allowed', 'Use POST.')
    })
  )
  app.use(scoped(ENDPOINT, authenticate(store, keys, keygrip, refreshCookieMode)))
  app.use(scoped(ENDPOINT, bodyParser({ enableTypes: ['json'], jsonLimit: BODY_LIMIT })))

  const apolloServer = new ApolloServer<LogoutContext>({
    schema: createSchema(deps),
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    csrfPrevention: true,
    introspection,
    includeStacktraceInErrorResponses: false,
    maxRecursiveSelections: MAX_RECURSIVE_SELECTIONS,
    validationRules: [singleRootField],
    // The process lifecycle is src/index.mts's: Apollo's own SIGINT/SIGTERM handlers would stop the server a second time behind
    // its back (a stop that never answers, so Redis is never closed) and then raise the signal again.
    stopOnTerminationSignals: false
  })

  await apolloServer.start()
  app.use(scoped(ENDPOINT, koaMiddleware(apolloServer, { context: ({ ctx }) => Promise.resolve(ctx) })))

  return { app, httpServer, apolloServer }
}

/**
 * The keys of the Keygrip record, the signer first, as the signing set: the HMAC algorithm every service signs the cookie with.
 * ⚠️ The array is kept, not copied: a key ring replaces its content, and the set signs and verifies with what it holds then.
 */
export function createKeygrip(materials: string[]): Keygrip {
  return new Keygrip(materials, KEYGRIP_ALGORITHM)
}
