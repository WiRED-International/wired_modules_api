# Downloads reporting (Phase 1)

Both `GET /api/downloads/report/summary` and `GET /api/downloads/report/events`
require a valid JWT and numeric `roleId: 3` (Super Admin). Responses use
`Cache-Control: no-store`. Existing map, detail, recording and deletion contracts
remain unchanged. These metrics count **reported download events**, not completed
file transfers or unique users.

## Shared filters

- `start_date`, `end_date`: strict `YYYY-MM-DD` UTC calendar dates. Both dates
  are inclusive: SQL uses `download_date >= start midnight` and
  `download_date < midnight after end_date`. Same-day ranges are valid.
  Missing bounds are unbounded; reversed/invalid dates return 400.
- `country_id`, `module_id`, `package_id`: positive integer IDs. Module IDs are
  internal `modules.id` values. All supplied filters are combined with AND.
- `country_code`: two letters, normalized to uppercase, matched against the
  event's stored country code. No historical country reconciliation is attempted.
- `sort_dir`: `ASC` (default) or `DESC`, case insensitive.

`period` returns `timezone: "UTC"`, `start_inclusive` and `end_exclusive` as
Unix seconds (null for an omitted boundary). Dates filter the existing integer
`download_date`, which normally represents tracking receipt time. No timestamps
are changed. Unknown query parameters are ignored.

## Summary

`sort_by`: `count` (default), `country`, `module`, or `package`. Stable ties use
stored country ID/code, module ID and package ID, ascending. Summary groups are
not paginated; pagination parameters do not affect totals.

The database groups on stored country ID/code, module ID and package ID, with
left joins for current titles and country names. Each event appears in exactly
one group. `event_type` is `module`, `package`, `module_and_package`, or
`unattributed` (possible historical malformed data). A both-ID event is counted
once in its combined bucket; do not add it again to independent resource totals.
Different stored codes can produce distinct groups for the same country ID;
this preserves inconsistent historical attribution rather than silently fixing it.

Response fields:

- `metric: "reported_download_events"`, `period`, `total_records` (sum of all
  matching database group counts, independent of pagination).
- `unknown_country_events`: events without a resolved Countries association,
  including code-only/unresolved countries. A supplied code is retained for display.
- `missing_coordinate_events`: events missing either coordinate. This overlaps
  with unknown-country counts and must not be added to them.
- `groups`: country `{ id, code, name, resolved }`, module/package
  `{ id, title }` or null, `event_type`, and `reported_download_events`.

All matching events are included even without coordinates. Country code/name
prefer the joined current country; unresolved country codes fall back to the
stored value. Missing/deleted module titles remain null while stored IDs are
retained where available. Empty reports have zero totals and an empty group array.

## Events

`page`: positive integer, default 1. `page_size`: 1–100, default 25.
`sort_by`: `download_date` (default), `id`, `country_id`, `module_id`, or
`package_id`. All sorts add ascending ID as a tie-breaker unless already sorting
by ID. Invalid filters, sorts or pagination return 400.

Response: `metric`, `period`, `total_records`, `page`, `page_size`,
`total_pages`, and `records`. Each record contains only `id`, Unix-second
`download_date`, `event_type`, and country/module/package objects as above.
No user identifiers, profile fields, emails or precise coordinates are returned.
An empty dataset has `total_pages: 0`; pages beyond the last return an empty
record list while retaining the total count.

## Limits

Country values are reported/derived tracking data, not verified device location.
No attribution below country level, unique-user metric, alerts, dependencies,
schema migrations, or historical cleanup is introduced. Titles reflect current
catalog records. Summary transfers grouped rows rather than individual events;
very high group cardinality can still require future limits/rollups. Event count
and page reads can observe concurrent ingestion between their SQL queries.
Production query plans/index needs should be measured separately. Existing
public ingestion and its data-quality limitations are unchanged.
