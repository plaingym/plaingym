<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Schedule

Weekly templates use Sunday = 0 and a local wall-clock start time. The
`schedule.materialize` job runs at midnight in each gym's IANA timezone and
creates occurrences for today through the next 55 calendar dates. Creating or
updating a template materializes that template in the same transaction, so its
upcoming sessions exist right away rather than after the next nightly run. It skips
nonexistent DST times and chooses the earlier instant when a time repeats.
Duration is elapsed minutes, including when a session crosses a DST transition.

Creating a template takes a `weekdays` list (one or more days, each at most once) and makes one template per day with
the same name, time, duration, program and tag mappings, all in one transaction: a refused or failed save makes none.
The reply lists every created template in the order of the requested weekdays. Updating a template still takes its
single `weekday`.

A template or session may name no program (`programIds: []`, such as open training), on create and on update; an unknown
or another gym's program is still a 404. A session materialized from a template with none has none either, and
visits to a class with no program count toward no program's promotion criteria (see the attendance README).

Materialization locks one template per short transaction. Each generated
session stores its occurrence key (`occurrence_starts_at`): the start its
template originally scheduled, which never changes afterwards. One-off sessions
have none; sessions detached by deleting their template keep theirs. The unique `(gym_id, template_id, occurrence_starts_at)` constraint
protects retries, and an occurrence's local date counts as generated whatever
its session's current start, so existing local dates are preserved when a
template's start time changes. Program and tag mappings are copied to sessions;
subsequent template edits affect only dates that have not been materialized,
except a capacity change, which also updates the template's upcoming scheduled
and cancelled sessions that still have its previous capacity (one
`schedule.session.capacity` audit each, with booking reconciliation for scheduled
sessions and none for cancelled ones). A lowered capacity leaves a cancelled
session alone when more members were booked at its cancellation (members erased
since the cancellation don't count) than the new capacity (no change and no
audit), so restoring it books them all; it then keeps its own capacity. Any other
updated cancelled session restores up to the new capacity. A session whose
capacity differs from the previous one keeps it; one set by hand to that same
value can't be told apart and changes too. The whole template save is refused
when one of those scheduled sessions has more booked members than the new
capacity. The refusal names one blocking session's start
(`details.startsAt`; of several, the first by session ID, not necessarily the
earliest), which the editor shows in the gym's timezone.
Cancellation, coach swaps, notes and capacity overrides survive retries.
The kind defaults to `class` on create; full-replacement updates must restate it.

A generated session can be moved with the full session update (revision-checked
and audited): its ID, bookings, attendance and occurrence key stay, and
materialization never recreates it at its original time. Sessions generated
without a key (by the previous release) are treated as never moved: their start
is their occurrence, and the first move stores it as their key.
The earlier `(gym_id, template_id, starts_at)` constraint is kept while the
previous release may still run against this schema, so a session can't be moved
onto the exact start of another session of the same template (409 `session_start_taken`), and an
occurrence whose start a moved session already holds is not generated.
There is no hard-delete session endpoint. Deleting a template detaches its
sessions with revision increments and audits, retaining attendance and mappings.
Referenced tags cannot be deleted.

The local `GET /api/schedule/options` response projects the gym timezone and
program/coach IDs and names for schedule readers (TODO: move the response into the shared contract).
All other endpoints use the shared schedule contracts. Every session response includes a read-only `cancelBefore`
instant, derived from the gym's current cancellation cutoff using the booking
rules, read once per transaction. Audit snapshots contain stored session fields
and mappings only; they exclude this derived cutoff. Create and update requests cannot set it. The cancel request accepts
optional `notify: true`, `channels` (`["email"]`, `["sms"]` or both, each at most once) and a plain text `note` of
at most 1,000 characters. `notify: true` without `channels` sends both channels. `channels` without `notify: true`
is a 400 `invalid_request` with reason `channels_without_notify`, before any write.
Once its start time is reached, a session cannot be cancelled, with or without a
notice. The service checks the injected clock after acquiring the session row
lock and returns a conflict with reason `session_started` before any writes.
The session dialog hides cancellation controls for started sessions and shows
the specific refusal if the session starts while a request is in flight, then
hides the controls for that start time even if the browser clock is behind; a
session moved since then offers them again. A single timer targets the start
time and stays armed when the window regains focus or the page becomes visible
before the start. At or after the start, the timer and those events update the
dialog and tell a user who could cancel why the controls went away. Both
messages say the cancellation note was not sent only when one was being written.
If another caller already cancelled it, the dialog shows that no cancellation
notice was queued and refreshes the session instead of showing a generic conflict.
With notification requested, the service checks the current user's stored roles
and linked staff profile under the session row lock: only an owner, admin or
that session's assigned coach may proceed. A refusal rolls back the entire
cancellation. Without notification, the existing cancellation permission applies.
The cancellation, audit and notice job commit together. The payload snapshots only
that session's booked and waitlisted member IDs, the note and the chosen channels before cancelling
those bookings, setting their cancellation time, clearing queue positions and
writing one `booking.cancelled` audit per booking. Each booking it cancels also keeps a marker:
`session_cancel_status` (`booked` or `waitlisted`) and, for a waitlisted one, its old position in
`session_cancel_position`. Every repeated cancellation returns a conflict
without changing the revision or queuing another notice. A cancellation after a restore adds the
session's restore count to its notice (`round`), so it gets its own notice (see the announcements README).

