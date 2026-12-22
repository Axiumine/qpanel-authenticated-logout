import { randomBytes } from 'node:crypto'

import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import {
  KEYGRIP_ALGORITHM,
  type KeygripCasStore,
  readKek,
  readKeygrip,
  rotateKeygrip,
  seedKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace, type SigningKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSession, type SessionTokens } from '@axiumine/qpanel-common/session/lifecycle'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import Keygrip from 'keygrip'

import { type Config, readConfig } from '../../src/config.mts'
import { type Service, startService } from '../../src/service.mts'
import { FakeStore } from './fakeStore.mts'
import { TEST_SIGNER, TEST_VERIFY_KEY } from './sessionKeys.mts'

/** The admin every test session belongs to: qpanel-common's `ADMIN_ID`, a string as in `session.adminId`. */
export { ADMIN_ID }

/** The commands of the service, and `SET NX` and `DEL`, which seeding and rotating the Keygrip record take. */
export type TestStore = SessionStore & KeygripCasStore

/** What a GraphQL response carries, as far as these tests read it. */
export interface GraphQLReply {
  data?: Record<string, unknown> | null
  errors?: { message: string; extensions?: Record<string, unknown> }[]
}

export interface Reply {
  status: number
  headers: Headers
  setCookies: string[]
  /** The parsed JSON body (a GraphQL reply, or the error handler's `{ message, description }`), or the text when it is not JSON. */
  body: GraphQLReply & { message?: string; description?: string }
  text: string
}

export interface CallOptions {
  /** Sent as `Authorization: Bearer access:<token>`. */
  access?: string
  /** Sent as the `Cookie` header, as it is. */
  cookie?: string
  /** Sent as they are, after the defaults. */
  headers?: Record<string, string>
  method?: string
  /** The raw request body; `query` is wrapped as `{ "query": ... }` when it is not given. */
  body?: string
}

export interface TestService {
  service: Service
  url: string
  store: TestStore
  /**
   * The keys of the run, with the signer the tests write sessions with (`login`, `rotateSession`). The service itself is given the
   * public key only (`SESSION_VERIFY_KEY`): it reads and ends sessions, it cannot write one.
   */
  keys: SigningKeyspace
  /** Everything `onError` received: what the service would have logged. */
  errors: unknown[]
  /** Signs a refresh cookie the way the refresh service does (SHA-512 Keygrip over the record's keys), with the key at `index`. */
  cookieFor(refreshToken: string, index?: number): string
  /** A login of the admin through `createSession`: the bare access and refresh tokens. */
  login(rememberMe?: boolean): Promise<SessionTokens>
  call(query: string, options?: CallOptions): Promise<Reply>
  close(): Promise<void>
}

export interface TestServiceOptions {
  /** The Redis client. Default: a fresh `FakeStore`. */
  store?: TestStore
  /** The `REDIS_KEY` of the run. Default: a unique one under `qpanel_dev:test:`. */
  prefix?: string
  production?: boolean
  /** `REFRESH_COOKIE_HOST_PREFIX` of the run: how the cookie is named, so which names a logout clears. Default: unset. */
  cookieHostPrefix?: string
  /** How many times the Keygrip record is rotated before the service boots: the key at index 1 is the one a cookie signed before the rotation carries. */
  rotations?: number
  /** Receives the original of an unexpected error instead of `errors`. */
  onError?: (error: unknown) => void
  /** How often the service reads the Keygrip record again. Default: the service's own. */
  keygripPollMs?: number
}

let counter = 0

const KEYGRIP_RECORD_TTL_SECONDS = 3600

/** A synthetic environment that `readConfig` accepts: nothing in it is read from this process, and nothing in it reaches a real datastore. */
export function testEnv(prefix: string, kekText: string, nodeEnv = 'test', cookieHostPrefix?: string): NodeJS.ProcessEnv {
  return {
    ...(cookieHostPrefix === undefined ? {} : { REFRESH_COOKIE_HOST_PREFIX: cookieHostPrefix }),
    PORT: '0',
    NODE_ENV: nodeEnv,
    KEYGRIP_KEK: kekText,
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'redis-1.test',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'redis-2.test',
    REDIS_DB2_PORT: '6379',
    REDIS_DB3_HOST: 'redis-3.test',
    REDIS_DB3_PORT: '6379',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'throwaway',
    REDIS_KEY: prefix,
    SESSION_VERIFY_KEY: TEST_VERIFY_KEY
  }
}

