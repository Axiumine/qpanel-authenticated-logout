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
  // ⚠️ `graphql` must be one copy under vitest. graphql 17 ships a production build and a development one (`__dev__/`): vite
  // takes the development one for the code it transforms, while Apollo and koa-utils, which Node loads, get the production one.
  // Two copies of `GraphQLError` follow, and graphql refuses a schema built by one and served by the other. Aliasing the bare
  // name to the file Node resolves gives every importer the same copy. Plain Node has one copy: this is for vitest only.
  resolve: { alias: [{ find: /^graphql$/, replacement: createRequire(import.meta.url).resolve('graphql') }] },
  test: {
    // `.mts` only: the property-based tests (test/property/*.ts) stay out, so that no random input decides whether a mutant dies.
    include: ['test/**/*.test.mts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: ['./vitest.testNames.mts']
  }
})
