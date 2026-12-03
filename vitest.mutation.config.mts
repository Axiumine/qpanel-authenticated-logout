import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// The config Stryker runs the suite under: the normal one minus the coverage block. Stryker drives its own per-test coverage
// instrumentation and would fight a v8 provider configured underneath it, and the `thresholds: { 100: true }` gate would fail the
// dry run the moment a mutant made a line unreachable, turning "this mutant survived" into "the whole run is red", which is not
// the question being asked.
//
// ⚠️ Everything else is identical to vitest.config.mts, the integration tests included: a mutant that only the cluster can kill
// must be killed there.
export default defineConfig({
  // ⚠️ `graphql` is pinned to its CommonJS entry, so that the whole process holds ONE copy of it. The package has a CommonJS `main`
  // (index.js) and an ES module `module` (index.mjs): vite resolves the test's own `import 'graphql'` to the `.mjs`, while Apollo and
  // koa-utils, which Node loads, get the CJS one. Two copies of GraphQLError follow: `error instanceof GraphQLError` is false for an
  // error koa-utils threw, and graphql refuses a schema built from one copy and validated by the other ("Cannot use GraphQLSchema
  // from another module or realm"). Plain Node resolves `main` and has one copy, so this exists under vitest only.
  resolve: { alias: [{ find: /^graphql$/, replacement: createRequire(import.meta.url).resolve('graphql') }] },
  test: {
    // `.mts` only: the property-based tests (test/property/*.ts) stay out, so that no random input decides whether a mutant dies.
    include: ['test/**/*.test.mts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: ['./vitest.testNames.mts']
  }
})
