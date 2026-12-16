import { createSessionSigner, createSessionVerifier, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'

// A local copy of qpanel-common's own test helper (`test/support/sessionKeys.mts`): this service holds the public key only, and the
// tests seal what they seed with the private one the real writers (login, refresh) would hold.

/** What a service that creates or rotates a session is given as `SESSION_SIGNING_KEY`: base64 of 32 bytes. This service is never given it. */
export const TEST_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64')

/** What the tests write sessions with: it signs, and opens what it signed. */
export const TEST_SIGNER = createSessionSigner(TEST_SIGNING_KEY)

/** What this service is given as `SESSION_VERIFY_KEY`: the public key, plain text. */
export const TEST_VERIFY_KEY = sessionVerifyKeyOf(TEST_SIGNING_KEY)

/** What it holds: it only opens. */
export const TEST_VERIFIER = createSessionVerifier(TEST_VERIFY_KEY)

/** A second signer, for the tests that prove a hash signed with another key is refused. */
export const OTHER_SIGNER = createSessionSigner(Buffer.alloc(32, 9).toString('base64'))

/** Seeds a session hash as a service wrote it: with its signature. A hash seeded with `seedHash` has none, which is what a forgery looks like. */
export function seedSealed(
  fake: { seedHash(key: string, value: Record<string, string>, ttlSeconds?: number): void },
  key: string,
  fields: Record<string, string>,
  ttlSeconds?: number
): void {
  fake.seedHash(key, TEST_SIGNER.seal(key, fields), ttlSeconds)
}

/** A stored session hash as this service reads it: opened with the tests' key, `undefined` when there is none, and `{}` when it is not signed. */
export function unsealed(
  fake: { hash(key: string): Record<string, string> | undefined },
  key: string
): Record<string, string> | undefined {
  const stored = fake.hash(key)

  return stored === undefined ? undefined : TEST_SIGNER.open(key, stored)
}
