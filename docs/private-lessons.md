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
values. While it can't load them, it says so, offers to try again and takes no changes. A save that
takes too long to answer may still have gone through, so the page loads the saved values in the same
way before it takes changes again. Each save is recorded in the audit log with the settings before and
after it.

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
that they don't teach private lessons. An instructor marked inactive keeps seeing and editing their own
availability (they just have no open times while inactive). The screen lists instructors from
`GET /api/privates/instructors`, which every staff role reads.

Time off must end after now, and its end must come after its start. The availability routes answer 400
with `details.reason` `end_before_start` (the end's wall time is at or before the start's, also for a
window), `range_skipped` (a skipped hour leaves the range no time, such as 2:00 to 3:00 on the day clocks
go forward) or `ended` (the time off ends at or before now), and the screen words each one.

Changing availability never cancels or moves a booking. Time off over a held or booked lesson is saved,
and the screen says how many lessons it overlaps: they stay booked, and staff cancel them from private lessons if
needed. Every change checks that the window or time off hasn't changed since it was read, and writes an
audit record.

<!-- section: packs -->
## Private lesson packs

A pack is several lessons of one lesson type for one price, often less per lesson than booking singly.
Packs are a catalog of their own, apart from class packs. Owners and admins set them up under
**Settings → Private lesson packs**, which appears while private lessons are on.

* **A pack** has a lesson type, a name, 1 to 50 lessons, a price in the gym's currency (a multiple of the
  smallest amount the currency can be charged in), an optional expiry of 1 to 3,650 days, tax rates, and is
  active or archived. A pack's lesson type must be active when the pack is created, moved to another type
  or restored; editing or archiving a pack whose type was archived still works.
* **A sale.** Staff sell a pack from a member's **Private lessons** tab with **Sell a pack**: it creates a
  one-off invoice for the member's household, with the pack's name and taxes, which staff collect like any
  invoice (saved card, pay link, or a cash or check payment). An archived pack or lesson type can't be
  sold. A pack that costs nothing is paid at once. The sale keeps the lesson type, lessons and expiry the
  pack had: a later edit of the pack changes no sale already made.
* **Credits.** When the invoice is paid, however it was paid, the member gets one credit per lesson, once.
  The credits belong to that member, follow them if they move to another household, and pay for one
  lesson of the pack's type each, with any instructor who teaches it. A paid pack marks the buyer's lead
  won, as a class pack does. A member erased before the invoice was paid gets nothing; the audit log
  records it and the gym's owners and admins get one email, so they can refund the payer.
* **Expiry.** With an expiry, the credits expire at midnight in the gym's timezone at the start of the day
  that many days after the later of the payment's date and the day the credits were added, so a payment
  recorded late never adds credits that have already expired. A credit can't be used from that instant;
  each night shortly after midnight the expired credits are written off in the credit history.
