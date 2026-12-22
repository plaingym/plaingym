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
  `update`, which writes the row's number and issue date (empty cells keep the stored ones; on a current record
  with both empty it writes nothing). Revoked and rejected records are history and never duplicates.
* Rows match members only, so a staff profile with no linked member stays manual.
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
for a system actor). Each write audits `credential.record.added`, `renewed`, `updated` or `approved` with the
import's ID and the same fields as a record changed by hand (`recordAudit`), never the number.

* **Updating a pending record verifies it**, as approving a submission does (`areas/credentials/review.ts`): it
  becomes `current`, verified by the importer, audited `credential.record.approved`; the holder's current records
  of the type that expire on or before it give up their proof files (when it never expires, those issued on or
  before it; none when either has no issue date), and its own goes if its type deletes on approval. Its holder's review notice is queued in the
  chunk's own transaction (`context.enqueue`), under the same job and key as an approval in review: the worker sees it
  only once the chunk commits, a rollback (or a queue that fails) drops it with the chunk, and a chunk delivered again
  finds itself done, so it goes once; a system actor verifies nobody, so it queues none. In a later chunk than a
  record the same import wrote, the verified submission also gives up its file when that record would have taken it
  within one chunk (`takenOver`): a record the import created that renews it, or one it verified that approval
  replaces it with. The import's own records are those carrying the run's ID (`import_run_id`, set on each record
  the run creates or verifies; no foreign key, so runs are pruned as before, and it is never exported or sent to a
  client); one it created has the same `createdAt` and `verifiedAt`. A record it only updated, one that renewed
  another record, or one added or approved by hand meanwhile, by the importer or a colleague, takes nothing; a
  system actor verifies nobody, so its runs take nothing either. Records with no run ID, such as those a run wrote
  before the column existed, count as nobody's: their files are kept.
* **A later record renews.** A new record renews the holder's latest current record of the type that expires
  before it (when the new one never does, of those issued on or before it; none when either has no issue date):
  audited `credential.record.renewed` with `renews`, and
  that record gives up its proof file, as a renewal recorded by hand does (`records.ts`). Updates in a chunk run
  before its new records, so a submission an update verifies can be renewed by the same file, and its new records
  run by expiry date, so each renews the one before it whatever the file's order.
* **Files go after the commit.** `commit` clears the record's proof key and names the file in
  `context.releasedFiles`; the pipeline deletes it once the chunk's transaction has committed, and the hourly
  sweep takes any it misses.
