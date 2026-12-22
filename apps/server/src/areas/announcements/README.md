<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Announcements

Owners and admins use `announcements.send` for all six endpoints:

| Method and path | Result |
| --- | --- |
| `POST /api/announcements/preview` | Eligible recipient count; with a text, the text recipient count, segments and the remaining daily text cap |
| `POST /api/announcements/test` | One test to the authenticated sender's login email |
| `POST /api/announcements/test-sms` | One test text to the supplied `testTo` phone, counted against the daily cap |
| `POST /api/announcements/send` | Confirm and queue an announcement |
| `GET /api/announcements` | Newest-first paginated history and outcome counts |
| `GET /api/announcements/{announcementId}` | One announcement and its counts |

Drafts have a subject (1–150 characters, no newlines), plain text body (1–10,000
characters), and optional `audience` with `statuses` and `programIds`. Statuses
default to active, trial and frozen. An empty program list means every program;
otherwise a member must hold a rank in one of the selected programs. Foreign or
missing program IDs return 404. Preview and confirmation return `conflict` with
`error.details.reason: ['disabled']`, `['no_smtp']`, or `['no_origin']` when member
email is off, SMTP is unconfigured, or the gym has no canonical HTTPS origin.
Test mail bypasses the member switch, carries a test marker
and an inert unsubscribe line, and accepts no caller-supplied recipient.

Drafts may also include `sms: { body }`. The server prefixes the gym name and
appends the opt-out line in each recipient's language (`Reply STOP to opt out` in
English; the word STOP stays in every language); the complete text must fit within
480 UTF-16 code units with the opt-out line of every shipped language, not only the
recipients' current ones, so a reader who switches language before a deferred text
goes out still gets one within the limit. Else preview and confirmation return
`invalid_request` with `error.details.reason: ['sms_too_long']` and nothing is
queued. Delivery prefixes the gym's current name. If a rename since confirmation
makes a text too long, that text goes out with the name it was checked with, which
the text job's payload carries (`checkedGymName`). A job queued without it, by an
earlier release, fails such a text as `not_accepted` without taking a daily slot.
Preview includes `smsRecipientCount` and `smsSegments`, the most segments
any of those recipients' texts takes (with none yet, the gym's language), using the
shared GSM-7/UCS-2 counter, including escape characters and surrogate pairs.
Preview also returns `smsLanguages`: for each language that has at least one text
reader, the number of phones and the segments their text takes (`smsSegments` is the
largest; the list is empty with no phone yet).
It also returns `smsCapRemaining` and `smsCapDay`. Texts would start today, or tomorrow
at 08:00 after 21:00 in the gym timezone, and `smsCapRemaining` is how many more texts
the daily cap allows on that gym-local day: the cap minus the day's `sent`, never below 0,
as `takeSmsSlot` decides. The read takes no slot and writes nothing.
Text recipients require announcements consent and a valid normalized member
phone; notices consent and email unsubscribe preferences do not qualify or block
them. One recipient group represents each phone, with consenting member IDs
snapshotted at confirmation. Text consent, phone and audience are checked again
at delivery. The text test uses the entered number directly, bypassing member
consent and quiet hours, but consumes the gym's daily cap. It refuses a too-long
text as preview does, before it takes a slot.

`announcements.send-sms` is a separate batch job. Email sends immediately; texts
send only from 08:00 inclusive to 21:00 exclusive in the current gym timezone.
Outside this window, including a batch crossing 21:00, a transactional enqueue
sets `runAt` to the next 08:00 and records `smsScheduledFor`. Shared time helpers
handle clock changes. The window is also checked in `MemberSms`'s cap transaction
before a slot is taken, and again at the provider boundary for slow preparation
crossing 21:00. Provider credentials and the gym settings are read once per page
of 25 recipients; the switch, cap, timezone and country are read again under
lock in each text's cap transaction. A page that starts with texts off or no
provider reads both again for each text instead, so texts turned on mid-page
send the page's remaining rows. When reading the provider throws (a database
error), the error is logged, each of the page's texts fails as not accepted and
the send completes; the job doesn't retry. Stored credentials that can't be
decrypted read as no provider, so those texts are skipped as `no_provider`. Independent
`announcement_sms_recipients` rows and persisted SMS counts (written after each
page, before a deferral, and when a text throws mid-page, before the job fails)
leave email outcomes unchanged. `smsCompletedAt` marks text completion, independently of the email
`status`.