* **Refunds.** Within 15 minutes of a full refund of the invoice, the credits left from that pack are taken
  back; credits already used or expired stay used, and a lesson cancelled while the invoice stays refunded
  in full gets no credit back. A partial refund changes no credits. A pack refunded in full before its
  credits were added doesn't add them. When that refund later fails, so the invoice is paid again, the
  credits it took back are put back on the pack (with those of lessons cancelled meanwhile, which then read
  as returned; the member isn't emailed again), or the pack's credits are added if they never were, and
  that refund's failed-refund email to staff names what was put back, or says those credits had expired
  and can't be used; another failed refund's email names none. If the pack has expired by then, a lesson
  the gym cancelled meanwhile gets one new credit instead, as when the gym cancels a lesson from an expired
  pack (see **Cancelling a private lesson**), and a lesson cancelled for the student gets none. The same email says
  how many new credits were given; when the refund had taken no credits back, since the pack was used up, it
  names none. If the email's work never runs, credits the refund took back are still put back, credits of
  lessons cancelled meanwhile come back (or their new credits are given), and a pack's credits never added are
  added, within 15 minutes. A later full refund takes back what is unused again, those new credits included.
* **Lost disputes.** When the bank takes a pack's payment back through a lost dispute, the member keeps the pack's
  credits. The email that tells owners and admins about the loss names the pack and how many of its credits are used
  and left, so they can review it and remove credits by hand (below), or says that none are left. If staff collect the
  lost payment again on a new invoice (**Collect again**), refunding that invoice counts as a refund of the pack: once
  the pack's whole price has been refunded and the gym holds none of its money, the credits left are taken back as
  above. After a dispute over part of the payment, that means refunding both invoices.
* **Removing credits.** Owners, admins and front desk can take unused credits back without a refund: **Remove
  credits** beside a pack's credits, or beside the new credit of a lesson the gym cancelled, on the member's
  **Private lessons** tab, with how many and a reason. Removed credits can't be put back, no money is refunded
  and the member is sent nothing. Expired credits can't be removed, and a lesson already booked keeps its
  credit. The history shows the removal with its reason, which the member never sees and the member's erasure
  clears; the audit log records who removed how many, without the reason. A failed refund of the pack puts back
  only the credits that refund took.

The **Private lessons** tab lists the member's credits per lesson type, where they come from (with each
pack's invoice and expiry), and their history, newest first. It stays while private lessons are off, so
staff can still see, remove and refund what was sold, but it offers **Sell a pack** only while they're on (the API
still accepts a sale while they're off).

| API | Who |
| :--- | :--- |
| `GET /api/privates/packs`, `GET /api/privates/packs/{packId}` | owner, admin, front desk (`billing.read`) |
| `POST /api/privates/packs`, `PATCH /api/privates/packs/{packId}` | owner, admin (`privates.manage`) |
| `POST /api/privates/packs/{packId}/sell` with `{ memberId, dueOn }` | owner, admin, front desk (`payments.record`) |
| `GET /api/privates/members/{memberId}/credits` | owner, admin, front desk (`billing.read`) |
| `POST /api/privates/members/{memberId}/credits/remove` with `{ requestId, lotId, credits, reason }` | owner, admin, front desk (`payments.record`) |

These routes answer while private lessons are off. A removal's `requestId` is a UUID that becomes its entry's
ID: sending the same removal again answers the same entry, and the ID with other values 409
`request_id_reused`. More credits than are left answer 409 `insufficient_credits`, expired ones 409
`credits_expired`. Archive and restore a pack with `active` and its current
`revision`. An archived lesson type answers 409 with reason `lesson_type_inactive`, an archived pack 409
`pack_inactive`, an inactive tax rate 409 `tax_inactive` (on the pack) or `tax_rate_inactive` (on a sale),
a currency other than the gym's 409 `currency_mismatch`, and a stale `revision` 409.

<!-- section: booking -->
## Booking a private lesson

Owners, admins and front desk staff book from **Book a private lesson** on the admin's **Private lessons**
page, which offers it only while private lessons are on. They pick the member, a lesson type, a date, and one of the open times;
each time lists every free instructor with their price. Staff may book inside the minimum notice and
beyond the booking window, but never a time that has passed. Coaches can't book. A time someone else
took a moment earlier is refused with "That time was just taken. Pick another."

Every booking is paid one of three ways:

* **With a private lesson credit** of the lesson's type, when the member has one: one credit is spent and
  the lesson is booked. A member with only class pack credits can't pay this way.
* **At the gym:** the lesson is booked with an open invoice on the student's household, due today, at the
  instructor's price plus the lesson type's taxes, described as "<type> with <instructor>, <date and
  time>". A lesson with a price of zero is settled at once.
* **Online:** the time is held while the booker pays through a Stripe Checkout that lasts 35 minutes.

Staff book with a credit or at the gym. For bookings members and visitors make, the gym's payment rule
decides what they may choose: **Online** takes payment online, **Online or at the gym** lets the booker
choose, and **At the gym** never takes payment online. While billing isn't live (the billing switch is
off, or the gym has no Stripe keys), a booking that would pay online is booked with an open invoice
instead, whatever the rule says.

A booking request carries its own ID, so sending the same request again returns the first booking: one
lesson, one credit spent or one invoice.

### The hold while paying online

