// Property-based tests of the two credentials a request carries, the `Authorization` header and the signed cookie. Left out
// of the mutation run on purpose (vitest.mutation.config.mts).
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import * as fc from 'fast-check'
import Keygrip from 'keygrip'
import type { Context } from 'koa'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseBearerAccessToken } from '../../src/auth.mts'
import { readRefreshToken } from '../../src/refreshCookie.mts'

const TOKEN = '27119032-9043-4a9f-bd4c-9d06fd576290'
const OTHER_TOKEN = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'

const keygrip = new Keygrip(['property-test-only-signing-material'], KEYGRIP_ALGORITHM)
const stranger = new Keygrip(['some-other-made-up-material'], KEYGRIP_ALGORITHM)
// The one token the service's key ever signs, under both names the cookie may have.
const SIGNATURES = [keygrip.sign(`refresh_token=${TOKEN}`), keygrip.sign(`__Host-refresh_token=${TOKEN}`)]

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('parseBearerAccessToken, for any Authorization header', () => {
  const header = fc.oneof(
    fc
      .tuple(
        fc.constantFrom('', ' ', 'x'),
        fc.constantFrom('Bearer ', 'bearer ', 'Bearer  ', 'Basic ', ''),
        fc.constantFrom('access:', 'refresh:', 'Access:', 'access;', ''),
        fc.oneof(
          fc.uuid({ version: 4 }),
          fc.uuid(),
          fc.uuid({ version: 4 }).map((uuid) => uuid.toUpperCase()),
          fc.string({ maxLength: 40 })
        ),
        fc.constantFrom('', '', ' ', '\n', ':keygrip', ', Bearer access:x')
      )
      .map((parts) => parts.join('')),
    fc.string({ unit: 'binary' })
  )

  // What is answered names a Redis key: nothing but an access token may.
  it('answers nothing, or exactly the access token with a v4 uuid that follows `Bearer `', async () => {
    await fc.assert(
      fc.property(header, (authorization) => {
        const token = parseBearerAccessToken(authorization)

        if (token === undefined) return
        expect(authorization).toBe(`Bearer ${token}`)
        expect(token).toMatch(/^access:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
      }),
      { numRuns: 500 }
    )
  })
})

describe('readRefreshToken, for any Cookie header', () => {
  const noise = fc.stringMatching(/^[\t\x20-\x7e\x80-\xff]{0,40}$/)
  const name = fc.constantFrom(
    'refresh_token',
    'refresh_token.sig',
    '__Host-refresh_token',
    '__Host-refresh_token.sig',
    ' refresh_token',
    'constructor',
    '__proto__'
  )
  const value = fc.oneof(
    fc.constantFrom(TOKEN, OTHER_TOKEN, '', ...SIGNATURES, stranger.sign(`refresh_token=${OTHER_TOKEN}`)),
    noise
  )
  const pair = fc.oneof(
    { weight: 6, arbitrary: fc.tuple(name, value).map(([key, text]) => `${key}=${text}`) },
    { weight: 1, arbitrary: noise }
  )
  const genuine = fc.constantFrom(
    [],
    [`refresh_token=${TOKEN}`, `refresh_token.sig=${keygrip.sign(`refresh_token=${TOKEN}`)}`],
    [`__Host-refresh_token=${TOKEN}`, `__Host-refresh_token.sig=${keygrip.sign(`__Host-refresh_token=${TOKEN}`)}`]
  )
  const cookie = fc
    .tuple(genuine, fc.array(pair, { maxLength: 4 }), fc.constantFrom(';', '; ', ' ;\t'))
    .chain(([real, others, between]) =>
      fc.shuffledSubarray([...real, ...others], { minLength: real.length + others.length }).map((pairs) => pairs.join(between))
    )
  const mode = fc.constantFrom('', 'migrate', 'true')

  // A throw would end a logout with a 500 and the session alive; another token would end a session nobody proved to hold.
  it('never throws, and answers nothing or the token the key signed', async () => {
    await fc.assert(
      fc.property(fc.option(cookie, { nil: undefined, freq: 10 }), mode, (header, prefix) => {
        vi.stubEnv('REFRESH_COOKIE_HOST_PREFIX', prefix)
        const context = { request: { header: { cookie: header } } } as unknown as Context

        const token = readRefreshToken(context, keygrip)

        if (token === undefined) return
        expect(token).toBe(`refresh:${TOKEN}`)
        expect(SIGNATURES.some((signature) => header?.includes(signature))).toBe(true)
      }),
      { numRuns: 500 }
    )
  })
})