Text reservations use `announcement-sms:<announcementId>:<recipientRowId>` and
a keyed phone digest under the announcement lock. Existing member-keyed
reservations still prevent replay. Member delivery uses `MemberSms` with kind
`announcements`. Suppression and failures record safe reason codes only. Erasure
and deletion remove a departing member from a shared recipient group and clear
the transport digest. A pending group keeps its phone digest for the remaining
members. Erasure clears the snapshot digest when the last member leaves, while
hard deletion removes the empty group. Accepted or uncertain attempts never send
again after a crash.
Recovery retries exhausted SMS jobs with their original scheduled key.
Gym CSV exports include the announcement's text body, counts and schedule;
per-phone recipient groups remain operational send state, like email recipients.
The service accepts `sms: { resolver, phoneDigest }`; runtime composition must
supply both to enable text delivery. Job registration is in this area's barrel.

Confirmation also requires `confirm: true` and a UUID `sendGeneration`. Keep that
generation across double clicks and network retries; use a new one for another
announcement. It is stored as `send_generation`, unique within its gym, separately
from the app-generated UUIDv7 announcement ID. Existing announcements retain their
ID as their generation when upgraded. A replay returns the same row even if the
switch, SMTP or origin has since become unavailable;
reuse with different content, audience or sender conflicts. The announcement,
recipient rows (inserted in chunks of 100), audit, and idempotent job commit in one
transaction. The job uses the batch lane and its existing per-gym concurrency cap.

Each normalized address (trimmed and lower-cased) occurs once. The stored generated
`members.email_address` column trims ECMAScript whitespace, including tabs and
non-breaking spaces, using the same character set as the JavaScript normalizer.
Announcements and cancellation notices read the address from that column, so
PostgreSQL's `lower()` is the only case folding they group by. The
`(gym_id, email_address)` index supports address-group reads under forced RLS;
the original email and member write paths are unchanged. Any member at an
address with `email_opt_out`, `announcement_opt_outs`, or undeliverable email blocks
the whole address, even when that member is outside the selected status/program
audience. Erasing or deleting a member who had opted out passes the opt-out to the
household's remaining members at the address (`keepAnnouncementOptOut`, `erasure.ts`).
A member ends their own on the unsubscribe page; staff clear a household's at the address
from a member's profile (`areas/members/README.md`), and never set one.
Anonymized members and missing addresses are excluded. Confirmation
fixes the recipient member IDs. Delivery reloads those members' current addresses,
statuses, ranks and preferences; it never adds newly eligible members.

The worker reads pending recipients in chunks of 25. It prepares the gym's mailer,
origin and name once per run, before reserving anyone, so a setup failure leaves
every recipient pending for the job retry. A short announcement-row lock
serializes reservations across workers. Each reservation has an identifier-only
`email_deliveries` key and a request digest of announcement ID plus normalized
destination. Comparing these durable digests prevents duplicates when addresses
converge, including after an earlier recipient changes their address. The digest
is not a readable address. A member's erasure clears the digests of their
announcement, cancellation notice and restore notice rows in the same transaction
(`forgetErasedAddressDigests`, `erasure.ts`), so another member still at that
address could get a copy of an announcement that is still being sent.
Announcement keys are cleared with an UPDATE subquery over the member's
recipients. Matching shared-address digests are also cleared on other recipients
of those announcements and on cancellation and restore notices keyed by another member.
SQL computes the same JSON/sha256 digest as the sender over the indexed delivery
key ranges, using the member's stored normalized address before it is removed;
erasure does not load cancellation history into JavaScript.
Reservation and `issueUnsubscribeLink` commit together.
The worker renders before reserving, using a fresh random unsubscribe token that
only becomes usable when the reservation commits. It reads eligibility once per
recipient, after rendering, including all members at the exact normalized address
and ranks only for those loaded members. The digest lookup uses the
`(gym_id, command_digest)` index. It then sends through `MemberEmail` outside the
transaction, which rechecks the switch, current member address and global flags.
The recipient's own HTTPS unsubscribe URL appears in the HTML, plain text and
`listUnsubscribe` transport field. The shared React Email layout identifies the
gym and supplies the linked footer (inert for test copies); text is escaped and
only HTTP(S) body URLs become links.

