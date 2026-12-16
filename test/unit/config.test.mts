import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { DEFAULT_HOST, readConfig, REQUIRED_ENV_VARS } from '../../src/config.mts'
import { OTHER_SIGNER, TEST_SIGNER, TEST_SIGNING_KEY, TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

const KEK = randomBytes(32).toString('base64')

/** A complete, valid environment, made up for the test. */
function validEnv(): NodeJS.ProcessEnv {
  return {
    PORT: '4144',
    NODE_ENV: 'development',
    KEYGRIP_KEK: KEK,
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'redis-1.test',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'redis-2.test',
    REDIS_DB2_PORT: '6379',
    REDIS_DB3_HOST: 'redis-3.test',
    REDIS_DB3_PORT: '6379',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'throwaway',
    REDIS_KEY: 'qpanel_dev:',
    SESSION_VERIFY_KEY: TEST_VERIFY_KEY
  }
}

/** The message of the error `readConfig` throws for `env`. */
function refusalOf(env: NodeJS.ProcessEnv): string {
  try {
    readConfig(env)
  } catch (error) {
    return (error as Error).message
  }

  throw new Error('readConfig accepted an environment it should have refused')
}

describe('readConfig', () => {
  it('reads a complete environment', () => {
    const config = readConfig(validEnv())

    expect(config.port).toBe(4144)
    expect(config.host).toBe('127.0.0.1')
    expect(config.introspection).toBe(true)
    expect(config.refreshCookieMode).toBe('off')
    expect(config.keys.prefix).toBe('qpanel_dev:')
    expect(config.kek.equals(Buffer.from(KEK, 'base64'))).toBe(true)
  })

  it('names the thirteen variables it needs', () => {
    expect([...REQUIRED_ENV_VARS].sort()).toEqual(
      Object.keys(validEnv())
        .filter((name) => name !== 'NODE_ENV')
        .sort()
    )
  })

  // Introspection lists every operation and type: on for development and the tests, off for every other value and for none.
  it.each([
    ['development', true],
    ['test', true],
    ['production', false],
    ['staging', false],
    ['Production', false],
    ['TEST', false],
    ['', false],
    [undefined, false]
  ])('has introspection for NODE_ENV=%j: %s', (value, expected) => {
    expect(readConfig({ ...validEnv(), NODE_ENV: value }).introspection).toBe(expected)
  })

  it('listens on the loopback address unless HOST says otherwise', () => {
    expect(DEFAULT_HOST).toBe('127.0.0.1')
    expect(readConfig(validEnv()).host).toBe('127.0.0.1')
    expect(readConfig({ ...validEnv(), HOST: '' }).host).toBe('127.0.0.1')
    expect(readConfig({ ...validEnv(), HOST: '192.0.2.10' }).host).toBe('192.0.2.10')
    expect(readConfig({ ...validEnv(), HOST: '::1' }).host).toBe('::1')
  })

  // The names the refresh service sets the cookie under, and so the ones a logout clears.
  it.each([
    [undefined, 'off'],
    ['', 'off'],
    ['false', 'off'],
    ['migrate', 'migrate'],
    ['true', 'host']
  ])('reads REFRESH_COOKIE_HOST_PREFIX=%j as the cookie mode %s', (value, mode) => {
    expect(readConfig({ ...validEnv(), REFRESH_COOKIE_HOST_PREFIX: value }).refreshCookieMode).toBe(mode)
  })

  it.each(['TRUE', ' true', 'host', '1', 'on'])(
    'refuses REFRESH_COOKIE_HOST_PREFIX=%j, naming the variable and not the value',
    (value) => {
      expect(() => readConfig({ ...validEnv(), REFRESH_COOKIE_HOST_PREFIX: value })).toThrow(
        "REFRESH_COOKIE_HOST_PREFIX must be unset, empty, 'false', 'migrate' or 'true'."
      )
    }
  )

  it.each(REQUIRED_ENV_VARS.map((name) => [name]))('says that %s is missing, whether it is absent or empty', (name) => {
    const absent = Object.fromEntries(Object.entries(validEnv()).filter(([key]) => key !== name))
    const empty = { ...validEnv(), [name]: '' }

    expect(() => readConfig(absent)).toThrow(`Missing required environment variables: ${name}`)
    expect(() => readConfig(empty)).toThrow(`Missing required environment variables: ${name}`)
  })

  it('names every missing variable at once, in the order of the list', () => {
    const env = validEnv()

    delete env.REDIS_PASSWORD
    delete env.PORT

    expect(() => readConfig(env)).toThrow('Missing required environment variables: PORT, REDIS_PASSWORD')
  })

  it.each([['0'], ['01'], ['true'], ['cluster']])('refuses REDIS_IS_CLUSTER=%s: it must be 1', (value) => {
    expect(() => readConfig({ ...validEnv(), REDIS_IS_CLUSTER: value })).toThrow(
      'REDIS_IS_CLUSTER must be 1: the qPanel Redis is a cluster.'
    )
  })

  it.each([
    ['-1'],
    ['-0'],
    ['70000'],
    ['65536'],
    ['4144x'],
    [' 4144'],
    ['4.5'],
    ['123456'],
    ['01'],
    ['1e3'],
    ['0x10'],
    ['port']
  ])('refuses PORT=%s', (value) => {
    expect(() => readConfig({ ...validEnv(), PORT: value })).toThrow('PORT must be a whole number from 0 to 65535.')
  })

  it.each([
    ['0', 0],
    ['1', 1],
    ['65535', 65535]
  ])('accepts PORT=%s', (value, port) => {
    expect(readConfig({ ...validEnv(), PORT: value }).port).toBe(port)
  })

  it('refuses a REDIS_KEY that is not a qPanel prefix, without echoing it', () => {
    const secretLooking = 'qpanel_dev-no-colon'

    expect(() => readConfig({ ...validEnv(), REDIS_KEY: secretLooking })).toThrow(
      /^REDIS_KEY must be qpanel_<dev\|staging\|prod>:/
    )
    expect(() => readConfig({ ...validEnv(), REDIS_KEY: secretLooking })).not.toThrow(new RegExp(secretLooking))
  })

  it('refuses a KEYGRIP_KEK that is not 32 bytes of base64, without echoing it', () => {
    const short = Buffer.alloc(16, 7).toString('base64')

    expect(() => readConfig({ ...validEnv(), KEYGRIP_KEK: short })).toThrow(/^KEYGRIP_KEK is not base64 of 32 bytes/)
    expect(() => readConfig({ ...validEnv(), KEYGRIP_KEK: short })).not.toThrow(new RegExp(short))
  })

  // ADR-053: this service only reads sessions. It is given the public key, and nothing in the environment can make it a writer.
  it('has SESSION_VERIFY_KEY among the variables it needs, and no signing key', () => {
    expect(REQUIRED_ENV_VARS).toContain('SESSION_VERIFY_KEY')
    expect(REQUIRED_ENV_VARS).not.toContain('SESSION_SIGNING_KEY')
  })

  it('opens the sessions the key signed, and only those', () => {
    const { sessions } = readConfig(validEnv()).keys
    const key = 'qpanel_dev:abc'
    const fields = { adminId: '1', familyId: 'fam' }

    expect(sessions.open(key, TEST_SIGNER.seal(key, fields))).toEqual(fields)
    expect(sessions.open(key, OTHER_SIGNER.seal(key, fields))).toEqual({})
    expect(sessions.open(key, fields)).toEqual({})
  })

  it('holds no way to write a session, whatever the environment carries', () => {
    const { sessions } = readConfig({ ...validEnv(), SESSION_SIGNING_KEY: TEST_SIGNING_KEY }).keys

    expect('seal' in sessions).toBe(false)
  })

  it.each([
    ['text that is not base64', 'not base64 at all!'],
    ['base64 of 31 bytes', Buffer.alloc(31, 1).toString('base64')],
    ['base64 of 33 bytes', Buffer.alloc(33, 1).toString('base64')],
    ['base64 with no padding', TEST_VERIFY_KEY.replace(/=+$/, '')],
    ['base64 with a trailing space', `${TEST_VERIFY_KEY} `],
    ['base64url', TEST_VERIFY_KEY.replaceAll('+', '-').replaceAll('/', '_')]
  ])('refuses SESSION_VERIFY_KEY that is %s, naming the variable and not the value', (_label, value) => {
    const message = refusalOf({ ...validEnv(), SESSION_VERIFY_KEY: value })

    expect(message).toMatch(/^SESSION_VERIFY_KEY is not base64 of 32 bytes/)
    expect(message).not.toContain(value.trim())
  })
})
