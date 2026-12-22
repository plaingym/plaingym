<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Portal schedule, check-in and progress

Every route reloads the login's household link on each request through
`MemberHouseholdContext` and reads household data only through `forHousehold`.
Role, household and member scope never come from a request body. A member ID
outside the login's scope, in another household or in another gym, answers 404.
The payer acts for every member of the household; an adult member who isn't the
payer acts only for themself.

## Schedule

`GET /api/portal/schedule?from&to` lists the gym's classes in the range. Each
class carries the booking engine's own times: `bookingOpensAt` (from
`bookingOpensAt`) and `cancelBefore` (from `cancellationCutoffAt`, the instant
`cutoffPassed` compares against, so cancellation at exactly that instant is
allowed). The waitlist is promoted only until the same cutoff. `placesLeft`
is a count from `openPlaces`: it reserves places for waitlisted members who can
be promoted before offering the remainder, and is `null` when the class needs no booking.
After the cutoff the queue is frozen: a free place can be booked through the
portal or by staff, and joining a full class's waitlist is refused.
`bookings` lists only the active places of members this login may see, in the
sessions of the page, with
their place in the queue and without who created them. Staff notes and other
members' places are never included.

`GET /api/portal/schedule/members` lists the members this login may book for,
by ID and display name only: the payer first, then the rest of the household,
leaving out erased and cancelled members. An adult member gets only themself.
The list still includes frozen members and prospects, whom the booking engine
refuses a new booking or waitlist entry with a message saying why (a prospect
holding a usable class credit can book).

Booking, waitlisting and cancelling use the booking engine's portal endpoints
(`bookings.routes.ts`); this part doesn't reimplement capacity, the window or
the cutoff.

## Check-in code

`GET /api/portal/members/{memberId}/checkin-code` shows the member's current
derived code, or `code: null` when there is none (never issued, or revoked by
staff). `POST` with the member's `revision` replaces it: the old code stops
resolving at once. Both use the same code service as staff and the kiosk, over
the gym's encrypted key, and the grant is checked again after a replacement so a
login revoked meanwhile never receives the new code. Without a configured key
the routes answer 503 after authorization.

## Progress and attendance

`GET /api/portal/members/{memberId}/progress` returns the member's promotion
history, and for each program they hold a rank in or have attended (through the
attendance's program or its class's programs), its current rank, next step and
criterion progress. These come from the ranks service (`memberProgress`),
which uses the same rank-system ordering (`progression.ts`) and criterion providers
as staff eligibility; attendance-based criteria count in the household's scope. The
current rank, the next step and the history order come from one ordering, so equal
promotion times can't make them disagree. `next` is `null` at the top rank and in
inactive programs. A rank counts in every program on the same rank system, never across
rank systems: in an active program, `current` is the highest rank the member holds in any
program on that system and `next` is the rank above it, with its criteria counted from
when that rank was given. Attended programs where the member holds no rank on the system
follow the ranked ones while they are active and their rank system has ranks, with
`current: null`, `next` at the program's first rank, and that rank's criteria counted from
when the member joined, as staff eligibility counts them. Programs the member neither holds a rank in nor
attended are not listed.
The reference `programs` and `ranks` carry only names, colors and sub-rank names
the gym stored. Promotion notes, the promoting coach and criterion configuration
are never returned.
`hasRankedPrograms` says whether the gym has any active program whose rank system has ranks,
whatever this member has done. The progress page words itself by it: a member with
no ranked program or promotion reads that rank progress will show after training in
a ranked program, and in a gym without one nothing mentions ranks.
`activity` is the member's last twelve months of visits as counts by gym-local day, this
week's count and the streak (`attendanceActivity`; [the attendance README](../attendance/README.md)
has the rules). It is read in the same `forHousehold` call as the rest, needs
`attendance.read` as well as `progress.read`, and carries no visit's class, program or time.

`GET /api/portal/members/{memberId}/attendance` pages the member's visits,
newest first, through the shared attendance queries in household scope.
Each visit includes the session's `sessionName` when there is one, or null for
visits without a session. The portal shows that name. A visit without a session
reads **Imported visit** when it was imported and **Open training** otherwise.
Each visit also includes `programName`, the name of its own program (`programId`),
active or not and whether or not the progress answer lists it, or null without
one; the portal shows it after the visit's name.

## Composition

`configurePortalCheckin(codeService)` and `configurePortalProgress({ ranks,
attendance })` supply the runtime services; the schedule needs no configuration.
`schedule.testing.ts` composes the real services over the test database for the
route tests, which cover payer and adult-member scope, other households, other
gyms, revoked logins and non-member principals.
