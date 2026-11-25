# Isolated exam-recovery listener — Stage 1

`examRecoveryHarness.cjs` is an opt-in standalone runner. Importing it does not
connect or listen. It mounts the actual `/exams` router with the actual model
associations and JWT middleware; it does not import `app.js` or `server.js`.
No background jobs, email clients, migrations, synchronization, or seeds run.

Do not start it until a later stage provisions a disposable MySQL instance,
restricted account, schema, and synthetic fixtures. Stage 1 does not provision
anything. Do not reuse the developer database or credentials.

Required process-only configuration (no `.env` loading or URL fallback):

| Variable | Required value |
| --- | --- |
| `EXAM_RECOVERY_TEST_MODE` | `ISOLATED` |
| `EXAM_RECOVERY_TEST_DB_HOST` | `127.0.0.1` |
| `EXAM_RECOVERY_TEST_DB_PORT` | Explicit port 1024–65535, excluding 3000, 3306, 33060 |
| `EXAM_RECOVERY_TEST_DB_NAME` | `healthmap_exam_test_` followed by 8–32 lowercase letters/digits |
| `EXAM_RECOVERY_TEST_DB_USER` | `healthmap_exam_tester` |
| `EXAM_RECOVERY_TEST_DB_PASSWORD` | Explicit nonempty disposable-account password |
| `EXAM_RECOVERY_TEST_DB_DATADIR` | Absolute `<OS temp>/exam-recovery-mysql-<unique id>/data` |
| `EXAM_RECOVERY_TEST_HTTP_PORT` | Optional; defaults to 3101; must differ from DB port and protected ports |

Inherited `CLEARDB_DATABASE_URL`, `DATABASE_URL`, `DB_HOST/NAME/USER/PASS`, and
`AWS_DB_HOST/NAME/USER/PASS` cause refusal. The ordinary connection module never
executes; `.env` is not loaded. Use a fresh child process with a clean environment,
no AWS credentials, and no unnecessary outbound network access. No production
environment variables or credentials are needed.

Configuration is validated before construction/connection. Actual MySQL identity
can only be verified after connecting: a SELECT checks DATABASE(), CURRENT_USER(),
@@port, and @@datadir before importing models/routes or binding the listener.
The account must resolve exactly to `healthmap_exam_tester@127.0.0.1`, with grants
restricted to this disposable database. The declared data directory must exist
and resolve to itself, preventing junction/symlink redirection.

Later-stage launch: `node tests/integration/examRecoveryHarness.cjs` with all the
above process variables supplied explicitly. It listens only on `127.0.0.1` and
refuses an occupied port; it never kills another process or selects a fallback.
Use a local device/emulator tunnel if needed instead of exposing it on the LAN.

`GET /health` returns only:

```json
{"status":"ready","environment":"isolated-exam-test"}
```

This means identity verified and listener initialized, not schema/fixture readiness.
No tokens, credentials, database names, or server paths are exposed by health.

Each launch generates a new in-memory JWT secret before auth middleware imports.
The programmatic `startHarness()` handle has `signTestToken(numericSyntheticId)`
(30-minute expiry), for later fixture orchestration. There is no HTTP token issuer
and the CLI does not print tokens or secrets. Restarting invalidates old tokens.
Only `/exams` is mounted: no login, email, uploads, or submission routes.

SIGINT/SIGTERM close the listener and then the pool. Programmatic callers must
await the idempotent `shutdown()`. Idle HTTP connections close immediately;
remaining connections are closed after five seconds. Startup failures close the
pool and return generic errors. Run in a dedicated process and exit after shutdown;
models, injection, and the test secret intentionally remain process-local.
Node 18.2+ is required for forced HTTP connection cleanup.

Tests: `node node_modules/jest/bin/jest.js --runInBand tests/examRecoveryHarness.test.js`.
These use synthetic configuration, fake identity/bind operations, and a child
import audit with database I/O and external service imports trapped. They do not
start MySQL, open an HTTP listener, create records, or call exam endpoints.

Remaining scope: schema/fixtures, live identity verification, and device/API URL
selection are later stages. `/exams/assigned`, `/questions`, and `/start-session`
retain their real access-backfill behavior and can write once intentionally called.
This runner is not a read-only API sandbox. It refuses targets rather than
altering the production implementation. No automatic database deletion occurs.