A live reservation defers to a job retry; after the email module's ten-minute
in-flight window it counts as failed/unknown. An accepted reservation repairs the
recipient to sent after a crash. Unknown and definitely rejected attempts both
count as failed and are never resent by this announcement. Turning off the switch
skips unreserved recipients as disabled. Once every recipient is decided, including
an empty audience, the announcement becomes sent; failed/skipped counts still
describe its outcomes. Every decision and completion is audited without message
content, addresses, or tokens.

`createAnnouncementRecoveryJobs` (`recovery.ts`) exports the per-gym
`announcements.recover` schedule for runtime registration, every 15 minutes in the
batch lane. It scans sending announcements and cancelled sessions whose start is
still in the future in pages of 100 and asks the
queue for their exhausted send jobs. It resets only failed jobs through
`retryFailed`, keeping the original job ID, key, payload, recipient snapshot and
note. A sending announcement with no pending recipients is also eligible, so an
interrupted completion write can finish. Queued, running, completed and missing
jobs are left alone; recovery never enqueues a replacement.

Recovery waits at least 15 minutes after exhaustion, doubling that delay after
each audited reset to a 24-hour cap. Once at the cap, a persistently broken send
can recover at most once per day after exhaustion. The queue's atomic reset
prevents concurrent sweeps from resetting the same failure twice. Reset audits
contain identifiers and the delay, without content or addresses. Recipient
decisions and durable email delivery keys remain unchanged, so accepted, unknown,
failed and skipped recipients are not mailed again. The same recovery policy
applies to class-cancellation notices, retaining their original roster and note,
but notices for sessions that have started are never reset. For a cancelled session
it looks up only the current cancellation's job, by the key its restore count scopes
(below); a job from a cancellation before a restore would send nothing. The reset and audit
are separate commits: if the audit write fails, that reset does not increase the
next backoff delay.

Database checks keep `sent` paired with a completion timestamp and require reasons
only for failed/skipped recipients. The expansion migration normalizes unchecked
legacy pairs before applying those checks, preserving recipients and message content.

