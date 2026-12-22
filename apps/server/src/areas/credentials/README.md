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
  requirements); of these, only the proof columns (**Proof files**), the self-submission column (**Submissions and
  review**), `warn` (`warnings.ts`), the reminder days and the reminder on the day, the check-in requirement
  (`checkin.ts`), and the promotion and coaching requirements (`requirements.ts`) have routes that set them so far.
* `credential_type_class_tags`: class tags a `tags` coaching requirement covers, deleted with the type or the tag.
* `credential_records`: one record of one type on exactly one holder, a member or a staff profile; number, issue and
  expiry dates, provider, reference, status (`pending`, `current`, `rejected`, `revoked`), proof key, who submitted
  and verified it, and `revision`. A renewal is a new row; the earlier one stays as history.
* `credential_reminder_sends`: one row per record and reminder step, unique, deleted with its record.
* `credential_settings`: one row per gym of gym-wide options; a gym without one reads the defaults.

A member, staff profile or type with records can't be deleted (no cascade): member erasure and deletion delete the
member's records first (deletion moves those a linked staff profile keeps before that; **Rules**, `erasure.ts`).

## Rules

* `state.ts` computes a record's state for a gym-zone day, never stored: `pending`; `current` through its expiry
  date; `expiring` within the type's window (its longest reminder day, else 30 days); `expired` after it. Revoked and
  rejected records have none. `bestRecord` picks a holder's standing: held, then pending, then expired, latest
  expiry first; with no record the state is `missing`. Both take the type's `judging` (its window, and whether it
  expires): a date a record kept from before its type stopped expiring is ignored, and the record stays current.
* `holders.query.ts` reads the best record and state of many holders and types on one date in one batch, in chunks
  of 1000. A member and the staff profiles linked to it share their records: a linked profile reads the member's
  and every profile's linked to it (`linkedIdentity` in `holders.query.ts`, which `records.ts` `holder()`,
  `submissions.ts` and `review.ts` use, and the batch's `identities()` reads the same way), so two profiles on one
  member see the same records. `asOfDay` counts only records issued on or before the day (or without an issue date),
  for a backdated promotion. `formerStaffProfiles` names the profiles whose login holds no staff role any more (a
  profile without a login is current), through the pure `formerFromRows`, which the report (joining profiles to roles in its one statement) and `recordHolders` both use. `recordHolders` decides which
  holder lists a record by the report's rule (its optional `memberStatuses` argument names the statuses that count, active and frozen by default): an active or frozen member holds a member type's records (kept on their
  row or on a profile linked to them), a staff type's go to a current profile (the one they sit on, else one linked to
  the member they sit on), and a type both hold goes to the member while listed, else to the profile; nobody else
  holds one, so it is left out.
* A record added for a staff profile linked to a member lands on the member. A member type takes member holders, a
  staff type takes staff profiles (or a member linked to one), and `both` takes either.
* Restricted types and their records reach only `credentials.restricted` (owner, admin). Every read drops them
  otherwise, and a restricted type's or record's ID answers 404, so a coach or front desk user never learns one
  exists. A restricted record refuses a number.
* Nobody below `credentials.restricted` checks their own or their household's credential: `refuseOwnCredential`
  (`own.ts`) answers 403 `own_credential` to recording or renewing one, editing a current one, approving a submission and
  attaching or removing the proof file of a current record, when the user sent it in, holds it (it sits on their staff
  profile or another profile linked to the same member), or it belongs to a member of a household the user has a portal
  login for, whatever that login's scope and whether or not it names a member, or to one of the household of the member
  the user's staff profile is linked to. Recording one for a holder the user sent
  that type in for is refused while the submission waits. They may still edit or revoke one that is waiting, attach a
  file to it, and reject it. Nor can they remove their own portal login; an owner, admin or
  colleague can (`members/household-users.ts`).
