// Property-based tests of `/logout` as a stranger reaches it: the real service over the in-memory Redis of the unit tests,
// with one live login that no request below holds the credentials of. Left out of the mutation run on purpose
// (vitest.mutation.config.mts).
import { KEYGRIP_ALGORITHM } from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import type { SessionTokens } from '@thedoctorweb_agency/qpanel-common/session/lifecycle'
import fc from 'fast-check'
import Keygrip from 'keygrip'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { parseBearerAccessToken } from '../../src/auth.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { startTestService, type TestService } from '../support/service.mts'

const store = new FakeStore()
let svc: TestService
let victim: SessionTokens
let live: string[]

beforeAll(async () => {
  svc = await startTestService({ store })
  victim = await svc.login()
  live = store.keys()
})
afterAll(async () => {
  await svc.close()
})

/** What an HTTP header may carry: tab, printable ASCII and the upper half of latin-1. */
const headerText = fc.stringMatching(/^[\t\x20-\x7e\x80-\xff]{0,60}$/)
const stranger = new Keygrip(['some-other-made-up-material'], KEYGRIP_ALGORITHM)

interface Forged {
  name: string
  live: boolean
  signature: { kind: 'none' } | { kind: 'stranger' } | { kind: 'text'; text: string }
}

/**
 * A cookie that names the live refresh token, or another, signed by anything but the service's keys: not at all, by a
 * stranger's key, or with any text.
 */
const forged: fc.Arbitrary<Forged> = fc.record({
  name: fc.constantFrom('refresh_token', '__Host-refresh_token'),
  live: fc.boolean(),
  signature: fc.oneof(
    fc.record({ kind: fc.constant('none' as const) }),
    fc.record({ kind: fc.constant('stranger' as const) }),
    fc.record({ kind: fc.constant('text' as const), text: headerText })
  )
})

function cookieOf({ name, live: isLive, signature }: Forged): string {
  const token = isLive ? victim.refreshToken : '27119032-9043-4a9f-bd4c-9d06fd576290'
  if (signature.kind === 'none') return `${name}=${token}`
  const signed = signature.kind === 'stranger' ? stranger.sign(`${name}=${token}`) : signature.text

  return `${name}=${token}; ${name}.sig=${signed}`
}

const query = fc.constantFrom('mutation { logout }', 'mutation { logoutAll }', '{ ping }', 'mutation { logout logoutAll }')
const body = fc.oneof(
  query.map((text) => JSON.stringify({ query: text })),
  fc.record({ query: fc.string(), variables: fc.jsonValue() }, { requiredKeys: [] }).map((value) => JSON.stringify(value)),
  fc.json(),
  fc.string({ unit: 'binary', maxLength: 100 })
)

describe('a request with no access token', () => {
  const authorization = fc
    .oneof(
      headerText,
      fc.uuid({ version: 4 }).map((uuid) => `Bearer refresh:${uuid}`),
      fc.constant('')
    )
    .filter((header) => parseBearerAccessToken(header.trim()) === undefined)

  it('gets one 401 whatever was wrong with the header, and reaches no datastore', async () => {
    const expected = await svc.call('mutation { logout }')
    expect(expected.status).toBe(401)

    await fc.assert(
      fc.asyncProperty(authorization, forged, body, async (header, cookie, sent) => {
        const before = store.calls.length

        const reply = await svc.call('', { headers: { authorization: header }, cookie: cookieOf(cookie), body: sent })

        expect(reply.status).toBe(401)
        expect(reply.text).toBe(expected.text)
        expect(store.calls.length).toBe(before)
      })
    )
  })
})

describe('a request with a made-up access token and a forged cookie', () => {
  // `undefined` stands for the live refresh token: `Bearer access:<it>` is well formed too, and names no access session.
  const access = fc.option(fc.uuid({ version: 4 }), { nil: undefined })

  it('is answered below 500 and ends nothing of the live login', async () => {
    await fc.assert(
      fc.asyncProperty(access, forged, body, async (token, cookie, sent) => {
        const reply = await svc.call('', { access: token ?? victim.refreshToken, cookie: cookieOf(cookie), body: sent })

        expect(reply.status).toBeLessThan(500)
        expect(svc.errors).toEqual([])
        expect(store.keys()).toEqual(live)
        // Whatever it sets is the clearing of the cookie, never a new one.
        for (const line of reply.setCookies) expect(line).toContain('expires=Thu, 01 Jan 1970 00:00:00 GMT')
        expect(reply.text).not.toContain(victim.accessToken)
      }),
      { numRuns: 200 }
    )
  })
})

describe('a body that cannot be parsed', () => {
  const hidden = fc.stringMatching(/^[0-9a-f]{24}$/)
  const broken = fc
    .tuple(hidden, fc.string({ unit: 'binary', maxLength: 40 }), fc.constantFrom('{"', '["', '"', ''))
    .filter(([mark, rest, open]) => {
      try {
        JSON.parse(`${open}${mark}${rest}`)
        return false
      } catch {
        return true
      }
    })

  it('is answered with the name of the status and nothing of the body', async () => {
    await fc.assert(
      fc.asyncProperty(broken, async ([mark, rest, open]) => {
        const reply = await svc.call('', { access: '27119032-9043-4a9f-bd4c-9d06fd576290', body: `${open}${mark}${rest}` })

        expect(reply.status).toBe(400)
        expect(reply.body).toEqual({ message: 'Bad Request', description: '' })
      })
    )
  })
})
