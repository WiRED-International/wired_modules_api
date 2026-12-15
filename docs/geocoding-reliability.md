# Download country enrichment

Module file downloading and offline installation are client activities. POST
`/api/downloads` records a reported event; geographic enrichment supplies optional
country attribution. This endpoint does not transfer or install module files and
does not verify download completion.

An expected geographic enrichment failure permits insertion of an otherwise valid
event with available coordinates/code and unresolved derived geography. Actual
identity lookup, validation, foreign-key and insertion failures remain failures.
Unexpected programming errors and SQL defects also remain failures. POST ingestion
500 responses contain only `Unable to record download event.` and logs contain an
allowlisted category. Success rows and identity 400/409 responses are preserved.

## Integration and precedence

The attribution service and `utils/getCountryCode.js` use one lazy shared geocoding
service per process, with shared protection and telemetry. The wrapper still returns
a country code or null; unexpected errors propagate. Seed source is unchanged.
Configuration now selects separate browser and backend settings, with temporary
`GOOGLE_API_KEY` compatibility as described below.

Truthy supplied codes bypass Google; truthy supplied IDs bypass reference derivation.
No additional consistency queries, country creation, or client-attribution overwrites
are introduced. Event-ID requests retain existing canonicalization; legacy persistence
values retain their previous normalization behavior. Eligibility checks only determine
whether Google may be called, not whether a row is valid for database insertion.

Missing country references preserve the code and leave the derived ID null. Only
recognized Sequelize connection/timeouts and allowlisted transient database lookup
errors fall back; syntax/schema defects do not. This fallback surrounds only the
enrichment reference query, never identity lookup or insertion.

Fingerprints are computed before enrichment. Accepted replays and conflicts skip
attribution. Concurrent submissions may enrich independently; the database unique
index selects the accepted row, including its geography and server-generated date.
Accepted unresolved events are **not automatically repaired** after service recovery.
There are no background jobs, durable retry fields, migrations, or historical recovery
changes in this implementation.

## External request policy

- Attempt deadline: 2,000 ms, including headers and body consumption.
- Total external budget: 5,000 ms; maximum two attempts.
- Retry delay: randomized 250–500 ms; minimum useful remaining attempt time 250 ms.
- Body limit: 256 KiB; redirects are not followed.
- Retry only transient network/timeouts, selected HTTP failures, and Google UNKNOWN_ERROR.
- Authorization, quota, invalid input, malformed responses, and ambiguous country results
  are not retried immediately.

These deadlines do not bound database latency or total HTTP request duration.

## Resource protection

Five concurrent operations are admitted per process, with no waiting queue. Reservations
span retry delays and all associated transport settlement. Ignored cancellation returns
a timeout but retains capacity until settlement; a never-settling transport deliberately
occupies its reservation indefinitely. A process restart is a last resort for broken transport.

The token bucket defaults to one external attempt per second and burst five. Every retry
also consumes a token. `createGeocodingProtection(dependencies, policy)` accepts
`refillPerSecond`, `burstCapacity`, and the remaining internal protection settings for
controlled composition and isolated testing. The shared production defaults are centralized
in `DEFAULT_PROTECTION_POLICY`; there are no new runtime environment settings here.
The rate is provisional and must be calibrated against real production traffic and quotas.

Authorization/configuration and ambiguous daily-limit failures open a five-minute cooldown;
quota failures open a 60-second cooldown. Both circuits must permit admission. Expiry
allows one recovery probe; transient probe failures defer five seconds. Generation checks
prevent stale success from clearing newer failures. Missing-key recovery is checked before
transport admission and permits immediate recovery when configuration becomes available.

All limits multiply across PM2 processes and reset on restart. They are not a global
spending guarantee. No external limiter, queue, worker, or new dependency is used.

## Operational visibility and validation

Fixed-category counters track operations, attempts, outcomes, reference failures and duration
buckets. Activity produces at most one routine aggregate per minute. Transition messages are
bounded; continuing configuration reminders occur no more than once every five minutes.
Summaries include active reservations and cooldown state. Logger failures are isolated.
No coordinates, identifiers, keys, URLs, SQL, raw response bodies, or exception details are logged.

