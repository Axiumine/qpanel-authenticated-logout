import type { InfisicalFetch } from '@axiumine/qpanel-common/config/infisical'
import { describe, expect, it, vi } from 'vitest'

import { readConfig } from '../../src/config.mts'
import { INFISICAL_NAMES, INFISICAL_SECRET_PATHS, loadFromInfisical } from '../../src/infisical.mts'
import { TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

// Every value below is made up, and no test reaches an Infisical.

const SETTINGS = {
  INFISICAL_URL: 'https://vault.invalid',
  INFISICAL_CLIENT_ID: 'identity',
  INFISICAL_CLIENT_SECRET: 'made-up identity password',
  INFISICAL_PROJECT_ID: 'project',
  INFISICAL_ENVIRONMENT: 'dev'
}

/** Everything the service needs, and four names it must never be given (the signing key is the writers', not this service's). */
const FOLDER = {
  PORT: '4144',
  KEYGRIP_KEK: Buffer.alloc(32, 7).toString('base64'),
  REDIS_IS_CLUSTER: '1',
  REDIS_DB1_HOST: 'redis1.invalid',
  REDIS_DB1_PORT: '6379',
  REDIS_DB2_HOST: 'redis2.invalid',
  REDIS_DB2_PORT: '6379',
  REDIS_DB3_HOST: 'redis3.invalid',
  REDIS_DB3_PORT: '6379',
  REDIS_USERNAME: 'qpanel_dev',
  REDIS_PASSWORD: 'placeholder',
  REDIS_KEY: 'qpanel_dev:',
  SESSION_VERIFY_KEY: TEST_VERIFY_KEY,
  SESSION_SIGNING_KEY: 'never given',
  DATABASE_URL: 'never given',
  QPANEL_MASTER_KEY_PATH: 'never given',
  NODE_ENV: 'never given'
}

function answer(body: unknown, status = 200): ReturnType<InfisicalFetch> {
  return Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body) })
}

/** A made-up instance whose every folder holds `FOLDER`. */
function instance() {
  const folders: (string | null)[] = []
  const fetch: InfisicalFetch = (url, init) => {
    if (init.method === 'POST') return answer({ accessToken: 'made-up token' })

    folders.push(new URL(url).searchParams.get('secretPath'))

    return answer({ secrets: Object.entries(FOLDER).map(([secretKey, secretValue]) => ({ secretKey, secretValue })) })
  }

  return { fetch, folders }
}

describe('what the service takes from Infisical', () => {
  it('is these variables, from these folders', () => {
    expect(INFISICAL_NAMES).toEqual([
      'PORT',
      'KEYGRIP_KEK',
      'REDIS_IS_CLUSTER',
      'REDIS_DB1_HOST',
      'REDIS_DB1_PORT',
      'REDIS_DB2_HOST',
      'REDIS_DB2_PORT',
      'REDIS_DB3_HOST',
      'REDIS_DB3_PORT',
      'REDIS_USERNAME',
      'REDIS_PASSWORD',
      'REDIS_KEY',
      'SESSION_VERIFY_KEY',
      'REDIS_TLS',
      'DSN'
    ])
    expect(INFISICAL_SECRET_PATHS).toEqual(['/shared', '/qpanel-authenticated-logout'])
  })
})

describe('loadFromInfisical', () => {
  it('gives a process that holds only the settings a complete configuration, and says what it set', async () => {
    const env: NodeJS.ProcessEnv = { ...SETTINGS }
    const vault = instance()
    const print = vi.fn()

    await loadFromInfisical(env, vault.fetch, print)

    expect(readConfig(env).port).toBe(4144)
    expect(vault.folders).toEqual(['/shared', '/qpanel-authenticated-logout'])
    expect(print.mock.calls).toEqual([
      [
        'Infisical: loaded PORT, KEYGRIP_KEK, REDIS_IS_CLUSTER, REDIS_DB1_HOST, REDIS_DB1_PORT, REDIS_DB2_HOST, ' +
          'REDIS_DB2_PORT, REDIS_DB3_HOST, REDIS_DB3_PORT, REDIS_USERNAME, REDIS_PASSWORD, REDIS_KEY, SESSION_VERIFY_KEY; ' +
          'already set, left as they are: none'
      ]
    ])
  })

  it('puts nothing the service does not read into the environment', async () => {
    const env: NodeJS.ProcessEnv = { ...SETTINGS }

    await loadFromInfisical(env, instance().fetch, vi.fn())

    expect([env.SESSION_SIGNING_KEY, env.DATABASE_URL, env.QPANEL_MASTER_KEY_PATH, env.NODE_ENV]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined
    ])
  })

  it('does nothing and says nothing without the settings', async () => {
    const env: NodeJS.ProcessEnv = {}
    const fetch = vi.fn<InfisicalFetch>()
    const print = vi.fn()

    await loadFromInfisical(env, fetch, print)

    expect(env).toEqual({})
    expect(fetch).not.toHaveBeenCalled()
    expect(print).not.toHaveBeenCalled()
  })

  it('rejects when Infisical refuses, so that the service does not start', async () => {
    const print = vi.fn()

    await expect(loadFromInfisical({ ...SETTINGS }, () => answer({}, 401), print)).rejects.toThrow(
      'Infisical refused the login: HTTP 401'
    )
    expect(print).not.toHaveBeenCalled()
  })
})
