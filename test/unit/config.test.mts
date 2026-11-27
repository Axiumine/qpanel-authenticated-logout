import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { readConfig, REQUIRED_ENV_VARS } from '../../src/config.mts'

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
    REDIS_KEY: 'qpanel_dev:'
  }
}

describe('readConfig', () => {
  it('reads a complete environment', () => {
    const config = readConfig(validEnv())

    expect(config.port).toBe(4144)
    expect(config.production).toBe(false)
    expect(config.keys.prefix).toBe('qpanel_dev:')
    expect(config.kek.equals(Buffer.from(KEK, 'base64'))).toBe(true)
  })

  it('names the twelve variables it needs', () => {
    expect([...REQUIRED_ENV_VARS].sort()).toEqual(
      Object.keys(validEnv())
        .filter((name) => name !== 'NODE_ENV')
        .sort()
    )
  })

  it('is production only for NODE_ENV=production, and development, test or nothing are not', () => {
    expect(readConfig({ ...validEnv(), NODE_ENV: 'production' }).production).toBe(true)
    expect(readConfig({ ...validEnv(), NODE_ENV: 'test' }).production).toBe(false)
    expect(readConfig({ ...validEnv(), NODE_ENV: undefined }).production).toBe(false)
  })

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
})