* A renewal names a decided record: one still `pending` answers 409 `renews_pending` and keeps its file for its reviewer.
* Each change runs in one transaction with `revisionGuard` where a revision is sent, and writes its audit row
  there: `credential.type.created|updated|archived|restored|deleted`, `credential.record.added|renewed|updated|revoked` (and `credential.record.moved` from member deletion and staff profile link edits, below).
  Record audit rows hold type, holder, status, dates and revision, never the number, provider or reference.
* A type with records is archived, not deleted (`in_use`). An archived type takes no new records.
* `erasure.ts` deletes a member's records and returns their proof keys; member erasure and deletion call it. Erasure
  on request removes every record, those on the staff profiles linked to the member included (a record made before the
  link stays on the profile). Deleting a member added by mistake first calls `keepStaffCredentials`: when a staff
  profile is linked to the member (the oldest by ID when several are), each record on the member of a `staff` or
  `both` type moves to that profile, in the deletion's transaction, with its proof file, reminder sends and revision
  history, under a row lock on the profile and the record, audited as `credential.record.moved` (before and after hold
  the record audit fields, so the holder change shows). Records of a `members` type are deleted as before. A moved
  record keeps its type, so a restricted one still reaches only `credentials.restricted`. The move itself is
  `moveStaffCredentials`, which the staff profile service also calls when an edit clears or changes a profile's
  member (`areas/staff/profiles.ts`): by default the old member's `staff` and `both` records move to the profile in
  the save's transaction, unless another profile stays linked to that member. For the `both` records the save may
  choose instead: `sharedCredentials` lists them on the profile's read, for a reader with `credentials.read`
  (restricted types only with `credentials.restricted`), and the save names every one of them as moving or staying.
  Under the row locks, names that aren't exactly the records that user may see now are refused with a 409
  `credentials_changed`, and nothing is saved; `staff` records, and any that user may not see, follow the default. The
  save locks the old member for update before the profile, as deletion does, so an unlink and a deletion of that
  member run one after the other, and a record being added lands before the check or after the save.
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
* `checkin.ts` sets a type's check-in requirement (`PUT …/checkin`: `requiredToCheckIn` and `checkInGraceDays`,
  revision-guarded, audited as `credential.type.updated`; turning it on stores `check_in_required_since`, turning it
  off clears it; a type holding only staff is refused) and judges it. `checkinShortfalls` lists the required types
  (on, not archived, holding members) an active member doesn't hold on a gym-zone day, with the day their grace
  counts from (the later of the requirement's day and the day after their latest expiry, else their join day) and
  the day it ends; restricted types count, whoever asks. `checkinRefusals` reads one row when the gym requires
  nothing, else the gym's zone and the shortfalls past their grace. The kiosk's `credentialStanding` (reason
  `credential`, naming no type), the staff standing read (`refusedCredentialNames`) and staff check-in in
  `areas/attendance` call it. In `types.ts`, an edit that leaves a type holding only staff turns its requirement off
  and clears `check_in_required_since`; a requirement still on restarts it at now when the type holds members again or
  is restored, audited with the requirement fields.
* `requirements.ts` sets a type's `required_for_promotion`, `required_to_coach` (`off`, `all`, `tags`) and its class
  tags (revision-guarded under the type's row lock, audited as `credential.type.updated` with the requirement fields
  and `classTagIds`). A tag not in the gym answers 404, checked before anything else in the body, so the
  cross-gym sweep always gets one. Then tags with an option other than `tags` are a 400 `tags`, and promotion needs a
  type that members hold, coaching one that staff hold (400 `holders` otherwise). An archived type requires nothing. Ranks and the schedule call its
  checks inside their own transactions: `unmetPromotionRequirements` and `unmetCoachRequirements` read through
  `readHolderStandings` on a gym-zone day (a held standing is `current` or `expiring`; no grace period; for a
  promotion only records issued by its day count, so a backdated one is judged as of that day), and
  `enforceRequirement` refuses with a 409 `conflict` whose details are `reason: ['credential_requirement']`,
  `typeNames` (the unmet types the actor may see, sorted) and `unnamed: ['true']` when a restricted type is unmet and
  the actor lacks `credentials.restricted`. With an `overrideReason` it writes `credential.requirement_overridden`
  instead (`requirement`, `typeIds` and the promotion or class) and returns the reason. A promotion's reason goes on the
  promotion's row, which the member's erasure clears, and its audit says only `hasReason`; a coach's, which names no
  member, is in the audit (`reason`). A change of a class's tags with the same
  coach on the same day checks only the types the change adds; moving it to another day checks them all again.
  `coachLapses` lists, for up to 200 sessions, the scheduled ones whose coach doesn't hold a required type on the
  class's day (the gym-zone date it starts, so a past class keeps the standing it had), restricted
  types left unnamed as above; it never changes a session. It reads through `unmetCoachingBySession`, the batch form
  the staff digest's coach section shares.

## Proof files

`proofs.ts` holds a record's photo or PDF of the card or certificate, as the member photo and waiver signature images
do: storage keys under the gym's prefix (`<gymId>/credentials/<recordId>/<uuid>`, a new key for every upload), read
only through the staff route, never a public or signed address.

* **Upload** (`PUT /api/credentials/proofs/{recordId}`, multipart `file` and `revision`): PNG, JPEG, WebP or PDF, at
  most 10 MiB, checked by its bytes, never its name or declared type (`checkProof`); a PDF also passes the display
  document check (no scripts, forms or attachments). The object is stored first, then the record names it in a
  transaction; a failed save releases the new object, and a replaced file is released after commit. Only a current or
  pending record of a type with `allows_proof` takes one, and never a restricted type. Another gym's record answers
  404 before the body is read. An upload or submission over 1 MiB counts in the app's limit on large uploads running
  at once (`largeUploadLimit`, `core/app.md`); one over it answers 429 with the `busy` reason, which the rate limits
  (20 proofs a minute for each gym, 10 submissions a minute for each network address) don't count, and one that arrives
  too slowly ends with 400 `too_slow`.
* **Read** (`GET /api/credentials/proofs/{recordId}`): the file inline, `private, no-store`, `nosniff`, and a
  sandboxed content security policy, as the waiver and display documents.
* **Retention** (`effectiveRetention`): each type's `proof_retention` is `keep` or `delete_on_approval`; the install
  setting `CREDENTIAL_PROOF_RETENTION` (`proofRetentionFromEnv`, read at start and passed to
  `configureCredentialProofs`) is `keep` (default), `delete-on-approval` (the choice the type panel starts from) or
  `always-delete-on-approval`, which makes every type delete on approval and refuses `keep` (`forced`). A
  staff-recorded record is approved when recorded, so under delete on approval it takes no file (`retention`).
* **Deletion**: `clearProof` clears the key, bumps the record's revision and audits `credential.proof.deleted` with a
  reason (`superseded`, `approved`, `rejected`, `revoked`, `removed`, `retention`) in the caller's transaction, and
  `releaseProofs` marks the object deleted after commit. A renewal clears the record it renews, and revoking a pending
  record clears its file as a rejection does (`revoked`; `records.ts`).
  `applyProofRetention` is the approval hook: in the approving transaction it clears the record's file when its
  retention deletes on approval. Switching a type to delete on approval clears its approved records' files, a hundred
  in its own transaction and the rest in the sweep. Turning `allowsProof` off clears none by itself: the files records
  hold stay until one of the paths above clears them, and the type panel says so.
* **Sweep** (`proofs.jobs.ts`, `credentials.proofs.sweep`, hourly): clears files that retention no longer keeps
  (rejected records; revoked ones a holder sent that were never checked, `submitted_by` set and `verified_at` null;
  approved ones of a deleting type, or every type under the forced mode), then marks deleted every
  object under the gym's prefix that no record names and that is over an hour old. That retries a delete that failed
  after commit and removes an upload whose save failed. It lists with `except` (the keys records name), so storage
  reads nothing for a file that is kept, however many there are. Erasure keeps its own release job (`members`).

## Reminders and the staff digest

Both are off until a gym turns them on, and neither ever names a restricted type.

* `reminders.steps.ts` (pure): a type's steps, largest first (its reminder days, and 0 for the day itself; none for
  a restricted, archived or non-expiring type), and the step a record is due on a gym-zone day: the smallest one it
  has reached, none before the first or after the expiry date.
