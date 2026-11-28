import { randomUUID } from 'node:crypto'

import { KEYGRIP_ALGORITHM } from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import Keygrip from 'keygrip'
import type { Context } from 'koa'
import { describe, expect, it } from 'vitest'

import { createKeygrip } from '../../src/app.mts'
import { clearRefreshCookie, readRefreshToken, REFRESH_COOKIE } from '../../src/refreshCookie.mts'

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

describe('clearRefreshCookie', () => {
  it('sets an empty, signed, expired cookie with the refresh service attributes', () => {
    const calls: unknown[][] = []
    const ctx = { cookies: { set: (...args: unknown[]) => calls.push(args) } } as unknown as Context

    clearRefreshCookie(ctx)

    expect(REFRESH_COOKIE).toBe('refresh_token')
    expect(calls).toEqual([
      ['refresh_token', '', { httpOnly: true, sameSite: 'Strict', secure: false, expirationDate: 0, signed: true }]
    ])
  })
})
