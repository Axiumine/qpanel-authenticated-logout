import { createServer } from 'node:net'

import { KeygripError } from '@axiumine/qpanel-common/session/errors'
import {
  createKeygripRing,
  KEYGRIP_ALGORITHM,
  KEYGRIP_POLL_MS,
  listKeygripHolders,
  readKeygrip,
  rotateKeygrip,
  seedKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import Keygrip from 'keygrip'
import { describe, expect, it, type Mock, vi } from 'vitest'

import { createKeygrip } from '../../src/app.mts'
import { SERVICE_NAME, startService } from '../../src/service.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { get, startTestService, testConfig, uniquePrefix } from '../support/service.mts'

// The real key ring, its `stop` watched: it ends a timer, which nothing else shows.
vi.mock('@axiumine/qpanel-common/session/keygrip', async (importOriginal) => {
  const original = await importOriginal<typeof import('@axiumine/qpanel-common/session/keygrip')>()
  const watchedRing = vi.fn((...args: Parameters<typeof original.createKeygripRing>) => {
    const ring = original.createKeygripRing(...args)
    vi.spyOn(ring, 'stop')

    return ring
  })

  return { ...original, createKeygripRing: watchedRing }
})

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

describe('the Keygrip watch', () => {
  /** A service over a fake store that reads the record every 10 ms, and what a test needs to change the record under it. */
  async function watching() {
    const store = new FakeStore()
    const config = testConfig(uniquePrefix('watch'))
    const errors: unknown[] = []
    await seedKeygrip(store, config.keys, config.kek)
    const service = await startService({ config, store, onError: (error) => errors.push(error), keygripPollMs: 10 })
    const url = `http://127.0.0.1:${String(service.port)}`
    /** A logout with a refresh cookie alone, signed with `material`: 200 when the service knows the key, 401 when it does not. */
    const logoutSignedWith = async (material: string) => {
      const pair = 'refresh_token=27119032-9043-4a9f-bd4c-9d06fd576290'
      const signature = new Keygrip([material], KEYGRIP_ALGORITHM).sign(pair)
      const response = await fetch(`${url}/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${pair}; refresh_token.sig=${signature}` },
        body: JSON.stringify({ query: 'mutation { logout }' })
      })

      return response.status
    }
    const newestKey = async () => String((await readKeygrip(store, config.keys, config.kek)).keys[0]?.material)

    return { store, config, errors, service, logoutSignedWith, newestKey, holders: () => listKeygripHolders(store, config.keys) }
  }

  it('takes a rotation without a restart: a cookie of the new key is verified, and one of the old still is', async () => {
    const { store, config, errors, service, logoutSignedWith, newestKey, holders } = await watching()

    try {
      const old = await newestKey()
      await vi.waitFor(async () => {
        expect(await holders()).toMatchObject([{ service: SERVICE_NAME, version: 1 }])
      })
      await rotateKeygrip(store, config.keys, config.kek)
      await vi.waitFor(async () => {
        expect(await holders()).toMatchObject([{ service: SERVICE_NAME, version: 2 }])
      })

      expect(await logoutSignedWith(await newestKey())).toBe(200)
      expect(await logoutSignedWith(old)).toBe(200)
      expect(errors).toEqual([])
    } finally {
      await service.close()
    }
  })

  it('keeps the keys it has when the record cannot be read, and reports that without any of it', async () => {
    const { store, config, errors, service, logoutSignedWith, newestKey } = await watching()
    const unreadable = 'bm90LWEta2V5Z3JpcC1yZWNvcmQtaG93ZXZlci1sb25n'

    try {
      const material = await newestKey()
      store.seedHash(config.keys.keygrip(), { version: '2', wrapped: unreadable, fp: 'ffffffffffff' })
      await vi.waitFor(() => {
        expect(errors.length).toBeGreaterThan(0)
      })

      const error = errors[0] as KeygripError
      expect(error).toBeInstanceOf(KeygripError)
      expect(error).toMatchObject({ code: 'KEYGRIP_KEK_MISMATCH' })
      expect(`${error.message} ${String(error.stack)}`).not.toContain(unreadable)
      expect(`${error.message} ${String(error.stack)}`).not.toContain(config.kek.toString('base64'))
      expect(await logoutSignedWith(material)).toBe(200)
    } finally {
      await service.close()
    }
  })

  it('ends with the service: it removes itself from the holders and reads no more', async () => {
    const { store, service, holders } = await watching()

    await vi.waitFor(async () => {
      expect(await holders()).toHaveLength(1)
    })
    await service.close()

    await expect(holders()).resolves.toEqual([])

    store.calls.length = 0
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(store.calls).toEqual([])
  })

  it('ends the wait of the key ring with the service', async () => {
    vi.mocked(createKeygripRing).mockClear()
    const svc = await startTestService()

    await svc.close()

    expect((vi.mocked(createKeygripRing).mock.results[0]?.value as { stop: Mock }).stop).toHaveBeenCalledOnce()
  })

  it('reads again no sooner than KEYGRIP_POLL_MS unless it is told otherwise', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const svc = await startTestService()

    try {
      await vi.waitFor(() => {
        expect(timers).toHaveBeenCalledWith(expect.any(Function), KEYGRIP_POLL_MS)
      })
    } finally {
      await svc.close()
      timers.mockRestore()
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