Operators can inspect JSON entries with component `geocoding` in existing `pm2 logs` or the
configured PM2 log files. Review after deployment/configuration changes and periodically
(initially daily), especially configuration reminders, quota failures, fallbacks, and retained
reservations. PM2 logging does not itself provide active alerting or indefinite retention;
verify retention/rotation and assign operational ownership.

Isolated tests mock Google and database operations. Validation under the actual Node 22
production runtime remains required; local availability must be checked before each batch.
Real MySQL unique-index/FK validation remains a separate guarded step. No test success
establishes production configuration, quotas, schema, or deployed mobile-version behavior.

## Google key separation and transition

The shared selectors in `config/googleApiKeys.js` independently choose:

| Dedicated browser setting | Dedicated backend setting | Browser selection | Backend selection |
|---|---|---|---|
| Absent | Absent | Legacy | Legacy |
| Present and usable | Absent | Browser | Legacy |
| Absent | Present and usable | Legacy | Backend |
| Present and usable | Present and usable | Browser | Backend |

`GOOGLE_MAPS_BROWSER_API_KEY` is only for Maps JavaScript delivery.
`GOOGLE_GEOCODING_API_KEY` is only for server geocoding. `GOOGLE_API_KEY` is the
transitional legacy fallback. No consumer falls back to the other's dedicated key.
Only an absent replacement permits legacy fallback. Explicit empty, whitespace-only,
or non-string replacements disable that consumer even when legacy is valid. Usable
strings are trimmed. There is no strict-mode flag and no legacy removal in this batch.

If backend selection is unusable, no Google request occurs; geocoding returns
`missing_configuration` and an otherwise valid event can still be inserted. If browser
selection is unusable, the existing authenticated super-admin endpoint returns HTTP 500
with a generic configuration message. Success remains `{ googleAPIKey: selectedKey }`.
Responses use `Cache-Control: no-store`. The existing frontend handles non-success
responses and displays its configuration error/retry UI; no frontend rebuild is required.
The dedicated backend setting is never used by the browser selector. Legacy fallback
intentionally continues shared-key behavior until migration is approved complete.

Non-secret configuration examples (placeholders only; do not treat blanks as absence):

```dotenv
# Target separated configuration:
GOOGLE_MAPS_BROWSER_API_KEY=replace-with-browser-key
GOOGLE_GEOCODING_API_KEY=replace-with-backend-key
```

```dotenv
# Transitional legacy-only configuration: omit both dedicated variables entirely.
GOOGLE_API_KEY=replace-with-existing-shared-key
```

No tracked environment template existed at implementation review. Keep actual private
environment files outside documentation and source control.

### Future production migration — not executed locally

1. Confirm the existing Google Cloud project, enabled APIs, billing, and quotas.
2. Verify the actual production outbound public IP.
3. Identify every legitimate dashboard origin.
4. Create a browser key restricted to those websites and the Maps JavaScript API.
5. Create a backend key restricted to the Geocoding API and verified server egress IP,
   where feasible.
6. Configure and independently verify each dedicated setting. A partial replacement
   uses legacy only for the consumer whose replacement is absent.
7. Verify dashboard maps and country attribution on a new download.
8. Retain the current working legacy key throughout verification and the rollback period.
9. Retire fallback support and the shared key only after both dedicated keys have been
   independently verified and explicit project-owner approval has been obtained.

To roll back a replacement while this transitional code is running, remove that variable
entirely and retain a usable legacy setting; setting it to blank does not restore fallback.
Apply the normal reviewed runtime environment reload/restart procedure. Application rollback
to pre-separation code requires keeping `GOOGLE_API_KEY` usable because that code ignores
dedicated settings. Do not revoke, rotate, or retire the working key prematurely.

Local implementation completion does not establish production readiness. Node 22 regression
validation, guarded real-MySQL validation, outbound rate calibration, deployed schema/runtime
checks, key restrictions and the independent migration checks remain pre-deployment work.
