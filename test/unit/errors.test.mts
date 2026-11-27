import { throwGraphQLError } from '@axiumine/koa-utils/graphQL/throw/throwGraphQLError'
import { GraphQLError } from 'graphql'
import { describe, expect, it, vi } from 'vitest'

import { failureOf, guarded, INTERNAL_FAILURE } from '../../src/errors.mts'

function thrown(action: () => unknown): unknown {
  try {
    action()
  } catch (error) {
    return error
  }

  return undefined
}

describe('failureOf', () => {
  it('reads status, message and description from a koa-utils error', () => {
    expect(
      failureOf(thrown(() => throwGraphQLError(498, 'Invalid Token', 'Access Token is expired or deleted by Admin.')))
    ).toEqual({
      status: 498,
      message: 'Invalid Token',
      description: 'Access Token is expired or deleted by Admin.'
    })
  })

  it('answers 500 and an empty description for a GraphQLError that carries neither', () => {
    expect(failureOf(new GraphQLError('bare'))).toEqual({ status: 500, message: 'bare', description: '' })
    expect(failureOf(new GraphQLError('half', { extensions: { http: {} } }))).toEqual({
      status: 500,
      message: 'half',
      description: ''
    })
  })

  it('keeps the status of a GraphQLError that has no description', () => {
    expect(failureOf(new GraphQLError('gone', { extensions: { http: { status: 410 } } }))).toEqual({
      status: 410,
      message: 'gone',
      description: ''
    })
  })

  it.each([
    ['Error', new Error('WRONGPASS invalid username-password pair for user qpanel_dev')],
    ['TypeError', new TypeError('cannot read properties of undefined')],
    ['string', 'a thrown string'],
    ['null', null],
    ['undefined', undefined],
    ['number', 500]
  ])('answers the generic 500 for a thrown %s, and says nothing of it', (_label, error) => {
    expect(failureOf(error)).toBe(INTERNAL_FAILURE)
    expect(JSON.stringify(failureOf(error))).not.toMatch(/WRONGPASS|cannot read|thrown string/)
  })

  it('has the answer koa-utils gives for throwInternalError', () => {
    expect(INTERNAL_FAILURE).toEqual({
      status: 500,
      message: 'Internal Server Error',
      description: 'Error reported to Dev Team.'
    })
  })

  it.each([
    [400, 'Bad Request'],
    [413, 'Payload Too Large'],
    [422, 'Unprocessable Entity'],
    [499, 'Client Error']
  ])('speaks only the status text of a %s raised by a middleware, never its own message', (status, text) => {
    const error = Object.assign(new SyntaxError('invalid JSON at position 5 near {"password"'), { status })

    expect(failureOf(error)).toEqual({ status, message: text, description: '' })
  })

  it.each([[399], [500], [503], [400.5], ['400'], [undefined], [Number.NaN]])(
    'does not take %s for a client error',
    (status) => {
      expect(failureOf(Object.assign(new Error('x'), { status }))).toBe(INTERNAL_FAILURE)
    }
  )
})

describe('guarded', () => {
  it('passes the arguments through and answers what the resolver answers', async () => {
    const onError = vi.fn()
    const resolver = guarded(onError, (a: number, b: number) => Promise.resolve(a + b))

    await expect(resolver(2, 3)).resolves.toBe(5)
    expect(onError).not.toHaveBeenCalled()
  })

  it('lets a GraphQLError through as it is, without reporting it', async () => {
    const onError = vi.fn()
    const error = new GraphQLError('expired', { extensions: { http: { status: 498 } } })
    const resolver = guarded(onError, () => Promise.reject(error))

    await expect(resolver()).rejects.toBe(error)
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports any other error and answers the generic 500 in its place', async () => {
    const onError = vi.fn()
    const original = new Error('ECONNRESET 192.168.100.201:6379')
    const resolver = guarded(onError, () => Promise.reject(original))
    const error: unknown = await resolver().catch((caught: unknown) => caught)

    expect(onError).toHaveBeenCalledExactlyOnceWith(original)
    expect(error).toBeInstanceOf(GraphQLError)
    expect(failureOf(error)).toEqual({
      status: 500,
      message: 'Internal Server Error',
      description: 'Error reported to Dev Team.'
    })
    expect(JSON.stringify(failureOf(error))).not.toContain('ECONNRESET')
  })
})