A held time counts as taken. When the Checkout is paid, the lesson is booked. When the hold ends unpaid,
the invoice is voided, which first closes the Checkout at Stripe, and only then is the time offered again;
nothing else is written. If the Checkout was completed or a bank payment is still processing at that
moment, the time stays held until the payment settles, and the app checks again every five minutes. If
the Checkout can't start at all, the time is released at once and the booker is asked to try again
later. A retried request whose Checkout can't be reopened gets the same answer but keeps its hold until it
ends, since the booker may still be paying in the Checkout the first request opened.

A payment that reaches Stripe after the time was released is refunded in full automatically. The booker
gets an email saying "Your payment arrived after the time was released, so it has been refunded in full",
and the owners and admins get the duplicate payment notice. The lesson is not booked.

### Emails

When a lesson is booked, the booker gets a confirmation naming the lesson type, the instructor, the local
date and time, and whether it was paid, paid with a credit, or is to be paid at the gym. It goes to the
student's own email or, when the student has none, to the household member whose email is the
household's billing email (a parent booking for a child; with no such member there is none), and follows the
member email switch and each member's opt-out. A visitor's confirmation also carries a link to cancel the
lesson. The instructor gets a notice at their login email with only the student's first name and the
time; it is a staff notice, so the member email switch doesn't stop it. An instructor without a login
gets none.

Each private lesson email, this one and the cancellation and refund emails, is written in its recipient's own language
(the student's, or the instructor's staff profile's), else the gym's, with dates and times in that language's formats.
The lesson's invoice line is written once, when the lesson is booked, in the student's language, else the gym's.

### API

`GET /api/privates/options?memberId=` (the active lesson types with their instructors' prices and the
member's credits of each type), `GET /api/privates/open-times` (a lesson type's open starts between two
local dates, at most 31 days apart) and `POST /api/privates/bookings` (201, or 200 with the first booking
for a repeated request) need the `privates.book` permission and exist only while private lessons are on.

<!-- section: list-and-cancelling -->
## The list and attendance

**Private lessons** in the admin menu lists the private lessons that start in a date range of up to 92 days, in the
gym's time zone, earliest first, and can narrow them to one instructor (any instructor, whether or not they teach a
lesson in those dates). Owners, admins and front desk see every private lesson; a coach sees only the lessons they
teach. The list stays while private lessons are off, so staff can still mark and cancel lessons booked before. It shows
at most 1,000 lessons; a range with more says "More lessons aren't shown; narrow the dates."

Once a lesson has started, any staff member who can see it marks it **Attended** or **No-show**, and can change the
mark later. A private lesson is never class attendance: it doesn't count in class attendance, rank promotion criteria or
attendance reports.

## Cancelling a private lesson

Only a booked lesson can be cancelled. A lesson waiting for its online payment is released when its hold ends.

| Who cancels | Until | The credit or payment |
| :--- | :--- | :--- |
| The student, from the portal | The cancellation cutoff | Comes back |
| Owners, admins and front desk: **Cancel** | The end of the lesson | Comes back before the cutoff. After it, it's kept when a late cancellation keeps the payment; otherwise it comes back until the lesson starts |
| Owners, admins and front desk: **The gym cancelled** | The end of the lesson | Always comes back, except a credit whose pack was refunded. A credit whose pack has expired comes back as a new credit |

The cutoff and whether a late cancellation keeps the payment are the ones the booking kept when it was made, never the
gym's current rules. Coaches can't cancel.