`core/runtime.ts` calls `configureAnnouncements(createAnnouncementsService(...))`
with the job queue, `createSmtpResolver`, a gym mailer, canonical HTTPS gym origin,
and a trusted authentication lookup `senderEmail(gymId, userId)` (the account
service's `userEmail`). The lookup returns that staff user's login address, never a
member address or a request field. Demo
composition sets `demoMode: true` and passes `demoEmailFor` from the demo runtime:
neither SMTP resolution nor the production mailer is called. Missing demo outbox
wiring fails closed. Until `configureAnnouncements` runs (a test app without the
runtime), the routes answer 503.

The unsubscribe service and public signed-link pages retain the independent,
one-member announcement preference. They do not change the member's global email
opt-out or suppress transactional mail.

## Languages

An announcement's subject, body and text are sent as the gym typed them. What
frames them follows each recipient: the email's footer, unsubscribe line and
`lang`, and the text's opt-out line. Class cancellation and restore notices are
written entirely in the reader's language, with dates and times in their format
(English with no country keeps the ISO date).

The language of an address or phone is chosen in `areas/members/reader-language.ts`.
An email to a household's billing address follows its single adult there
([`areas/members`](../members/README.md)). Otherwise, when one of the members
there chose a language (their own, else the one their lead chose on a public form),
a payer among them decides, else only a language they all have; else the
household's email reader (`householdRecipients`); else the gym's. A notice's text
reads whoever consented for the phone. A member
whose language changes while a job runs may get the language read a moment
earlier. Test sends use the sender's current language.

## Class-cancellation notices

The schedule service enqueues `announcements.cancellation` in the cancellation's
transaction with a snapshot of booked and waitlisted member IDs, the session ID,
an optional plain text note and the chosen `channels` (`email`, `sms`, or both).
Its job key is `schedule-cancel-notice:<scope>`. The job runs in the queue's notices lane
(`infra/jobs/README.md`, Notices lane), so a slow mail server holding it never holds the gym's
waitlist promotions, and the gym's batch work (an announcement send, a charge run) holds it
only when the worker's slots shared by batch and notice jobs are full, which batch work
alone never does with three or more slots. The scope is the session ID, or
`<sessionId>.<round>` for a cancellation after the session's `round`th restore: such a
payload carries `round` (a positive integer, in both stored shapes), and one without it is
round 0. A never-restored session's job key, delivery keys, digests and payloads are
therefore unchanged, and each later cancellation gets its own notice. Every reservation and
send guard (email and text) also requires the session's restore count to equal the
notice's round, next to it being cancelled, so a notice from before a restore never sends
after it, even once the session is cancelled again. A decision audit for a round above 0
carries `round`. A payload without `channels`
(queued before staff could choose) sends both. The job runs only the chosen
channels: a channel not listed is never reserved or attempted.
A notice for both channels is stored in that flat shape, with no `channels`. A
notice for one channel is stored as `{ channels, notice: { sessionId, memberIds, note } }` (and `round` when set).
A previous release requires a top-level `sessionId`, so after a rollback it fails
that job before reserving anything, instead of dropping `channels` and sending
both. Recovery (above) retries the failed job, with its original payload, once a
release that reads it is running and the session hasn't started.
This is a notice about the member's own booking: it ignores `announcement_opt_outs`
and carries no unsubscribe link. It honors the member-email go-live switch,
`members.email_opt_out`, email deliverability and erasure. Any globally opted-out
or undeliverable member at an address blocks that address, including members
outside the cancellation snapshot.
Requesting notification for an already cancelled session returns a conflict
without changing its revision, auditing another cancellation or queuing mail.

Delivery uses a member's own email or, when absent, their household's billing
email under `householdRecipients` suppression rules. The email pass groups the
snapshot by normalized address once per job. Each reservation and the final
send guard recheck only that address's original candidates for inclusion in the
message. Each email names the booked and waitlisted candidates still at that
address, in a "Booked or waitlisted members" line. The line is left out when the
only candidate there is a member at their own email, so nobody is told their own
name; a household billing address always lists who it covers. A member who moves
between address groups is omitted. Each message
identifies the gym and class, the date and time in the gym's timezone, the escaped
plain text note, and the portal schedule link. The group is checked again at the
send boundary, including the member-email switch and household billing preferences.
Address suppression uses the same indexed address-group reader as announcements.
The send guard logs `email.suppressed` with the gym ID, the group's first member
ID at reservation, and the reason: `disabled` for the switch, or the address's
`opt_out` or `undeliverable`. When no preference blocks the address but nobody
covered is left there (erased, or moved to another address), it logs
`announcements.cancellation_notice_skipped` with the gym, session and that member
ID and reason `no_recipient` instead, or reason `restored` when the session was
restored since the reservation. Either way the address's decision is
`suppressed`. The guard renders the content once. A reload
or render failure before transport records a definite non-send, and the job
continues with the remaining addresses.

A short session-row lock serializes `email_deliveries` reservations. Keys
(`schedule-cancel-notice:<scope>:<firstMemberId>`) contain the notice scope and the
address group's first member ID; a digest of the scope
and normalized address also prevents duplicate destinations when addresses change
or converge. No SMTP runs inside a transaction. Live reservations defer to a job
retry. Accepted, unknown and definitely rejected attempts are not resent by this
notice; a setup failure before reservation can be retried. A send outcome writes
an audit without the address or message content.
Replaying a stored reservation repairs its missing decision: accepted becomes
sent; unknown or a stale sending reservation becomes failed with reason unknown;
definitely rejected (including a suppressed attempt) becomes failed with reason
not_accepted. Recovery uses the member ID in each original delivery key even if
the address group's first member has since changed. It checks for existing
decisions with one member-filtered SQL lookup for the matching reservations.

After the email pass, when texts were chosen, the job independently attempts notices
texts through `createCancellationSms`. Email failure, missing SMTP or an email switch
being off does not skip the text pass. When both channels fail, the email's error is
the one the job reports. `memberNoticePhones` selects each member's consented
phone, falling back to the consented household billing phone. As for billing
notices, a phone counts only while its stored number still normalizes to its
`phoneE164` for the gym's country, so a member phone left stale by a country
change falls back to a current consented billing phone. The text pass groups
the snapshot once per job and rechecks only that phone's original candidates at
reservation and the remaining candidates at send. One text per phone names
the candidates still covered ("Members: …"), prefixed with the gym name and
including the class's date and time in the timezone read at the start of the text
pass. When the phone is one member's own consented phone covering only them, the
text (`sms_self`) leaves the names out; a household billing phone (its group's
`consentHouseholdIds`) always lists who it covers. Announcement consent
alone never authorizes these texts. When the attempt starts (after the
reservation commits), the guard rereads the reserved members' phone groups; if
none is at this phone but a reserved member is at another consented phone, it
ends the attempt as a definite non-send so the job retries and regroups. After
provider credentials resolve, the cancellation text's last check runs first in
`MemberSms`'s cap transaction: it locks and reads gym settings, locks the class
session (`FOR SHARE`) to confirm the cancellation is still current (not
restored), then locks the reserved members and their households (`FOR SHARE
NOWAIT`, rolling back and retrying through `SmsRecheckBusy` if a row is busy)
and rereads `memberNoticePhones` for the reserved members. If any reserved
member is now at another phone, or a reserved member the attempt's reread left
out is back at this phone (so the text can't name them), it suppresses with
`phone_changed` and ends the attempt as a definite non-send so the job retries
and regroups across phones; if no reserved members remain at the phone, it
suppresses with `no_consent`.
When the locked group at the phone is a non-empty subset of the reserved group,
it sends to the members still covered, naming only them, returning the locked
settings (SMS switch, daily cap, usage-day timezone and phone country), the
locked recipient group's consent holders and the wording (`sms_self` or `sms`)
chosen for the locked group to `MemberSms` for the final consent, phone and cap
checks, while the message body keeps the job's timezone. The delivery row's
`command_result` always holds the reserved group's member IDs (`memberIds`); a
narrowed text's last check also records whom it named (`namedIds`) in its own
transaction, which commits before the provider is called, so the row holds them
whatever the send's outcome. A row written before `namedIds` existed holds the
named members in `memberIds` after a narrowed accepted send, and is read that way.
`holderIds` lists the members and households whose notices consent was for the
phone when it was reserved, whether or not they have a place in the class, and
`reservedAt` is when that was read. A retry writes both again.

`sms_deliveries` keys are `schedule-cancel-sms:<scope>:<firstMemberId>`. When a
text under that key that may have gone out (accepted, uncertain or still
sending) left its first member out, that member's own later group (on a retry of
the same job) takes `<firstMemberId>.<n>` instead, the smallest `n` of 2 or more
not held by such a text that left them out.
A scope-prefixed keyed phone digest also prevents another text to the same
destination after the first member leaves the group or groups converge. Neither
the phone nor message content is stored in those keys or digests. Live attempts
defer to a retry; accepted and uncertain attempts never resend. Only a definite
non-send can retry. A failure on one phone does not strand the remaining phones.

Erasure clears the digest of every cancellation text keyed by the erased member
(`.<n>` keys included) or listing them in `memberIds` or `holderIds`. The
reservation holds all those members `FOR SHARE NOWAIT`, so an erasure running at the
same time can't miss the row. When another transaction has one of them, the
reservation rolls back and the job's retry makes it, so it never deadlocks with work
that locks members in another order. A cleared row that definitely failed is retried
under its own key, for the members who stay. One that was accepted, or may have
been, is matched by IDs instead (`matchingRows`):

* A later group made up only of members the text named counts as covered, even at
  a new phone.
* For any other group, consent dates tell whether the row reached its phone. A
  changed number always clears its consent, so whoever consented at least a minute
  before `reservedAt`, and still does, has the same phone as then. If the
  group's phone has such a holder, the row reached it only when `holderIds` lists
  them. If it has none but someone in `holderIds` is such a holder, the row's phone
  is still theirs, and the group is at another one and gets its text.
* When neither is known, the group gets no text, even if its members weren't named:
  their phone can't be told apart from the one the row reached, and no phone gets a
  second text for the same notice. That is so when the group consented after the row
  was reserved and everyone in `holderIds` has since been erased, withdrawn or moved.

A row without `holderIds` was written by an earlier release and keeps that
release's rule: only its first member's erasure clears its digest, and then a later
group with any of its `memberIds` counts as covered.

The optional constructor `sms: { resolver, phoneDigest }` enables this pass:
`resolver` is the gym-aware `SmsResolver` and `phoneDigest` comes from
`createSmsPhoneDigest(AUTH_SECRET)`. Without that injection the service sends only
email; the application composition must provide it to enable member texts.

`core/runtime.ts` calls
`configureCancellationNotice(createCancellationNotice({ jobs, mailer, origin, ... }))`.
`mailer` resolves each gym's SMTP configuration, and `origin` supplies its canonical
HTTPS origin. The area's job barrel already registers the handler. Demo composition
passes `demoMode: true` and `demoEmailFor` from the demo runtime: the production
mailer is never called, and a missing demo outbox fails closed. Without that setup
(a bare service in a test), requesting notification fails with 503 and rolls back the
cancellation. Tests may inject the same service through
`createScheduleService({ cancellation })`.

## Class restore notices

When staff restore a cancelled session with `notify: true` and at least one booking
came back, the schedule service enqueues `announcements.restore_notice` (`restored.ts`)
in the restore's transaction, with the restored member IDs (booked and waitlisted,
sorted), the chosen `channels` (both when none were chosen) and `round`, the session's
restore count. There is no note. Its job key is `schedule-restore-notice:<sessionId>.<round>`.
Like the cancellation notice, it runs in the notices lane.
It follows the cancellation notice's rules: for email, the member-email switch, address
groups with their opt-out and deliverability checks, a member's own email or else their
household's billing email, the canonical HTTPS origin, the demo outbox, one delivery per
address group (`schedule-restore-notice:<sessionId>.<round>:<firstMemberId>`, with a digest
of `restored`, the scope and the address) and a re-read of the group at the send boundary;
for texts (`restored.sms.ts`), each member's consented phone or else the consented household
billing phone, `MemberSms` consent, switch and cap, and keys
`schedule-restore-sms:<sessionId>.<round>:<firstMemberId>`. Every reservation and send
guard requires the session to be scheduled, not restored again since and not started, and
keeps only members who still have a booked or waitlisted place in it: a member who
cancelled their restored place gets nothing, and a session cancelled again or started
sends nothing more. The email says the class is going ahead after all, that the places
cancelled with it are back, and who the address covers (left out for a member at their own
address); the text does the same, without names on a member's own phone. Like the
cancellation text, the attempt ends as a definite non-send when none of the reserved members
still holding a place is at the phone but one is at another consented phone. After provider
credentials resolve, the restore text's last check runs first in `MemberSms`'s cap
transaction with the same lock order as the cancellation text (settings key share,
session `FOR SHARE`, then the reserved members and their households `FOR SHARE NOWAIT`),
rechecks that the restore still holds and that the reserved members still hold a booked or
waitlisted place, and rereads `memberNoticePhones` for those still holding one: if one is
now at another phone, or one the attempt's reread left out is back at this phone, it
suppresses with `phone_changed` and ends the attempt as a definite non-send so the
job retries and regroups; when the locked group at the phone is a smaller non-empty part of
the reserved group, it sends to the members still covered, naming only them (suppressing
with `no_consent` if none remain), returning the locked
settings, consent holders and wording (`sms_self` or `sms`) while the message body keeps the
job's timezone. As for cancellation texts, `command_result` keeps the reserved group, a
narrowed text's last check records whom it named (`namedIds`) before the provider call, and a
first member it left out takes a `.<n>` key of their own on a retry. Each address
gets a `schedule.restore_notice_decided` audit with the member ID, round and outcome.
Accepted and uncertain deliveries are never resent. Restore notices have no recovery
sweep: the job's own retries (12 attempts) are their retry. Erasure clears their digests
as it does for cancellation notices.

`configureRestoreNotice(createRestoreNotice({ ... }))` takes the same options as the
cancellation notice and is configured by the runtime the same way. Without it (a bare
service in a test), a restore that would queue a notice fails with 503 and rolls back.
Tests may inject the service through `createScheduleService({ restore })`.
