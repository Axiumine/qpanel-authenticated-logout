// Property-based tests of what a failure may say to the caller: nothing of what was thrown. Left out of the mutation run on
// purpose (vitest.mutation.config.mts).
import { STATUS_CODES } from 'node:http'

import * as fc from 'fast-check'
import { GraphQLError } from 'graphql'
import { describe, expect, it, vi } from 'vitest'

import { failureOf, guarded, INTERNAL_FAILURE } from '../../src/errors.mts'

// Long random hex, which can be in an answer only if it was copied there.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)
const status = fc.oneof(fc.integer({ min: 0, max: 700 }), fc.double(), fc.constantFrom('400', null, undefined))
const thrown = secret.chain((hidden) =>
  fc.record({
    hidden: fc.constant(hidden),
    value: fc.oneof(
      fc.constant(hidden),
      fc.constant(new Error(`connect failed: ${hidden}`)),
      status.map((code) => Object.assign(new Error(hidden), { status: code, description: hidden, body: hidden })),
      fc.anything().map((anything) => ({ anything, message: hidden, status: hidden })),
      fc.anything()
    )
  })
)

describe('failureOf, for anything but a GraphQLError', () => {
  it('answers a 4xx by its standard name, or the one internal failure, and nothing of what was thrown', async () => {
    await fc.assert(
      fc.property(thrown, ({ hidden, value }) => {
        const failure = failureOf(value)

        expect(JSON.stringify(failure)).not.toContain(hidden)
        if (failure.status === 500) {
          expect(failure).toEqual(INTERNAL_FAILURE)
          return
        }
        expect(Number.isInteger(failure.status) && failure.status >= 400 && failure.status < 500).toBe(true)
        expect(failure).toEqual({
          status: failure.status,
          message: STATUS_CODES[failure.status] ?? 'Client Error',
          description: ''
        })
      }),
      { numRuns: 300 }
    )
  })
})

describe('guarded, whatever its resolver throws', () => {
  it('hands the original to onError and answers one error that holds nothing of it', async () => {
    const answerTo = async (value: unknown, onError: (error: unknown) => void): Promise<string> => {
      const failing = guarded(onError, () => {
        throw value
      })
      const error: unknown = await failing().catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(GraphQLError)
      return JSON.stringify((error as GraphQLError).toJSON())
    }
    const expected = await answerTo(new Error('baseline'), () => undefined)

    await fc.assert(
      fc.property(thrown, async ({ value }) => {
        const onError = vi.fn()

        expect(await answerTo(value, onError)).toBe(expected)
        expect(onError).toHaveBeenCalledExactlyOnceWith(value)
      })
    )
  })
})
