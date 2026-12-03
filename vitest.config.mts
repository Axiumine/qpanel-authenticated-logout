import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// Two folders of tests, both in this one config so that coverage and mutation see all of them:
//
// test/unit/ starts the real Koa + Apollo app on an ephemeral port over an in-memory Redis stand-in
// (test/support/fakeStore.mts): everything that needs no datastore, down to every branch.
// test/integration/ runs the same app against the REAL Redis cluster as the ACL user qpanel_dev, under
// qpanel_dev:test:<run id>: (test/support/redis.mts), with sessions made by qpanel-common's own helpers. That is what
// proves the key shapes, the single-key commands (no CROSSSLOT) and the koa-utils client; a stand-in only proves the
// calls were made. In CI the cluster is a throwaway container (.github/workflows/gates.yml).
//
// Every integration file mints its own run id and deletes only what it wrote, so the files can run side by side, and so can
// Stryker's workers: a killed worker leaves garbage under a prefix nobody reads again (every key has a TTL).
//
// testTimeout / hookTimeout: 30000. The hooks open a cluster connection, which is network I/O against a real server.
//
// ⚠️ Coverage is gated at 100% on all four metrics. Never lower it: a commit that needs a lower threshold needs a test instead.
export default defineConfig({
  // ⚠️ `graphql` is pinned to its CommonJS entry, so that the whole process holds ONE copy of it. The package has a CommonJS `main`
  // (index.js) and an ES module `module` (index.mjs): vite resolves the test's own `import 'graphql'` to the `.mjs`, while Apollo and
  // koa-utils, which Node loads, get the CJS one. Two copies of GraphQLError follow: `error instanceof GraphQLError` is false for an
  // error koa-utils threw, and graphql refuses a schema built from one copy and validated by the other ("Cannot use GraphQLSchema
  // from another module or realm"). Plain Node resolves `main` and has one copy, so this exists under vitest only.
  resolve: { alias: [{ find: /^graphql$/, replacement: createRequire(import.meta.url).resolve('graphql') }] },
  test: {
    // The `.ts` files are the property-based tests (fast-check). The extension is the one OpenSSF Scorecard's Fuzzing check
    // reads.
    include: ['test/**/*.test.mts', 'test/property/**/*.property.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // `vitest.testNames.mts` caps how long a test's name may be: the mutation gate selects tests by name, and past a size it
    // cannot. See the file.
    setupFiles: ['./vitest.testNames.mts'],
    coverage: {
      provider: 'v8',
      /*
       * ⚠️ `include` is what makes the gate below mean anything. With no `include`, the v8 provider reports only the files a
       * test imported: a source file no suite loads is ABSENT from the report instead of listed at 0%, and `thresholds` reads
       * 100% over a set that quietly excludes it. A non-null `include` force-lists every file at 0% until it has a test.
       * scripts/coverage-audit.mjs, which runs after vitest in `yarn test:cov`, proves the list is complete.
       */
      include: ['src/**/*.mts'],
      /*
       * src/index.mts is the process wiring: it loads the env files, imports koa-utils' Redis client, calls startService and
       * installs the signal handlers. Everything it decides lives in the modules it calls, which ARE covered. Named file by
       * file, never as a glob, so the next file added under src/ cannot be exempted by accident. coverage-exempt.txt names it
       * too, and the audit fails when the two lists disagree.
       */
      exclude: ['src/index.mts'],
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      thresholds: { 100: true }
    }
  }
})
