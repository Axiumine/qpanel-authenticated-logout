import { randomUUID } from 'node:crypto'

import { resolveRefreshSession, rotateSession } from '@thedoctorweb_agency/qpanel-common/session/lifecycle'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BODY_LIMIT, ENDPOINT, HEALTH_PATH, healthResponse } from '../../src/app.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { ADMIN_ID, get, startTestService, type TestService } from '../support/service.mts'

const LOGOUT = 'mutation { logout }'
const LOGOUT_ALL = 'mutation { logoutAll }'

let svc: TestService
let store: FakeStore

beforeEach(async () => {
  store = new FakeStore()
  svc = await startTestService({ store })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await svc.close()
})

/** True while the access half of a login is stored. */
function accessAlive(tokens: { accessToken: string }): boolean {
  return store.hash(svc.keys.session(`access:${tokens.accessToken}`)) !== undefined
}

/** True while the refresh half of a login is stored. */
function refreshAlive(tokens: { refreshToken: string }): boolean {
  return store.hash(svc.keys.session(`refresh:${tokens.refreshToken}`)) !== undefined
}

/** The Set-Cookie line of a cookie, by name. */
function cookieLine(setCookies: string[], name: string): string | undefined {
  return setCookies.find((line) => line.startsWith(`${name}=`))
}

describe('constants', () => {
  it('serves /logout and /health, with a small body limit', () => {
    expect([ENDPOINT, HEALTH_PATH, BODY_LIMIT]).toEqual(['/logout', '/health', '16kb'])
  })

  it('answers the health body for the clock it is given', () => {
    expect(healthResponse(new Date('2026-11-27T10:20:30.456Z'))).toEqual({ status: 'OK', timestamp: '2026-11-27T10:20:30.456Z' })
    expect(Date.parse(healthResponse().timestamp)).toBeGreaterThan(Date.now() - 5000)
  })
})

// src/index.mts owns the signals. Apollo's own handlers (installed unless NODE_ENV is `test`) would stop the server a second
// time behind its back, a stop that never answers, and then raise the signal again.
describe('process signals', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('leaves %s to the entry point', async (signal) => {
    vi.stubEnv('NODE_ENV', 'development')

    const before = process.listenerCount(signal)
    const service = await startTestService()

    try {
      expect(process.listenerCount(signal)).toBe(before)
    } finally {
      await service.close()
      vi.unstubAllEnvs()
    }
  })
})

describe('health and routing', () => {
  it('answers GET /health with no token and touches no datastore', async () => {
    const before = store.calls.length
    const reply = await get(svc.url, '/health')

    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ status: 'OK' })
    expect(typeof (reply.body as { timestamp?: unknown }).timestamp).toBe('string')
    expect(store.calls.slice(before)).toEqual([])
  })

  it('answers 404 for any other path, with no token needed', async () => {
    expect((await get(svc.url, '/')).status).toBe(404)
    expect((await get(svc.url, '/logout/extra')).status).toBe(404)
    expect((await get(svc.url, '/healthz')).status).toBe(404)
  })

  it.each([['GET'], ['PUT'], ['DELETE'], ['PATCH']])('answers 405 to %s /logout, with Allow: POST', async (method) => {
    const tokens = await svc.login()
    const reply = await svc.call(LOGOUT, { method, access: tokens.accessToken })

    expect(reply.status).toBe(405)
    expect(reply.headers.get('allow')).toBe('POST')
    expect(reply.body).toEqual({ message: 'Method Not Allowed', description: 'Use POST.' })
    expect(accessAlive(tokens)).toBe(true)
    expect(svc.errors).toEqual([])
  })

  it('refuses the method before it looks at the token', async () => {
    expect((await svc.call(LOGOUT, { method: 'GET' })).status).toBe(405)
  })
})

