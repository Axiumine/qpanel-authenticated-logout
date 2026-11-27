import { randomUUID } from 'node:crypto'

import type { SessionStore } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { requireEnv } from '../support/env.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { ADMIN_ID, startTestService, type TestService } from '../support/service.mts'

const LOGOUT = 'mutation { logout }'
const LOGOUT_ALL = 'mutation { logoutAll }'

let run: RedisTestRun
let svc: TestService

beforeAll(async () => {
  run = await openRedisTestRun()
})

afterAll(async () => {
  await run.close()
})

beforeEach(async () => {
  // A prefix of its own per test: `logoutAll` ends every session of the admin under it, so two tests must not share one.
  svc = await startTestService({ store: run.cluster as unknown as SessionStore, prefix: run.fresh() })
})

afterEach(async () => {
  await svc.close()
})

async function alive(key: string): Promise<boolean> {
  return Object.keys(await run.cluster.hGetAll(key)).length > 0
}

const accessKey = (tokens: { accessToken: string }) => svc.keys.session(`access:${tokens.accessToken}`)
const refreshKey = (tokens: { refreshToken: string }) => svc.keys.session(`refresh:${tokens.refreshToken}`)

describe('the real cluster, through qpanel-common sessions', () => {
  it('ends one session of two, both halves, and leaves the other whole', async () => {
    const first = await svc.login()
    const second = await svc.login(true)

    expect(await alive(accessKey(first))).toBe(true)
    expect(await alive(refreshKey(first))).toBe(true)

    const reply = await svc.call(LOGOUT, { access: first.accessToken, cookie: svc.cookieFor(first.refreshToken) })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(await alive(accessKey(first))).toBe(false)
    expect(await alive(refreshKey(first))).toBe(false)
    expect(await alive(accessKey(second))).toBe(true)
    expect(await alive(refreshKey(second))).toBe(true)
    expect(Object.keys(await run.cluster.hGetAll(svc.keys.sessionIndex(ADMIN_ID)))).toHaveLength(1)
    expect(svc.errors).toEqual([])
  })

  it('clears both refresh cookies with the attributes of the refresh service', async () => {
    const tokens = await svc.login()
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.setCookies).toHaveLength(2)
    expect(reply.setCookies[0]).toBe('refresh_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; samesite=strict; httponly')
    expect(reply.setCookies[1]).toMatch(
      /^refresh_token\.sig=[\w-]+; path=\/; expires=Thu, 01 Jan 1970 00:00:00 GMT; samesite=strict; httponly$/
    )
  })

  it('is idempotent: the second logout of an ended session answers true', async () => {
    const tokens = await svc.login()
    const options = { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) }

    await svc.call(LOGOUT, options)

    const second = await svc.call(LOGOUT, options)

    expect(second.status).toBe(200)
    expect(second.body).toEqual({ data: { logout: true } })
    expect(second.setCookies).toHaveLength(2)
  })

  it('ends the refresh session even when the access half has already expired', async () => {
    const tokens = await svc.login()

    await run.cluster.del(accessKey(tokens))

    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(await alive(refreshKey(tokens))).toBe(false)
    expect(Object.keys(await run.cluster.hGetAll(svc.keys.sessionIndex(ADMIN_ID)))).toHaveLength(0)
  })

  it('ends only the access half when no cookie comes with the request', async () => {
    const tokens = await svc.login()
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(await alive(accessKey(tokens))).toBe(false)
    expect(await alive(refreshKey(tokens))).toBe(true)
  })

  it('answers the generic 401 for a token that is not a uuid, and reads nothing', async () => {
    const reply = await svc.call(LOGOUT, { headers: { authorization: 'Bearer access:nope' } })

    expect(reply.status).toBe(401)
    expect(reply.body).toEqual({ message: 'Unauthorized', description: 'You are unauthorized.' })
  })

  it('ends every session of the admin with single-key commands only: no CROSSSLOT', async () => {
    const logins = [await svc.login(), await svc.login(true), await svc.login()]
    const reply = await svc.call(LOGOUT_ALL, {
      access: logins[0]?.accessToken ?? '',
      cookie: svc.cookieFor(logins[0]?.refreshToken ?? '')
    })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logoutAll: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toEqual([])

    for (const tokens of logins) {
      expect(await alive(accessKey(tokens))).toBe(false)
      expect(await alive(refreshKey(tokens))).toBe(false)
    }

    expect(await alive(svc.keys.sessionIndex(ADMIN_ID))).toBe(false)
  })

  it('answers 498 to logoutAll for a token with no session', async () => {
    const reply = await svc.call(LOGOUT_ALL, { access: randomUUID() })

    expect(reply.status).toBe(498)
    expect(reply.body.errors?.[0]?.message).toBe('Invalid Token')
  })

  it('ignores a cookie signed by keys that are not in the record', async () => {
    const tokens = await svc.login()
    const stranger = await startTestService({ store: run.cluster as unknown as SessionStore, prefix: run.fresh() })

    try {
      const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: stranger.cookieFor(tokens.refreshToken) })

      expect(reply.body).toEqual({ data: { logout: true } })
      expect(await alive(refreshKey(tokens))).toBe(true)
    } finally {
      await stranger.close()
    }
  })
})

describe('the production wiring: the Redis client of koa-utils', () => {
  it('logs out and logs out everywhere through the client src/index.mts uses', async () => {
    // koa-utils builds its client from the environment when its module loads, so it is imported only after the env files are.
    requireEnv('REDIS_USERNAME')

    const { redisClient, RedisConnect, RedisDisconnect } = await import('@axiumine/koa-utils/dataSources/Redis')

    await RedisConnect()

    const prefix = run.fresh()
    const wired = await startTestService({ store: redisClient as unknown as SessionStore, prefix })

    try {
      const first = await wired.login()
      const second = await wired.login()
      const one = await wired.call(LOGOUT, { access: first.accessToken, cookie: wired.cookieFor(first.refreshToken) })

      expect(one.body).toEqual({ data: { logout: true } })
      expect(Object.keys(await redisClient.hGetAll(wired.keys.session(`refresh:${first.refreshToken}`)))).toHaveLength(0)
      expect(Object.keys(await redisClient.hGetAll(wired.keys.session(`refresh:${second.refreshToken}`)))).not.toHaveLength(0)

      const all = await wired.call(LOGOUT_ALL, { access: second.accessToken })

      expect(all.body).toEqual({ data: { logoutAll: true } })
      expect(Object.keys(await redisClient.hGetAll(wired.keys.session(`refresh:${second.refreshToken}`)))).toHaveLength(0)
      expect(wired.errors).toEqual([])
    } finally {
      await wired.close()
      // The koa-utils client tracks no keys, and the test only has to remove what the two operations leave behind: the record.
      await run.cluster.del(wired.keys.keygrip())
      await RedisDisconnect()
    }
  })
})
