import { randomBytes } from 'node:crypto'

import { createCluster } from 'redis'

import { requireEnv } from './env.mts'

/**
 * The only Redis user the integration tests may connect as, and the only part of its keyspace they may touch. The ACL of
 * `qpanel_dev` already refuses every other key; these two constants are the second lock, so a wrong variable cannot point a test
 * run at another user or another prefix (CLAUDE.md of the workspace: integration tests add `test:`). The same approach as
 * `qpanel-common`'s `test/support/redis.mts`.
 */
const TEST_USER = 'qpanel_dev'
const TEST_PREFIX_ROOT = `${TEST_USER}:test:`

export type TestCluster = ReturnType<typeof createTestCluster>

function createTestCluster() {
  const username = requireEnv('REDIS_USERNAME')
  if (username !== TEST_USER) {
    throw new Error(`REDIS_USERNAME is not ${TEST_USER}: the integration tests connect as that user and as no other.`)
  }

  const url = (n: number) => `redis://${requireEnv(`REDIS_DB${String(n)}_HOST`)}:${requireEnv(`REDIS_DB${String(n)}_PORT`)}`

  return createCluster({
    rootNodes: [{ url: url(1) }, { url: url(2) }, { url: url(3) }],
    defaults: { username, password: requireEnv('REDIS_PASSWORD') }
  })
}

export interface RedisTestRun {
  /**
   * The cluster client, wrapped so that every key a command is issued against is remembered. The ACL of `qpanel_dev` has no
   * `SCAN` (and no `KEYS`), so a sweep by prefix is not available: the run deletes exactly the keys it saw.
   */
  cluster: TestCluster
  /** `qpanel_dev:test:<run id>:`, unique to this call. No other run, mutant or file ever reads or writes under it. */
  prefix: string
  /** A fresh sub-prefix of `prefix` per test, so one test never sees another's keys. */
  fresh(): string
  /** Every key under `prefix` this run has issued a command against, in no particular order. */
  touched(): string[]
  /** Deletes every key this run touched and closes the connection. */
  close(): Promise<void>
}

/**
 * Opens the cluster as `qpanel_dev` and gives this test file a prefix of its own.
 *
 * ⚠️ **Every call mints a new run id, and nothing under it is ever shared.** Stryker runs these files once per mutant, in as many
 * workers as it has, and a killed or timed-out worker never reaches `close()`. A fixed prefix would hand its leftovers to the next
 * mutant's run, where a stale session can make a test fail for a reason that is not the mutant: a dirty store inflates the
 * mutation score once and hides a hole in the gate. With a unique prefix a leftover can only ever be garbage nobody reads, and
 * every key the helpers write has a TTL (the Keygrip record the test seeds gets one too), so it goes away by itself.
 */
export async function openRedisTestRun(): Promise<RedisTestRun> {
  const cluster = createTestCluster()
  await cluster.connect()

  const prefix = `${TEST_PREFIX_ROOT}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}:`
  const touched = new Set<string>()
  let counter = 0

  const tracked = new Proxy(cluster, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property)

      if (typeof member !== 'function') return member

      return (...args: unknown[]) => {
        const [first] = args
        if (typeof first === 'string' && first.startsWith(prefix)) touched.add(first)

        return (member as (...a: unknown[]) => unknown).apply(target, args)
      }
    }
  })

  return {
    cluster: tracked,
    prefix,
    fresh: () => `${prefix}t${String((counter += 1))}:`,
    touched: () => [...touched],
    close: async () => {
      await Promise.all([...touched].map((key) => cluster.del(key)))
      await cluster.close()
    }
  }
}
