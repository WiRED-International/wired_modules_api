# Backend npm dependency audit — November 25, 2026

Local investigation only. No production access, database migrations, commits, pushes, or deployments. Existing application code and tests were preserved, including the location timezone migration and the two pre-existing untracked upload fixtures.

## Results

| Audit scope | Before | After |
| --- | --- | --- |
| All dependencies | 51: 2 critical, 40 high, 8 moderate, 1 low | 9: 1 high, 8 moderate |
| Production (`--omit=dev`) | 37: 2 critical, 30 high, 5 moderate | 4: 1 high, 3 moderate |
| Development-only package findings | 14: 10 high, 3 moderate, 1 low | 5 moderate |

These are npm's vulnerable-package counts, including packages flagged because of vulnerable transitive dependencies, not counts of independent exploitable issues. Both critical findings are resolved. The total count decreased by 42 and the production count by 33. Of the original 51 package entries, 44 disappeared and 7 remain; `js-beautify` and `sequelize-cli` now also appear as affected parents of the remaining development findings. No new underlying advisory was introduced.

## Compatible updates applied

Only `package.json`, `package-lock.json`, and this report changed. The two pinned S3 packages moved together from 3.967.0 to 3.980.0, matching the existing SES client release. Other updates stay inside the existing manifest ranges. No overrides, forced fixes, or direct dependency major upgrades were used.

| Package | Locked version before → after | Result |
| --- | --- | --- |
| `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` | 3.967.0 → 3.980.0 | Removes the old AWS XML parser dependency branches and their affected parent packages |
| `@aws-sdk/core`, `@aws-sdk/xml-builder` at root | 3.978.1 → 3.981.2; 3.972.41 → 3.972.43 | Updated shared AWS internals; current XML builder no longer depends on fast-xml-parser |
| `express` | 4.21.2 → 4.22.3 | Remains on Express 4 |
| `body-parser`, `raw-body` | 1.20.3 → 1.20.9; 2.5.2 → 2.5.3 | Request-body fixes |
| `proxy-addr`, `path-to-regexp`, `qs` | 2.0.7 → 2.0.8; 0.1.12 → 0.1.13; 6.13.0 → 6.16.2 | Proxy trust, route matching, and query/body parsing fixes |
| `multer` | 2.0.2 → 2.5.0 | Multipart resource-exhaustion and cleanup fixes |
| `mysql2` | 3.15.0 → 3.24.6 | Authentication and compressed protocol fixes |
| `sequelize` | 6.37.7 → 6.37.8 | Fixes JSON cast SQL injection; uuid parent finding remains |
| `dottie`, `lodash`, `moment`, `validator` | 2.0.6 → 2.0.7; 4.17.21 → 4.18.1; 2.30.1 → 2.31.0; 13.15.15 → 13.15.35 | ORM transitive fixes |
| `jws` | 3.2.2 → 3.2.3 | JWT signature verification fix |
| `aws-sdk` | 2.1692.0 → 2.1693.0 | Compatible patch; its region and uuid findings remain |
| Development/tooling transitives | Same-major updates | Babel, humanfs, AJV, browserslist/baseline data, brace-expansion, flatted, form-data, js-cookie, js-yaml, minimatch, picomatch, editorconfig, and glob updated within parent ranges |

Direct `fast-xml-parser` stays at 5.12.1 and `yauzl` stays at 3.4.0. Neither direct version was reported vulnerable. The critical XML finding was in nested AWS copies of fast-xml-parser 5.2.5; upgrading the direct parser alone would not have fixed it. Nodemailer stays at 6.10.1, the latest 6.x release available during this audit.

## Production findings and actual backend usage

Reachability below is based on repository source inspection, not production telemetry. A package being loaded does not establish that every advisory's vulnerable operation is reachable.

