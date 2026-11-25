# Disposable exam schema initializer

`initializeExamRecoverySchema.cjs` is a separate, opt-in one-shot tool, pinned to
the already provisioned exam-recovery server UUID, port, database and root TCP
account. It reads only the existing protected `harness-config.json` and
`credentials.json` (`loopbackAdministrator`) from the supplied private directory.
Passwords never appear in command arguments or output. It never imports dotenv,
`app.js`, `server.js`, or routes, and never starts a listener.

Creation requires the exact final argument `CREATE_EMPTY_SCHEMA`:

```text
node tests/integration/initializeExamRecoverySchema.cjs <private-instance-directory> CREATE_EMPTY_SCHEMA
```

The tool injects the explicitly constructed administrator connection before
loading real models and associations. It checks server identity and Windows
data-directory resolution, requires MySQL 8.0.33 and lower_case_table_names=1,
and resolves the complete FK closure against a fixed 16-table allowlist before
DDL. A self-reference is allowed; another dependency cycle or an unexpected
dependency aborts before table creation. `exam_class` uses the actual generated
through model, not a substitute definition.

The selected models are created individually with InnoDB. No global sync,
force/alter, migration replay, FK disabling, fixture insertion, reset or retry is
performed. Creation refuses any existing table/view. MySQL DDL is not atomic:
an error may leave some or all tables present. Do not rerun creation on failure.

Post-creation verification checks the exact table/column inventory, engines,
types (including string lengths and enum values), nullability, primary keys,
expected unique/model indexes, FKs and zero row counts. It verifies nullable JSON
`exam_sessions.questions_snapshot`. A separate tester connection reads all
tables with LIMIT 0. Administrator metadata queries confirm only scoped CRUD,
no DDL/grant option, roles, dynamic/global/proxy or other indirect privileges.
The tester is never used to attempt DDL.

Read-only verification of an existing schema is explicitly separate:

```text
node tests/integration/initializeExamRecoverySchema.cjs <private-instance-directory> VERIFY_EXISTING_SCHEMA
```

That mode does not call any model sync or create missing objects. It retains
the same pinned administrator/server checks and tester verification.

This builds current-model runtime schema; it does not certify migration history
and creates no SequelizeMeta entries. No user, exam, question, session or other
fixture records are seeded. Fixture creation and listener launch remain later,
separately authorized stages. Connections close on success and failure.

Focused offline tests:

```text
node node_modules/jest/bin/jest.js --runInBand tests/examRecoverySchemaInitializer.test.js tests/examRecoveryHarness.test.js
```
