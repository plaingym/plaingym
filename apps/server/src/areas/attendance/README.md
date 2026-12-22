<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Attendance

`createAttendanceService({ scope, householdScope, clock })` exposes recording and staff undo,
staff history and totals, and the frozen `AttendanceQueries` implementation. The default
scopes are `forGym` and `forHousehold`. `createAttendanceQueries(options)` exports just
the read interface for promotion criteria and other consumers.

Session check-ins lock the session row and use the existing unique member/session
constraint. Replays return the original entry without another audit event. Cancelled
sessions reject new check-ins; existing attendance remains readable. A staff (`coach`
source) session check-in refuses a member whose status is Cancelled with 409
`conflict`, after the replay check, so a retry of a visit recorded earlier still
returns it. Kiosk, QR, open-mat and imported visits are unchanged. A staff check-in
(class or open mat) of a member past a credential check-in requirement's grace period,
judged on the visit's own gym-zone day (`checkinRefusals` in `areas/credentials`), is
refused with 409 `conflict`, `details.reason: ['credential_required']` and
`details.types` naming the required types the caller may read (a restricted type only
with `credentials.restricted`), after the replay checks. The same request with an
`overrideReason` (1 to 500 characters) records it with the reason on the
visit (`attendances.credential_override_reason`, in no response; the member's erasure clears it)
and writes an `attendance.credential_override` audit row (the member, `hasReason`, the type IDs;
never the reason, nor does the `attendance.undone` row carry it)
beside `attendance.recorded`; the roster and the open-mat form ask for the reason in a
dialog. A reason sent when nothing refuses is ignored. Only the request whose insert records
the visit writes the override row: a request that replays a visit already recorded (a
retry, or a concurrent check-in that came second) writes none, so its reason isn't kept, and
the visit is never recorded twice. Imports may supply
a trusted source key, which is unique within the gym. HTTP forms always record `coach`
as the source. Kiosk callers pass a device audit actor and `kiosk` source directly to
the service after device authorization.

Every live check-in (kiosk/PIN, QR, or staff; class or open mat) locks the member
before drawing one class credit, earliest expiry first. An `active` or `trial`
membership covers the visit without spending credits; a frozen membership does
not. Imports never spend. Session replays return before drawing, and a partial
unique ledger index allows one use per attendance. Staff can record a visit with
no usable credits; a new staff record response then includes `needsCredits: true`,
and the roster or open-mat form displays a notice. Staff retries preserve the
notice from the recording audit's `after.needsCredits === true`, even if credits
have since been bought. This is a historical notice, not a fresh balance check:
an absent or redacted recording audit, or one written without that flag (such as
an import), cannot reproduce it and returns no notice. This dependency affects
only the staff response; attendance deduplication and credit spending do not
depend on the audit row. This flag is absent from kiosk responses.
`attendance.recorded.after.creditSpent` states whether a live
visit spent a credit. A kiosk pack holder with no usable credits and no active
membership is refused atomically, with only `see_front_desk` reaching the shared
screen. A member who has never held credits checks in as before.

Backdated staff visits are corrections made today: membership cover and credit
usability use the recording clock, even when `occurredAt` is earlier.
`occurredAt` may be any past time and at most five minutes after the server's
clock, whatever the visit's source (coach, kiosk or import); a later one is
refused as `invalid_request`. The attendance file import doesn't record through
this service and refuses any future date.

A live open-mat visit (no session, from the kiosk, QR or staff) counts once per
member per gym-local day of its `occurredAt`: under the member lock, a second one
that day returns the first visit, as a session replay does, without a new row,
audit or credit. A second tap, a retry after a lost response, or a kiosk visit
after a staff one therefore spends one credit. Imports are never deduplicated
this way.

POST `/api/attendance/{id}/undo` requires `attendance.manage` (all staff roles).
It locks the member then the attendance row, deletes a live `coach` or `kiosk`
visit, and returns any spent credit to its original lot with a `reverse` entry
(`returnCredit` in `billing/packs/ledger.ts`), unless that lot's pack was refunded
in full since, when the credit stays spent. The lot keeps its expiry.
`attendance.undone` audits the full deleted row in the same transaction, with
`after.creditReturned` when the visit had spent a credit. A repeated or cross-gym undo is 404; an import is 409
and cannot be undone. Live attendance can be deleted through undo. The credit
ledger remains append-only. When the undone visit set a `trial_attended` lead's
trial time, undo moves the time to the earliest remaining non-import visit and
audits the correction in the same transaction. With no such visit, it keeps
the time. Undo preserves the lead's stage.
The session roster offers a confirmed Undo action on live checked-in rows and
refreshes session counts after success; imported rows have no Undo action.

After a new non-import visit and its audit are inserted, the same transaction
advances an eligible lead to `trial_attended` with the visit's occurrence time
and audits the caller's actor. A backdated visit earlier than the stored trial
time moves it back and audits the correction. Won and lost leads keep their
stages. A prospect or trial member without a lead gains a null-source lead.

A visit has no type of its own. A kiosk, QR or coach visit without a class is
**Open training**: it has no session, and deduplicates within the gym-local day
as described above. Imported visits can be retried safely using a source key; an
imported open-mat row is stored without a program. The portal's progress list
names an imported visit without a session **Imported visit**, not **Open
training**. The totals are `total` (every visit), `openMat` (visits without a
session, imports included), and the per-program and per-tag counts.

`GET /api/attendance/activity?memberId=` (`attendance.manage`, as the totals) answers one
member's year: `days`, the gym-local days with a visit and how many, from the day after the
same date a year ago up to today, their `total`, `thisWeek` and `streakWeeks`. Each
attendance row counts once, imports included, as in the history. Weeks start on Monday. The
streak is how many weeks in a row have a visit; the current week adds to it once it has one
and can't end it before it is over, and a streak older than the year is followed back 52
weeks at a time. `attendanceActivity` in `activity.ts` holds these rules and reads only visit
times through the function it is given, so the portal's progress answer uses it over
`forHousehold`'s `visitTimes`, which selects those times alone.

A visit is attributed to a program through its own program or its session's
program links, and counts toward that program's promotion criteria
(classes since promotion) whatever the session is. A visit attributed to no
program, such as open training without a chosen program, counts toward none.
The database still has the `kind` columns and `gyms.open_mat_counts_as_class`, which
the schema no longer declares and the app never reads or writes
(`packages/db/README.md`, `0093`, says why and when they go).

Program filters include the attendance's direct program and the materialized session's
program links. Tags come only from materialized session links. A visit counts once in
the total and once per distinct program/tag, even when its direct program also appears
on the session. Template edits cannot reclassify attendance. Intervals include `since`
and exclude `until`; history sorts newest first, then ID ascending.

`promotion.query.ts` batches promotion windows in one scoped statement, using
`attendance.ts`'s `predicate` for program links, open-mat inclusion, and the
exclusive `until`. For each program, it compares the number of distinct
candidates with the number of distinct members who visited from the earliest
candidate window, including former and inactive members. The probe stops as
soon as enough visitors put the candidate share below 75%. When the gym has more
than four members per allowed visitor, the statement skips the probe and uses
the per-candidate read.
At 75% or more it scans the program once and joins the filtered rows to the
candidate windows. Below 75% it joins each candidate window to an indexed
attendance count for that member. Both paths use each candidate's own inclusive
`since`. Direct and session links count a visit once within a window, and only
a matched candidate member's visits affect a count.

Household activity is read only with `forHousehold`, reloading grants on every call.
Its `attendancePage` and `attendanceCount` queries filter, order, page and count in
SQL, with the gym path's program, tag and open-mat matching, and read session
program and tag links only to apply those filters. Adult members see only themselves;
payers see their household. A missing or revoked grant returns not found.

The prewired attendance route barrel imports `attendance.routes.ts`. The web contribution
registers the totals/open-mat panel under `memberTabs`; it opens with the member's year as a heatmap
(`AttendanceActivity`, shared with the portal's progress page) once they have a visit. The session dialog's one list,
**Bookings and check-ins** (`SessionListPanel` in `features/attendance/panels.tsx`), is
registered under `sessionPanels` by the bookings feature, behind `bookings.manage`.

The session list shows each of the session's people once, with their booking and
their check-in on one row, not the whole gym: it reads the bookings session roster
with `checkInEligible=true` (see the bookings README), so it shows booked members
(**Booked**), then waitlisted members with a `Waitlisted · #<rank>` badge for their
current place in line, then walk-ins already checked in (**Walk-in**). An erased or
Cancelled member who has checked in is listed there too, so their visit can still be
undone. Setting a member to Cancelled leaves their bookings and waitlist places
active, so when the unflagged roster lists more people than the eligible one, the
list reads both rosters whole and adds the active bookings the eligible one leaves out
after its last page (booked, then the waitlist): such a row says the member can't
check in and offers only **Cancel booking**, and the heading's booked and waitlisted
counts include them. Each action keeps its own permission: **Check
in**, **Undo** and **Check in someone else** need `attendance.manage` (without it a
row says **Checked in** or **Not checked in**), and **Cancel booking** and the **Book
for a member** form need `bookings.manage`. The heading shows the whole-session counts
(`Booked <n> · <n> waitlisted · <n> checked in`), which the list also publishes to the
session dialog's summary (marked stale while a read fails), and one **Refresh**
reloads the list. When a booked row's check-in is undone, its
**Check in** action stays disabled until a successful roster read confirms the
member is still eligible. A successful row check-in shows the member as checked
in on their row and raises the checked-in count at once, so a failed reload
afterwards keeps the row checked in (with its **Undo**) under the load alert; its
credit warning, if any, starts in the notice above the roster and moves to the row
once a later read lists the visit or the coach refreshes. A walk-in who isn't on
the page changes no row or count until a read succeeds. A failed or refused
check-in reloads the roster; if that reload fails, the rows already on screen stay
and the alert asks for a manual refresh. A failed walk-in searches again, so a
refused member drops out of the picker. Checking in a waitlisted member records attendance only; their booking
and place stay as they are. **Check in someone else** is one member autocomplete over
the eligible member list (`checkInEligible=true` on `GET /api/members`), reading
up to 4 pages of matches and omitting members already shown on the current roster
page; choosing a member records their check-in, and they then appear as a walk-in
until the check-in is undone. Choosing a walk-in while another save is still running
shows a notice under the picker and leaves the chosen member's name in it, so nothing
is recorded until the coach chooses again; the notice clears when the roster's
controls enable again. The list reloads once
after every check-in, undo, cancellation and booking. Any read started before one of
those changes is recorded is ignored, whether it succeeds or fails, so older rows
cannot replace what the next read shows or restore an undone visit or a cancelled
booking, and its failure raises no out-of-date line or load error. Cancelling asks
first, in place of the list, with the same notice choices as the bookings README
describes; once it succeeds the row loses its booking at once (a member who checked
in stays as a walk-in, anyone else leaves the list), so a failed reload never offers
the cancelled booking again. A refused cancellation stays open with its choices and
error, and after **Keep booking** the error stays above the list until a Refresh, a
booking or another cancellation. A booking from the form returns the list to its first
page. The list also follows changes made elsewhere with one quiet read of its own page:
each change the session dialog reports (such as a capacity change that promotes the
waitlist) and, while the tab is visible, every 45 seconds, on window focus and when
the tab becomes visible again (events within a second count once). It shows the new
page when its participants changed: who is on it, their booking's ID, status and
place, and their check-in. A replacement booking or a kiosk walk-in therefore appears
even when every count stays the same. If a quiet follow-up read fails, the rows on
screen stay and a quiet status line notes that the list may be out of date until a
later read succeeds or the coach refreshes; a page change hides the previous page's
rows while loading and keeps the pager and counts with a load error if it fails.

A walk-in's confirmation, and the credit warning a check-in may carry, belong to
the attendance that check-in recorded, not to the member. While the roster page
lists that attendance, a walk-in confirmation says the member is checked in and a
row check-in warns on its row. Off-page feedback takes its baseline from the first
read after the check-in—checking the visit once if that read lacks it—and stays as
`"Checked in <name> at <time>."` (with any credit warning) until a read shows the
visit gone: on a roster that fits one page, a read that lacks the visit; otherwise a
lower checked-in count followed by a check of that visit (a further count drop while
a check is running starts a new check and only the newest answer counts). A new
visit for the same member shows only its own feedback. Member/program/tag APIs are consumed through their shared contracts; the
corresponding implementations must be present for the panels to load. Tests use fixture
sessions, independent of the schedule materializer.

`pnpm test` runs the UI/client checks and the service, authorization, concurrency,
audit, and real-interface comparison tests against disposable PostgreSQL.
