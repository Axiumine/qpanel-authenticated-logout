import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import type { GraphQLFieldConfig } from 'graphql'
import { describe, expect, it } from 'vitest'

import { createKeygrip } from '../../src/app.mts'
import type { LogoutContext } from '../../src/auth.mts'
import { createSchema } from '../../src/schema.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { TEST_VERIFIER } from '../support/sessionKeys.mts'

/** A resolver of the schema, called as Apollo calls it, with the state `authenticate` leaves and a jar that records what it is told to set. */
function resolverWith(name: 'logout' | 'logoutAll', access: LogoutContext['state']['access']) {
  const store = new FakeStore()
  const schema = createSchema({
    store,
    keys: createKeyspace('qpanel_dev:test:schema:', TEST_VERIFIER),
    keygrip: createKeygrip(['a-throwaway-signing-key']),
    refreshCookieMode: 'off',
    onError: () => undefined
  })
  const cleared: string[] = []
  const ctx = {
    state: { access },
    cookies: { set: (cookieName: string) => cleared.push(cookieName) }
  } as unknown as LogoutContext
  const field = schema.getMutationType()?.getFields()[name] as unknown as GraphQLFieldConfig<unknown, LogoutContext>

  return { run: () => Promise.resolve(field.resolve?.(null, {}, ctx, {} as never)), cleared, store }
}

describe('logout, called with a state that authenticate never leaves', () => {
  // `authenticate` answers 401 when there is neither a bearer token nor a signed cookie. If the resolver were reached with neither,
  // it would have nothing to end: it answers true, touches no key and still clears the cookie.
  it('ends nothing, answers true and clears the cookie when there is no access token and no refresh token', async () => {
    const { run, cleared, store } = resolverWith('logout', {
      prefixedAccessToken: undefined,
      prefixedRefreshToken: undefined,
      session: undefined
    })

    expect(await run()).toBe(true)
    expect(cleared).toEqual(['refresh_token'])
    expect(store.calls).toEqual([])
  })
})

describe('logoutAll, called with a state that authenticate never leaves', () => {
  // `authenticate` reads a session only for an access token, so a session with no token is not a state it leaves. If the resolver were
  // reached with one, it would have no key to delete: it answers the same 498 as for an access token no session holds, and ends nothing.
  it('answers 498, ends nothing and clears nothing when there is a session and no access token', async () => {
    const { run, cleared, store } = resolverWith('logoutAll', {
      prefixedAccessToken: undefined,
      prefixedRefreshToken: undefined,
      session: { adminId: '1' }
    })

    await expect(run()).rejects.toMatchObject({ message: 'Invalid Token', extensions: { http: { status: 498 } } })
    expect(cleared).toEqual([])
    expect(store.calls).toEqual([])
  })
})