| Affected package(s) in the original production audit | Backend use and vulnerable functionality | Status |
| --- | --- | --- |
| 20 AWS v3 packages listed below | S3 upload signing, object inspection/download/delete, and SES email use the real SDK. Old XML parsing code was reachable through SDK protocol handling; AWS service responses are the usual input, rather than arbitrary request bodies. Credential/SSO packages are primarily transitive/default-chain functionality; application S3/SES clients supply explicit credentials. | All 20 cleared |
| `fast-xml-parser` (critical) | Nested AWS copies were 5.2.5. Application DOCX import uses the separate patched 5.12.1 parser in `services/exams/parseDocxExamTemplate.js`, rejects DTD/entity declarations, and bounds XML bytes, nodes, and depth. | Cleared by removing old AWS branches |
| `proxy-addr` (critical) | Loaded by Express. The advisory concerns configured IPv4-mapped IPv6 trust subnets. No `trust proxy` setting or `req.ip`/`req.ips` use was found in backend source, so that specific exploit configuration was not observed. | Fixed at 2.0.8 |
| `express`, `body-parser`, `qs` | `app.js` installs JSON and extended URL-encoded parsers; query/body parsing is reachable. Valid default/2 MiB limits are configured, so the invalid-limit case was not observed. Compressed-body handling was enabled by default. Comma-stringification options implicated by some qs advisories were not found. | Cleared |
| `path-to-regexp` | Express routing is used throughout. Exploitability depends on vulnerable route patterns; no claim that every route was exploitable. | Cleared |
| `multer` | Authenticated PDF email, module ZIP inspection, and DOCX import routes accept multipart uploads. Size limits reduce exposure but do not eliminate parser/cleanup advisories. | Cleared |
| `mysql2` | Real production database driver through Sequelize. Auth negotiation and compressed protocol vulnerabilities require relevant server/protocol conditions. No production connection was made to assess those conditions. | Cleared |
| `sequelize` | ORM used throughout. No request-controlled JSON cast type expression was found. The patch resolves that advisory; remaining moderate status is inherited from uuid. | SQL injection fixed; uuid parent finding remains |
| `dottie` | Used by Sequelize for nested result/object handling. No application calls to attacker-controlled `set()` or `transform()` paths were found. | Cleared |
| `lodash` | Used transitively by Sequelize and sequelize-cli. No application invocation of `_.template` with attacker-controlled imports was found. | Cleared |
| `moment` | Sequelize date/time conversion uses it. No application-controlled call to the vulnerable non-string `locale()` API was found. | Cleared |
| `validator` | Sequelize model validation is used, including `isEmail` on users. No application `isURL()` call was found. Package-wide findings were updated even where the advisory-specific method was not observed. | Cleared |
| `jws` | JWT authentication is used through jsonwebtoken. It remains appropriate to patch the transitive signature library regardless of which algorithms production tokens use. | Cleared |
| `aws-sdk`, `uuid`, `nodemailer` | See remaining-risk analysis below. | Remain |

The 20 original AWS v3 package entries were `@aws-sdk/client-s3`, `client-sso`, `core`, `credential-provider-env`, `credential-provider-http`, `credential-provider-ini`, `credential-provider-login`, `credential-provider-node`, `credential-provider-process`, `credential-provider-sso`, `credential-provider-web-identity`, `middleware-flexible-checksums`, `middleware-sdk-s3`, `middleware-user-agent`, `nested-clients`, `s3-request-presigner`, `signature-v4-multi-region`, `token-providers`, `util-user-agent-node`, and `xml-builder` (all names have the `@aws-sdk/` prefix).

## Development and testing findings

All 14 original development-only entries were `@babel/core`, `@humanfs/node`, `ajv`, `baseline-browser-mapping`, `brace-expansion`, `browserslist`, `editorconfig`, `flatted`, `form-data`, `glob`, `js-cookie`, `js-yaml`, `minimatch`, and `picomatch`.

They belong to Jest/Babel/coverage, ESLint/config parsing, nodemon/file matching, Supertest/Superagent multipart construction, and sequelize-cli/js-beautify formatting. They are absent from the audited production dependency tree. No backend route imports these tooling APIs to process customer input. Babel source maps, filesystem copies, lint configurations, YAML merges, glob patterns, serialized caches, formatter inputs, and multipart test construction can still matter when tooling processes untrusted repositories or fixtures.

`lodash` is shared by development tooling and the production ORM, so it is classified as production rather than development-only. `nodemon` is a devDependency even though `npm start` invokes it; that pre-existing start-script/install-layout concern is unchanged.

## Remaining production risks: four package entries