* `reminders.ts`: the daily scan (`remind`) reads each reminding type's current records up to its longest step,
  keeps those that still decide their holder's standing (`holders.query.ts`, so a recorded renewal cancels the
  rest), and takes each due step in one transaction: it locks the record, refuses a step already taken and an
  earlier (larger) step after a later one, checks that someone can get it, inserts the `credential_reminder_sends`
  row, writes the `credential.reminder.queued` audit row and enqueues the send job with the same transaction. A
  taken row whose step couldn't have been due for the record's current expiry (the date now falls more than that
  many days after the gym day it was taken) was taken for an earlier date that staff moved in place, so the same
  transaction deletes it and the new date's steps go once each. The send job (`credentials.reminders.send`, notices
  lane) carries the expiry date its step was taken for and its `credential_reminder_sends` row id (`sendId`, optional
  for older jobs), and rereads the record. A different date drops it and, with the record locked, deletes that row
  unless an attempt under the old key may have reached the holder (a delivery state other than `not_accepted`), so the
  next scan can take the step for the new date, also when the date moved earlier. It rereads its
  type's steps and its standing, finds the recipient, renders in their language and sends through
  `createEmailDeliveries` under the key `credentials.reminder:<record>:<expiry date>:<step>`, so each date's step
  goes at most once (a job stored without the date keeps `credentials.reminder:<record>:<step>`). Audit rows are never read to decide.
