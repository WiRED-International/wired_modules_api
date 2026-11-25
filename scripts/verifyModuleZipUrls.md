# Verify legacy module ZIP URLs

This standalone Node.js 18+ tool reads an explicitly supplied CSV. It imports no
application, database, dotenv or AWS configuration, uses no AWS credentials, and
only sends unauthenticated HTTPS HEAD requests to the hardcoded approved regional
S3 hostname. It never follows redirects or falls back to GET. No database or S3
objects are written. The only output is a new local CSV report.

## Export using phpMyAdmin

In the already authorized production database session, run this SELECT in the SQL
tab. Do not use an UPDATE, CREATE, or import operation:

```sql
SELECT id AS module_id, download_link AS original_url
FROM modules
WHERE BINARY download_link LIKE
  'http://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com/zips/%.zip'
ORDER BY id;
```

The local Sequelize model maps `downloadLink` to the physical column
`download_link` through `underscored: true`. Confirm the actual physical column
in phpMyAdmin first. If production instead uses `downloadLink`, substitute that
name in BOTH places, retaining
`AS original_url`. Do not assume the local model proves the production name.

Use Export on the QUERY RESULT, not the entire database/table. Choose standard
CSV (not “CSV for MS Excel”), UTF-8, comma delimiter, double-quote enclosure,
double-quote escaping, and include column names on the first row. Export data
only: no SQL statements. Save as `module-legacy-urls.csv`. Confirm exactly 157
data rows and these headers:

```csv
module_id,original_url
```

The existing `module_download_urls_backup_20261122` backup is not modified or
required by this tool. To verify the backed-up snapshot rather than current
records, inspect its column names first and explicitly export the same two
aliases from that table. Do not assume its schema matches `modules`.

## Run locally

From the repository root, first validate WITHOUT network access:

```powershell
node scripts/verifyModuleZipUrls.js --input .\module-legacy-urls.csv --output .\module-url-dry-run.csv --expected-count 157 --dry-run
```

Review the report: all 157 should be `DRY_RUN`, which means syntactically valid,
NOT accessible or verified. Invalid URLs are `ERROR` with details. Headers,
duplicate/invalid IDs, malformed CSV and count mismatches stop the run before
network access. The output file must not already exist and cannot be the input.

Only after explicit approval for the eventual production URL checks, run:

```powershell
node scripts/verifyModuleZipUrls.js --input .\module-legacy-urls.csv --output .\module-url-verification.csv --expected-count 157
```

Maximum four records are processed concurrently; each attempt has a ten-second
absolute timeout. Only selected transient network failures and HTTP
408/429/500/502/503/504 retry, at most twice, with 250ms/500ms backoff. The report
records the final attempt's status (blank on network failure). It preserves input
order and original URL text. No requests go to the legacy HTTP URL.

## Interpret results

| Result | Meaning |
|---|---|
| VERIFIED | HEAD returned 200 |
| ACCESS_DENIED | HEAD returned 403; not proof the object is absent |
| NOT_FOUND | HEAD returned 404 |
| REDIRECT | HEAD returned 3xx; destination was not followed |
| ERROR | Invalid URL, network/timeout failure, or unexpected status (including 405/501) |
| DRY_RUN | URL validated/transformed; no request made |

The tool prints counts and exits 1 when any record requires review; otherwise it
exits 0. A dry-run exit 0 is not authorization to convert URLs. A 200 HEAD does not
validate ZIP contents or guarantee a later GET succeeds. HEAD incompatibility or
ambiguous results require review; the tool never downloads a body to resolve them.

The key is copied verbatim: no trimming, case conversion, decoding/re-encoding or
path normalization. Exact HTTP legacy origin, `zips/` and lowercase `.zip` are
required. Ambiguous keys (including empty/dot segments, spaces, control characters,
encoded separators, nested percent encoding), other hosts, ports, credentials,
query strings and fragments are rejected for manual review rather than repaired.

Do not treat this report as a database migration or automatically apply it. Do not
delete legacy objects. Handle the CSVs as operational data; when viewing them in
a spreadsheet, import columns as text.

## Tests (no live HTTP)

```powershell
node node_modules/jest/bin/jest.js --runInBand tests/verifyModuleZipUrls.test.js
node --check scripts/verifyModuleZipUrls.js
```
