import { once } from 'node:events'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'

import {
  createKeygripRing,
  KEYGRIP_POLL_MS,
  type KeygripWatchStore,
  readKeygrip,
  watchKeygrip
} from '@axiumine/qpanel-common/session/keygrip'

import { type AppDeps, createApp, createKeygrip } from './app.mts'
import type { Config } from './config.mts'

/** The name `keygrip status` shows this service by, next to the version of the key set it holds. */
export const SERVICE_NAME = 'qpanel-authenticated-logout'

export interface Service {
  /** The address the server listens on: `config.host`. */
  host: string
  /** The port the server listens on: `config.port`, or the one the system chose for `0`. */
  port: number
  /** Stops Apollo and the HTTP server (in-flight requests finish), releases the port and ends the watch of the key set. The Redis client is the caller's. */
  close(): Promise<void>
}

export interface ServiceOptions {
  config: Config
  /** The Redis client: the commands of the logout and those that watch the Keygrip record. */
  store: AppDeps['store'] & KeygripWatchStore
  onError: (error: unknown) => void
  /** How often the Keygrip record is read again. `KEYGRIP_POLL_MS` in the service; the tests shorten it. */
  keygripPollMs?: number
}

/** Listens on `host` and `port`. `once` rejects on an `'error'` before `'listening'` (a port in use) and removes both of its listeners. */
async function listen(server: http.Server, port: number, host: string): Promise<void> {
  server.listen({ port, host })
  await once(server, 'listening')
}

/**
 * Reads the Keygrip record, builds the app, watches the record and listens.
 *
 * ⚠️ **A service that cannot read the record does not start** (`readKeygrip` throws `KeygripError`, with a message that names no
 * key): it would verify no cookie its siblings signed, and clear none of them.
 *
 * A rotation of the key set needs no restart: the new keys replace the old ones in the one `Keygrip` of the app
 * (`createKeygripRing`). A poll that fails goes to `onError` and keeps the keys the service has. A new `KEYGRIP_KEK` comes from
 * the environment, so it still needs a restart.
 */
export async function startService({
  config,
  store,
  onError,
  keygripPollMs = KEYGRIP_POLL_MS
}: ServiceOptions): Promise<Service> {
  const record = await readKeygrip(store, config.keys, config.kek)
  const ring = createKeygripRing(record.keys)
  const { httpServer, apolloServer } = await createApp({
    store,
    keys: config.keys,
    keygrip: createKeygrip(ring.materials),
    introspection: config.introspection,
    refreshCookieMode: config.refreshCookieMode,
    onError
  })
  // Before the port is bound, so that the service never answers without it.
  const watcher = watchKeygrip({
    client: store,
    keys: config.keys,
    kek: config.kek,
    service: SERVICE_NAME,
    intervalMs: keygripPollMs,
    version: record.version,
    onChange: (change) => {
      ring.use(change.keys)
    },
    onError
  })
  const close = async (): Promise<void> => {
    await apolloServer.stop()
    await watcher.stop()
    ring.stop()
  }

  try {
    await listen(httpServer, config.port, config.host)
  } catch (error) {
    await close()

    throw error
  }

  return { host: config.host, port: (httpServer.address() as AddressInfo).port, close }
}