* Who gets a reminder: the holder `recordHolders` gives the record, the one the digest and the report list it under.
  * A member holder: their own address else the household's, a minor's household address. A member type's record
    nobody is listed for still reaches the trial, visitor or prospect member it sits on (`waitingMemberStatuses`).
  * A staff holder: that profile's login, else the login of another current profile of the same member (the oldest);
    with neither, the member the record sits on, unless they are cancelled or erased.
  * Else, for a record on a staff profile (nobody is listed for it, or the member has no address, one that bounced or
    a status that gets no reminder, or member emails are off): that profile's login, else that of another current
    profile of the same member. Not when the member opted out of email, nor when the login's address is the one that
    bounced or, for a coach read at the household's address, opted out (`refused`, checked before the step is taken and
    again at send); never a former coach's, and never for a record on the member's row. This also covers a members'
    type left on a current coach's profile with no member linked (its type changed since), at that profile's login.
  * Nobody: no step is taken, so a later day can still send it.
* For a type that takes submissions the email links to the renewal form (`renewalUrl`): `/portal/credentials?member=…&type=…`
  for a member, `/admin/account?type=…` for a staff login, and for a member whose address is the login of a current
  staff profile linked to them (the portal sends a staff login to the admin without the query). Two readers have no page
  with the form, so get no link: any other member reminder read at a staff login's address (a parent who coaches), which
  says to send the new details to the gym for its staff to add on the member's profile; and a members' type at the login of
  a profile with no member, which reads as for a type that takes no submissions.
* `digest.ts`: `composeDigest` reads the four sections for a day in one transaction (expiring in 30 days, lapsed in
  the last 30, pending, and coaches of scheduled classes in the next 14 days who won't hold a credential the class
  requires, read through `unmetCoachingBySession` in `requirements.ts`, the check `coachLapses` makes, without
  restricted types). Each record is listed under the holder `recordHolders` gives it, the one the Credentials report
  lists it under: the records of a member type whose member isn't active or frozen (a trial, visitor or prospect, or a
  cancelled or erased member; the waiting section passes `waitingMemberStatuses`, so it keeps a trial, visitor or
  prospect member's submission), and a staff type's records with no current profile, are left out; a current coach linked to a cancelled member keeps the records sitting on the member. The run
  emails each staff login with `credentials.manage`, one message per address under
  `credentials.digest:<monday>:<address digest>`, and sends nothing while it is off or every section is empty.