When it comes back, a credit goes back to the pack it came from, once (if that pack was refunded, the credit stays
used; if that pack has expired, the credit isn't returned, and the cancel dialog, the answer, the student's email and
the lists afterwards say so). When **The gym cancelled** a lesson whose credit's pack has expired, the student gets one
new credit of the same lesson type instead, usable for the pack's own expiry length counted from the day of the
cancellation (or without expiry when the pack had none); a later refund of the old pack doesn't take it back. A
student's erasure, which cancels their lessons as the gym, gives them no new credit. A lesson the gym cancelled
while its pack stood refunded gets that new credit when the refund later fails, if the pack has expired by then
(see **Refunds** above): its length then counts from the day the credit is given, and a later full refund takes
this one back while it's unused. An unpaid
invoice is voided; a paid invoice's card and bank payments are refunded in full,
once, to the payments that paid them, and a refund that fails is tried again, up to 25 times over several days. After
that the app gives up and **System health** counts a failed job, so check the lesson's invoice (a job that gave up is finished by the app once nothing is left to refund: a lost dispute took all of each payment, or staff refunded what the dispute and earlier refunds left, with no refund pending). When staff had
already refunded part of the card or bank payments before the cancellation, only what's left is refunded, and with no
cash, check or other payment owed back the student's email says "What's left of your payment will be refunded."; when
they had refunded all of them, the email says
the payment has already been refunded, or "A refund of your payment is already under way." while that refund is still
pending. What the bank gave back through a lost dispute counts as refunded too, so the app never refunds it again. The admin and portal screens say "Any payment for it comes back." rather than how. A cash, check or other payment recorded by staff
can't be refunded automatically, so it stays recorded as paid: the student's email says the gym will refund it in
person (unless staff recorded that refund before the email went: then, with no card or bank part left to refund, it
says the payment has already been refunded), and
owners, admins and front desk get one email ("Cash or check owed back for a cancelled private lesson") naming the
lesson, the student and the amount owed back, to hand it back and then record the refund on the invoice. That email
needs the gym's email settings, and isn't sent once the refund is recorded. Either way, the billing dashboard counts
the lesson under "Owed back for cancelled private lessons" until staff record its refund.

When a lost dispute took the lesson's payment and staff collected it again on a new invoice (**Collect again**), that
invoice belongs to the lesson too. If it's paid, its payment comes back in the same ways: a card or bank payment is
refunded automatically, and a cash or check payment is owed back by the gym on that invoice. If it's still unpaid, it's
voided. If a bank debit is still paying it, the refund waits for the debit. The student never gets back more than the
gym holds for the lesson. When the gym has to hand back money on more than one invoice, the staff email names each invoice
with its amount. Once a lesson is cancelled and its payment comes back, **Collect again** is no longer offered for it; after
a late cancellation that keeps the payment, it still is.

A payment marked "Stripe test mode" took no money, so nothing is refunded for it; cash or a check beside it is still
handed back. The email for a lesson paid only that way says "No money was taken for this lesson, so there is nothing to
refund."

With Stripe disconnected, the app can't refund a card or bank payment, so staff do: the student's email says the gym will
refund the payment itself, and the same staff get one email ("Payment to refund for a cancelled private lesson") with the
amount to refund in the Stripe Dashboard, and any cash part to hand back. The billing dashboard counts the lesson too.
The same goes, with Stripe connected too, for an online payment Stripe took in another currency than the invoice's and
staff recorded on it: only Stripe can refund that one, and the staff email says so. With Stripe connected, the lesson
leaves the billing dashboard by itself once Stripe reports the full refund, and the invoice stays paid. If you record
such a refund by hand and Stripe later reports that it failed, the lesson is owed again and owners and admins get an
email, as below.
When Stripe took more than the invoice's amount, its refunds give that excess back first. The staff email's amount to
refund in Stripe includes the excess and says how much it is; refunding less leaves part of the lesson owed.
An unpaid lesson whose online payment didn't match its invoice waits for staff to settle that payment on the invoice. If
the lesson is cancelled meanwhile, the app voids the invoice, or refunds the payment staff recorded, once they have
settled it, however long that takes.
A refund the app had already given up on before the disconnect reaches staff the same way, within about an hour.
One it gives up on after the disconnect is tried again once a day.
The app never sends that refund later, not even once Stripe is connected again, since the gym may already have made it.
Check the Stripe Dashboard before refunding one. If the app had asked Stripe for the refund and got no answer before the
disconnect, the email says so: the refund may already have been made. If the payment is disputed, the email says to check
the dispute in Stripe first. Don't refund what the bank gives back to the payer: when a dispute over the whole payment is
lost, choose **Already refunded in Stripe** to take the lesson off the dashboard. When the app already knows that a dispute
is lost, it asks only for the part the bank didn't give back, and the student's email promises only that part; with
nothing left, it says the payment has already been refunded. A lost dispute recorded before the app kept disputed amounts,
or one Stripe reports in another currency than the payment's, counts as the whole payment, and so does one Stripe reports
at 99% or more of the payment (exchange rates can turn 80.00 into 79.93). Once it's refunded there, an
owner or admin opens the lesson's invoice,
chooses **Already refunded in Stripe** and confirms the amount. That records the refund of the whole card and bank part
and takes it off the billing dashboard; it sends no money and no email, and works with Stripe connected or not. A cash part
stays owed until its own refund is recorded. If Stripe later reports the same refund, it isn't counted twice; if Stripe
reports that it failed, the lesson is owed again and owners and admins get an email. When Stripe's other refunds of that
payment still cover the record, as after a first attempt that failed and a second that went through, owners and admins
get the email but nothing more is owed, so check the Stripe Dashboard before paying anyone back another way. A refund you
make there for what is owed again counts on its own once Stripe reports it. If the lesson stays on the billing dashboard
although you refunded it, choose **Already refunded in Stripe** again.

