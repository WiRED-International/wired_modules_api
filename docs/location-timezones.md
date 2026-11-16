# Explicit location timezones

The additive `20261115000000-add-time-zone-to-locations.js` migration adds nullable
`locations.time_zone`, without a default or backfill. It must precede activation
of this model/API version. No existing database was migrated during implementation.

Super Admins must select a valid IANA `time_zone` when creating a location.
For example, `Africa/Nairobi`, `America/Chicago`, or `UTC`. Missing, null, blank,
invalid, numeric offset, and abbreviation values are rejected with HTTP 400.
Numeric `Etc/GMT` offset aliases are also rejected. Validation uses Luxon/Intl
and therefore depends on the IANA timezone support in the deployed Node runtime.

On update, omitting `time_zone` leaves the stored value untouched, including legacy
nulls. A valid supplied identifier replaces the stored value. A legacy record may
also retain an explicitly supplied null, so read/edit round trips remain compatible.
Once configured, a timezone cannot be cleared to null through this API; supply a
valid replacement instead. Country and parent changes never infer or alter a
location's timezone, and changing a parent's timezone never changes a child's.

List and create/update responses expose the stored `time_zone` directly, preserving
all pre-existing fields, list/pagination shapes, and role permissions. There is no
`timezone_resolution` metadata, country mapping, geographic lookup, inheritance,
server/browser default, or automatic assignment. Legacy nulls remain readable.

Existing hierarchy checks remain: country and direct parent existence, same-country
ancestry, self/ancestor cycle prevention, and country consistency with children.
Checks read only the selected ancestry and, when changing country, count conflicting
immediate children. No catalogue-wide query, explicit row locking, or transaction
is introduced. These application checks are not a concurrency guarantee against
simultaneous hierarchy edits; the existing database foreign keys protect references,
not cross-row country consistency or cycles. Live database behavior is untested.
The existing PUT required fields and omitted-parent-clears-parent behavior remain.

Exam creation, assignments, scheduling, sessions, UTC timestamps, and frontend code
are unchanged. Later exam integration must handle legacy null location timezones
explicitly; it is not implemented in this step. Existing create-location clients
must supply `time_zone` before using the revised POST contract.