* `reminders.jobs.ts` registers the scan (`credentials.reminders.scan`, daily `20 8 * * *`, batch lane), the send
  job and the digest (`credentials.digest`, `0 8 * * 1`, notices lane). Both schedules are per-gym cron jobs, so the
  jobs table's schedule cursors catch up a missed run. The runtime passes the email pieces once with
  `configureCredentialNotices({ jobs, settings, accounts, prepare })` (`prepare` gives the gym's mailer, origin and
  name, or null without email settings). Until then the scan and the digest do nothing while nothing is turned on,
  and fail while something is, so a missing wiring shows in the failed jobs.
* `reminders.routes.ts` and `digest.routes.ts`: the two option routes. Saving reminders on a restricted type or one
  that never expires is refused (`restricted`, `not_expiring`); turning them off is always allowed. The digest
  switch creates the gym's `credential_settings` row at revision 0. Each writes its audit row
  (`credential.type.reminders_updated`, `credential.settings.updated`).

## Submissions and review

A type with `allows_self_submission` (never a restricted one) takes records its holders send in. They arrive
`pending`, with `submitted_by` set, and count for nothing until approved (`state.ts` ranks a pending record below a
held one and never as current).

* `submissions.ts`: `checkSubmission` holds the rules every path shares: the type takes submissions and this holder,
  no earlier one of the holder and type is waiting (409 `pending`), a number only when the type has one, an expiry
  date exactly when the type expires, issue on or before expiry, and a proof file exactly when the type takes proof
  files. `createCredentialSubmissionsService` serves a staff user's own credentials (`own`: their staff profile, or
  the member it links to; a restricted record as status and dates only, and a restricted type with no record of it
  only to owners and admins) and their own submissions (`submitOwn`: one waiting is read on the same rows `own`
  reads, the profile, the member it links to and every other profile linked to that member, so one left on a
  profile from before its link still counts;
  the file is stored first, then the record is inserted under locks on the type, the member and the profile, with the
  rules checked again; a failed insert releases the file). `updateType` turns submissions on or off for a type.
