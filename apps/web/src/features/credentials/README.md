<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credentials screens

* `settings.tsx`: **Settings → Credentials** (`settings.manage`): the gym's types with their core fields, archived
  ones on request, add, edit, archive, restore and delete (a type with records is archived instead).
  `type-editor.tsx` is the type dialog; restricted is offered only when a type is added.
* `member-tab.tsx`: the member profile's **Credentials** tab (`credentials.read`) and a staff profile's section in
  the staff page's profile dialog. `useCredentialTypesListed` keeps both out until the gym has a type the person may
  see; the tab registers it as its `listed` hook.
* `holder-panel.tsx`: one holder's credentials with their state badges (`state-badge.tsx`), record details and
  history, and add, renew, edit and revoke for `credentials.manage` (`record-dialog.tsx`). A staff profile linked to a
  member shows the member's records. While a submission waiting for review decides the standing, **Renew** names the
  current record before it, or **Add** shows when there is none. A number or expiry date a record kept from before its type stopped taking it
  isn't shown here or in `own-credentials.tsx`. Each credential is headed `h3`, or `h4` where the caller passes
  `headingLevel` (the staff profile's section, under its own `h3`).
* `api.ts`: the client and react-query keys; every read its client makes sits under `['credentials', gymId]`.
* `proofs.ts`: proof files. The install's setting (`useProofOptions`), the record dialog's file field
  (`staffAttaches`: a type that takes files and keeps them once approved, or a record waiting for review), the
  upload (a PDF as it is, a photo redrawn as a JPEG first, which drops its metadata) and removal, and `proofUrl`, the
  staff route `ProofLink` in `record-dialog.tsx` opens in a new tab. A file is sent after its record saves; a refused
  file leaves the record saved and the notice says why.
* `options/retention.type.tsx`: the type editor's **Proof files** panel (whether staff attach a file, and keep or
  delete it once approved). A type that takes no file yet starts from the install's choice; under the install's forced
  mode the choice shows fixed; a restricted type shows that it takes none. Turning files off on a type in use says the
  files its records hold stay.
* `warning-badge.tsx`: credential warnings where staff act on a person. `useCredentialWarnings` reads every holder a
  screen lists in one `POST /api/credentials/warnings` (under `['credentials', gymId, 'warnings', …]`), and only once
  the cached types list (`credentialKeys.types`) shows a type with warnings on; until then no screen asks. The member
  profile's erasure panel reads the same list (archived types included) and, once the gym has any type, adds the
  credential records and proof files to its warning and its confirmation; erasing stays off until that read answers,
  with a retry after a failed one.
  `MemberCredentialWarnings` and `StaffCredentialWarnings` badge one holder, and rows that pass the same `batch` share
  that one read: a screen builds its batch once per render with `warningBatch(ids)` (deduplicated and sorted) and hands
  it to every row. The server refuses a batch naming a holder no longer in the gym (404), so the read then halves that
  batch until the missing holder stands alone and the rest keep their badges; a part that fails otherwise shows none,
  and the read fails only when no part answered. `refreshCredentials` reads the gym's credentials
  again after a change to which types apply to whom: the staff list calls it when a save links or unlinks a member,
  and the member profile after erasing or deleting a member. A failed read, or a tree without the app's query client,
  shows nothing: warnings never block.
  Used on the member profile, the staff list, a class roster and its check-in result, the ranks ready list and
  promotion form, and the schedule's coach selects and cover. The kiosk never shows them.
* `options/warn.type.tsx`: the type editor's **Warnings** panel, which turns a type's `warn` on or off.
* `type-draft.ts`: `useTypeDraft`, the values the type editor's core fields and each of its option panels edit. After a
  save it sends the revision the save returned until the types reload; when the type reloads at another revision and
  the form holds no unsaved edit, it shows the new values. An edit in progress keeps the revision it started from if
  the reload changed the values it edits, so saving it answers a conflict; if the reload left them alone (a save in
  another panel), it moves to the new revision.