When it doesn't come back, the credit stays used, an unpaid invoice
is still owed and nothing is refunded; staff can still refund the invoice themselves. The cancel dialog shows which of
these will happen before staff confirm.

Each cancellation emails the student what happens to the credit or payment, when the gym sends member emails and the
student has an email address, and emails the instructor the student's first name and the time, when the instructor
has a login. A cancellation sends each of these once. The email goes only to the student's own address: a student
without one (a child, say) gets none, and the household isn't emailed instead. An erased student gets no email, and
their instructor's email says "a student" instead of a name.

Erasing a member cancels each of their upcoming private lessons, booked or waiting for its online payment, as **The gym
cancelled**: the credit or payment comes back as for any gym cancellation, the instructor's time is free again, the
instructor is told, and the student gets no email. A lesson whose cancellation fails during the erasure (a database
or payment error, say) is tried again in the background until it's cancelled; the erasure itself isn't affected.

In the portal, a household sees its members' private lessons, but the price and how a lesson was paid only for the
lessons that household paid for (and the invoice only to its payer), so after a member moves to another household, the
new one doesn't see what the old one paid. Cancelling such a lesson in the portal answers the outcome `cancelled`, never
whether a credit or an invoice paid for it, and its `cancelReturned` is null, so the cancel dialog says only "The lesson
will be cancelled.", the page afterwards "Lesson cancelled.", and the list shows it as **Cancelled** with no word on
what came back. Only the payer sees invoices, so an adult member who isn't the payer, cancelling their own lesson an
invoice paid for, also reads `cancelled`, never whether the invoice was voided or refunded. The cancellation email of a
lesson not paid with a credit says only that the lesson is cancelled to a student who isn't the payer: one with a
member-only portal login, or one with no login while the household has a payer login and the student's email address
(ignoring case and spaces around it) is neither one of its payer logins' addresses nor the household's billing email
address. A student with no login whose household has no payer login, or whose address is a payer login's (often a
child's) or the household's billing address, and the payer read what happens to the payment. A payer whose portal login
isn't linked to their member record, and whose member email is neither their login's address nor the billing address,
reads only that the lesson is cancelled; the invoice in the portal shows what happened to it. A student since moved to
another household reads only that the lesson is cancelled, whatever paid for it.

For a lesson paid with a credit, staff and the household that paid also read when the credit's pack expires
(`creditExpiresAt`), whether the pack stands refunded (`creditWithheld`, so cancelling keeps the credit), and
`creditExpired`: for a lesson not cancelled, whether the pack has expired by now; for a cancelled one, whether the
credit wasn't returned because its pack had expired where the cancellation would otherwise have given it back (before
the cutoff, or by the gym, with the pack not refunded). So a credit kept by a late cancellation or a refunded pack
reads "The credit stays used." (in the portal, "The credit for it wasn't returned."), never that it had expired, and the
cancel dialogs compare the pack's expiry with the time they ask, not with when the page loaded; a refunded pack's
credit previews as staying used. When a coach who can't cancel lessons opens **Private lessons**, the instructor
filter offers only their own name. The portal's **Private lessons** page shows a household's latest 1,000 lessons and
says when older ones aren't shown.

<!-- section: portal -->
## Booking in the member portal

