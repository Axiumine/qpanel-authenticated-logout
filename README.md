# qpanel-authenticated-logout

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Axiumine/qpanel-authenticated-logout/badge)](https://scorecard.dev/viewer/?uri=github.com/Axiumine/qpanel-authenticated-logout)
[![OpenSSF Best Practices of qPanel](https://www.bestpractices.dev/projects/17444/badge)](https://www.bestpractices.dev/projects/17444)

qPanel's logout service: Koa 3, Apollo Server 6, GraphQL over `POST`, port **4144**. It ends the admin's session and clears the
refresh cookie. Redis only: a logout is a delete (ADR-006), so there is no PostgreSQL connection and no audit event.

Read the workspace `CLAUDE.md` first (stack, git flow, secrets, CI) and `docs/traps.md` for this repo's traps.

## What it does

Every request to `/logout` carries `Authorization: Bearer access:<uuid>`. The service reads the session behind it through
qpanel-common's session helpers (`readAccessSession`; a Redis key is always the digest of the token, built by `createKeyspace`,
never by hand) and runs one of three operations:

| Operation | Does | Answers |
|---|---|---|
| `mutation { logout }` | ends the current session, both halves, and clears the refresh cookie | `true` |
| `mutation { logoutAll }` | ends every session of the admin, both halves, and clears the refresh cookie | `true` |
| `query { ping }` | nothing; a schema needs a query root | `true` |

### `logout`

Idempotent. With a usable cookie, the refresh half is found through the signed `refresh_token` cookie (`verifySignedRefreshToken`
of koa-utils, against the Keygrip keys); `logoutSession` of qpanel-common then deletes the access half the refresh session names,
the presented access token, the refresh session and its index field, and every other key of that login's family, in the order the
library prescribes. A cookie that was already rotated (another tab, or whoever copied it) still ends the successor: the family is
read from the token's tombstone.

- **An access session that already expired** still answers `true`, still ends the refresh session the cookie names and still
  clears the cookie.
- **A missing, unsigned or wrongly signed cookie** is not an error, and no longer leaves the refresh session alive. The access hash
  records its login family (`familyId`, written by qpanel-common 0.2.0's `createSession` and by every rotation), so
  `logoutAccessSession` ends the whole login from the access token alone: one `hGetAll` of the access hash, one `sMembers` of the
  family set, one single-key `del` per member (every access and refresh session of the login, every rotation included), the family
  key, and the access key last. The account index is left to its own TTLs. The cookie is cleared and the answer is `true`. Nothing
  scans Redis (the ACL has no `SCAN`), and a cookie that fails verification is ignored, so a forged one cannot name another login's
  refresh token: only the family of the presented access token ends.
- **An access hash minted by qpanel-common 0.1.0 has no `familyId`.** Without a cookie, `logout` ends only that hash, and the refresh
  session it belongs to lives until its cap (1 or 30 days), unreachable since no cookie holds its token. Such a hash expires within
  90 minutes of its login, so the gap closes by itself; `logoutAll` ends the refresh session of such a login at once.
- **The cookie is cleared even when Redis fails half-way** (a `finally`), and when it fails on the first read, the access
  session's, before any operation runs (for `logout` and `logoutAll` alike); the caller gets the generic 500.

### `logoutAll`

Ends the presented access token first and on its own, then every refresh session in the admin's index with both halves
(`revokeAllSessions`), then clears the cookie. A well formed token with no session behind it names no admin and answers **498**
(`Invalid Token`): the client refreshes and tries again.

### The cookie it clears

`refresh_token` and its signature `refresh_token.sig`, both expired (`Thu, 01 Jan 1970`), with the attributes the refresh service
sets them with (`refreshTokenOptions` of koa-utils): `path=/`, `httponly`, `samesite=strict`. `Secure` is added at the edge by
nginx. A cookie is only removed by a `Set-Cookie` with the same name, path and domain, which is why the options are the same
object. The Keygrip keys come from the wrapped record in Redis (`<REDIS_KEY>keygrip`), unwrapped with `KEYGRIP_KEK`. A service
that cannot read the record at boot does not start.

A rotation needs no restart: the record is read again every 10 seconds (`KEYGRIP_POLL_MS`), a new key verifies as soon as it is
read and signs 60 seconds after it was created (`KEYGRIP_SIGN_DELAY_MS`), and a retired key stops verifying. A read that fails is
logged and keeps the last keys. `yarn keygrip status` in `qpanel-db-setup` lists the version each service holds. A new
`KEYGRIP_KEK` comes from the environment, so it still needs a restart.

## Endpoints

| Method and path | Auth | Answers |
|---|---|---|
| `POST /logout` | access token | GraphQL. `application/json` bodies only, up to 16 kb |
| `GET /health` | none | `{ "status": "OK", "timestamp": "<ISO>" }`; touches no datastore |

Any other method on `/logout` is `405` with `Allow: POST`; `csrfPrevention` refuses a request a browser could send with no
preflight (`text/plain`, a form). Introspection is on only when `NODE_ENV` is `development` or `test`. An operation has **one root
field** (an alias would run a logout again) and at most 100 selections. Errors are `{ "message", "description" }` or a GraphQL
error with the same texts, and **nothing of an unexpected error reaches the response**: a Redis error is a generic `500`, the
original goes to stderr as one line (name and message, no stack, no cause), and to Sentry when it is configured. `401` is the same for a missing, malformed or
non-uuid token.

## Environment

Loaded by `src/index.mts` from the process first, then from the workspace's shared env file (found by walking up) and this repo's
own env file, in that order; a value that is already set always wins. `env.example` is the template.

| Variable | Meaning |
|---|---|
| `PORT` | `4144` |
| `HOST` | optional, the address to listen on: `127.0.0.1` by default, because nginx on the same host reaches it |
| `NODE_ENV` | introspection is on only for `development` and `test`; any other value, or none, turns it off |
| `REFRESH_COOKIE_HOST_PREFIX` | optional, as in the services that set the cookie: unset, empty or `false` is `refresh_token`, `true` is `__Host-refresh_token`, `migrate` both. A logout clears the names the mode may have left in a browser |
| `REDIS_IS_CLUSTER` | must be `1` |
| `REDIS_DB1_HOST` `REDIS_DB1_PORT`, `REDIS_DB2_*`, `REDIS_DB3_*` | the three cluster root nodes |
| `REDIS_USERNAME` `REDIS_PASSWORD` | the ACL user of the environment, e.g. `qpanel_dev` |
| `REDIS_KEY` | its prefix with the colon, e.g. `qpanel_dev:` |
| `KEYGRIP_KEK` | base64 of 32 bytes: unwraps the Keygrip keys |
| `SESSION_VERIFY_KEY` | the public key (base64 of 32 bytes) the sessions are checked with: this service only reads and ends sessions, it cannot write one (ADR-053). Not a secret |
| `DSN` | optional: the Sentry DSN. Empty or absent, Sentry is not initialised and nothing is sent |

A missing variable stops the process at boot and names the variable, never a value.

### Infisical

With the `INFISICAL_*` settings of the workspace's `env.shared.example`, `src/index.mts` then fills every variable above
that is still unset, `NODE_ENV` excepted, from the folders `/shared` and `/qpanel-authenticated-logout` of the Infisical
project (`INFISICAL_SECRET_PATHS` names others). What is already set wins, nothing else those folders hold reaches the
process, and a load that fails stops the boot (`src/infisical.mts`, parent ADR-040).

The hooks and the tests never ask Infisical: they read the shell and the env files alone (the test settings,
`REDIS_*`). CI has no `INFISICAL_*` setting and never asks.

## Error reporting

Every unexpected error (a masked `500`, a shutdown that failed, an uncaught exception or rejection, a boot that failed) goes through
`src/report.mts`: one line on stderr and, with a `DSN`, the error to Sentry. A refusal (a `4xx`) is never sent. The options and the
scrubber are qpanel-common's (`observability/sentry`), whose `withholdText` takes the text out of every error event first: **no
exception message, message, extra, breadcrumb, request, user or transaction leaves the service**, only the class of the error, the
stack frames and the runtime. No session is sent, neither for a request nor for the process. The service adds no tag, extra or
request data. koa-utils' Redis client reports its own connection
errors through the same SDK, so they lose their text too. `NODE_ENV` is the Sentry environment. A process about to exit waits at
most 2 s for the events still held.

An error nothing caught (a rejection or an exception) ends the process with exit 1, with a `DSN` or without: one line holding its
name and its code, never its message or stack, then the flush. `reporter.watch(process)` does it, and the SDK's own handlers print
nothing.

## Run

```
yarn install
yarn start           # node src/index.mts (Node type stripping, no build)
yarn dev             # the same, with --watch
yarn lint:check && yarn typecheck && yarn test:cov
```

`SIGTERM` and `SIGINT` stop Apollo and the HTTP server, then close the Redis client, with a 10 s deadline. The service binds every
interface, like the other services: nginx is the edge.

## Tests

`yarn test` runs both folders; `yarn test:cov` adds the 100% gate on four metrics.

- `test/unit/` starts the real Koa and Apollo app on an ephemeral port over an in-memory stand-in for Redis
  (`test/support/fakeStore.mts`, which logs every command: the order of a revocation is its security content).
- `test/integration/` runs the same app against the real cluster as `qpanel_dev`, under `qpanel_dev:test:<run id>:`, with sessions
  made by qpanel-common's `createSession`, and once through the Redis client of koa-utils, the one `src/index.mts` uses. It needs
  the `REDIS_*` variables, loaded from the env files like the service does. In CI the cluster is a throwaway container.

The hooks run no test and no scan: `pre-commit` is the secret guard and lint of the staged files, `pre-push` lint and types.
CI (`gates.yml`) runs semgrep and trivy on every pull request, on `main` and on a tag, `yarn test:cov` on a pull request alone (parent
ADR-096) and `yarn test:mutation` on a `v*` tag only; run `yarn test:cov` yourself before a push. Never run `yarn test:mutation` by hand. Qodana runs once per release in CI (parent
ADR-057); there is no local Qodana gate.
A Dependabot pull request runs its jobs on the CI runners outside the LAN (label `dependabot-ci`).

A change that only adds or edits Markdown runs no gate and no CodeQL analysis in CI, and lint alone in `pre-push` (workspace
ADR-085, `.githooks/docs-only.sh`). A `*.md` under `src/`, `test/`, `migrations/`, `sql/` or `redis/`, a new root `README*` or
`LICENSE*`, and anything in doubt runs every gate.

## Security

Report a vulnerability in private: see [`SECURITY.md`](./SECURITY.md).

## License

AGPL-3.0-or-later (parent ADR-047): the full text is in [`LICENSE`](./LICENSE).
