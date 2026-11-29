# qpanel-authenticated-logout

qPanel's logout service (Koa 3, Apollo Server 5, port 4144). Ends the admin's session in Redis and clears the refresh cookie. No
PostgreSQL, no audit event, nothing published: no consumer imports it.

**Read the parent first**: `../../CLAUDE.md` (workspace rules: stack, git flow, secrets, registry, CI). This file holds only the traps
of this repo. The reference project is the blueprint's logout service; when this file is silent, do what it does.

| Need | File |
|---|---|
| operations, the cookie it clears, env variables, how to run, the tests | [`README.md`](./README.md) |
| session helpers, key shapes, the Keygrip record | `../qpanel-common/README.md` ("Sessions", "Keygrip keys") |
| why tokens are opaque and logout is a delete | parent `docs/adr/` (ADR-006) |

Contents: `src/app.mts` (Koa stack, Apollo, health), `src/auth.mts` (the bearer token and its session), `src/schema.mts` (the
operations), `src/refreshCookie.mts` (read and clear the cookie), `src/errors.mts` (what an error may say), `src/config.mts` and
`src/env.mts` (environment), `src/service.mts` (boot), `src/shutdown.mts`, `src/index.mts` (process wiring, exempt from coverage and
mutation).

## Hard rules

⚠️ **Sessions go through qpanel-common and nothing else.** A Redis key is `keys.session(prefixedToken)`, the digest of the token, from
`createKeyspace`. A raw `access:<uuid>` key is a bug, and so is `koa-utils`' own session middleware: it reads raw keys and a field this
platform does not write. Semgrep rule `qpanel-no-raw-token-key` fails the build on a key built by hand.

⚠️ **One command, one key.** The Redis is a cluster: no `DEL a b`, no `MULTI`, no Lua, no `SCAN` (the ACL has none). Semgrep rule
`qpanel-single-key-redis-command`. The tests assert it on the command log.

⚠️ **The cookie is cleared whatever fails**: in a `finally`, and in `auth.mts` when the access session cannot be read before any operation runs. A Redis failure half-way must not leave a live `refresh_token` in a browser that asked to log
out. `signed: true` is explicit because `refresh_token.sig` is the other half of what the browser holds.

⚠️ **Nothing of an unexpected error reaches a response.** Only a `GraphQLError` (koa-utils `throw*`) and a 4xx of a middleware may speak
(`failureOf`), and `guarded` wraps every resolver. A Redis error is a generic 500; the original goes to `onError`, which prints one line:
name and message, never the cause or a stack. Never log or put in an error a token, a cookie, a key or a value of the environment.

⚠️ **`logout` without a usable cookie ends the whole login through `logoutAccessSession`**, not only the access key: the access hash
names its login family (`familyId`, qpanel-common 0.2.0), and the family set names every access and refresh session of it, rotations
included. Do not put the single `store.del(keys.session(prefixedAccessToken))` back, and do not scan Redis for the refresh session
(no `SCAN`, and the family walk is the answer). The 0.1.0 caveat stays: an access hash minted before 0.2.0 has no `familyId`, so it
ends only itself, and its refresh session lives until its cap; such a hash expires within 90 minutes, and `logoutAll` ends the rest.
With a cookie, `logoutSession` runs too: it ends the session the cookie names and that session's whole family, so an already rotated cookie ends its successor.

⚠️ **Sentry gets no error text, and a process error is one line.** Unexpected errors go only through `src/report.mts` (one log line and,
with a `DSN`, Sentry): no tag, no extra, nothing of the request. `withholdText` removes every text, the request and the user before
qpanel-common's scrubber (`TODO(common)`), and transactions are dropped. `reporter.watch(process)` owns uncaught errors: one line with name
and code, events flushed, exit 1. The SDK's rejection mode stays `'none'`, and Apollo keeps `stopOnTerminationSignals: false`.