describe('authentication', () => {
  it.each([
    ['no Authorization header', undefined],
    ['a Basic header', 'Basic abc'],
    ['a refresh token', `Bearer refresh:${randomUUID()}`],
    ['a bare uuid', `Bearer ${randomUUID()}`],
    ['a token that is not a uuid', 'Bearer access:nope']
  ])('answers the generic 401 for %s, before any datastore command', async (_label, authorization) => {
    const before = store.calls.length
    const reply = await svc.call(LOGOUT, authorization === undefined ? {} : { headers: { authorization } })

    expect(reply.status).toBe(401)
    expect(reply.body).toEqual({ message: 'Unauthorized', description: 'You are unauthorized.' })
    expect(reply.setCookies).toEqual([])
    expect(store.calls.slice(before)).toEqual([])
    expect(svc.errors).toEqual([])
  })

  it('gives the same 401 to logoutAll', async () => {
    const reply = await svc.call(LOGOUT_ALL)

    expect(reply.status).toBe(401)
    expect(reply.body).toEqual({ message: 'Unauthorized', description: 'You are unauthorized.' })
  })

  it('reads the session of a well formed token with one hGetAll of its digest key', async () => {
    const tokens = await svc.login()
    const before = store.calls.length

    await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(store.calls[before]).toEqual(['hGetAll', svc.keys.session(`access:${tokens.accessToken}`)])
  })
})

