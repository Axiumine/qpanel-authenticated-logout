// Property-based tests of the environment as the service reads it: a configuration or a refusal, and a refusal never quotes a
// value. Left out of the mutation run on purpose (vitest.mutation.config.mts).
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type Config, readConfig, REQUIRED_ENV_VARS } from '../../src/config.mts'
import { TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

// Long random hex, so that finding one in a message can only mean it was quoted.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)

const odd = fc.oneof(
  fc.constantFrom('', '0', '1', '4144', '65535', '65536', '-0', '-1', '01', ' 80', '4.5', 'NaN', '0x50', '1e3', 'qpanel_dev:'),
  secret,
  secret.map((hex) => `qpanel_dev:${hex}`),
  secret.map((hex) => Buffer.from(hex).toString('base64')),
  fc.string({ unit: 'binary', maxLength: 12 })
)

// Everything set to something that passes, then some of it replaced or taken away.
const environment = fc
  .tuple(
    secret,
    fc.dictionary(fc.constantFrom<string>(...REQUIRED_ENV_VARS, 'NODE_ENV'), fc.option(odd, { nil: undefined }), { maxKeys: 4 })
  )
  .map(([mark, changes]): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(REQUIRED_ENV_VARS.map((name) => [name, `${name.length.toString(16)}${mark}`])),
    PORT: '4144',
    REDIS_IS_CLUSTER: '1',
    REDIS_KEY: 'qpanel_dev:',
    KEYGRIP_KEK: Buffer.alloc(32, 7).toString('base64'),
    SESSION_VERIFY_KEY: TEST_VERIFY_KEY,
    ...changes
  }))

describe('readConfig, for any environment', () => {
  it('answers a usable port, keyspace and key, or throws an Error that quotes no value', async () => {
    await fc.assert(
      fc.property(environment, (env) => {
        let config: Config
        try {
          config = readConfig(env)
        } catch (error) {
          expect(error).toBeInstanceOf(Error)
          for (const value of Object.values(env)) {
            if (value !== undefined && value.length >= 24) expect((error as Error).message).not.toContain(value)
          }
          return
        }

        expect(config.port >= 0 && config.port <= 65_535).toBe(true)
        expect(String(config.port)).toBe(env.PORT)
        expect(config.keys.prefix).toBe(env.REDIS_KEY)
        expect(config.kek).toHaveLength(32)
      }),
      { numRuns: 300 }
    )
  })
})
