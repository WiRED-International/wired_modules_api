# Phase 2B learning transcript CME implementation

## Baseline and scope

Backend repository `wired_modules_api`, branch `main`, commit
`9e5aa0ea8b123c3988b5d7617c279d4f1ffaaaea`; working tree clean before implementation.
The complete `../HealthMAP_Phase_2A_Technical_Design.md` was read. Phase 2B refinements
take precedence. No frontend, mobile, calculator, award writer, duplicate protection,
opening balance, model, migration, or schema changes were made. No commit, push,
deployment, or production access occurred.

Changed files:

- `controllers/api/userRoutes/userRoutes.js`: additive endpoint response and year validation.
- `services/learner/learnerTranscriptService.js`: internal identity selection, missing-metadata fallback, CME enrichment.
- `services/learner/transcriptCmeService.js`: bulk evidence mapping, validation, independent annual summary.
- `tests/learnerTranscriptCme.test.js`: mocked-model service and HTTP regression coverage.
- `docs/phase2b-transcript-cme-example.json`: complete generated synthetic response, ten rows.
- `docs/phase2b-transcript-cme.md`: this implementation report and API reference.

## Final API contract

`GET /users/:id/transcript?cmeYear=2026` retains all existing transcript fields and
completion ordering. It does not filter rows by award year. The year parameter is
optional; supplied values must be a single four-digit integer string in the supported
range **1901–2155**, otherwise HTTP 400 with a `message`. Authorization still runs first.
This explicit range is an implementation choice because neither approved document
specified numeric bounds. Stored historical years are never rewritten or filtered out.

```ts
type TranscriptCme = {
  applicability: 'cme' | 'not_applicable' | 'unknown';
  currentMetadataCreditType: string | null;
  selectedYearCredits: number | null;
  evidenceStatus: 'award_recorded' | 'historical_marker' | 'no_award_record'
    | 'multiple_records' | 'not_applicable' | 'unknown';
  latestResult: 'passed' | 'failed' | 'unknown' | 'not_applicable';
  warnings: string[];
  records: Array<{
    ledgerId: number;
    year: number;
    creditsAwarded: number;
    kind: 'positive_award' | 'zero_credit_marker' | 'unexpected';
    recordedAt: string | null;
    creditedScore: number | null;
    creditedCompletionAt: string | null;
  }>;
};
type Response = {
  transcript: Array<ExistingTranscriptRecord & { cme: TranscriptCme }>;
  cme: {
    selectedYear: number | null;
    availableYears: number[];
    annualSummary: null | {
      status: 'available' | 'unavailable';
      year: number;
      openingCredits: number | null;
      awardedCredits: number | null;
      totalCredits: number | null;
      targetCredits: 50;
    };
  };
};
```

Years are unique and descending, from completion dates (UTC calendar year), all
ledger years, and opening-balance years. UTC extraction affects only the available
completion-year list; it does not reinterpret award years or alter award-year policy.
Without `cmeYear`, selected year, selected-year row contributions, and annual summary
are null; lifetime evidence and available years remain present. Known CME modules
without a selected-year contribution show zero; non-applicable or unknown rows show
null. Exams are not applicable. No administrator display labels are included.

The existing builder's default array return remains available to service callers.
The endpoint opts into `{ includeCme: true, cmeYear }` to receive the detailed envelope.

## Synthetic response

See [the complete synthetic JSON response](phase2b-transcript-cme-example.json),
generated with the real builder and in-memory models. It contains ten 2026 completion
rows: eight with five-credit 2026 awards and two with zero-credit 2025 markers whose
immutable snapshots are null. A 2025 aggregate opening balance contains 50 credits.
Its response-level CME object is:

```json
{
  "selectedYear": 2026,
  "availableYears": [2026, 2025],
  "annualSummary": {
    "status": "available",
    "year": 2026,
    "openingCredits": 0,
    "awardedCredits": 40,
    "totalCredits": 40,
    "targetCredits": 50
  }
}
```

Requesting 2025 yields opening credits 50, awarded credits 0, total credits 50;
none of that opening balance is assigned to individual modules.

## Evidence and edge cases

Evidence is matched exclusively by `quiz_scores.module_id` (internal module primary
key), never by the external display identifier. Every actual lifetime ledger record
is retained in ascending year/ledger-ID order, including multiple and negative records.
Positive integer awards use their recorded amount; zero is a historical marker with
no inferred individual historical amount. Negative or noninteger amounts are unexpected.
No amount, year, or immutable snapshot is repaired or inferred. `recordedAt` exposes
`awarded_at`; it never supplies a missing credited completion date.

A single positive record has `award_recorded` status; a single zero marker has
`historical_marker`; multiple records always have `multiple_records`. A lone
unexpected record has `unknown` status and a warning. Passing without an award has
`no_award_record`, never a previously-credited label. The retained score determines
`latestResult` at the existing 80-point threshold independently of award evidence.
A failing retained result cannot erase an earlier award or its snapshot.

