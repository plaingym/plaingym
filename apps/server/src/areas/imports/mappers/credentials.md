<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credential CSV mapper

`credentialsMapper` imports credential records (`areas/credentials/`) on existing members through the default
CSV pipeline. The upload, preview, start, progress and errors routes and the pipeline job need no extra
registration. The user guide is `docs/importing.md`, **Credentials columns**.

## Rows

`credentials.parse.ts` reads one row without gym data: the member's identity (email, or both names with a
date of birth; a name alone is refused), the type (`credentialType`, a name or an ID), `credentialNumber` (at
most 100 characters), `issuedOn` and `expiresOn` as real `YYYY-MM-DD` dates, not issued after expiry.

`analyze` resolves each row in the chunk's read transaction:

* Members match like the memberships mapper: folded email or folded last name finds the candidates, and every
  supplied identity field must match. Anonymized members never match; several matches are an error.
* Types match by ID (in either case) or by case-folded name among the gym's types that aren't archived. A restricted type is a
  row error (`restrictedType`) whatever else the row says, so a background check never comes from a file. A
  number on a type without one, a missing expiry on an expiring type and an expiry on a type that doesn't
  expire are row errors. A staff-only type needs a member linked to a staff profile.
* A live (current or pending) record held by the member, directly or on a staff profile linked to them, with
  the same type and expiry date is a duplicate, and the pipeline's policy decides: `error`, `skip`, or
  `update`, which writes the row's number and issue date (empty cells keep the stored ones; with both empty it
  writes nothing, and a pending record stays pending). Revoked and
  rejected records are history and never duplicates.
* Within the file, the first row for a member, type and expiry date wins and later ones are `duplicate`
  errors, also when they name the member another way or sit in another chunk; rows with a field error never
  count as the first.
* The preview row shows the matched member's name (`member`), the type's stored name and the IDs and
  revisions the commit checks.

## Commit

Each commit handles at most 100 rows in the same transaction as its analysis. It locks the members
(`FOR UPDATE`, the order erasure uses, so concurrent imports of one member queue), the types (`FOR SHARE`, as
adding a record by hand does) and the members' live records, then checks again: an erased member, a changed,
archived or restricted type, a lost staff link or a changed record throws `RevisionConflictError`, so the chunk
fails with no rows written. A create whose record already exists by then (a replay, or another import) is
skipped. New records are `current`, on the member (never a staff profile), verified by the importing user (none
for a system actor). Each write audits `credential.record.added` or `credential.record.updated` with the
import's ID and the same fields as a record changed by hand (`recordAudit`), never the number.