While private lessons are on, the portal's **Private lessons** page links to **Book a private lesson**. A member books
for themselves; a payer books for any member of the household they may book classes for. Members who book only for
themselves can't book for anyone else in the household, and nobody can book for another household's member. The
member doesn't need a membership, and a frozen member books too; a cancelled member can't book in the portal (the gym
books for them).

They choose the member (a payer only), a lesson type, a date, and one of the open times; each time lists every free
instructor with their price. Only times inside the minimum notice and the booking window are offered, and a time never
says who holds it. A time someone else took a moment earlier is refused with "That time was just taken. Pick
another.", and the open times load again.

A private lesson credit of the type is the default way to pay when the member has one. Otherwise the gym's payment
rule decides: **Online** offers paying online, **Online or at the gym** offers both, and **At the gym** offers only
paying at the gym; while billing isn't live, only paying at the gym is offered. Paying online holds the time and opens
the Stripe Checkout: a paid lesson comes back to the **Private lessons** page, and closing the Checkout comes back to
**Book a private lesson** while the hold runs out. A member who isn't the household's payer never sees the invoice.

`GET /api/portal/privates/options` (the active lesson types with their instructors' prices, the member's credits of
each type, and the other ways the gym offers to pay; `memberId` names another member of the household),
`GET /api/portal/privates/open-times` and `POST /api/portal/privates/bookings` (201, or 200 with the first booking for a
repeated request, with `checkoutUrl` while the time is held for an online payment) need `bookings.self`, and
`bookings.household` for another member of the household. They answer 404 for a cancelled member, and a booking checks
the login's access to the member again as it commits, so one whose access was removed meanwhile books nothing. They
exist only while private lessons are on.

<!-- section: public-page -->
## Booking on the public page

`/privates` lets anyone book a private lesson, member or not, without signing in. Like `/join`, `/trial` and `/drop-in`
it doesn't need the public website, and it exists only while private lessons are on; the footer of those pages links
it then. It follows the device's light or dark setting and works on a phone.

The page lists the lesson types with every instructor's price. The booker picks a lesson type and a day, and then one
of that day's open times (inside the minimum notice and the booking window); each time lists every instructor who is
free then, by name and price. They enter their name, email and phone (optional) and the student's name and date of
birth: their own, or for a child, the child's. When the gym asks for waivers at booking, they review and sign each of
the gym's current waivers on the page, as on `/drop-in`, before booking. Only the optional fields are marked, and
a missing or wrong one gets its own message under it. A time someone else took a moment earlier is
refused with "That time was just taken. Pick another."

* With no lesson type that has an instructor with availability (or with waivers asked for and none to sign), the page
  says "Contact the gym to book a private lesson."
* While only members may book, the page says "Sign in to the member portal to book a private lesson" and books nothing.

The booker pays as the gym's payment rule says: online through a Stripe Checkout that holds the time for 35 minutes, at
the gym ("Pay at the gym"), or their choice of the two. While billing isn't live, every booking is paid at the gym. After
paying online the booker comes back to a page that says the payment is being confirmed and then shows the booked lesson.
If they leave the Checkout without paying, the page says the time stays held until the hold ends, and **Release this
time now** frees it at once.

Every booking makes a new visitor record, as `/drop-in` and `/trial` do: with waivers asked for, the signed drop-in
admission becomes a visitor; otherwise a new prospect with a household. Either way the person's lead is from "Private
lesson" (an admission's lead keeps a source staff set before the booking). The page never looks up an existing
household by email, so a member who books here appears as a new person for staff to match, and an email the gym already
has gets exactly the same answer as a new one. Bookings from one address are limited like the other public forms (ten
in 15 minutes).

A booking that doesn't go through doesn't leave a second record when the booker tries again. With waivers asked for,
the open page keeps using the admission it signed for the same details (signing again after a reload makes a new
one). Otherwise, when the time was taken at the last moment, the lesson type is no longer offered, or the online
payment can't start, the page remembers the prospect it made for 15 minutes in that browser; the next booking reuses
it when the contact and student details are exactly the same, and makes a new one otherwise. A double submission of
one booking makes one person and one booking.

