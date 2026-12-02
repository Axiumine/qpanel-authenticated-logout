# qpanel-authenticated-logout

qPanel's logout service (Koa 3, Apollo Server 5, GraphQL over POST, port 4144): ends the admin's session in Redis and clears the refresh
cookie. No PostgreSQL, no audit event, nothing published: no consumer imports it.

Workspace rules (git flow, secrets, gates, CI) are in the parent `../../CLAUDE.md`; not repeated here. This repo's traps: `docs/traps.md`.

## Always

- ⚠️ Sessions go through qpanel-common only: a key is `keys.session(prefixedToken)` from `createKeyspace`; never a raw `access:<uuid>` key or koa-utils' session middleware (docs/traps.md#sessions-and-redis)
- ⚠️ One command, one key (Redis cluster): no `DEL a b`, `MULTI`, Lua or `SCAN` (docs/traps.md#sessions-and-redis)
- ⚠️ The refresh cookie is cleared whatever fails, `signed: true` (docs/traps.md#cookie-and-keygrip)
- ⚠️ `logout` without a cookie ends the whole login with `logoutAccessSession`, never a single `store.del` (docs/traps.md#sessions-and-redis)
- ⚠️ No token, cookie, key or env value in a response, log, error or Sentry; errors are reported only by `src/report.mts` (docs/traps.md#errors-logging-and-sentry)
- ⚠️ Integration tests run only as `qpanel_dev` under `qpanel_dev:test:<run id>:`, every key has a TTL, never write `admin` (docs/traps.md#running-the-tests)
- Node runs `.mts` directly: imports end in `.mts`, no `enum`, namespace or parameter properties (docs/traps.md#typescript-and-node)

## Read before you

| You are about to | Read |
|---|---|
| run it, change an operation or env variable | `README.md` |
| use a session helper, a key shape, the Keygrip record | `../qpanel-common/README.md` ("Sessions", "Keygrip keys") |
| find a file, or the blueprint reference | docs/traps.md#layout-and-reference |
| touch the cookie or the Keygrip keys | docs/traps.md#cookie-and-keygrip |
| report, log or throw an error | docs/traps.md#errors-logging-and-sentry |
| write or run tests, mutants | docs/traps.md#running-the-tests, #mutation-gate |
| touch `vitest.config.mts`, imports of `graphql`, dependencies | docs/traps.md#vitest-and-the-graphql-copy, #dependencies |
| change a hook, CI, Qodana, env, a release | `../../docs/ci-and-hooks.md`, `environments.md`, `packages-and-releases.md`, docs/traps.md#gates |
| touch secrets or auth rules, architecture, security | `../../docs/secrets-and-auth-rules.md`, `architecture.md`, `security.md`, `../../docs/adr/` (ADR-006) |
