import { once } from 'node:events'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'

import { type KeygripReadStore, readKeygrip } from '@thedoctorweb_agency/qpanel-common/session/keygrip'

import { type AppDeps, createApp, createKeygrip } from './app.mts'
import type { Config } from './config.mts'

export interface Service {
  /** The port the server listens on: `config.port`, or the one the system chose for `0`. */
  port: number
  /** Stops Apollo and the HTTP server (in-flight requests finish), and releases the port. The Redis client is the caller's. */
  close(): Promise<void>
}

export interface ServiceOptions {
  config: Config
  /** The Redis client: the commands of the logout and the one that reads the Keygrip record. */
  store: AppDeps['store'] & KeygripReadStore
  onError: (error: unknown) => void
}

/** Listens on `port`. `once` rejects on an `'error'` before `'listening'` (a port in use) and removes both of its listeners. */
async function listen(server: http.Server, port: number): Promise<void> {
  server.listen({ port })
  await once(server, 'listening')
}

/**
 * Reads the Keygrip record, builds the app and listens.
 *
 * ⚠️ **A service that cannot read the record does not start** (`readKeygrip` throws `KeygripError`, with a message that names no
 * key): it would verify no cookie its siblings signed, and clear none of them.
 */
export async function startService({ config, store, onError }: ServiceOptions): Promise<Service> {
  const record = await readKeygrip(store, config.keys, config.kek)
  const { httpServer, apolloServer } = await createApp({
    store,
    keys: config.keys,
    keygrip: createKeygrip(record.keys.map((key) => key.material)),
    production: config.production,
    onError
  })

  try {
    await listen(httpServer, config.port)
  } catch (error) {
    await apolloServer.stop()

    throw error
  }

  return { port: (httpServer.address() as AddressInfo).port, close: () => apolloServer.stop() }
}