describe('logout', () => {
  it('ends the access and the refresh session the cookie names, and clears both cookies', async () => {
    const tokens = await svc.login()
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(accessAlive(tokens)).toBe(false)
    expect(refreshAlive(tokens)).toBe(false)
    expect(store.hash(svc.keys.sessionIndex(ADMIN_ID))).toBeUndefined()
    expect(svc.errors).toEqual([])
  })

  it('clears the cookie with the attributes the refresh service sets it with', async () => {
    const tokens = await svc.login()
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })
    const cookie = cookieLine(reply.setCookies, 'refresh_token')
    const signature = cookieLine(reply.setCookies, 'refresh_token.sig')

    expect(reply.setCookies).toHaveLength(2)
    expect(cookie).toMatch(/^refresh_token=; /)
    expect(signature).toMatch(/^refresh_token\.sig=[\w-]+; /)
    for (const line of [cookie, signature]) {
      expect(line).toBeDefined()
      expect(line).toMatch(/; path=\/(;|$)/)
      expect(line).toMatch(/; expires=Thu, 01 Jan 1970 00:00:00 GMT/)
      expect(line).toMatch(/; samesite=strict/)
      expect(line).toMatch(/; httponly/)
      expect(line).not.toMatch(/; secure/)
    }
  })

  it('leaves another session of the same admin alone', async () => {
    const first = await svc.login()
    const second = await svc.login(true)

    await svc.call(LOGOUT, { access: first.accessToken, cookie: svc.cookieFor(first.refreshToken) })

    expect(accessAlive(first) || refreshAlive(first)).toBe(false)
    expect(accessAlive(second)).toBe(true)
    expect(refreshAlive(second)).toBe(true)
    expect(Object.keys(store.hash(svc.keys.sessionIndex(ADMIN_ID)) ?? {})).toHaveLength(1)
  })

  it('verifies the cookie against a key the Keygrip record still carries after a rotation', async () => {
    await svc.close()
    svc = await startTestService({ store, rotations: 1 })

    const tokens = await svc.login()
    const current = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken, 0) })

    expect(current.body).toEqual({ data: { logout: true } })
    expect(refreshAlive(tokens)).toBe(false)

    const again = await svc.login()
    const old = await svc.call(LOGOUT, { access: again.accessToken, cookie: svc.cookieFor(again.refreshToken, 1) })

    expect(old.body).toEqual({ data: { logout: true } })
    expect(refreshAlive(again)).toBe(false)
  })

  it('is idempotent: a second logout of the same session answers true and clears the cookie again', async () => {
    const tokens = await svc.login()
    const options = { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) }

    await svc.call(LOGOUT, options)
    const second = await svc.call(LOGOUT, options)

    expect(second.status).toBe(200)
    expect(second.body).toEqual({ data: { logout: true } })
    expect(second.setCookies).toHaveLength(2)
  })

  it('answers true and clears the cookie when the access session has already expired', async () => {
    const tokens = await svc.login()

    await store.del(svc.keys.session(`access:${tokens.accessToken}`))

    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(refreshAlive(tokens)).toBe(false)
  })

  it('answers true and clears the cookie for a well formed token that never had a session', async () => {
    const reply = await svc.call(LOGOUT, { access: randomUUID() })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
  })

  it.each([
    ['no cookie', undefined],
    ['an unsigned cookie', 'refresh_token=11111111-1111-4111-8111-111111111111'],
    ['a cookie with a wrong signature', 'refresh_token=11111111-1111-4111-8111-111111111111; refresh_token.sig=AAAA'],
    ['an empty cookie', 'refresh_token=; refresh_token.sig=']
  ])('ends the whole login from the access token when there is %s, and still clears the cookie', async (_label, cookie) => {
    const tokens = await svc.login()
    const other = await svc.login()
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, ...(cookie === undefined ? {} : { cookie }) })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(accessAlive(tokens)).toBe(false)
    expect(refreshAlive(tokens)).toBe(false)
    expect(accessAlive(other)).toBe(true)
    expect(refreshAlive(other)).toBe(true)
    expect(svc.errors).toEqual([])
  })

  it('walks the login family of the access token, one single-key del per member, the access key last', async () => {
    const tokens = await svc.login()
    const accessKey = svc.keys.session(`access:${tokens.accessToken}`)
    const refreshKey = svc.keys.session(`refresh:${tokens.refreshToken}`)
    const familyId = store.hash(accessKey)?.familyId

    expect(familyId).toBeDefined()

    const before = store.calls.length

    await svc.call(LOGOUT, { access: tokens.accessToken })

    // The first hGetAll is the authentication's own read, the second is `logoutAccessSession`'s.
    expect(store.calls.slice(before)).toEqual([
      ['hGetAll', accessKey],
      ['hGetAll', accessKey],
      ['sMembers', svc.keys.family(familyId ?? '')],
      ['del', accessKey],
      ['del', refreshKey],
      // Read again after the deletions, for what a rotation filed meanwhile.
      ['sMembers', svc.keys.family(familyId ?? '')],
      ['del', svc.keys.family(familyId ?? '')],
      ['del', accessKey]
    ])
    expect(store.keys().filter((key) => key === svc.keys.family(familyId ?? ''))).toEqual([])
  })

  it('ends the access and the refresh session of every rotation of the login, with no cookie', async () => {
    const tokens = await svc.login()
    const resolved = await resolveRefreshSession(store, svc.keys, {
      refreshToken: `refresh:${tokens.refreshToken}`,
      readClaims: () => Promise.resolve({ email: 'admin@example.com' })
    })
    const rotated = await rotateSession(store, svc.keys, {
      session: resolved,
      presentedAccessToken: `access:${tokens.accessToken}`
    })

    expect(refreshAlive(rotated)).toBe(true)

    const reply = await svc.call(LOGOUT, { access: rotated.accessToken })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(accessAlive(rotated)).toBe(false)
    expect(refreshAlive(rotated)).toBe(false)
    expect(refreshAlive(tokens)).toBe(false)
    expect(svc.errors).toEqual([])
  })

  it('ends only the access hash of a login minted before qpanel-common 0.2.0, which names no family', async () => {
    const tokens = await svc.login()
    const accessKey = svc.keys.session(`access:${tokens.accessToken}`)

    await store.hDel(accessKey, 'familyId')

    const before = store.calls.length
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(accessAlive(tokens)).toBe(false)
    expect(refreshAlive(tokens)).toBe(true)
    expect(store.calls.slice(before).filter(([command]) => command === 'sMembers')).toEqual([])
    expect(store.calls.slice(before).filter(([command]) => command === 'del')).toEqual([['del', accessKey]])
  })

  it('ignores a cookie signed with keys that are not in the record: it ends the login of the access token and no other', async () => {
    const tokens = await svc.login()
    const other = await svc.login()
    const forged = await startTestService()

    try {
      const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: forged.cookieFor(other.refreshToken) })

      expect(reply.body).toEqual({ data: { logout: true } })
      expect(accessAlive(tokens)).toBe(false)
      expect(refreshAlive(tokens)).toBe(false)
      expect(accessAlive(other)).toBe(true)
      expect(refreshAlive(other)).toBe(true)
    } finally {
      await forged.close()
    }
  })

  it('never issues a command on more than one key', async () => {
    const tokens = await svc.login()
    const before = store.calls.length

    await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    for (const [command, ...args] of store.calls.slice(before)) {
      if (command === 'del') expect(args).toHaveLength(1)
      expect(typeof args[0]).toBe('string')
    }
  })

  it('never issues a command on more than one key when there is no cookie either', async () => {
    const tokens = await svc.login()
    const before = store.calls.length

    await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(store.calls.length).toBeGreaterThan(before)

    for (const [command, ...args] of store.calls.slice(before)) {
      if (command === 'del') expect(args).toHaveLength(1)
      expect(typeof args[0]).toBe('string')
    }
  })

  it('answers a generic 500 when Redis fails, reports the original, and still clears the cookie', async () => {
    const tokens = await svc.login()

    store.failOn('hGet')

    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.status).toBe(500)
    expect(reply.body.errors?.[0]?.message).toBe('Internal Server Error')
    expect(reply.body.errors?.[0]?.extensions).toMatchObject({ description: 'Error reported to Dev Team.' })
    expect(reply.text).not.toContain('injected failure')
    expect(reply.text).not.toContain('stacktrace')
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toHaveLength(1)
    expect((svc.errors[0] as Error).message).toBe('injected failure')
  })

  it('answers a generic 500 for the delete of a member of the family when there is no cookie, and clears the cookie', async () => {
    const tokens = await svc.login()

    store.failOn('del')

    const reply = await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(reply.status).toBe(500)
    expect(reply.body.errors?.[0]?.message).toBe('Internal Server Error')
    expect(reply.text).not.toContain('injected failure')
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toHaveLength(1)
  })

  it('answers a generic 500 when the family cannot be read, ends nothing, and clears the cookie', async () => {
    const tokens = await svc.login()

    store.failOn('sMembers')

    const reply = await svc.call(LOGOUT, { access: tokens.accessToken })

    expect(reply.status).toBe(500)
    expect(reply.body.errors?.[0]?.message).toBe('Internal Server Error')
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toHaveLength(1)
    expect(accessAlive(tokens)).toBe(true)
    expect(refreshAlive(tokens)).toBe(true)
  })

  // The browser asked to end its session and no operation will run: the cookie goes all the same (the repo's rule: a Redis failure
  // never leaves a live refresh cookie behind). The server half survives, and `refreshAlive` says so.
  it.each([
    ['logout', LOGOUT],
    ['logoutAll', LOGOUT_ALL]
  ])(
    'answers a generic 500 to %s when Redis fails while the session is read, before any operation runs, and still clears the cookie',
    async (_label, operation) => {
      const tokens = await svc.login()
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      store.failOn('hGetAll')

      const reply = await svc.call(operation, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

      expect(reply.status).toBe(500)
      expect(reply.body).toEqual({ message: 'Internal Server Error', description: 'Error reported to Dev Team.' })
      expect(reply.setCookies).toHaveLength(2)
      expect(cookieLine(reply.setCookies, 'refresh_token')).toMatch(/^refresh_token=; .*expires=Thu, 01 Jan 1970 00:00:00 GMT/)
      expect(cookieLine(reply.setCookies, 'refresh_token.sig')).toMatch(/expires=Thu, 01 Jan 1970 00:00:00 GMT/)
      expect(reply.text).not.toContain('injected failure')
      expect(svc.errors).toHaveLength(1)
      expect((svc.errors[0] as Error).message).toBe('injected failure')
      expect(refreshAlive(tokens)).toBe(true)
      // Koa prints the stack of an error nobody exposed, and the original of a Redis failure is not for a console: the app is silent.
      expect(printed).not.toHaveBeenCalled()
    }
  )

  // A cookie that was rotated elsewhere (another tab, or whoever copied it) names no live session: the login it belongs to ends.
  it('ends the successor of a refresh cookie that was already rotated', async () => {
    const tokens = await svc.login()
    const resolved = await resolveRefreshSession(store, svc.keys, {
      refreshToken: `refresh:${tokens.refreshToken}`,
      readClaims: () => Promise.resolve({ email: 'admin@example.com' })
    })
    const rotated = await rotateSession(store, svc.keys, {
      session: resolved,
      presentedAccessToken: `access:${tokens.accessToken}`
    })
    const reply = await svc.call(LOGOUT, { access: tokens.accessToken, cookie: svc.cookieFor(tokens.refreshToken) })

    expect(reply.body).toEqual({ data: { logout: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(accessAlive(rotated)).toBe(false)
    expect(refreshAlive(rotated)).toBe(false)
    expect(svc.errors).toEqual([])
  })
})

describe('logoutAll', () => {
  it('ends every session of the admin, both halves, and clears the cookie', async () => {
    const first = await svc.login()
    const second = await svc.login(true)
    const reply = await svc.call(LOGOUT_ALL, { access: first.accessToken, cookie: svc.cookieFor(first.refreshToken) })

    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ data: { logoutAll: true } })
    expect(reply.setCookies).toHaveLength(2)

    for (const tokens of [first, second]) {
      expect(accessAlive(tokens)).toBe(false)
      expect(refreshAlive(tokens)).toBe(false)
    }

    expect(store.hash(svc.keys.sessionIndex(ADMIN_ID))).toBeUndefined()
  })

  it('needs no cookie: the access token names the admin', async () => {
    const first = await svc.login()
    const second = await svc.login()
    const reply = await svc.call(LOGOUT_ALL, { access: first.accessToken })

    expect(reply.body).toEqual({ data: { logoutAll: true } })
    expect(reply.setCookies).toHaveLength(2)
    expect(refreshAlive(first) || refreshAlive(second)).toBe(false)
  })

  it('ends the presented access token even when its refresh session is already gone', async () => {
    const tokens = await svc.login()

    await store.del(svc.keys.session(`refresh:${tokens.refreshToken}`))

    const reply = await svc.call(LOGOUT_ALL, { access: tokens.accessToken })

    expect(reply.body).toEqual({ data: { logoutAll: true } })
    expect(accessAlive(tokens)).toBe(false)
  })

  it('ends the presented access token before it walks the index', async () => {
    const tokens = await svc.login()
    const before = store.calls.length

    await svc.call(LOGOUT_ALL, { access: tokens.accessToken })

    const [, firstWrite] = store.calls.slice(before).filter(([command]) => command !== 'hGetAll')

    expect(store.calls.slice(before).find(([command]) => command === 'del')).toEqual([
      'del',
      svc.keys.session(`access:${tokens.accessToken}`)
    ])
    expect(firstWrite).toBeDefined()
  })

  it('answers 498 for a well formed token with no session, and clears nothing', async () => {
    const reply = await svc.call(LOGOUT_ALL, { access: randomUUID() })

    expect(reply.status).toBe(498)
    expect(reply.body.errors?.[0]?.message).toBe('Invalid Token')
    expect(reply.body.errors?.[0]?.extensions).toMatchObject({ description: 'Access Token is expired or deleted by Admin.' })
    expect(reply.setCookies).toEqual([])
    expect(svc.errors).toEqual([])
  })

  it('never issues a command on more than one key', async () => {
    const tokens = await svc.login()

    await svc.login()

    const before = store.calls.length

    await svc.call(LOGOUT_ALL, { access: tokens.accessToken })

    for (const [command, ...args] of store.calls.slice(before)) {
      if (command === 'del') expect(args).toHaveLength(1)
      expect(typeof args[0]).toBe('string')
    }
  })

  it('answers a generic 500 when Redis fails half-way, and still clears the cookie', async () => {
    const tokens = await svc.login()

    store.failOn('hKeys')

    const reply = await svc.call(LOGOUT_ALL, { access: tokens.accessToken })

    expect(reply.status).toBe(500)
    expect(reply.body.errors?.[0]?.message).toBe('Internal Server Error')
    expect(reply.setCookies).toHaveLength(2)
    expect(svc.errors).toHaveLength(1)
  })
})

