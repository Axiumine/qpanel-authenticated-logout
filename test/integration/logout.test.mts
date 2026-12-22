import { randomUUID } from 'node:crypto'

import { RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import { resolveRefreshSession, rotateSession } from '@axiumine/qpanel-common/session/lifecycle'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { requireEnv } from '../support/env.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { ADMIN_ID, startTestService, type TestService, type TestStore } from '../support/service.mts'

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
  svc = await startTestService({ store: run.cluster as unknown as TestStore, prefix: run.fresh() })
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

  it('ends the whole login when no cookie comes with the request: the refresh token is unusable, and another login is untouched', async () => {
    const tokens = await svc.login()
    const other = await svc.login()
    const familyId = (await run.cluster.hGetAll(accessKey(tokens))).familyId ?? ''
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(familyId).not.toBe('')
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toEqual([])
    expect(await alive(accessKey(tokens))).toBe(false)
    expect(await alive(refreshKey(tokens))).toBe(false)
    expect(await alive(svc.keys.family(familyId))).toBe(false)
    expect(await alive(accessKey(other))).toBe(true)
    expect(await alive(refreshKey(other))).toBe(true)
    await expect(
      resolveRefreshSession(run.cluster as unknown as SessionStore, svc.keys, {
        refreshToken: `refresh:${tokens.refreshToken}`,
        readClaims: () => Promise.resolve({ email: 'admin@example.com' })
      })
    ).rejects.toBeInstanceOf(RefreshRefusedError)
  })

  it('ends the refresh session of a rotated login too, from the access token of its last rotation', async () => {
    const store = run.cluster as unknown as SessionStore
    const first = await svc.login()
    const resolved = await resolveRefreshSession(store, svc.keys, {
      refreshToken: `refresh:${first.refreshToken}`,
      readClaims: () => Promise.resolve({ email: 'admin@example.com' })
    })
    const rotated = await rotateSession(store, svc.keys, {
      session: resolved,
      presentedAccessToken: `access:${first.accessToken}`
    })

    expect(await alive(refreshKey(rotated))).toBe(true)

    const reply = await svc.call(LOGOUT, { access: rotated.accessToken })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(await alive(accessKey(rotated))).toBe(false)
    expect(await alive(refreshKey(rotated))).toBe(false)
    expect(await alive(refreshKey(first))).toBe(false)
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

  // S-01 (ADR-053): whoever has the Redis password can write a hash, and cannot sign one. The cluster has no signature check of its own, so
  // this is the real round trip: `HSET` of what a session looks like, read back by the service with the public key.
  it('takes a hash written by hand for no session: logout and logoutAll end nothing of the login it names', async () => {
    const victim = await svc.login()
    const familyId = (await run.cluster.hGetAll(accessKey(victim))).familyId ?? ''
    const token = randomUUID()
    const forged = svc.keys.session(`access:${token}`)

    expect(familyId).not.toBe('')
    await run.cluster.hSet(forged, { adminId: ADMIN_ID, email: 'admin@example.com', familyId })
    // Every key of a run has a TTL, so a run that is killed leaves nothing behind for good.
    await run.cluster.expire(forged, 60)

    const all = await svc.call(LOGOUT_ALL, { access: token })

    expect(all.status).toBe(498)
    expect(all.body.errors?.[0]?.message).toBe('Invalid Token')
    expect(await alive(accessKey(victim))).toBe(true)
    expect(await alive(refreshKey(victim))).toBe(true)

    const one = await svc.call(LOGOUT, { access: token })

    expect(one.status).toBe(200)
    expect(one.body).toEqual({ data: { logout: true } })
    expect(one.setCookies).toHaveLength(2)
    expect(await alive(accessKey(victim))).toBe(true)
    expect(await alive(refreshKey(victim))).toBe(true)
    expect(await run.cluster.sMembers(svc.keys.family(familyId))).toHaveLength(2)
    expect(Object.keys(await run.cluster.hGetAll(svc.keys.sessionIndex(ADMIN_ID)))).toHaveLength(1)
    expect(svc.errors).toEqual([])
  })

  it('answers 498 to logoutAll for a token with no session', async () => {
    const reply = await svc.call(LOGOUT_ALL, { access: randomUUID() })

    expect(reply.status).toBe(498)
    expect(reply.body.errors?.[0]?.message).toBe('Invalid Token')
  })

  it('ignores a cookie signed by keys that are not in the record: the login of the access token ends, no other', async () => {
    const tokens = await svc.login()
    const other = await svc.login()
    const stranger = await startTestService({ store: run.cluster as unknown as TestStore, prefix: run.fresh() })

    try {
      const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: stranger.cookieFor(other.refreshToken) })

      expect(reply.body).toEqual({ data: { logout: true } })
      expect(await alive(accessKey(tokens))).toBe(false)
      expect(await alive(refreshKey(tokens))).toBe(false)
      expect(await alive(accessKey(other))).toBe(true)
      expect(await alive(refreshKey(other))).toBe(true)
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
    const wired = await startTestService({ store: redisClient as unknown as TestStore, prefix })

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
