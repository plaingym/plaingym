<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Private lessons area

The rules every private lesson write uses (`docs/private-lessons.md` describes them for gym owners).
Each function runs inside the caller's gym transaction (`forGym`); none calls the network, and no caller
may call the network inside that transaction. The gym's private lesson rules come from
`readPrivateLessonRules(tx, gymId)` in `areas/settings/private-lessons.ts`, one read of the gym row in
the same transaction, because only settings code reads `gyms`.

## Lock order

Every private lesson write takes its locks in this order, and skips the ones it doesn't need:

1. the invoice (`lockInvoice`),
2. the household,
3. the member (`lockMemberPrivateCredits`, `FOR NO KEY UPDATE` on the member row),
4. the instructor (`FOR UPDATE` on the `private_instructors` row),
5. the booking.

Every booking of an instructor locks the instructor row before it checks the time, so two bookings of one
instructor never overlap.

## Parts

* `open-times.ts`: `listOpenTimes(tx, { gymId, lessonTypeId, from, to, now, rules, instructorId?, skipNotice? })`
  lists the starts a lesson type can be booked at between two local dates (at most 31 days apart, else
  400), each with the free instructors by display name and their rate. A start is a window's start plus a
  whole number of steps whose whole lesson fits before the window ends (by elapsed time; a skipped wall time
  isn't offered, a repeated one is its earlier instant). Starts overlapping the instructor's `held` or
  `confirmed` privates (a held one past its hold until it's released), time off or scheduled class sessions
  they coach are left out, and so are starts inside the notice or beyond the window unless `skipNotice`.
* `reserve.ts`: `reservePrivateTime(tx, input)` replays a request it already booked (`replayed: true`, or 409
  `request_id_reused` when the member, payer, payment, instructor, lesson type or start differ), refuses while private lessons are off (409 `private_lessons_off`),
  locks the instructor (404 when unknown, 409 `instructor_inactive`), share-locks the lesson type (409
  `lesson_type_inactive`), reads the rate (409 `not_taught`) and checks the member is in the paying
  household (404). Under the lock the start must be one `listOpenTimes` returns for that instructor, else 409
  `time_taken` (one of their held or confirmed privates overlaps) or `time_unavailable`. It inserts the
  booking at the rate's price with the payment mode, cutoff and late-cancel rule read in the same transaction
  (`held` until `holdExpiresAt` for `checkout`, `confirmed` otherwise) and audits
  `privates.booking.created`. Every 409 carries `details.reason`. Callers own the payment rows.
* `credits.ts`: the private credit ledger (`private_credit_entries`), apart from class credits.
  `usablePrivateLots` orders a member's lots of one lesson type as they are spent (earliest expiry, oldest,
  ID, never-expiring last; a lot is unusable from its exact expiry). `spendPrivateCredit` (with the member
  lock) writes one `use` per booking (only a confirmed booking paid by credit; 409 otherwise) or returns `insufficient_credits` writing nothing;
  `returnPrivateCredit` writes one `return` per booking, gives `false` when the lot's sale was reversed and
  `null` when the booking spent nothing. Only this ledger is read: class credits never pay a private lesson.
* `cancel-link.ts`: `createPrivateCancelLinks(key)` signs a booking for its gym (an HMAC-SHA-256 token in
  base64url, carrying the booking ID) and verifies it in constant time. A token doesn't expire; the
  booking's cutoff limits when it works. The key needs at least 32 bytes.
* `routes.ts` and `jobs.ts` collect one part file each per screen or surface, so each can change on its own.
  A route or job registered with `moduleId: 'privates'` exists only while the gym has private lessons on.
