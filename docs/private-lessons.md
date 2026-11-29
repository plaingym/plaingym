<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Private lessons

A private lesson is a time booked with one instructor for one member, the student, of one of the gym's
lesson types. A lesson type has a length (15 minutes to 4 hours, in steps of 15 minutes) and a currency;
an instructor teaches a type exactly when they have a rate for it, and the rate is the lesson's price.
An instructor is a staff profile marked as teaching privates. Each instructor has weekly availability
windows in the gym's local time and time off.

Private lessons are off for every gym until it turns them on. While they are off, no private lesson can
be booked.

## The gym's rules

| Rule | Default | Values |
| :--- | :--- | :--- |
| Private lessons on | Off | On or off |
| Who books online | Anyone | Anyone, or members only |
| Payment | Online | Online, online or at the gym, or at the gym |
| Waivers at booking | Required | Required or not |
| A late cancellation keeps the payment | Yes | Yes or no |
| Booking window | 30 days | 1 to 365 days ahead |
| Minimum notice | 12 hours | 0 to 168 hours |
| Cancellation cutoff | 24 hours | 0 to 168 hours before the start |
| Start-time step | 30 minutes | 15, 30 or 60 minutes |

## When an instructor's time is open

A lesson can start at an availability window's start plus a whole number of steps, when the whole lesson
fits before the window ends. Length is elapsed time, so on the day clocks change a lesson still lasts its
full length: a wall time the clocks skip is never offered, and a time the clocks repeat means the earlier
one. A start isn't offered when the lesson would overlap one of the instructor's booked or held private
lessons, their time off, or a scheduled class they coach (a cancelled class doesn't count). Starts
inside the minimum notice or beyond the booking window aren't offered either; a staff booking may skip
both. A time that isn't open is simply not listed: nobody is told why.

## One instructor is never booked twice

Every booking of an instructor takes a lock on that instructor first, then checks again that the time is
open. Two people booking the same instructor at the same or overlapping times at the same moment can't
both succeed: the second is refused because the time is taken. Two different instructors can be booked
at the same time.

## The rules a booking keeps

A booking keeps its price, the payment mode, the cancellation cutoff and whether a late cancellation
keeps the payment, as they were when it was made. A later change to the gym's rules or an instructor's
rate never changes a booking that already exists.

## Apart from memberships and class packs

A private lesson never needs, uses or changes a membership. Private lesson credits come only from private
lesson packs and are kept in their own ledger, per lesson type: a class pack credit never pays for a
private lesson, and a private lesson credit never pays for a class. A booking spends at most one credit
and gets it back at most once; when the pack it came from was refunded, the credit stays spent. Class
booking, attendance and kiosk check-in never read private lessons.

<!-- section: settings -->

## Changing the settings

Owners and admins turn private lessons on and set the rules in **Settings → Private lessons**; coaches
and front desk staff can't read or change them there. The rules are apart from the class booking rules:
saving one never changes the other.

A change applies to new bookings only. Turning private lessons off keeps every existing booking, pack
and credit with the rules each booking kept, and turning them on again changes none of them.

If the settings changed since the page read them, the save is refused and the page shows the latest
values. Each save is recorded in the audit log with the settings before and after it.

<!-- section: lesson-types -->
## Lesson types, instructors and prices

Owners and admins set these up under **Settings → Private lesson types**, which appears while private
lessons are on.

* **Who teaches privates.** Mark any staff profile, whatever its role, as teaching privates. Unmarking
  someone keeps their prices and the lessons already booked with them, but none of their times is
  offered until they're marked again, and they can't be added to another lesson type meanwhile.
* **Lesson types.** Each has a name, a length (15 minutes to 4 hours, in steps of 15 minutes), an
  optional description, tax rates, and is active or archived. Its currency is the gym's. An archived
  type offers no times; restoring it offers them again.
* **Prices per instructor.** A lesson type lists the instructors who teach it, each with their own
  price; there is no price for the type as a whole. A price must be a multiple of the smallest amount
  its currency can be charged in. Removing an instructor from a type deletes their price for it.

Archiving or editing a type, changing or removing a price, or unmarking an instructor never changes a
lesson already booked: it keeps the price it was booked at. Every change is audited, and a change made
from an outdated screen is refused so you can reload first. Coaches and front desk staff can see the
lesson types, prices and instructors but not change them.

| API | Who |
| :--- | :--- |
| `GET /api/privates/lesson-types`, `GET /api/privates/lesson-types/{lessonTypeId}` | every staff role (`privates.teach`) |
| `POST /api/privates/lesson-types`, `PATCH /api/privates/lesson-types/{lessonTypeId}` | owner, admin (`privates.manage`) |
| `GET /api/privates/instructors` | every staff role (`privates.teach`) |
| `PUT /api/privates/instructors/{staffProfileId}` with `{ active, revision? }` | owner, admin (`privates.manage`); the first mark creates the instructor and sends no `revision` |

A `PATCH` that gives `instructors` replaces the whole list. An inactive tax rate answers 409 with reason
`tax_rate_inactive` (a rate already on the type may stay), an instructor who doesn't teach privates
answers 409 with reason `instructor_inactive`, and a stale `revision` answers 409.

<!-- section: availability -->

## Availability and time off

Each instructor has weekly availability windows: a weekday, a start and an end in the gym's local time
(the end may be midnight at the end of the day). A day can have any number of windows, but two windows
of one instructor on the same weekday may not overlap; windows that only touch (9:00 to 12:00 and 12:00 to
17:00) are fine. Time off is a whole local day, midnight to midnight (23 or 25 hours on the days clocks
change), or a range of local times on one date; a time the clocks skip moves forward by the length of the
gap (2:30 becomes 3:30 when clocks go from 2:00 to 3:00).

While private lessons are on, **Admin → Availability** shows an instructor's week (stacked by day on a phone) and their time off that
hasn't ended yet. An instructor sees and edits only their own. Front desk can see every instructor's but
change none; the owner and admins see and change anyone's. A staff member who isn't an instructor sees
that they don't teach private lessons.

Changing availability never cancels or moves a booking. Time off over a held or booked lesson is saved,
and the screen says how many lessons it overlaps: they stay booked, and staff cancel them from private lessons if
needed. Every change checks that the window or time off hasn't changed since it was read, and writes an
audit record.

<!-- section: packs -->

<!-- section: booking -->

<!-- section: list-and-cancelling -->

<!-- section: portal -->

<!-- section: public-page -->

<!-- section: portal-packs -->
