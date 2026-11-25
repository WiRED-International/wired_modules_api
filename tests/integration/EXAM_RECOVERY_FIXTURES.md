# Synthetic exam recovery fixtures

`provisionExamRecoveryFixtures.cjs` is a one-shot, explicitly authorized DML tool
for the pinned disposable database, UUID, port and tester account. It reads only
the existing private `harness-config.json`, never administrator credentials or
repository dotenv. It imports real models and associations after injecting its
tester Sequelize connection. No route, listener, email or cron startup occurs.

```text
node tests/integration/provisionExamRecoveryFixtures.cjs <private-instance-directory> CREATE_SYNTHETIC_FIXTURES
```

It validates connected tester/server identity, the exact 16-table schema through
the initializer verifier, and zero rows in every table. All 11 fixture inserts
and their relationship/count verification share a managed transaction. Any error
rolls back; no automatic retry, overwrite, reset or reseed exists. A first unique
role insertion also prevents simultaneous provisioners from both committing.
InnoDB auto-increment allocations may advance on a rollback; no counter reset is
performed. An incompatible generated learner-role ID causes refusal, not role
renumbering.

| Table | Records |
| --- | ---: |
| roles | 1 |
| organizations | 1 |
| users | 2 |
| exam_templates | 1 |
| exams | 1 |
| exam_template_questions | 3 |
| exam_user_access | 2 |
| Every other allowlisted table, including exam_sessions | 0 |

Students are named Synthetic Recovery A/B, with `example.invalid` addresses.
Per-student random passwords pass through the real bcrypt model hook and are
discarded without logging or persistence outside the password hash. There is no
registration request or welcome email. Relationship IDs come from created models.

The template is `general`, and the exam has no class assignments. The actual
start route permits this with explicit per-student `exam_user_access` assignments;
each allows one attempt. Enrollment tables remain empty, so the real backfill
lookup has nothing to grant. This baseline does not cover class eligibility.

Availability runs from one hour before provisioning to seven days afterward,
with a 60-minute duration and UTC metadata. The manifest records exact dates.
Question order is fixed at 1/2/3, option IDs at a/b/c, with Unicode labels and
single/multiple question types. Production start-session shuffling remains
unchanged: compare recovery with the first returned snapshot, not with template
ordering or an assumed random seed. Provisioning creates no sessions or snapshots.

After commit, a non-secret `synthetic-fixtures.json` manifest is written in the
existing private directory, containing generated IDs, counts, dates and option
IDs, without passwords or grading keys. An existing manifest causes refusal.
If manifest writing fails after commit, inspect the database; do not rerun or
reset. The transaction does not include filesystem changes.

Future HTTP orchestration must start the existing harness separately, retain its
programmatic handle and call `signTestToken()` for the manifest's synthetic IDs.
Its fresh secret is created per listener process; old tokens will not survive a
restart. No JWT is generated or exposed by this provisioner. The harness binds
to loopback on its configured dedicated port (3101 by default); device tunnels
and HealthMAP development API selection remain separate steps.

Tests:

```text
node node_modules/jest/bin/jest.js --runInBand tests/examRecoveryFixtures.test.js tests/examRecoverySchemaInitializer.test.js tests/examRecoveryHarness.test.js
```
