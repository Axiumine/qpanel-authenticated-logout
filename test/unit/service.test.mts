import { createServer } from 'node:net'

import { seedKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { describe, expect, it } from 'vitest'

import { createKeygrip } from '../../src/app.mts'
import { startService } from '../../src/service.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { get, startTestService, testConfig, uniquePrefix } from '../support/service.mts'

describe('startService', () => {
  it('listens on the port the system chooses for 0, answers health, and releases the port on close', async () => {
    const svc = await startTestService()
    const { port } = svc.service

    expect(port).toBeGreaterThan(0)
    expect((await get(svc.url, '/health')).status).toBe(200)

    await svc.close()

    await expect(fetch(`http://127.0.0.1:${String(port)}/health`)).rejects.toThrow()
  })

  // 127.0.0.2 is another loopback address: a socket bound to 127.0.0.1 refuses it, one bound to every interface answers.
  it('listens on 127.0.0.1 only, unless HOST says otherwise', async () => {
    const svc = await startTestService()

    try {
      expect(svc.service.host).toBe('127.0.0.1')
      expect((await get(svc.url, '/health')).status).toBe(200)
      await expect(fetch(`http://127.0.0.2:${String(svc.service.port)}/health`)).rejects.toThrow()
    } finally {
      await svc.close()
    }
  })

  it('listens on the address HOST names', async () => {
    const store = new FakeStore()
    const prefix = uniquePrefix('host')
    const config = { ...testConfig(prefix), host: '0.0.0.0' }
    await seedKeygrip(store, config.keys, config.kek)
    const service = await startService({ config, store, onError: () => undefined })

    try {
      expect(service.host).toBe('0.0.0.0')
      expect((await get(`http://127.0.0.2:${String(service.port)}`, '/health')).status).toBe(200)
    } finally {
      await service.close()
    }
  })

  it('does not start without a Keygrip record, and says nothing of any key', async () => {
    const store = new FakeStore()
    const config = testConfig(uniquePrefix('norecord'))
    const started = startService({ config, store, onError: () => undefined })

    await expect(started).rejects.toThrow(/keygrip/i)
    await expect(started).rejects.not.toThrow(new RegExp(config.keys.keygrip()))
  })

  it('reports EADDRINUSE and stops Apollo when something holds the port', async () => {
    const blocker = createServer()

    await new Promise<void>((resolve) => blocker.listen({ port: 0 }, resolve))

    const taken = (blocker.address() as { port: number }).port
    const store = new FakeStore()
    const prefix = uniquePrefix('blocked')
    const config = { ...testConfig(prefix), port: taken }
    await seedKeygrip(store, config.keys, config.kek)

    try {
      await expect(startService({ config, store, onError: () => undefined })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await new Promise((resolve) => blocker.close(resolve))
    }
  })
})

describe('createKeygrip', () => {
  it('signs with SHA-512 and verifies with every key it was given', () => {
    const keygrip = createKeygrip(['one', 'two'])

    expect(keygrip.sign('data')).toBe(createKeygrip(['one']).sign('data'))
    expect(keygrip.verify('data', createKeygrip(['two']).sign('data'))).toBe(true)
    expect(keygrip.verify('data', createKeygrip(['three']).sign('data'))).toBe(false)
    expect(createKeygrip(['one']).sign('data')).toHaveLength(86)
  })
})