describe('GraphQL surface', () => {
  it('answers the ping query for a token, with or without a session behind it', async () => {
    const tokens = await svc.login()

    expect((await svc.call('{ ping }', { access: tokens.accessToken })).body).toEqual({ data: { ping: true } })
    expect((await svc.call('{ ping }', { access: randomUUID() })).body).toEqual({ data: { ping: true } })
  })

  it('offers three fields and nothing else', async () => {
    const reply = await svc.call('{ __schema { queryType { fields { name } } mutationType { fields { name } } } }', {
      access: randomUUID()
    })
    const schema = (reply.body.data as { __schema: Record<string, { fields: { name: string }[] }> }).__schema

    expect(schema.queryType?.fields.map((field) => field.name)).toEqual(['ping'])
    expect(schema.mutationType?.fields.map((field) => field.name)).toEqual(['logout', 'logoutAll'])
  })

  it('names its root types and describes every field', async () => {
    const reply = await svc.call(
      '{ __schema { queryType { name fields { description } } mutationType { name fields { description } } } }',
      { access: randomUUID() }
    )
    const schema = (reply.body.data as { __schema: Record<string, { name: string; fields: { description: string }[] }> })
      .__schema

    expect([schema.queryType?.name, schema.mutationType?.name]).toEqual(['Query', 'Mutation'])
    for (const root of [schema.queryType, schema.mutationType]) {
      for (const field of root?.fields ?? []) expect(field.description).toMatch(/\S/)
    }
  })

  it('refuses an unknown field with a 400 and no stack trace', async () => {
    const reply = await svc.call('mutation { logout2 }', { access: randomUUID() })

    expect(reply.status).toBe(400)
    expect(reply.body.errors?.[0]?.message).toMatch(/Cannot query field "logout2"/)
    expect(reply.text).not.toContain('stacktrace')
  })

  it('refuses a mutation sent as a query by GET-style text/plain: csrf prevention', async () => {
    const reply = await svc.call(LOGOUT, {
      access: randomUUID(),
      headers: { 'content-type': 'text/plain' }
    })

    expect(reply.status).toBe(400)
    expect(reply.text).toMatch(/preflight/i)
  })

  it('refuses a form post, which a browser sends with no preflight', async () => {
    const reply = await svc.call(LOGOUT, {
      access: randomUUID(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'query=mutation%20%7B%20logout%20%7D'
    })

    expect(reply.status).toBe(400)
    expect(reply.text).toMatch(/preflight/i)
  })

  it('allows introspection in development', async () => {
    const reply = await svc.call('{ __schema { queryType { name } } }', { access: randomUUID() })

    expect(reply.status).toBe(200)
    expect(reply.body.data).toEqual({ __schema: { queryType: { name: 'Query' } } })
  })

  it('refuses introspection in production', async () => {
    const production = await startTestService({ production: true })

    try {
      const reply = await production.call('{ __schema { queryType { name } } }', { access: randomUUID() })

      expect(reply.status).toBe(400)
      expect(reply.body.errors?.[0]?.message).toMatch(/introspection is not allowed/i)
    } finally {
      await production.close()
    }
  })

  it('answers the operations in production too', async () => {
    const production = await startTestService({ production: true })

    try {
      const reply = await production.call(LOGOUT, { access: randomUUID() })

      expect(reply.body).toEqual({ data: { logout: true } })
    } finally {
      await production.close()
    }
  })
})

describe('request body', () => {
  it('answers 400 for a body that is not JSON', async () => {
    const reply = await svc.call(LOGOUT, { access: randomUUID(), body: '{"query": "mutation { logout }"' })

    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({ message: 'Bad Request', description: '' })
    expect(reply.text).not.toContain('mutation')
    expect(svc.errors).toEqual([])
  })

  it('answers 413 for a body past the limit, and 200 for one under it', async () => {
    const filler = (size: number) => JSON.stringify({ query: LOGOUT, extensions: { filler: 'x'.repeat(size) } })
    const over = await svc.call(LOGOUT, { access: randomUUID(), body: filler(17 * 1024) })
    const under = await svc.call(LOGOUT, { access: randomUUID(), body: filler(10 * 1024) })

    expect(over.status).toBe(413)
    expect(over.body).toEqual({ message: 'Payload Too Large', description: '' })
    expect(svc.errors).toEqual([])
    expect(under.status).toBe(200)
    expect(under.body).toEqual({ data: { logout: true } })
  })

  it('answers 400 for an empty body', async () => {
    const reply = await svc.call(LOGOUT, { access: randomUUID(), body: '' })

    expect(reply.status).toBe(400)
  })
})
