import './test/support/gateEnv.mts'

import { availableParallelism } from 'node:os'
import process from 'node:process'

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.mutation.config.mts'
  },
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'html'],
  /**
   * One worker per core, minus four on a workstation so the desktop stays usable.
   *
   * ⚠️ "It still scored 100" is **not** a measure of a good concurrency, and must not justify the next change. A starved
   * worker misses a deadline, its test fails, and Stryker records the mutant as *killed*: overload inflates the score, so 100
   * at any concurrency is consistent with a gate that has quietly stopped checking. At the break threshold there is no
   * headroom for the number to show it. What to compare when touching this is the set of non-killed mutants, where load
   * surfaces first.
   *
   * On CI, one worker per core and no spare: the runner is dedicated to the job.
   */
  concurrency: process.env.CI ? availableParallelism() : Math.max(1, availableParallelism() - 4),
  timeoutMS: 60000,
  // Mutation score is a push gate: `break` fails the run (exit 1) below this score, which is what .githooks/pre-push keys off.
  // Never lower it to make a run pass: add the missing assertion.
  thresholds: { high: 100, low: 100, break: 100 },
  /**
   * Scan and coverage output, copied into the sandbox for no reason. Stryker's always-ignored list covers only
   * `node_modules`, `.git`, `/reports`, `*.tsbuildinfo`, `/stryker.log` and `.stryker-tmp`, and `ignorePatterns` itself defaults
   * to empty. `.qodana/` runs to tens of megabytes, and the repo's env file holds the credentials of the test datastores:
   * keeping it out of the sandbox keeps it out of one more place. The tests find the env files again by walking up from the
   * sandbox to this repo (test/support/env.mts).
   */
  ignorePatterns: ['.qodana', 'coverage', '.env', '.env.*'],
  mutate: [
    'src/**/*.mts',
    /*
     * src/index.mts is the process wiring: it loads the env files, imports koa-utils' Redis client, calls startService and
     * installs the signal handlers. Everything it decides lives in the modules it calls, which ARE mutated. Killing a mutant
     * in the wiring would take a test that spawns the process only to assert on its exit code. vitest.config.mts leaves it
     * out of coverage for the same reason.
     */
    '!src/index.mts'
  ]
}
