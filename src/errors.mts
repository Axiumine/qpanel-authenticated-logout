import { STATUS_CODES } from 'node:http'

import { throwInternalError } from '@axiumine/koa-utils/graphQL/throw/throwInternalError'
import { GraphQLError } from 'graphql'

/** What a failed request tells its caller: an HTTP status and the two texts of the body (`{ message, description }`). */
export interface Failure {
  status: number
  message: string
  description: string
}

/** The one answer to anything this service did not expect. It is what `throwInternalError()` of koa-utils throws, spelled out. */
export const INTERNAL_FAILURE: Failure = {
  status: 500,
  message: 'Internal Server Error',
  description: 'Error reported to Dev Team.'
}

/** A whole number from 400 to 499. `Number.isInteger` is false for anything that is not a number, so no `typeof` check is needed. */
function isClientStatus(status: unknown): status is number {
  return Number.isInteger(status) && (status as number) >= 400 && (status as number) < 500
}

/**
 * What a caught value says to the caller, and nothing more.
 *
 * ⚠️ **Only two kinds of error may speak.** A `GraphQLError` (every `throw*` helper of koa-utils builds one, with its status in
 * `extensions.http` and its text in `extensions.description`) and a 4xx of a middleware (its status text, never its own
 * message). Anything else, a Redis error included, is `INTERNAL_FAILURE`: the message of an unexpected error is not for a client,
 * and it is not for a response of a service that guards a vault.
 */
export function failureOf(error: unknown): Failure {
  if (error instanceof GraphQLError) {
    const { http, description } = error.extensions as { http?: { status?: number }; description?: string }

    return { status: http?.status ?? 500, message: error.message, description: description ?? '' }
  }

  // A 4xx a Koa middleware raised on its own (the body parser: invalid JSON, a body past its limit).
  const status = (error as { status?: unknown } | null | undefined)?.status

  return isClientStatus(status) ? { status, message: STATUS_CODES[status] ?? 'Client Error', description: '' } : INTERNAL_FAILURE
}

/**
 * Wraps a resolver so that no error but a `GraphQLError` leaves it. Apollo would put the message of any other error in the
 * response, with status 200: the original goes to `onError` (the service's log) and the caller gets the generic 500.
 */
export function guarded<Args extends unknown[], Result>(
  onError: (error: unknown) => void,
  resolver: (...args: Args) => Promise<Result>
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await resolver(...args)
    } catch (error) {
      if (error instanceof GraphQLError) throw error

      onError(error)

      return throwInternalError()
    }
  }
}
