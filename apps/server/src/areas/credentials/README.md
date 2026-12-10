<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credentials

A gym's credential types and each holder's records, with their history. The user guide is
[`docs/credentials.md`](../../../../../docs/credentials.md); this page is for contributors.

## Tables

All five have forced gym RLS and composite gym references, and are in the owner's full data export
(`export.catalog.ts`), restricted records included.

* `credential_types`: name (unique among types not archived), holders (`members`, `staff`, `both`), `has_number`,
  `expires`, `validity_months`, `restricted` (fixed at creation; a restricted type has no number, no proof and no
  self-submission, enforced by a check), `archived_at` and `revision`. The table also holds the per-type option
  columns with their defaults (proof, self-submission, reminder days, warnings, check-in, promotion and coaching
  requirements); no route sets them yet.
* `credential_type_class_tags`: class tags a type names, deleted with the type or the tag.
* `credential_records`: one record of one type on exactly one holder, a member or a staff profile; number, issue and
  expiry dates, provider, reference, status (`pending`, `current`, `rejected`, `revoked`), proof key, who submitted
  and verified it, and `revision`. A renewal is a new row; the earlier one stays as history.
* `credential_reminder_sends`: one row per record and reminder step, unique, deleted with its record.
* `credential_settings`: one row per gym of gym-wide options; a gym without one reads the defaults.

A member, staff profile or type with records can't be deleted (no cascade): member erasure and deletion delete the
member's records first.

## Rules

* `state.ts` computes a record's state for a gym-zone day, never stored: `pending`; `current` through its expiry
  date; `expiring` within the type's window (its longest reminder day, else 30 days); `expired` after it. Revoked and
  rejected records have none. `bestRecord` picks a holder's standing: held, then pending, then expired, latest
  expiry first; with no record the state is `missing`.
* `holders.query.ts` reads the best record and state of many holders and types on one date in one batch, in chunks
  of 1000. A member and the staff profiles linked to it share their records.
* A record added for a staff profile linked to a member lands on the member. A member type takes member holders, a
  staff type takes staff profiles (or a member linked to one), and `both` takes either.
* Restricted types and their records reach only `credentials.restricted` (owner, admin). Every read drops them
  otherwise, and a restricted type's or record's ID answers 404, so a coach or front desk user never learns one
  exists. A restricted record refuses a number.
* Each change runs in one transaction with `revisionGuard` where a revision is sent, and writes its audit row
  there: `credential.type.created|updated|archived|restored|deleted`, `credential.record.added|renewed|updated|revoked`.
  Record audit rows hold type, holder, status, dates and revision, never the number, provider or reference.
* A type with records is archived, not deleted (`in_use`). An archived type takes no new records.
* `erasure.ts` deletes a member's records and returns their proof keys; member erasure and deletion call it.

## Routes

| Route | Permission |
| :--- | :--- |
| `GET /api/credentials/types` | `credentials.read` |
| `POST /api/credentials/types`, `PATCH /api/credentials/types/{typeId}`, `POST …/archive`, `POST …/restore`, `DELETE /api/credentials/types/{typeId}`, `GET /api/credentials/settings` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `GET /api/credentials/members/{memberId}`, `GET /api/credentials/staff/{staffProfileId}` | `credentials.read` |
| `POST /api/credentials/records`, `PATCH /api/credentials/records/{recordId}`, `POST …/revoke` | `credentials.manage` |

Every route returns `Cache-Control: no-store`. `jobs.ts` and `emails/credentials/` register nothing yet.