* `portal/credentials.ts` (portal area) is the member side, through `forHousehold`: `credentials()` reads the
  household's non-restricted types, the grant's members' records without provider, reference, verifier or proof key,
  and which granted member and non-restricted type pairs have a pending submission on a linked staff profile (only the
  pair, never the profile's record), so `list` shows those types as waiting with no Send. Given the gym's day,
  `credentials(today)` also says which pairs a linked staff profile holds that day (an approved record not yet
  expired; a type that doesn't expire ignores a kept date), each with a second yes or no: whether every such record
  is expiring (within the type's window, the longest reminder day or 30). `ownCredentialsView` lets that hold outrank
  a member record that is missing, expired or pending, and an expiring one while the hold isn't (no deciding record then; the
  history and `waiting` still show): it reads `current` or `expiring` with `heldOnProfile`. Send is withheld only
  for a hold outside the window, so a reminder's link for an expiring record still opens the form.
  `submitCredential` inserts a
  pending record for a member the grant reads, under the same locks. One waiting is
  read by `credentialWaiting`, and one held by `credentialHeldOnProfile` (`current`, `expiring` or none), on the
  member and the staff profiles linked to it (only those answers leave the boundary), before the file is stored and
  again in the inserting transaction (a hold outside the window answers 409 with reason `held`); `submit` reads the types alone through `credentialTypes`, not
  the records or the pending join. An adult member
  submits for themselves, the payer for the household's children (`managesMember`); another household's member answers
  404. `keptForMembers` answers whether the gym has a type members hold that isn't archived (restricted types never
  reach it) with `keepsMemberCredentials`, which reads types only, no records; `GET /api/portal/context` reports it as
  `memberCredentials`, so the portal lists its Credentials page only then.
* `review.ts`: `list` (pending records, oldest first, at most 200; restricted ones only for
  `credentials.restricted`), `approve` (status `current`, verified by the reviewer now; clears the proof files of the
  holder's current records of the type it replaces, read with `holderRecordFilter` so a linked member's or profile's
  rows count: those expiring on or before it, or, when it has no expiry, those issued on or before it (none when either
  has no issue date), never one expiring later or not at all; then `applyProofRetention`) and `reject` (status
  `rejected` with a reason; its file is cleared). Each runs in one `withJobTransaction` with `revisionGuard`, audits
  `credential.record.approved|rejected`, and enqueues `credentials.review_notice` in the same transaction. A record no
  longer pending answers 409 `not_pending`; one whose expiry date no longer fits its type answers 409
  `expiry_required` or `no_expiry` until staff edit the date.
* `review.notices.ts` and `review.jobs.ts`: the notice job (lane `notices`) emails the holder in their language
  (`emails/credentials/submissions.ts`): a member through the member notice address rules (no email to an anonymized,
  opted-out or undeliverable address), a staff profile with no linked member at its user's sign-in email. The delivery
  key is the record (a record is reviewed once), so a retried job never sends twice. Without
  `configureCredentialReviewNotices` the job fails and is retried; without `configureCredentialReview` approving and
  rejecting answer `unavailable` and change nothing.

## Routes

| Route | Permission |
| :--- | :--- |
| `GET /api/credentials/types` | `credentials.read` |
| `POST /api/credentials/types`, `PATCH /api/credentials/types/{typeId}`, `POST …/archive`, `POST …/restore`, `DELETE /api/credentials/types/{typeId}`, `GET /api/credentials/settings` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `GET /api/credentials/members/{memberId}`, `GET /api/credentials/staff/{staffProfileId}` | `credentials.read` |
| `POST /api/credentials/records`, `PATCH /api/credentials/records/{recordId}`, `POST …/revoke` | `credentials.manage` |
| `GET /api/credentials/proof-options`, `GET /api/credentials/proofs/{recordId}` (the file) | `credentials.read` |
| `PUT /api/credentials/proofs/{recordId}` (upload), `DELETE /api/credentials/proofs/{recordId}` | `credentials.manage` |
| `PUT /api/credentials/types/{typeId}/proofs`, `PUT /api/credentials/types/{typeId}/submissions` | `settings.manage` |
| `GET /api/credentials/own`, `POST /api/credentials/own/submissions` (multipart) | `credentials.read` (the signed-in staff user's own) |
| `GET /api/credentials/submissions` | `credentials.read` |
| `POST /api/credentials/submissions/{recordId}/approve`, `POST …/reject` | `credentials.manage` |
| `GET /api/portal/credentials`, `POST /api/portal/credentials/submissions` (multipart) | member `credentials.self` (payer, member) |
| `PUT /api/credentials/types/{typeId}/warn` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `POST /api/credentials/warnings` (a read) | `credentials.read` |
| `PATCH /api/credentials/types/{typeId}/reminders`, `PATCH /api/credentials/settings/digest` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `PUT /api/credentials/types/{typeId}/checkin` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `PUT /api/credentials/types/{typeId}/requirements` | `settings.manage` (a restricted type also needs `credentials.restricted`) |
| `POST /api/credentials/coach-lapses` (a read) | `credentials.read` |

Every JSON route returns `Cache-Control: no-store`, the file `private, no-store`. `jobs.ts` registers the proof sweep,
which uses the storage passed to `configureCredentialProofs` and does nothing before the runtime passes one, and the
reminder, digest and review notice jobs. The reminder and digest emails are rendered by
`emails/credentials/reminders.ts`, the approved and rejected notices by `emails/credentials/submissions.ts`;
`emails/credentials/index.ts` registers no template.
