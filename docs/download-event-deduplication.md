# Download event deduplication

`POST /api/downloads` remains public. Requests without `event_id` (or with null)
retain legacy validation, country enrichment, repeated insertion and HTTP 200
row responses. `module_id` refers to numeric `modules.id`, not the string catalog
identifier also named `module_id` on Modules. This follows both the Downloads
model and its historical foreign-key migration; no live schema was inspected.

New clients may supply a UUID `event_id` (versions 1–8, standard variant; UUID v4
recommended). Invalid IDs, including empty strings, nil/max sentinels and surrounding
whitespace, return 400. UUID casing is normalized to lowercase.

The first accepted delivery follows existing payload validation and location
handling and returns HTTP 200 with the download row. The same event and payload
return HTTP 200 with the original row/ID/timestamp. A conflicting payload returns
409. A database unique index arbitrates concurrent requests; an initial lookup
is only an optimization. Storage/validation failures are not treated as success.

Comparison covers module_id, package_id, user_id, latitude, longitude, country_id
and country_code as submitted, before server country enrichment. Omission and
null are equivalent; numeric strings and numbers are normalized equivalently.
For event-ID requests, country codes are uppercased for comparison, lookup and
persistence (including geocoder results). Latitude DECIMAL(10,8) and longitude
DECIMAL(11,8), as defined by the model and historical migrations, are both rounded
to eight fractional digits before comparison, geocoding and persistence. Decimal
ties round away from zero; equivalent negative zero becomes zero. Invalid/non-numeric
values still follow existing validation. Legacy requests bypass this normalization.
Optional location fields must be retried
consistently: adding an explicit country to a previously omitted country changes
the payload. Unused request fields and client timestamps are ignored as before.
Clients must keep both UUID and event payload stable across retries.

A nullable SHA-256 `event_payload_hash` stores the comparison fingerprint. This
extra internal column preserves the original input independently of geocoder
changes, DECIMAL serialization, or later foreign-key SET NULL behavior. Clients
cannot choose the stored hash. It is omitted from normal reads and POST responses;
reporting projections remain unchanged. SHA-256 is not anonymization; the hash
should remain internal. `event_id` is an additive field on raw legacy row responses.

## Deployment

Apply `20261121000000-add-download-event-id.js` before activating the new model/API.
It performs one MySQL ALTER adding nullable event_id/hash columns and a named
unique index. MySQL permits multiple NULLs in a unique index, so historical and
old-client rows remain valid. There is no backfill, timestamp conversion, or event
row update. Confirm actual schema, engine/version, migration history, table size
and DDL locking characteristics before deployment. Archived download migrations
have DATE/INTEGER and timestamp-column differences from the current model.

Rollback removes the index and two identity columns, preserving download rows
but permanently losing deduplication history. Roll application code back before
removing columns. The new code cannot run against the old schema. MySQL DDL is
not a normal transactional migration; the single ALTER avoids separate index and
column steps, but atomic DDL support remains dependent on the deployed engine/version.

Deduplication lasts while the row exists. Existing super-admin deletion can remove
an event and permit its UUID to be reused. This is not a separate immutable ledger.
No authentication, reporting metric, download-completion verification, alerting,
retry queue, dependencies or rate-control policy is introduced. Existing public
ingestion identity/location trust limitations remain. Database integration/migration
execution is intentionally excluded from this change's local tests.

## Geographic enrichment reliability

The subsequent reliability implementation uses bounded shared geocoding, process-local
resource protection, and sanitized telemetry; see [geocoding-reliability.md](geocoding-reliability.md).
Expected enrichment and operational enrichment-only country lookup failures permit an
insertion attempt with unresolved derived attribution. Actual persistence failures still
return failure, with a generic sanitized POST 500 body. Identity computation, normalization,
replay, conflicts and unique-index arbitration are unchanged. Derived geography never enters
the submitted fingerprint. Accepted unresolved rows replay unchanged and are not automatically
re-enriched after service recovery. The earlier deployment notes describe the identity change;
the later reliability work adds outbound rate protection without changing that identity policy.
