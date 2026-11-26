# Backend regression repair — November 25, 2026

All nine original failures were outdated test contracts or incomplete fixtures. No application behavior needed to change. Corrections are confined to `tests/userRoutes.test.js`, `tests/quizScores.test.js`, and `tests/specializations.test.js`.

## Root causes and corrections

| Original failing test | Exact cause | Correction |
| --- | --- | --- |
| Admin can only view users in their assigned country and organization | `GET /users` has no list handler and falls through to the frontend HTML response, yielding HTTP 200 without a JSON array. The actual scoped API is `GET /users/search`; it projects identity fields and associated country/organization objects rather than the old flat fixture. | Use `/users/search`, provide the current response shape, and assert the ORM query enforces country, city, organization, and regular-user role restrictions. |
| User cannot create a quiz score | The test assumes an obsolete admin-only POST contract. Current POST accepts authenticated self-submission, always uses the JWT user ID, and checks module availability and formal-training enrollment. Without a module fixture, the test reached the correct `Module not found` 404. | Test an enrolled user's permitted self-submission, including a forged body `user_id` that must be ignored. Retain denial coverage for admin-only PUT/DELETE and add authentication, missing-module, archive, and enrollment checks. |
| Admin can create a quiz score | The module fixture had no `getPrograms()`, causing `TypeError: module.getPrograms is not a function`. It also mocked the obsolete generic upsert path instead of formal-training transactional `findOne`/`create`. | Supply a real-shaped non-CME module (`credit_type: 'none'`), program/enrollment fixtures, and a transaction/row-lock mock. Exercise the real highest-score service and assert canonical module ID, authenticated owner, stored score/date, and credential recheck. |
| Super Admin can create a quiz score | Same missing `getPrograms()` and obsolete storage mocks as the Admin case; the old body identity also did not describe authenticated self-submission. | Exercise the same corrected path with the Super Admin's own JWT identity and exact 201/result assertions. |
| Admin can fetch all specializations | `/specializations` is obsolete; the current mount is `/api/specializations`. The old GET reached frontend HTML. Additionally, the model mock exported methods at the registry root instead of under `Specializations`, which would fail once the route was corrected. | Correct the route and named model export; assert the expected model projection. |
| Admin can create a specialization | Wrong route returned 404 before reaching creation; the model export shape was also stale. | Correct route/export, supply a created row, and assert exact 201 response and `findOrCreate({ where: { name } })`. |
| Admin cannot create specialization without name | Wrong POST route returned 404 instead of reaching existing name validation. | Correct route/export; retain the expected 400 and assert no creation call occurs. |
| Admin can update a specialization | Wrong PUT route returned 404; the named model mock was missing. | Correct route/export and assert target lookup and the exact instance update. |
| Admin can delete a specialization | Wrong DELETE route returned 404; the named model mock was missing. | Correct route/export and assert target lookup and exactly one instance deletion. |

No failing scenario was skipped, disabled, or dropped. The three quiz submission cases are parameterized by User, Admin, and Super Admin. The obsolete learner-denial expectation was replaced with the current self-submission contract and explicit negative authorization cases.

## Security and behavior coverage

- Real application route mounting, JWT authentication, and administrator middleware remain exercised.
- Scoped user search must pass the exact organization, country, city, and regular-user role filters to the ORM; a hardcoded returned mock row is no longer accepted as evidence of scope enforcement.
- Each quiz role submits an untrusted body user ID; persistence and credential checks must use the JWT identity and canonical module primary key.
- Formal training requires an enrollment; archived and missing modules cannot write scores or trigger credential checks.
- The real highest-score service runs against mocked transactional storage, including the row lock. A lower retake must preserve the best score and its original completion date.
- Learners remain forbidden from administrator quiz edit/delete endpoints. Missing authentication and non-admin specialization access must stop before model operations.
- Specialization CRUD still accepts administrators, with an additional Super Admin read case.
- Credential issuance itself is mocked as an external collaborator in these route tests; the existing eligibility/exam suites remain unchanged and pass in the complete run.

## Verification

| Run | Suites | Tests | Result |
| --- | --- | --- | --- |
| Original dependency investigation baseline | 40 passed, 3 failed | 1,057 passed, 9 failed | Existing failures reproduced before and after dependency updates |
| Corrected three suites | 3 passed | 32 passed | Zero failures |
| Final complete configured regression suite | 43 passed | 1,078 passed | Zero failures, zero skipped tests; exit 0 |

Twelve additional cases cover the security and best-score behavior described above. The final complete run took 12.245 seconds using Node 22.23.4 and npm 10.9.9. `git diff --check` passed.

The full run used the existing default Jest configuration with `--runInBand --json`. A temporary preload disabled dotenv loading, supplied dummy AWS credentials, and blocked non-loopback socket connections. The existing quiz suite now additionally supplies its own synthetic Sequelize instance for model metadata and mocks transactions, so it never constructs the configured application database client. Logs and machine-readable results are retained in the local temporary directory as `wired-regression-repair-focused.*` and `wired-regression-repair-full.*`.

## Database integration limitation

The configured default suite intentionally excludes `tests/integration/`. A MySQL listener exists locally on port 3306, but no `CME_TEST_DB_*` process settings or dedicated account password were available. The existing integration harness requires the exact local `healthmap_cme_test` database and `healthmap_cme_tester` account; no fallback to the application's `.env` or production credentials was attempted. A private configuration path was requested from the user.

Database integration tests were therefore not run. Their availability cannot be inferred from a listening port alone. The schema-initialization integration test creates tables, and some standalone exam integration runners invoke migrations; these were not executed under the no-migrations constraint. Existing safe integration tests can be run against a verified, already-provisioned development test database once private configuration is supplied, excluding schema-initialization runners and allowing only their synthetic fixture writes/cleanup.

Dependency updates, the dependency audit report, module identity improvements, migrations, and other committed application code remain unchanged. No production access, commits, pushes, deployment, database migrations, or schema changes occurred. The two pre-existing untracked upload fixtures were left untouched.
