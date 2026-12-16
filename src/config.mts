import { readKek } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace, type Keyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSessionVerifier } from '@axiumine/qpanel-common/session/sessionSignature'

/**
 * What the service must find in the process environment. `DSN` (Sentry) is not here on purpose: it is optional, so a missing one
 * must not stop the service, and `src/report.mts` reads it before this check runs. Any of them may come from Infisical
 * (`src/infisical.mts`), which fills the environment before then.
 *
 * The Redis variables are the ones `@axiumine/koa-utils`' client reads when its module loads (it builds the cluster client from
 * them at import time), so `src/index.mts` checks them before it imports that module.
 */
export const REQUIRED_ENV_VARS = [
  'PORT',
  'KEYGRIP_KEK',
  'REDIS_IS_CLUSTER',
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD',
  'REDIS_KEY',
  'SESSION_VERIFY_KEY'
] as const

/** Where it listens when `HOST` says nothing: only this machine, which is where nginx runs. */
export const DEFAULT_HOST = '127.0.0.1'

/**
 * How the refresh cookie is named, as the services that set it have it (`REFRESH_COOKIE_HOST_PREFIX`): `off` is `refresh_token`,
 * `host` is `__Host-refresh_token` (and the old name expired), `migrate` sets both. A logout clears the names the mode may have left
 * in a browser.
 */
export type RefreshCookieMode = 'off' | 'migrate' | 'host'

const COOKIE_MODES = new Map<string, RefreshCookieMode>([
  ['', 'off'],
  ['false', 'off'],
  ['migrate', 'migrate'],
  ['true', 'host']
])

export interface Config {
  /** The port to listen on. `0` asks the system for a free one (the tests). */
  port: number
  /** The address to listen on: `HOST`, loopback when it is empty. nginx, on the same host, is what reaches this service. */
  host: string
  /** `NODE_ENV` is `development` or `test`: schema introspection on. Any other value, or none, and it is off. */
  introspection: boolean
  /** `REFRESH_COOKIE_HOST_PREFIX`, read once at boot: which cookie names a logout clears. */
  refreshCookieMode: RefreshCookieMode
  /** Every Redis key the service touches, built from `REDIS_KEY`. */
  keys: Keyspace
  /** The key that unwraps the Keygrip record, decoded from `KEYGRIP_KEK`. */
  kek: Buffer
}

const MAX_PORT = 65_535

/**
 * Reads and checks the environment, or throws one `Error` that names every variable that is wrong and no value.
 *
 * - A missing or empty variable is named, all of them at once, so a first boot is not a loop of one fix per run.
 * - `REDIS_IS_CLUSTER` is `1`: qPanel's Redis is a cluster, and koa-utils falls back to a single node on any other value.
 * - `REDIS_KEY` is a well-formed prefix (`createKeyspace`) and `KEYGRIP_KEK` is base64 of 32 bytes (`readKek`). Both messages
 *   come from `qpanel-common` and never echo the value.
 */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const values = {} as Record<(typeof REQUIRED_ENV_VARS)[number], string>
  const missing: string[] = []

  for (const name of REQUIRED_ENV_VARS) {
    const value = env[name]
    if (value === undefined || value === '') missing.push(name)
    else values[name] = value
  }
  if (missing.length > 0) throw new Error(`Missing required environment variables: ${missing.join(', ')}`)

  if (values.REDIS_IS_CLUSTER !== '1') throw new Error('REDIS_IS_CLUSTER must be 1: the qPanel Redis is a cluster.')

  // `String(port) !== PORT` is the format check: it refuses what `Number` would accept (' 4144', '1e3', '0x10', '01'). The other
  // checks refuse a fraction (`4.5`), NaN (`'NaN'` passes the format check) and a port outside the range.
  const port = Number(values.PORT)
  if (String(port) !== values.PORT || !Number.isInteger(port) || port < 0 || port > MAX_PORT) {
    throw new Error(`PORT must be a whole number from 0 to ${String(MAX_PORT)}.`)
  }

  const refreshCookieMode = COOKIE_MODES.get(env.REFRESH_COOKIE_HOST_PREFIX ?? '')

  if (refreshCookieMode === undefined) {
    throw new Error("REFRESH_COOKIE_HOST_PREFIX must be unset, empty, 'false', 'migrate' or 'true'.")
  }

  return {
    port,
    host: env.HOST === undefined || env.HOST === '' ? DEFAULT_HOST : env.HOST,
    introspection: env.NODE_ENV === 'development' || env.NODE_ENV === 'test',
    refreshCookieMode,
    keys: createKeyspace(values.REDIS_KEY, createSessionVerifier(values.SESSION_VERIFY_KEY)),
    kek: readKek(values.KEYGRIP_KEK)
  }
}