1. **`nodemailer` — high, 6.10.1.** `services/email/sendEmail.js` uses MIME composition/address parsing and sends through the AWS SDK v2 SES transport. Recipient parsing and malformed address denial-of-service advisories are relevant because recipient values flow into `toList.join(', ')` and then Nodemailer's parser. The upload-PDF route constructs MIME itself and calls SES directly; it does not use Nodemailer's parser. SMTP EHLO/AUTH/reply parsing, SMTP envelope size, OAuth token fetching, JSON transport, List-* comments, raw message options, and DKIM-specific paths are not configured in this helper. Subject newlines are already removed, and attachments are mapped to filename/content/contentType, but that does not establish that address parsing is safe. A patched 10.6.1 release exists; it requires a deliberate major upgrade and SES transport migration. [Current Nodemailer SES documentation](https://nodemailer.com/transports/ses) uses `@aws-sdk/client-sesv2`, `SESv2Client`, and `SendEmailCommand`, unlike the existing `SES: ses` AWS v2 transport. Do not simply bump the package version. Follow-up should cover recipient validation, MIME content, attachments, and mocked transport contracts, then controlled non-production email validation.
2. **`aws-sdk` — moderate overall, 2.1693.0.** Contains a low-severity region-validation advisory and inherits moderate uuid risk. Used for SES in `services/email/sendEmail.js` and `controllers/api/emailRoutes.js`. Region values come from an environment setting/default or the constant `us-east-1`; no HTTP-controlled region was found. The SDK also uses global configuration, so this is not proof that every deployment configuration is safe. The [region advisory](https://github.com/advisories/GHSA-j965-2qgj-vjmq) has no patched SDK v2 version. Migrate remaining callers to AWS SDK v3 with the Nodemailer work. Reject npm's suggested downgrade to aws-sdk 1.18.0.
3. **`uuid` — moderate, 8.0.0 under AWS v2 and 8.3.2 under Sequelize.** The [advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq) concerns v3/v5/v6 with caller-supplied output buffers. AWS SDK source uses v4; Sequelize source uses v1/v4. No application v3/v5/v6 or caller-supplied UUID output buffer use was found. Thus the vulnerable operation was not observed on current backend paths. Fixing it at package level requires parent dependency support or a separately validated major override; none was added.
4. **`sequelize` — moderate, 6.37.8.** Remaining status is entirely the uuid dependency above, not the now-fixed JSON cast issue. Keep the supported v6 API; reject the audit suggestion to downgrade to 3.30.0.

## Remaining development risks: five moderate package entries

The path is `sequelize-cli@6.6.3 → js-beautify@1.15.4 → glob@10.5.0` and `editorconfig@1.0.7 → minimatch@9.0.9`; glob also uses minimatch 9.0.9. The five flagged package names are `sequelize-cli`, `js-beautify`, `editorconfig`, `glob`, and `minimatch`; the first three are affected-parent findings.

The remaining [glob advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) concerns traversal continuing after AbortSignal cancellation and is fixed in 14.0.2. The remaining [minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) concerns glob-parts amplification and is fixed in 11.0.1. Both patched versions cross the formatter's dependency major ranges. The old glob CLI command-injection finding and earlier minimatch/brace-expansion issues were fixed by the compatible updates.

The latest available sequelize-cli 6.6.5 still pins js-beautify 1.15.4, so updating the CLI patch version would not resolve these findings. No formatting/generation tooling was run against untrusted inputs, and no migrations were run. Avoid forced overrides or downgrading sequelize-cli to 6.6.2 merely to reduce audit counts; review an upstream dependency update separately.

## Verification and compatibility limits

- Runtime: Node 22.23.4, npm 10.9.9. AWS 3.980.0 requires Node >=20, already required by the existing SES 3.980.0 package. Production runtime was not inspected.
- Ran `npm audit --json` and `npm audit --omit=dev --json` before and after changes. Both initial reports reproduced the deployment counts. Final audits still exit nonzero because of the documented remaining findings.
- Reviewed `npm audit fix --dry-run --ignore-scripts`, installed the aligned pinned S3 packages, then ran `npm audit fix --ignore-scripts`. Never used `--force`.
- `npm ci --ignore-scripts --no-audit` succeeded from the updated lockfile: 836 packages installed. `npm ls --all --json` exited successfully. Existing lockfile paths with changed versions showed no major-version changes. Lifecycle scripts were deliberately not run.
- Ran the configured default Jest regression suite with `--runInBand --json` both before and after updates. Both runs: **43 suites; 40 passed, 3 failed; 1,057 tests passed, 9 failed; no skipped tests**. Compared failing test names programmatically: identical sets, no new failures. Exit status was 1 on both runs. Baseline took 38.172 seconds; updated run took 11.429 seconds.
- Test isolation used a temporary preload outside the repository: disabled dotenv loading, supplied dummy AWS credentials, and rejected non-loopback socket connections. The regression run therefore did not load production environment credentials or connect to remote services. The separate `tests/integration/` database suite is excluded by the existing Jest configuration and was not run; no database/schema initialization or migrations were performed.
- After clean installation, offline smoke checks using real SDK code passed: application module upload URL creation, 300-second URL expiry, signed/non-hoisted upload metadata, S3 DELETE serialization, SES SendEmail serialization, and SES XML response parsing. HTTP handlers returned in-memory responses; no AWS requests were sent.
- Application code and regression tests were not changed to accommodate failures. Same-major parser/ORM/driver fixes can still tighten acceptance of malformed inputs. Actual database protocol behavior and real AWS/email delivery were not validated; retain controlled non-production integration validation for those paths before a later deployment.

Pre-existing failing tests:

| Suite | Failing test | Observed mismatch |
| --- | --- | --- |
| `tests/userRoutes.test.js` | Admin can only view users in their assigned country and organization | Array assertion false |
| `tests/quizScores.test.js` | User cannot create a quiz score | Expected 403, received 404 |
| `tests/quizScores.test.js` | Admin can create a quiz score | Expected 200/201, received 500 |
| `tests/quizScores.test.js` | Super Admin can create a quiz score | Expected 200/201, received 500 |
| `tests/specializations.test.js` | Admin can fetch all specializations | Array assertion false |
| `tests/specializations.test.js` | Admin can create a specialization | Expected 200/201, received 404 |
| `tests/specializations.test.js` | Admin cannot create specialization without name | Expected 400, received 404 |
| `tests/specializations.test.js` | Admin can update a specialization | Expected 200, received 404 |
| `tests/specializations.test.js` | Admin can delete a specialization | Expected 200, received 404 |

Raw audit JSON, regression JSON/logs, version comparison, install output, and the temporary offline verification scripts were retained under the local temporary directory with the `wired-` prefix. Audit results describe the registry advisory data available during this local investigation and can change as advisories are published.