`POST /api/schedule/sessions/{id}/restore` (`schedule.manage`) brings a cancelled session that hasn't
started back to `scheduled`, increments its internal `restore_count` (not in the response), and
carries `restoredBookings` (the count of bookings brought back, booked or waitlisted; waitlist
promotions afterward don't count). It takes the revision, optional `notify: true` and optional
`channels`, with the same rules as cancelling, and no note. Under the session row lock it brings
back only the bookings the session's cancellation cancelled (those with a marker): first the ones
that were booked, in booking order, each booked while the capacity allows (always when there is
none) and otherwise waitlisted; then the old waitlist in its order. Waitlisted places take the
session's highest position plus one. Each restored booking clears its cancellation time and marker
and gets one `booking.restored` audit. A booking its member cancelled before the session was
cancelled stays cancelled, as does a marked booking of a member erased while the class was
cancelled or who already holds another place in the session; its marker is cleared too, so a
cancellation's bookings come back at most once. Before it takes the session lock, a restore takes a
share lock on each marked member, so it waits for an erasure or deletion of one of them that is
running at the same time: the erased member's booking stays cancelled, and a deleted member's
bookings don't come back. A session cancelled before the release that marks
cancelled bookings has no markers, so it restores to `scheduled` with no bookings back, queues no
notice, and reports `restoredBookings: 0` so members book again. A member whose membership changed
meanwhile comes back like anyone else; only promotion from the waitlist checks eligibility, as
always. A free place then promotes the waitlist as a capacity change does, with its
`booking.promoted` audits and promotion notices. The session gets a `schedule.session.restored`
audit with both snapshots. Refusals change nothing: a session that isn't cancelled is a 409
`conflict` with reason `not_cancelled`, one whose start time has been reached a 409 with reason
`session_started`, and a stale revision the usual revision conflict, which also refuses a session
restored and cancelled again while the restore waited for its member locks. With notification, the same
rule as cancelling applies (an owner, an admin or the session's coach), checked by the same helper;
any coach may restore without it. When at least one booking came back, the "back on" notice job for
those members commits with the restore.

The session dialog offers two unchecked options, Email and Text, each with the
booked-plus-waitlisted count, when fresh panel counts are available and the actor may
notify. Staff can tick either or both; no text is sent unless Text is ticked. A hint under
Text says texts go to each member's own phone when they agreed to notices texts, otherwise to
their household's billing phone when it agreed to them, and only while Member
texts is on in Settings → Go-live. With nobody booked or waitlisted, both are locked.
Ticking Email reveals the optional note, which appears in email only. The request sends `notify: true` with the
ticked `channels`; with neither ticked it sends neither field, and without Email it sends no `note`. A failed roster refresh
keeps the selected options and note, and waits for fresh counts before sending. Unticking Email hides the note
box but keeps its text for when Email is ticked again; a saved cancellation empties it.
Each notice lists the booked or waitlisted members its destination covers, except when
one member receives it at their own email or consented phone. A household fallback
lists the members it covers even when only one is booked or waitlisted.
Coach visibility compares the bootstrap's gym-scoped
`staffProfileId` with the session's `coachId`; API authorization is independent.

For a cancelled session that hasn't started, a user with `schedule.manage` sees the restore form
where the cancel form is: a paragraph on what restoring brings back, then, for a user who may notify,
two unticked boxes (email and text the members whose places come back, the text box with the same
hint), and a **Restore class** button. It posts the revision, plus `notify: true` and the ticked
channels when either box is ticked. On success the dialog says the class is restored—and, when
`restoredBookings` is 0, that no places came back (adding that no notice was sent when a box was
ticked)—and its panels reload. A `session_started` refusal says the session can no longer be restored and hides the form; a
`not_cancelled` one says no notice was queued and refreshes the session. A started cancelled session
shows no restore form; a user with `schedule.manage` sees that it has started and can't be restored.

**Coaching requirements** (`docs/credentials.md`, Requirements): a credential type required to coach
all classes, or classes with chosen tags, is checked in the same transaction whenever a coach is set:
a weekly class's create and update (judged on today in the gym's zone), a session's create, update
and coach swap, and taking a cover (judged on the class's gym-zone day).
A coach who doesn't hold every required type current or expiring is a 409 `conflict` with
`details.reason` `credential_requirement` (`typeNames`, and `unnamed` for a restricted type the
caller may not see), unless the request carries an optional `overrideReason` (1 to 500 characters),
which is audited as `credential.requirement_overridden` on the class. An update that keeps the coach
checks only what its change of tags adds. A lapse after assignment never removes the coach; the
schedule shows it through `POST /api/credentials/coach-lapses`.

**Cover requests** (`cover.ts`, table `class_cover_requests`) let a coach who can't make a class ask
for someone to take it. The three routes all need `schedule.manage` and answer the session.
`POST /api/schedule/sessions/{id}/cover-request` takes an optional `note` (at most 500 characters;
trimmed, and stored as none when empty). Only the session's coach (a stored `coach` role whose staff
profile is the session's `coachId`), an admin or an owner may ask (otherwise 403); the request is
always the session coach's (`requestedBy`). It is refused with a 409 `conflict` whose reason is
`session_cancelled`, `session_started`, `no_coach`, or `cover_already_requested` when the session
already has an open request (a session has at most one). The session row and its revision don't
change, and a `schedule.cover.requested` audit is written. Any other staff member with a staff
profile in the gym takes the request with `POST /api/schedule/sessions/{id}/cover` (`requestId`):
their profile becomes the session's coach under the session lock, revision-checked against the
locked row (the caller sends no revision), and the request is closed as covered by them, with a
`schedule.session.coach` audit (both snapshots) and `schedule.cover.covered` (`by: 'cover'`). Of two
covers at once, the first wins and the other is a 409 `cover_not_open`. A cover is also refused with
`session_cancelled`, `session_started`, `no_staff_profile` (a system actor, or a login with no
profile) or `own_request` (the requester). The requester, an admin or an owner may withdraw an open
request with `POST /api/schedule/sessions/{id}/cover-request/withdraw` (`requestId`; others get
403), also after the session has started, with a `schedule.cover.withdrawn` audit (`reason:
'withdrawn'`); withdrawing or covering a request that isn't open is a 409 `cover_not_open`. A request
of another session, or of another gym, is a 404. **Swap coach** and the full session update keep
working on every session: a change of coach to a profile other than the requester's closes the open
request as covered by the new coach (`schedule.cover.covered`, `by: 'swap'`), while a change to no
coach, or back to the requester, leaves it open. Cancelling a session withdraws its open request
(`reason: 'session_cancelled'`), and a restore doesn't reopen it. A restore queues again the cover
email of the newest request covered by the class's coach, when that email hasn't gone (a
cancellation before its job skips it), under the job key `schedule.cover.covered:<request
ID>:restored:<round>`; a later request the cancellation withdrew doesn't hide it, and the email
still goes at most once. Every session response, lists
included, carries `coverRequest`: the open request (its ID, the requesting profile's ID and display
name, the note and when it was made) until the session starts, otherwise `null`; from its start a
session answers `null`, and the nightly `schedule.materialize` run withdraws a started class's open
request (`schedule.cover.withdrawn`, `reason: 'session_started'`). A list reads its page's requests in one query, and
audit snapshots never include it. Materialization never creates or copies requests. Each new
request, and each cover (by **Cover this class**, a swap or an update), queues a
`schedule.cover.notice` job in its own transaction (`cover.notices.ts`, which the runtime
configures): a request emails the gym's owners, admins and coaches other than the requesting
coach's login, in one message per language to everyone who reads it (each recipient's own
language from their staff profile, else the gym's, as they were when cover was asked for: the
job carries them, so a retry sends each group the same message once), with the class, its date and time in the gym's
timezone, the note and a link to `/admin/schedule?session=<id>`, but only while the request is
still open and the class scheduled and not started; a cover emails the requesting coach's login
naming who covers it, but only while the class is still scheduled and not started and its coach is
still the one who covered it, so nothing goes once the class has started, whether the swap, the
update or the retry comes late (one cancelled before the job runs sends nothing until a restore
queues it again; one a swap or update gave to another coach sends nothing until a later swap or
update gives the class back to the coach who covered it, which queues it again under the job key
`schedule.cover.covered:<request ID>:swapped:<session revision>` when it is the newest request that
coach covered and that change doesn't itself cover an open request; a coach who asked gets no cover
email for a class that passed on to a third coach before it went, by a swap, an update or the
covering coach's own request, unless such a change queues it again); the cover email is in the
requesting coach's language, else the gym's. Each email goes at most once
per request (keyed `schedule.cover.<kind>:<request ID>`, and a request email in a language other
than English `schedule.cover.requested:<request ID>:<language>`), through the gym's own email
settings, and writes `schedule.cover.notice_sent` with how many it reached (written before a
refused language is retried; a retry that reaches more writes another for those). Each attempt reads
the recipients' addresses once, and each message's delivery record keeps how many it was addressed
to, so the audits count the people emailed even when staff join or leave before a retry. Every attempt
first writes the audit an earlier one lost for an email that was accepted, whatever it does next: the
request closed, the class cancelled, started or given another coach, nobody to send to or no email
settings. The exception is a request email accepted without a stored count (by an earlier release):
only an attempt that gets as far as sending knows how many it was addressed to, and counts it then.
Both writes take the session lock and count only what no audit holds yet, so two jobs at once write
it once. A gym with no email settings, or nobody to send to, sends nothing, and a withdrawal sends
nothing. A rollback to the previous minor within the retry window of a partly sent request notice
can send one email twice, in English: that release ignores the job's languages, finds the plain key
unsent and emails everyone in English, so a group already sent in its own language gets a second
copy. When the English group was the one already sent, that release finds the plain key accepted and
sends nothing more, so the other languages' groups are not emailed.

In the session dialog a class with an open request shows, until it starts (a dialog open across the
start drops it), a **Needs cover** badge beside its status,
who asked and when (a date in the gym's timezone), and the note; the calendar marks a scheduled
class with one the same way. **Ask for cover**, with an optional note for the other coaches, is
offered on a scheduled class that has a coach, no request and hasn't started, to that coach, an
admin or an owner. **Cover this class** is offered on a request before the start to a viewer with
`schedule.manage` and a staff profile other than the requester's. **Withdraw request** is offered on an
open request before the start, to the requester, an admin or an owner. Front desk sees none of these buttons.
Each success shows the answered session. Each refusal names its reason: `cover_not_open` (another
coach took the class, or the request was withdrawn), `cover_already_requested`, `session_cancelled`,
`no_coach` and `own_request` also read the session again (a failed read keeps the sentence),
`no_staff_profile` doesn't, and `session_started` says the class has started and hides **Ask for
cover** and **Cover this class**.
`/admin/schedule?session=<id>` (the form the dashboard tile links) opens that class's week and
dialog; a class that can't be read leaves this week with "That
class wasn't found." Closing the dialog drops the link from the address.

The weekly class editor, the one-off session form and a session's edit form save with no program
ticked, and while none is they say that visits to the class then count toward no program's promotion
criteria. A line under **Class tags** says tag names show on the public website while the website is
on. In the calendar, the status, **Needs cover** and tag badges shrink and wrap inside their class
card, so a long one never reaches into the next day's column.

The area's route barrel loads `schedule.routes.ts`, and its job barrel loads
`schedule.jobs.ts` and `cover.notices.ts`. Notification delivery uses the announcements area's
cancellation and restore notices, which the runtime configures (see its README); ordinary
cancellation and restoring without a notice don't need them. The admin calendar
renders enabled, permitted `sessionPanels` contributions without importing
their components directly; today that is one list, **Bookings and check-ins**, with
each person's booking and check-in on one row. A panel can publish booking counts for
the session dialog's summary (`lib/session-summary.tsx`); the dialog shows them beside
the capacity when a panel has published any, and hands them to the other panels. The
dialog also tells its panels when a capacity change, session cancellation or restore
may have changed bookings, and a panel can tell the dialog about its own changes, so
a panel that shows counts reloads.