The booker's confirmation email carries a link to cancel. Before the cancellation cutoff the link's page shows the lesson
and **Cancel this lesson**, which cancels it as the student would from the portal: the payment comes back, or the open
invoice is voided; the page says "Any payment for it comes back." A card or bank payment is refunded in full (by
the gym itself while Stripe is disconnected); a cash or other payment staff recorded is handed back by the gym in person
([Cancelling a private lesson](#cancelling-a-private-lesson)). The link works for that one lesson only and has no expiry of its own; after the cutoff its
page says "Contact the gym to change this lesson.", or "Ask at the gym to change this lesson." when the gym published no
phone or email.

### API

`GET /api/public/privates/options` (what the page offers), `GET /api/public/privates/open-times` (a lesson type's open
starts between two local dates, at most 31 days apart, with each free instructor's price) and
`POST /api/public/privates/bookings` (201, or 200 with the first booking for a repeated request; 409 with
`members_only`, `waivers_required`, `time_taken`, `payment_mode` and the other booking refusals) are public and exist
only while private lessons are on.

<!-- section: portal-packs -->
## Buying a pack in the portal

While private lessons are on, the member portal has a **Private lesson packs** page. It lists the packs the
gym sells online, each at its total with tax, and the chosen member's private lesson credits per lesson
type, with the earliest day some of them expire. A pack is listed only when it can be bought: active, of an
active lesson type, in the gym's currency, linking only active tax rates, and with a price and total a card
can pay (a pack that costs nothing, or less than the smallest card charge in the gym's currency, is sold
only at the desk).

* **Who.** The household's payer sees and buys for any member of the household; an adult member with their
  own login sees their own credits and the packs, and asks the payer to buy.
* **A purchase** is the same sale as staff make: a one-off invoice to the household, due the day it's
  bought, with the pack's name and taxes. The page then opens Stripe Checkout for that invoice, as the
  portal's **Billing** page does, and the member gets the credits once it's paid. Each purchase carries a
  request ID, so a retried purchase finds the same sale and invoice instead of making another, also when
  it continued an earlier purchase whose invoice was paid meanwhile. Leaving
  Checkout returns to the packs page; the invoice stays open on the **Billing** page, and buying the same
  pack for the same member again pays that invoice rather than issuing another, also when two tabs buy it
  at once. The payer's page then shows that pack at the amount of that invoice, which is what Checkout
  charges, even after the gym changes the pack's price or taxes. While a payment of that invoice is still
  processing, or the gym is checking the invoice, the purchase is refused and the page says why. A pack
  sold at the desk is its own sale: buying it in the portal issues a new one.
* **While billing is off** (Settings → Go live), a purchase is refused and the page asks the member to have
  the gym sell them a pack.

| API | Who |
| :--- | :--- |
| `GET /api/portal/privates/packs?memberId=` | the login's own member (`bookings.self`); another member of the household needs `bookings.household` (payer) |
| `POST /api/portal/privates/packs/{packId}/buy` with `{ requestId, memberId }` | the household's payer (`billing.manage`) |

Both answer 404 while private lessons are off, for a member outside the login's household, for another
gym's pack, and for a login without the permission; a purchase also answers 404 for a cancelled member, as
the page leaves them out. A cancelled member's list still shows their credits but offers no packs. A purchase answers `{ checkoutUrl, expiresAt, invoiceId }`, or 409 with reason
`billing_not_live` while billing is off, `pack_inactive` or `lesson_type_inactive` for an archived pack or
lesson type, `tax_rate_inactive` for a pack linking a turned-off tax rate, `below_minimum` or `off_step` for
a price, or a total with tax, a card can't pay, `request_id_reused` for a request ID already used for
another member or pack, `payment_processing` while a payment of the member's unpaid purchase of the
pack is processing, `invoice_held` while that purchase's invoice is held for the gym's review, and
`checkout_in_progress` when another purchase of the pack by the same login started its payment at the same
moment (the page asks the payer to try again). Each
listed pack carries `amountCents` (its price) and `totalCents` (what its invoice charges with its taxes;
for the payer, a pack with an unpaid purchase for that member shows that invoice's amount). A refused purchase issues no invoice, including when staff move the member to
another household or cancel them while it runs.
