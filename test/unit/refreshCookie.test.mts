import { randomUUID } from 'node:crypto'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'

import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import Keygrip from 'keygrip'
import Koa, { type Context } from 'koa'
import { describe, expect, it } from 'vitest'

import { createKeygrip } from '../../src/app.mts'
import { clearRefreshCookies, readRefreshToken, REFRESH_COOKIE, REFRESH_COOKIE_HOST } from '../../src/refreshCookie.mts'

const MATERIAL = 'a-throwaway-signing-key'
const keygrip = createKeygrip([MATERIAL])

/** The one part of a Koa context `readRefreshToken` reads. */
function contextWith(cookie: string | undefined): Context {
  return { request: { header: cookie === undefined ? {} : { cookie } } } as unknown as Context
}

function signed(token: string, material = MATERIAL): string {
  return `refresh_token=${token}; refresh_token.sig=${new Keygrip([material], KEYGRIP_ALGORITHM).sign(`refresh_token=${token}`)}`
}

describe('readRefreshToken', () => {
  it('answers the prefixed token of a cookie signed with a key of the set', () => {
    const token = randomUUID()

    expect(readRefreshToken(contextWith(signed(token)), keygrip)).toBe(`refresh:${token}`)
  })

  it('verifies against every key of the set, not only the first', () => {
    const token = randomUUID()
    const rotated = createKeygrip(['the-new-key', MATERIAL])

    expect(readRefreshToken(contextWith(signed(token)), rotated)).toBe(`refresh:${token}`)
  })

  it.each([
    ['no cookie header', undefined],
    ['no refresh_token', 'theme=dark'],
    ['no signature', `refresh_token=${randomUUID()}`],
    ['a signature made with another key', signed(randomUUID(), 'another-key')],
    [
      'a signature of another token',
      `refresh_token=${randomUUID()}; refresh_token.sig=${signed(randomUUID()).split('=').pop() ?? ''}`
    ]
  ])('answers undefined for %s', (_label, cookie) => {
    expect(readRefreshToken(contextWith(cookie), keygrip)).toBeUndefined()
  })

  it('does not swallow an error that is not a GraphQLError', () => {
    const broken = {
      request: {
        get header(): never {
          throw new TypeError('boom')
        }
      }
    } as unknown as Context

    expect(() => readRefreshToken(broken, keygrip)).toThrow(TypeError)
  })
})

describe('clearRefreshCookies', () => {
  const OPTIONS = { httpOnly: true, sameSite: 'Strict', secure: false, signed: true, overwrite: true }
  const cleared = (mode: 'off' | 'migrate' | 'host'): unknown[][] => {
    const calls: unknown[][] = []
    const ctx = { cookies: { set: (...args: unknown[]) => calls.push(args) } } as unknown as Context

    clearRefreshCookies(ctx, mode)

    return calls
  }

  it('sets an empty, signed, expired cookie with the refresh service attributes, and replaces one it set before', () => {
    expect(REFRESH_COOKIE).toBe('refresh_token')
    expect(cleared('off')).toEqual([['refresh_token', '', OPTIONS]])
  })

  // A browser keeps whichever pair a past mode left: a logout removes both, the new name first.
  it.each(['migrate', 'host'] as const)(
    'clears the __Host- pair as well as the old one in mode %s, the new name first',
    (mode) => {
      expect(REFRESH_COOKIE_HOST).toBe('__Host-refresh_token')
      expect(cleared(mode)).toEqual([
        ['__Host-refresh_token', '', OPTIONS],
        ['refresh_token', '', OPTIONS]
      ])
    }
  )

  it('clears the same cookie again and again without adding a header, because it overwrites', () => {
    const app = new Koa()

    app.keys = createKeygrip([MATERIAL])

    const request = new IncomingMessage(new Socket())
    const ctx = app.createContext(request, new ServerResponse(request))

    for (let times = 0; times < 50; times += 1) clearRefreshCookies(ctx, 'host')

    // Four lines in all: the two names and their two signatures, however many times the logout asked.
    expect(ctx.response.get('Set-Cookie')).toHaveLength(4)
  })
})