/** A unique `REDIS_KEY` under `qpanel_dev:test:`. */
export function uniquePrefix(label: string): string {
  return `qpanel_dev:test:${label}-${Date.now().toString(36)}-${String((counter += 1))}:`
}

/** A configuration for a throwaway KEK, made by `readConfig` from `testEnv`. */
export function testConfig(
  prefix: string,
  kekText: string = randomBytes(32).toString('base64'),
  nodeEnv = 'test',
  cookieHostPrefix?: string
): Config {
  return readConfig(testEnv(prefix, kekText, nodeEnv, cookieHostPrefix))
}

/**
 * Seeds a Keygrip record under the run's prefix and starts the real service on an ephemeral port, through `startService`:
 * the same path `src/index.mts` takes, with a throwaway `KEYGRIP_KEK` and a synthetic environment (`readConfig` checks it; no
 * variable of this process is read, and no value of a real environment is used).
 */
export async function startTestService(options: TestServiceOptions = {}): Promise<TestService> {
  const store = options.store ?? new FakeStore()
  const prefix = options.prefix ?? uniquePrefix('unit')
  const kekText = randomBytes(32).toString('base64')
  const config = testConfig(prefix, kekText, options.production === true ? 'production' : 'test', options.cookieHostPrefix)
  const keys = createKeyspace(prefix, TEST_SIGNER)
  const errors: unknown[] = []

  await seedKeygrip(store, keys, readKek(kekText))
  // The Keygrip record is the one key with no TTL. A test gives it one, so a run that is killed leaves nothing behind for good.
  await store.expire(keys.keygrip(), KEYGRIP_RECORD_TTL_SECONDS)
  for (let rotation = 0; rotation < (options.rotations ?? 0); rotation += 1) await rotateKeygrip(store, keys, config.kek)

  const record = await readKeygrip(store, keys, config.kek)
  const service = await startService({
    config,
    store,
    ...(options.keygripPollMs === undefined ? {} : { keygripPollMs: options.keygripPollMs }),
    onError:
      options.onError ??
      ((error) => {
        errors.push(error)
      })
  })
  const url = `http://127.0.0.1:${String(service.port)}`

  return {
    service,
    url,
    store,
    keys,
    errors,
    cookieFor: (refreshToken, index = 0) => {
      const material = record.keys[index]?.material

      if (material === undefined) throw new Error(`the record has no key at ${String(index)}`)

      return `refresh_token=${refreshToken}; refresh_token.sig=${new Keygrip([material], KEYGRIP_ALGORITHM).sign(`refresh_token=${refreshToken}`)}`
    },
    login: (rememberMe = false) =>
      createSession(store, keys, { adminId: ADMIN_ID, claims: { email: 'admin@example.com' }, rememberMe }),
    call: async (query, callOptions = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' }

      if (callOptions.access !== undefined) headers.authorization = `Bearer access:${callOptions.access}`
      if (callOptions.cookie !== undefined) headers.cookie = callOptions.cookie

      const response = await fetch(`${url}/logout`, {
        method: callOptions.method ?? 'POST',
        headers: { ...headers, ...callOptions.headers },
        body: callOptions.method === 'GET' ? null : (callOptions.body ?? JSON.stringify({ query }))
      })
      const text = await response.text()

      return {
        status: response.status,
        headers: response.headers,
        setCookies: response.headers.getSetCookie(),
        body: parse(text),
        text
      }
    },
    close: () => service.close()
  }
}

function parse(text: string): Reply['body'] {
  try {
    return JSON.parse(text) as Reply['body']
  } catch {
    return {}
  }
}

/** A GET with no body, to any path of a started service: the health endpoint, a 404. */
export async function get(url: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  const response = await fetch(`${url}${path}`, { headers })
  const text = await response.text()

  return {
    status: response.status,
    headers: response.headers,
    setCookies: response.headers.getSetCookie(),
    body: parse(text),
    text
  }
}