⚠️ **The Keygrip keys are read once, at boot** (`readKeygrip`), and a service that cannot read the record does not start. The algorithm is
qpanel-common's `KEYGRIP_ALGORITHM` (`session/keygrip`), the one every service signs with; `createKeygrip` is the one place here that uses it.

⚠️ **`graphql` must be one copy under vitest.** `vitest.config.mts` aliases it to its CommonJS entry, because vite would otherwise hand the
tests the `.mjs` build while Apollo and koa-utils get the CJS one: `instanceof GraphQLError` is false and Apollo refuses the schema
("from another module or realm"). Do not remove the alias, and do not inline koa-utils instead: it imports the optional peer `dotenv`
through a dynamic import vite cannot resolve. Plain Node has one copy; this exists under vitest only.

⚠️ **`package.json` carries one `resolutions` entry, and trivy is why.** `@apollo/server` 5.5.2 allows `@graphql-tools/utils` only as
`^10.9.1 || ^11.0.0 || >=12.0.0 <12.0.2`, and every version in that range has a HIGH advisory (CVE-2026-114604 and CVE-2026-104852; the
fix is 12.0.2 and later), which the pre-push trivy gate refuses. The entry moves that one descriptor to `^12.1.0`, the version Apollo's own
`@graphql-tools/merge` and `schema` already run on here. This service passes Apollo a ready schema and uses no `@defer` or `@stream`, so
the vulnerable code is not reached either way. Drop the entry the day Apollo widens its range.

⚠️ **Integration tests run as `qpanel_dev` under `qpanel_dev:test:<run id>:`** and nothing else (`test/support/redis.mts` refuses any other
user). Every file mints its own run id and deletes only the keys it touched: Stryker runs the files once per mutant, in parallel, and a
killed worker leaves garbage under a prefix nobody reads again, so every key must have a TTL (the helpers write them; the tests give the
Keygrip record one). Never write the `admin` row. Without the Redis variables the integration tests, and so `yarn test:cov`, fail.

⚠️ **Never run `yarn test:mutation` / `stryker` by hand.** `pre-push` and CI are its callers. Reproduce a survivor by applying the mutant to
the source and running `yarn test`. Never lower a threshold, never `ignoreStatic`, never exclude a file in `stryker.config.mjs`. An
equivalent mutant gets a `// Stryker disable next-line <Mutator>: <why>`, or better, code restructured so it does not exist.

⚠️ **Node runs the `.mts` files directly** (type stripping): imports carry the `.mts` extension, `tsconfig.json` has `erasableSyntaxOnly`
(no `enum`, no namespace, no parameter properties), and `yarn typecheck` is the only thing that reads the types.

⚠️ **`.yarnrc.yml` has exactly three settings** (`nodeLinker`, `enableScripts: false`, `enableTelemetry: false`). No registry, no
credential. Installs go through the owner's own `~/.yarnrc.yml`.

⚠️ **The Qodana gate needs `QODANA_TOKEN` in this repo's env file** (see `env.example`), and `AGPL-3.0-or-later` is in its `allowed`
licences (qodana.yaml) because the workspace's packages carry it. `SKIP_QODANA=1` skips that gate only, and says so.

⚠️ **A linked worktree needs no env file of its own** (parent ADR-029): when it has no `.env`, the hooks, `qodana.sh` and the tests
read the one of this repo's main working tree (`.githooks/env-file.sh`, `test/support/borrowedEnv.mts`). Nothing is copied, and a
file in the worktree wins. Running the service by hand is not covered: it reads only the files at and above the checkout.

## Version control

Parent rules apply: never commit on `main`, branch `git switch -c <type>/<slug>`, commit with `<type>(<scope>): <subject>` (AI commits
start with 🤖, no `Co-Authored-By` trailer, body wrapped at 150), merge `--ff-only`, push `main` over HTTPS with `gh` as the credential
helper, delete the branch. Two spaces, no semicolons, single quotes, `printWidth` 129, `trailingComma` none. Everything is English.
Node `^26.13.1`, Yarn 4.18.1.
