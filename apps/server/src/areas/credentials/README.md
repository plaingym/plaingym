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
  requirements); of these, only the proof columns (**Proof files**) and `warn` (`warnings.ts`) have routes that set
  them so far.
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
* The CSV import (`areas/imports/mappers/credentials.ts`) adds records on members and updates a member's records
  (including those on a staff profile linked to the member), never of a restricted type, with the same audit actions
  and an import ID.
* `warnings.ts` sets a type's `warn` option (revision-guarded, audited as `credential.type.updated` with `warn` in
  the before and after) and reads warnings for the members and staff profiles a screen lists, up to 500 of each per
  request, in one `forGym` transaction through `readHolderStandings`. A warning is a holder's standing other than
  `current` on a type with `warn` on that isn't archived and that the holder can hold (`typeApplies`: as adding a
  record decides, a member and a staff profile linked to each other count for both). A holder not in the gym answers
  404, like any route naming another gym's ID; an erased member has none; restricted types count only for
  `credentials.restricted`. Warnings never block.

## Proof files

`proofs.ts` holds a record's photo or PDF of the card or certificate, as the member photo and waiver signature images
do: storage keys under the gym's prefix (`<gymId>/credentials/<recordId>/<uuid>`, a new key for every upload), read
only through the staff route, never a public or signed address.

* **Upload** (`PUT /api/credentials/proofs/{recordId}`, multipart `file` and `revision`): PNG, JPEG, WebP or PDF, at
  most 10 MiB, checked by its bytes, never its name or declared type (`checkProof`); a PDF also passes the display
  document check (no scripts, forms or attachments). The object is stored first, then the record names it in a
  transaction; a failed save releases the new object, and a replaced file is released after commit. Only a current or
  pending record of a type with `allows_proof` takes one, and never a restricted type. Another gym's record answers
  404 before the body is read.
* **Read** (`GET /api/credentials/proofs/{recordId}`): the file inline, `private, no-store`, `nosniff`, and a
  sandboxed content security policy, as the waiver and display documents.
* **Retention** (`effectiveRetention`): each type's `proof_retention` is `keep` or `delete_on_approval`; the install
  setting `CREDENTIAL_PROOF_RETENTION` (`proofRetentionFromEnv`, read at start and passed to
  `configureCredentialProofs`) is `keep` (default), `delete-on-approval` (the choice the type panel starts from) or
  `always-delete-on-approval`, which makes every type delete on approval and refuses `keep` (`forced`). A
  staff-recorded record is approved when recorded, so under delete on approval it takes no file (`retention`).
* **Deletion**: `clearProof` clears the key, bumps the record's revision and audits `credential.proof.deleted` with a
  reason (`superseded`, `approved`, `rejected`, `removed`, `retention`) in the caller's transaction, and
  `releaseProofs` marks the object deleted after commit. A renewal clears the record it renews (`records.ts`).
  `applyProofRetention` is the approval hook: in the approving transaction it clears the record's file when its
  retention deletes on approval. Switching a type to delete on approval clears its approved records' files, a hundred
  in its own transaction and the rest in the sweep.
* **Sweep** (`proofs.jobs.ts`, `credentials.proofs.sweep`, hourly): clears files that retention no longer keeps
  (rejected records; approved ones of a deleting type, or every type under the forced mode), then marks deleted every
  object under the gym's prefix that no record names and that is over an hour old. That retries a delete that failed
  after commit and removes an upload whose save failed. Erasure keeps its own release job (`members`).

## Routes

| Route | Permission |
| :--- | :--- |
| `GET /api/credentials/types` | `credentials.read` |
| `POST /api/credentials/types`, `PATCH /api/credentials/types/{typeId}`, `POST …/archive`, `POST …/restore`, `DELETE /api/credentials/types/{typeId}`, `GET /api/credentials/settings` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `GET /api/credentials/members/{memberId}`, `GET /api/credentials/staff/{staffProfileId}` | `credentials.read` |
| `POST /api/credentials/records`, `PATCH /api/credentials/records/{recordId}`, `POST …/revoke` | `credentials.manage` |
| `GET /api/credentials/proof-options`, `GET /api/credentials/proofs/{recordId}` (the file) | `credentials.read` |
| `PUT /api/credentials/proofs/{recordId}` (upload), `DELETE /api/credentials/proofs/{recordId}` | `credentials.manage` |
| `PUT /api/credentials/types/{typeId}/proofs` | `settings.manage` |
| `PUT /api/credentials/types/{typeId}/warn` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `POST /api/credentials/warnings` (a read) | `credentials.read` |

Every JSON route returns `Cache-Control: no-store`, the file `private, no-store`. `jobs.ts` registers the proof sweep,
which uses the storage passed to `configureCredentialProofs` and does nothing before the runtime passes one.
`emails/credentials/` registers nothing yet.
