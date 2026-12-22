import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'

/** One logged command: its name, then its arguments exactly as the caller passed them. */
export type Call = [command: string, ...args: unknown[]]

/**
 * An in-memory stand-in for the commands of `SessionStore`, for the tests that need no datastore. It keeps what a hermetic test
 * needs and a real Redis cannot give: an exact log of every command (the order of a revocation is its security content) and a
 * command that fails on demand. It enforces what Redis enforces and a stub would not: a hash value must be a string, a missing key
 * answers the way Redis does (`null`, `{}`), and a hash reply has no prototype.
 *
 * It knows nothing of TTLs and nothing of slots: the real cluster, with the real keys and the real TTLs, is what
 * `test/integration/` proves.
 */
export class FakeStore implements SessionStore {
  calls: Call[] = []

  private hashes = new Map<string, Map<string, string>>()
  private sets = new Map<string, Set<string>>()
  private failures: { command: string; remaining: number }[] = []

  /** Makes the `nth` call of `command` (counted from now) reject with `Error('injected failure')` instead of running. */
  failOn(command: string, nth = 1): this {
    this.failures.push({ command, remaining: nth })

    return this
  }

  /** The commands issued so far, without their arguments. */
  get commands(): string[] {
    return this.calls.map(([command]) => command)
  }

  /** The live fields of a hash, or `undefined` when the key does not exist. Never logged. */
  hash(key: string): Record<string, string> | undefined {
    const hash = this.hashes.get(key)

    return hash === undefined ? undefined : Object.fromEntries(hash)
  }

  /** Every key that holds something, sorted. Never logged. */
  keys(): string[] {
    return [...this.hashes.keys(), ...this.sets.keys()].sort()
  }

  /**
   * Writes a hash directly, replacing what the key held, and logs nothing: a session as a service wrote it (`seedSealed`), or as someone
   * with the Redis password could (no signature, another key's signature). It takes no TTL: the store knows nothing of them.
   */
  seedHash(key: string, value: Record<string, string>): void {
    this.hashes.set(key, new Map(Object.entries(value)))
  }

  hSet(key: string, value: Record<string, string>): Promise<number> {
    return this.run('hSet', [key, value], () => {
      for (const text of Object.values(value)) {
        if (typeof text !== 'string') throw new Error('a hash value must be a string')
      }

      const hash = this.hashes.get(key) ?? new Map<string, string>()
      let added = 0

      for (const [field, text] of Object.entries(value)) {
        if (!hash.has(field)) added += 1
        hash.set(field, text)
      }

      this.hashes.set(key, hash)

      return added
    })
  }

  hGetAll(key: string): Promise<Record<string, string>> {
    return this.run('hGetAll', [key], () => Object.assign(Object.create(null) as Record<string, string>, this.hash(key)))
  }

  hGet(key: string, field: string): Promise<string | null> {
    return this.run('hGet', [key, field], () => this.hashes.get(key)?.get(field) ?? null)
  }

  hKeys(key: string): Promise<string[]> {
    return this.run('hKeys', [key], () => [...(this.hashes.get(key)?.keys() ?? [])])
  }

  hDel(key: string, field: string): Promise<number> {
    return this.run('hDel', [key, field], () => {
      const hash = this.hashes.get(key)

      if (!hash?.delete(field)) return 0
      if (hash.size === 0) this.hashes.delete(key)

      return 1
    })
  }

  hExpire(key: string, field: string, seconds: number): Promise<number[]> {
    return this.run('hExpire', [key, field, seconds], () => [1])
  }

  sAdd(key: string, members: string[]): Promise<number> {
    return this.run('sAdd', [key, members], () => {
      const set = this.sets.get(key) ?? new Set<string>()
      const before = set.size

      for (const member of members) set.add(member)
      this.sets.set(key, set)

      return set.size - before
    })
  }

  sMembers(key: string): Promise<string[]> {
    return this.run('sMembers', [key], () => [...(this.sets.get(key) ?? [])])
  }

  /** `SET NX`, the claim a change of the Keygrip record takes on its version: the one form of `SET` anything here issues. */
  set(key: string, value: string): Promise<string | null> {
    return this.run('set', [key, value], () => {
      if (this.hashes.has(key) || this.sets.has(key)) return null

      this.sets.set(key, new Set([value]))

      return 'OK'
    })
  }

  del(key: string): Promise<number> {
    return this.run('del', [key], () => {
      const existed = this.hashes.delete(key) || this.sets.delete(key)

      return existed ? 1 : 0
    })
  }

  expire(key: string, seconds: number): Promise<number> {
    return this.run('expire', [key, seconds], () => (this.hashes.has(key) || this.sets.has(key) ? 1 : 0))
  }

  ttl(key: string): Promise<number> {
    return this.run('ttl', [key], () => (this.hashes.has(key) || this.sets.has(key) ? -1 : -2))
  }

  incr(key: string): Promise<number> {
    return this.run('incr', [key], () => {
      const next = Number(this.hashes.get(key)?.get('n') ?? '0') + 1

      this.hashes.set(key, new Map([['n', String(next)]]))

      return next
    })
  }

  private run<T>(command: string, args: unknown[], action: () => T): Promise<T> {
    this.calls.push([command, ...args])

    const failure = this.failures.find((candidate) => candidate.command === command && candidate.remaining > 0)

    if (failure !== undefined) {
      failure.remaining -= 1
      if (failure.remaining === 0) return Promise.reject(new Error('injected failure'))
    }

    return Promise.resolve(action())
  }
}
