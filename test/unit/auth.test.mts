import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { parseBearerAccessToken } from '../../src/auth.mts'

const UUID = randomUUID()

describe('parseBearerAccessToken', () => {
  it('answers the prefixed token of an access bearer header', () => {
    expect(parseBearerAccessToken(`Bearer access:${UUID}`)).toBe(`access:${UUID}`)
  })

  it.each([
    ['no header', ''],
    ['another scheme', `Basic access:${UUID}`],
    ['a lower-case scheme', `bearer access:${UUID}`],
    ['no scheme', `access:${UUID}`],
    ['the refresh prefix', `Bearer refresh:${UUID}`],
    ['no prefix', `Bearer ${UUID}`],
    ['an empty token', 'Bearer access:'],
    ['seven other characters and a uuid', `Bearer refresh${UUID}`],
    ['access with no colon', `Bearer access;${UUID}`],
    ['a token that is not a uuid', 'Bearer access:not-a-uuid'],
    ['a v1 uuid', 'Bearer access:6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['a uuid with text after it', `Bearer access:${UUID}x`],
    ['a uuid with text before it', `Bearer access:x${UUID}`],
    ['a uuid with a line break after it', `Bearer access:${UUID}\n`],
    ['two spaces', `Bearer  access:${UUID}`],
    ['a key shaped suffix', 'Bearer access:qpanel_prod:keygrip']
  ])('refuses %s', (_label, header) => {
    expect(parseBearerAccessToken(header)).toBeUndefined()
  })
})