Known ledger evidence establishes CME applicability even if current credit type is
non-CME or metadata is missing. Missing modules use their stored internal identity,
`Module <id>` title, and `Unknown` training. Archived modules remain included. Existing
external display IDs, including null, are preserved when metadata exists. Historical
titles or prior credit types cannot be reconstructed when no snapshot exists.

Machine-readable warning values:

| Warning | Meaning |
| --- | --- |
| `module_metadata_unavailable` | Current module association is missing. |
| `module_archived` | Current module is archived; evidence is retained. |
| `current_metadata_not_cme` | Ledger evidence exists despite current non-CME credit type. |
| `multiple_lifetime_records` | Every lifetime record is returned for review. |
| `unexpected_ledger_amount` | An amount needs review; totals remain authoritative. |
| `immutable_snapshot_unavailable` | At least one ledger row lacks a score or completion snapshot. |

## Authorization and query performance

Existing auth/isAdmin middleware, super-admin access, admin self access, assigned
organization checks, and target-role restriction are unchanged. The preexisting
authorization query remains unchanged, including its eager quiz/module loading.
Year validation and all new evidence reads occur after authorization. Every new
query uses the authorized target ID; there is no shared cache or cross-request state.

The builder performs one quiz query, one exam query, one lifetime ledger query,
and one balance-year query. With a selected year, the existing calculator is invoked
exactly once and performs its existing two reads. Thus the builder uses four reads
without a year and six with a year, independent of transcript length. Existing
authorization reads are additional. Grouping uses an in-memory map, with no per-row
database calls.

Annual totals come exclusively from `calculateCmeCredits`, including opening credits,
awards without completion rows, and unexpected amounts. Totals above 50 are retained.
Only annual calculation failure is caught for partial availability: all three summary
amounts become null with status `unavailable`, while usable transcript evidence remains.
Failure of the bulk evidence reads still follows the existing HTTP 500 error path.

## Regression coverage and validation

The new suite covers the required 50/40 synthetic fixture, existing response fields,
no-year requests, valid and invalid year boundaries, duplicate/structured query values,
variable awards, same-year/cross-year retakes, missing snapshots and awards, failed
results with/without awards, archived/changed/missing metadata, non-CME modules and
exams, multiple records, unexpected negative amounts, internal/display ID separation,
authorization and organization restrictions, cross-user isolation, bounded query
counts at 1,000 rows, and independent annual-summary failure. It also covers balance-only
and award-only years, empty transcripts, unallocated opening balances, awards without
transcript rows, out-of-year completions, and totals above 50.

Environment: existing Node **v22.23.4**, npm **10.9.9**. PATH already included
`C:\Program Files\nodejs`; sandbox access to its NVM symlink target was denied.
Direct executable invocation outside the sandbox resolved access. No installation,
system PATH modification, or permanent environment changes were made.

Initial focused run: **3 suites, 73 tests passed** (new transcript suite, existing
`usersMeCmeCredits`, and `cmeQuizSubmission`). Initial default full backend run:
**45 suites, 1,135 tests passed**. Final verification results are recorded below.

Final full default backend suite: **45 suites, 1,142 tests passed**, exit code 0
(12.463 seconds). Command: existing Node executable running
`node_modules/jest/bin/jest.js --runInBand --silent`, with the offline guard below.
An intermediate run after adding cases had one new fixture failure (the mock held
the original balance array after the test replaced it); fixing the mock to read the
current fixture array resolved it. The other 1,141 tests passed in that intermediate run.
`git diff --check` passed. Existing AWS SDK v2 lifecycle warnings appeared during tests.

Full-suite execution uses a temporary preload outside the repository to reject
MySQL/Sequelize socket connections and external hosts; synthetic database environment
values are process scoped. Local Supertest HTTP traffic remains allowed. The first
full-suite launch stopped before tests because Node's option parser removed Windows
path separators in the preload argument; normalizing that temporary path resolved it.

Real database integration tests were **not run**. No independently verified isolated
test database configuration was available in this execution environment (no
`CME_TEST_*` variables were present). Runtime `.env` database destinations were not
used. No database safety assumption was based on `NODE_ENV=test`, and no database
or production connection was opened by this work.

## Remaining limitations and design decisions

Independent evidence, balance metadata, completion, and calculator reads do not form
an atomic snapshot. A concurrent award can briefly produce a mismatch; calculator
transaction behavior is unchanged. Legacy missing snapshots and attempt history
remain unavailable. Non-CME retained scores may be highest results rather than latest
attempts. Ledger-only modules contribute to annual totals and years but do not create
new completion rows. Existing schema must already include the award snapshot columns.

No material deviation from the approved backend contract. Numeric year bounds,
UTC completion-year extraction, warning identifiers, and a lone unexpected record's
`unknown` status are explicit implementation choices where the design left details
open. The optional authorization-query simplification was omitted under Phase 2B's
restriction against unrelated query refactoring. Frontend presentation remains Phase 2C.