* `options/checkin.type.tsx`: the type editor's **Check-in requirement** panel, which turns `requiredToCheckIn` on or
  off and sets its grace period in days; a type holding only staff gets a note instead. Staff check-in's reason
  dialog lives with the roster in `features/attendance/panels.tsx`.
* `options/requirements.type.tsx`: the type editor's **Requirements** panel: required for promotion (a type members
  hold) and required to coach, off, for all classes or for chosen class tags (a type staff hold). The tag picker reads
  the first page of the gym's tags (and on until the type's own are named) and searches the rest by name.
* `requirements.tsx` and `requirements.api.ts`: what the ranks and schedule screens use when a requirement refuses
  them. `requirementErrorOf` turns a 409 `credential_requirement` into a `CredentialRequirementError`;
  `RequirementOverride` shows the refusal (the type names, or only "doesn't meet the requirements" when a restricted
  type is unmet for a reader who may not see it) with the reason field that lets staff go ahead; `withOverrideReason`
  adds the reason to a request. `ClassCoachLapse` badges a class whose coach lapsed after assignment, from
  `POST /api/credentials/coach-lapses` (`credentials.read`; nothing without a query client or on a failed read).
* `options/submission.type.tsx`: the type editor's **Sent in by holders** panel; a restricted type shows that it
  takes none.
* `submissions.ts`: the staff client for submissions (own credentials, sending one in as multipart, the review list,
  approve, reject, the type switch) and the refusal reasons in words. `submit-dialog.tsx` is the form a holder sends
  one in with (number, dates suggested from the type's validity, and a photo or PDF prepared as `proofs.ts` does).
  `own-credentials.tsx` lists a holder's credentials as they read them, shared by the two pages below.
* `portal-page.tsx`: the portal's **Credentials** page (`credentials.self`), registered as a portal nav entry and
  page; each household member the login reads, and a form where the server says one may be sent. The menu lists it
  only while the portal context says `memberCredentials` (the gym has a type members hold, not archived and not
  restricted); the page still opens when reached directly. A reminder email's link (`?member=…&type=…`) opens that
  member's form for the type once the page has loaded, when it may still be sent.
* `account-panel.tsx`: **My credentials** on a staff user's account page (`features/account/page.tsx`), shown only
  when the gym keeps a credential the user holds or could; a restricted one as status and dates. A reminder's
  `?type=…` link opens that type's form the same way (`linkedCredential` in `submissions.ts`).
* `review.tsx`: **Credentials to review** (`/admin/credentials/review`, linked from Settings → Credentials while a
  type takes submissions or any submission waits) and the approve and reject dialog, which the holder panel also
  opens for a waiting submission. A refused approval for an expiry date the type no longer fits says how to fix it;
  the holder panel's waiting submission has its own **Edit**, and the record dialog shows an expiry date a type that
  stopped expiring kept, so staff can clear it. `CredentialsToReviewLink` ("Credentials to review (n)", on the Members list) and
  `useWaitingSubmissions` count the waiting submissions the user may read from the review list's own read, so a
  restricted type's count only for owners and admins; with none waiting they show nothing.

## Option slots

`options.ts` gathers panels from two globs, so a later option adds one file and touches nothing else here:

* `options/<name>.type.tsx` default-exports a panel shown in an existing type's editor, below the core fields, with
  `{ type, client, saved }`.
* `options/<name>.gym.tsx` default-exports a panel shown under the type list, with `{ settings, types, client, saved }`;
  the section reads `/api/credentials/settings` only when such a panel exists.

A file may also export `order` (lower first, then by file name). Call `saved()` after saving to reload the types.

Options today:

* `options/tile.gym.tsx` (**Dashboard tile**): turns the dashboard's credentials tile on or off with
  `PUT /api/credentials/settings/dashboard-tile` against the options' revision; off by default. A conflict says the
  options changed and reloads them. The tile and the Credentials report it links to live in `features/dashboard/` and
  `features/reports/`.
* `options/reminders.type.tsx`: **Expiry reminders**, the days before expiry (up to five, typed as `30, 7`) and the
  reminder on the day; a restricted type and one that never expires show why they have none.
* `options/digest.gym.tsx`: **Weekly staff digest**, one switch.
