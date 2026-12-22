<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Private lessons area

The rules every private lesson write uses (`docs/private-lessons.md` describes them for gym owners).
Each function runs inside the caller's gym transaction (`forGym`); none calls the network, and no caller
may call the network inside that transaction. The gym's private lesson rules come from
`readPrivateLessonRules(tx, gymId)` in `areas/settings/private-lessons.ts`, one read of the gym row in
the same transaction, because only settings code reads `gyms`.

## Lock order

Every private lesson write takes its locks in this order, and skips the ones it doesn't need:

1. the gym row (`FOR SHARE` through `lockGymCurrency`; only lesson type and private pack creates and private pack
   edits that set a currency, which read the gym's currency),
2. the invoice (`lockInvoice`),
3. the household,
4. the member (`lockMemberPrivateCredits`, `FOR NO KEY UPDATE` on the member row),
5. the instructor (`FOR UPDATE` on the `private_instructors` row),
6. the booking.

A pack sale with a `requestId` takes that ID's transaction advisory lock (`lockPackRequest`) before all of these.

Every booking of an instructor locks the instructor row before it checks the time, so two bookings of one
instructor never overlap.

A lesson type edit share-locks the instructors it names (in ID order) before it locks the lesson type, as a
booking does, then share-locks its tax rates in ID order before it reads or replaces their links.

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
  `returnPrivateCredit` writes one `return` per booking, gives `false` while the lot's sale stands reversed or is
  refunded in full (`refundedPrivateSales`: `refundedInFull` of `areas/billing/sale-invoices.ts`, by its invoice's status or,
  once a lost payment was collected again, across all of the sale's invoices; it holds wherever "refunded" is said of a
  sale below) (and audits `privates.credits.return_withheld` on the booking, once), `'expired'` (writing nothing) when the lot has
  expired and the booker or staff for them cancelled, and `null` when the booking spent nothing. When the gym cancelled
  (`by: 'gym'`, with the gym's timezone) and the lot has expired, it writes one fresh `grant` of one credit instead,
  tied to the booking and to no sale (one per booking by `private_credit_entries_grant_booking_key`), of the lot's
  lesson type, expiring at local midnight `expiryDays` after the cancellation's local date (the pack's, following a
  granted lot back to its sale; null never expires), audits `privates.credits.cancel_granted` with the cancellation's
  actor (`actor`, the system by default) and gives `true`. The
  refunded-pack check on the old lot runs first, and an erased member gets no fresh credit (`'expired'`, as before). The fresh lot is spent, given back to and expired like a sale's lot;
  it belongs to no sale, so a later refund of the old pack doesn't take it back (one a failed refund released is the
  exception, `packs.credits.ts` below). `saleReversal` says whether a sale stands reversed: more
  `reverse` than `reinstate` entries, read holding the member's credit lock, which every writer of them takes
  (after the invoice lock), and what the standing reversal took from which lots.
  Only this ledger is read: class credits never pay a private lesson.
* `packs.ts`: `createPrivatePackCatalogService` lists, reads, creates and updates private lesson packs, apart
  from class packs: a lesson type, 1–50 lessons, a price in the gym's currency (shared money validation, with the
  stored currency's charge step on amount-only edits), optional expiry of 1–3,650 days and tax rates. It
  share-locks the lesson type (404 when foreign; 409 `lesson_type_inactive` when archived on create, on a move to
  another type or on restore) and the tax rates in ID order before reading links, checks `revision`, and audits
  `privates.pack.created` / `privates.pack.updated` with before and after. Reads carry `lessonTypeName`.
* `packs.sales.ts`: `createPrivatePackSalesService().sell(context, packId, { memberId, dueOn }, { requestId? })` locks
  the household then the member (erasure's order; a member who moved or was erased meanwhile is 404), then
  share-locks the pack (409 `pack_inactive`) and its lesson type (409 `lesson_type_inactive`), and issues the
  one-off invoice through billing's `issueOneOff` with the pack's name and taxes. The sale row keeps the lesson
  type, lessons and expiry; invoice, lines, sale and audits (`privates.pack.sold`) commit together. A zero total is
  settled through the given transitions' `settleZero` after commit (the hourly sweep recovers a failed one). A
  `requestId` makes a retry find the first sale's invoice, whatever its status, also for a request that continued an
  earlier sale (found by its `privates.pack.continued` audit; 409 `request_id_reused` for another member or pack).
  Every sale with a `requestId` takes a transaction advisory lock on the gym and that ID first, so two sends of one
  ID at once, for one member or two, decide one after the other and the ID is recorded on one sale.
  A household buying for its own member (the portal) also gives `householdId`: the sale then answers 404 when the
  locked member is in another household or `cancelled` (and when a replayed sale, or the sale a replayed request
  continued, belongs to another household), and
  refuses an issued total, taxes included, that a card can't pay (409 `below_minimum` / `off_step`), all before
  anything commits. Staff sales leave it out. With both, `continueUnpaid` (the portal's `buy`) locks the member
  `FOR UPDATE` instead and may answer the household's unpaid portal sale of the pack instead of selling; see
  `portal-packs.ts`. `unpaidPortalSales(tx, { householdId, memberId, packIds })` reads, per pack, the household's latest
  portal sale to the member whose invoice is still unpaid, with whether a payment attempt of it is `pending`.
* `packs.credits.ts`: `createPrivatePackCredits()` (`grantPrivatePackCredits(gymId, invoiceId)` with the defaults).
  `grant` runs after any invoice is paid and returns at once for one that isn't a pack sale's. It locks the
  invoice then the member, needs `paid` or `partially_refunded` and no standing reversal of the sale (a reversal
  that found no lot wrote no entry, so it doesn't block a grant once the invoice is paid again), and writes one `grant` (the unique index makes a replay write nothing) with
  the expiry at local midnight starting the day `expiryDays` after the later of the local paid date and the
  grant's (null never expires); audit `privates.credits.granted`; and marks the buyer's lead won (`markLeadWon`). An
  erased member gets nothing, one `privates.credits.not_granted` audit and one `private_credits_not_granted` staff
  notice effect. `reverse(gymId, saleId)` writes, for a sale refunded in full (never for a lost dispute alone),
  one `reverse` of its lot's remainder (and one of each fresh lot a failed refund released for one of its lessons,
  below) unless a reversal stands, or with nothing left only the audit, once; a reversal
  put back lets a later full refund reverse again. `reinstatePrivateCredits(tx, gymId, clock, invoice, refundId?)`,
  which the invoice transitions' `refund_failed` staff notice effect calls under the invoice lock, writes for a sale
  standing reversed that is no longer refunded in full (also when the failed refund was of an invoice that collected its lost
  payment again; `invoice` is always the sale's own) one `reinstate` of what each `reverse` took
  (none for a member erased since), a `return` for each lesson whose credit was withheld meanwhile (the booking then
  reads `cancelReturned: true`, with a new revision and no second member email), and audits
  `privates.credits.reinstated` with the refund it was put back for: the first refund of the sale's invoices audited
  `billing.refund.reversed` since the reversal and not named by an earlier reinstatement. It answers, for the notice of
  `refundId`, what the standing reversal took and that it stays, or what was put back when the reinstatement is that
  refund's (a replay answers the same and writes nothing), with how many fresh credits it gave, or nothing. With no
  reversal standing and the invoice paid again, it instead returns each withheld lesson's credit and audits
  `privates.credits.withheld_returned` on the sale. With the lot expired, either way, a withheld lesson the gym
  cancelled gets the fresh lot `returnPrivateCredit` grants for a gym cancellation (once, its expiry counted from the
  release), and a lesson cancelled for the member gets nothing. Such a lot is told from a cancellation's own by being
  written after the lesson's `cancelled_at`, and while unused a later full refund takes it back with the sale's
  lot. `reinstate(gymId, saleId)` does either for the
  reversal sweep, so a notice effect that never runs can't leave the credits taken or withheld. A booking's credit returns to a
  reinstated lot. `expire(gymId, memberId)` writes
  one `expire` per lot past its expiry with credits left. `remove(context, memberId, { requestId, lotId, credits, reason })`
  is staff taking unused credits off one lot for good: under the member lock, one `remove` with the staff user and the
  reason, and the audit `privates.credits.removed` without the reason (erasure blanks it on the entry). The request ID is the
  entry's ID: a retry answers the entry, other values 409 `request_id_reused`. 409 `insufficient_credits` or
  `credits_expired`; 404 for a lot that isn't the member's, and for an erased member. It carries no sale, so a refund's
  `reverse` takes, and its `reinstate` puts back, only what removals left. `read` returns the usable balance per lesson type, the
  usable lots in spending order and a page of entries, each with its sale's invoice.
* `packs.jobs.ts`: `privates.packs.reverse` every 15 minutes and `privates.credits.expire` at 00:09 gym time, both in
  the batch lane and without `moduleId`, so they run while private lessons are off. Each scans bounded pages of
  candidates, filtered in the query (refunded sales with no standing reversal and work left: credits left on the lot or
  on a fresh lot released for one of its lessons, or no `privates.credits.reversed` audit yet; then sales whose invoice
  is `paid` or `partially_refunded` again and whose member isn't erased, with a standing reversal or a withheld credit
  not yet returned to an unexpired lot or, for a lesson the gym cancelled from an expired one, not yet granted afresh,
  which it puts back; then sales of such an invoice with no
  `grant`, no standing reversal and a member not erased, which it grants; lots past expiry with no `expire` entry and
  credits left, a sale's or a gym cancellation's alike) and takes one short transaction per sale or member. A sale that throws is logged
  (`privates.packs.sweep_failed`) and skipped, so later sales and passes still run; the run then fails with the first
  error. A partial refund changes nothing. The query also takes in sales whose lost payment was collected again, by those
  invoices' statuses, and `refundedPrivateSales` then decides which of the page stand refunded in full.
* `packs.routes.ts`: the staff routes in `docs/private-lessons.md` (Private lesson packs), mounted without `moduleId`;
  `configurePrivatePackSales(service)` selects the sale service they use.
* `portal-packs.ts`: `createPortalPrivatePacksService({ sales, billing })`. `list(identity, { memberId? }, timezone)`
  checks the member through the household context (the login's own member with `bookings.self`, another with
  `bookings.household`) and a `forHousehold` read, then returns the packs a household can buy (none for a `cancelled`
  member): active, of an active lesson type, in the gym's currency, linking only active tax rates, with a price and
  taxed total a card can pay, each with `totalCents` worked out as its invoice would be on the gym's local date; and
  the member's usable credits per lesson type (`privateCreditLots`). `buy(identity, packId, { requestId, memberId }, timezone)`
  needs the payer and a member of the household who isn't `cancelled` (404 otherwise), refuses while billing is off
  (409 `billing_not_live`) and a price a card can't pay (409 `below_minimum` / `off_step`) before issuing anything.
  It sells through `sell` with the request ID and the login's `householdId` (so a member moved or cancelled meanwhile,
  or a taxed total a card can't pay, issues nothing), due the gym's local date, and, while the pack is still one `list`
  offers, `continueUnpaid`: with the member row locked `FOR UPDATE`, the sale reads the household's latest portal sale
  (one with a request ID) of the same pack to the same member (`unpaidPortalSales`) and, while its invoice is `open`,
  `past_due` or `processing`, answers that invoice instead of selling again, so two purchases at once leave one unpaid
  sale. A continuing purchase records its request ID on that sale with one `privates.pack.continued` audit (`after:
  { requestId, invoiceId }`, written once per request ID: under the lock it first looks the request ID up again, and
  answers what an earlier send recorded), so its retry finds that sale's invoice also once it is paid.
  It refuses, writing nothing, with 409 `payment_processing` while that invoice is `processing` or has a
  `pending` payment attempt, and 409 `invoice_held` while it is held for review. A pack no longer offered sells without
  the option, so the sale refuses it. It starts the portal billing's Checkout (`pay` with `portalPackCheckout`), whose
  cancel returns to `/portal/privates/packs`. For the payer, `list` gives a pack with such an unpaid sale that invoice's
  amount as `totalCents`, which is what buying it again charges after a price or tax change; other logins see the
  catalog's total.
* `portal-packs.routes.ts`: the portal routes in `docs/private-lessons.md` (Buying a pack in the portal), registered
  with `moduleId: 'privates'` through the portal answer helper. A buy sets the same Checkout return cookie as the
  portal billing page (`setPortalCheckoutReturn`). `configurePortalPrivatePackSales(service)` selects the sale service.
* `cancel-link.ts`: `createPrivateCancelLinks(key)` signs a booking for its gym (an HMAC-SHA-256 token in
  base64url, carrying the booking ID) and verifies it in constant time. A token doesn't expire; the
  booking's cutoff limits when it works. The key needs at least 32 bytes.
* `catalog.ts`: `createPrivatesCatalogService` lists, reads, creates and updates lesson types. A type's
  currency is the gym's; its instructors are exactly its `private_instructor_rates` rows, each price on the
  currency's charge step (else 400). An update that gives `instructors` replaces the list: a removed
  instructor's rate row is deleted, a changed price updated, a new one inserted; no booking is touched. An
  inactive tax rate (409 `tax_rate_inactive`) or an inactive instructor (409 `instructor_inactive`) can't be
  added, though one already on the type may stay. Each change checks `revision` and audits
  `privates.lesson_type.created` or `.updated` with before and after.
* `instructors.ts`: `createPrivateInstructorService` lists instructors and marks a staff profile as teaching
  privates or not. The first mark (no `revision`) creates the row; later ones need its `revision` (409
  otherwise, and for a first mark that races another). Unmarking keeps the row, its rates and bookings;
  `listOpenTimes` skips inactive instructors. Audits `privates.instructor.created` or `.updated`.
* `catalog.routes.ts`: the lesson type and instructor routes (`privates.teach` to read, `privates.manage` to
  change), registered with `moduleId: 'privates'`.
* `availability.ts` and `availability.routes.ts`: instructors' weekly windows and time off (every route
  `privates.teach`; the routes don't depend on private lessons being on, while the admin's Availability
  screen is listed only while they are). A change to
  instructor X needs `privates.manage` or X's own staff profile (by user), a read `privates.manage`,
  `privates.book` or X's own profile, else 403; another gym's instructor, window or time off is 404. Every
  change locks the instructor row first, so windows of one weekday never overlap (409 `window_overlaps`);
  edits and deletes check `revision`, and every change is audited (`privates.window.*`,
  `privates.time_off.*`). Time off never changes a booking: it is saved and its response lists the held or
  confirmed bookings it overlaps in `conflicts`. An instructor marked inactive still reads and changes their
  own. A refused change answers 400 with `details.reason` `end_before_start`, `range_skipped` (a skipped hour
  leaves a time off range no time) or `ended` (a time off ending at or before now). The Availability screen
  lists instructors from `GET /api/privates/instructors` (`catalog.routes.ts`) and finds the caller's own by
  the session's staff profile; this area mounts no instructor list of its own.
* `booking.ts`: `createPrivateBookingService`, the one booking service every surface calls (`docs/private-lessons.md`,
  Booking a private lesson). `book(context, request, booker)` replays a request ID it already booked, then pays with
  a credit (`lockMemberPrivateCredits`, `reservePrivateTime`, `spendPrivateCredit` in one transaction; 409
  `insufficient_credits`), at the gym (an open one-off invoice through `issueOneOff`, settled with `settleZero` after
  commit when its total is zero), or online. `pay: 'online'` is 409 `payment_mode` for staff and in the `gym` mode, and
  is paid at the gym while billing isn't live; a `gym` booking by a member or visitor is 409 `payment_mode` in the
  `online` mode while billing is live. Online, one transaction holds the time (`held` for 35 minutes), issues the
  invoice and a `pay_invoice` signed link whose token is never shown; `startCheckout` then starts the signed-link
  Checkout outside any transaction with the caller's fixed return paths, extends the hold to the session's expiry and
  queues `privates.hold.release` at its end. A Checkout that can't start releases the hold at once: 503
  `checkout_unavailable`; a retried request whose Checkout can't resume gets the same 503 but keeps its hold until
  the release job, since its first session may be open. `releaseHold` voids the invoice through the payment service (which releases the Checkout at
  the provider first) and only then moves a still-held booking to `released`; a void refused with 409 (the Checkout
  completed, a payment processing) keeps it held for the paid hook, and the `privates.hold.sweep` job retries every
  five minutes. `afterInvoicePaid` (the transitions' paid-invoice hook) confirms a held booking once; `afterCheckout`
  (the signed-link Checkout's completion hook) queues the late-refund email for a released booking whose void invoice
  received a payment, which the transitions refund as a duplicate. A `member` booker with a `portal` identity (the
  portal's) has its grant checked again first, with the household and member locked, by the check a portal cancel makes
  too (`requirePortalStudent` in `portal-grant.ts`): the identity belongs to the booking's own gym and acting login, the
  login is still in the member's household as a payer or that member's own login, and the member is neither erased nor
  (for a booking) `cancelled`; 404
  otherwise, before even a replay answers. A member who moves to another household while the booking waits for the
  member's lock is 404 there too (staff bookings answer that 409). The runtime shares one service through
  `configurePrivateBookings`.
* `booking.notices.ts`: the jobs `privates.booking.confirmed:<bookingId>` (the booker's confirmation through
  `MemberEmail`, with the cancel link for a visitor, and the instructor's staff notice at their login) and
  `privates.booking.late_refund:<bookingId>`, each with its own send state per recipient. Jobs carry the booking ID
  only. Each email is written in its recipient's own language (the member's, or the instructor's staff profile's),
  else the gym's. A booking's invoice line is stored in the student's language, else the gym's, whoever books.
* `booking.routes.ts` and `booking.jobs.ts`: the staff routes (options, open times, booking; `privates.book`, module
  `privates`) and the booking jobs, which run whether or not private lessons are on, so a hold is always released.
* `cancel.ts`: `cancelPrivateBooking(context, { bookingId, by, actor, revision? })` (the routes and the signed cancel link
  call it). `privateCancelTerms` decides from the booking's own `rule_*` columns (`privateCancelDecision` in the shared
  contracts, which the screens use for their preview): only `confirmed` cancels (`held` → 409 `held`, others
  `not_cancellable`); the booker (`by: 'booker'`, portal or link) only before `starts_at − rule_cutoff_hours` (409
  `past_cutoff`); staff and `gym` until `ends_at` (409 `ended`). It gives back when `by` is `gym`, before the cutoff, or
  before the start when `rule_late_cancel_keeps` is false. One transaction locks the invoice, the member and the booking;
  a portal actor's grant is checked again after the member lock, by the portal booking's check (`requirePortalStudent`;
  404 otherwise), except that a `cancelled` member's lessons can still be cancelled. Giving back: a credit through
  `returnPrivateCredit` (`returned`, `kept` when its pack was refunded, or `expired` when its pack has expired and the
  booker or staff for them cancelled; the gym's cancellation of such a credit grants a fresh one, `returned`); an unpaid invoice is voided after commit with
  reason "Private lesson cancelled" (`voided`; job `privates.booking.void` retries it and refunds instead when the
  invoice was paid meanwhile); a paid one gets its `private_booking_refunds` row and job `privates.booking.refund`
  (`refunded`), which refunds each card or bank-debit payment's still unrefunded amount through the payment service
  (resending a refund of its own still pending under the same key) and then sets `completed_at`, so a retry refunds only
  what's left. What the bank repaid through a lost dispute (`lostToDispute`) isn't refunded again: the job sends only the
  rest, and nothing of a payment lost whole. Of a payment staff recorded from a Checkout that didn't match its invoice, it
  sends at most what Stripe took (`chargedAmounts`); one taken in another currency only Stripe can refund, so the job
  never sends it and leaves it to staff like a cash payment, and the booker's email says the gym refunds it itself. A refund of its own still unanswered from before the dispute was lost, for
  more than the dispute left, isn't sent again: the job retries until the hourly check has settled it
  (`areas/billing/payments.README.md`). A payment marked as made in Stripe test mode (`isTestPayment`) moved no money and is skipped, so it never
  holds up the rest. So is a Stripe payment found after staff had recorded the invoice as paid by hand
  (`areas/billing/paid-by-hand.ts`): what staff recorded is handed back instead. A cash, check or other manual payment is left as paid (no money would move): the transaction that sets
  `completed_at` audits `privates.booking.refund_owed` (invoice, amount still owed back, currency) and queues one
  `private_refund_owed` billing alert (`billing.alerts.send`, `areas/billing/alerts/README.md`) for staff; the billing
  dashboard's `refundsOwed` counts the lesson until staff record its refund (`areas/dashboard/billing.README.md`). The
  invoices staff made to collect a lost payment again (`saleInvoices` of `areas/billing/sale-invoices.ts`, void ones aside)
  paid for the same lesson, so all of this covers their payments too: the job voids one still unpaid, refunds their card and
  bank-debit payments and leaves their manual ones to staff. It voids an unpaid one also when the refund was already left to
  staff. While one can't be voided, or a bank debit is paying it, or a new one was made during the run, the job fails
  and tries again. So it does when a payment's refund fails, after it has refunded the others. Staff can't make a new one
  once the lesson is cancelled and its payment comes back (`lesson_cancelled`, `areas/billing/payments.README.md`). The
  locks are the lesson's own invoice first, then those invoices by number (`lockSaleInvoices`). With
  Stripe disconnected (`stripeDisconnectedSince`, `areas/settings/stripe-disconnected.ts`), a card or bank-debit refund is
  left to staff the same way: the cancelling transaction sets `completed_at`, and the one audit (with
  `stripeDisconnected: true`) and alert cover those payments too. A refund queued before the disconnect is left to staff
  at its job's next run, also when Stripe was connected again by then, since the gym may have refunded it in Stripe: the
  app never sends it. A refund Stripe never answered for (pending, no processor ID) is still owed: the same transaction
  releases its row as missing (`failed`, `released_missing`, no notice of its own), so nothing sends it again and a refund
  Stripe reports later is still recorded; the audit adds `unansweredCents`, and the alert says to look in Stripe before
  paying anything back. While a request may still be sending that refund, the job fails and tries again. One Stripe
  answered for is never handed over, and a duplicate payment's reservation stays with its own worker. A payment with an
  open dispute is handed over with a warning in the alert. What a lost dispute took of a payment isn't handed over
  (`lostToDispute`), since the bank repaid its payer; the rest is. With nothing left, the cancellation, or the job when
  the disconnect came later, completes the command without sending anything, so a reconnect changes nothing. The booker's
  email counts what the dispute took as handed back. A job that used up
  its 25 attempts before the disconnect has no next run, so the hourly `privates.booking.refund_resume`
  (`resumeRefunds`) queues the job of each such unfinished refund again; while Stripe stayed connected, it leaves a
  failed job alone, unless every card and bank-debit payment of the invoice is a test-mode one, where an older release gave
  up before reporting the cash beside it, or has nothing left to refund: a dispute took all of it, or its refunds and
  what a lost dispute took leave none of it and no refund of it is pending (staff refunded the rest). Finishing the job
  then sends nothing and reports the cash beside it. Queueing a job again also takes its acknowledgement out of System health, so a
  job whose invoice is still `processing` is left alone (so is one waiting for the debit of an invoice that collects a lost
  payment again, unless a disconnect leaves staff what the others hold), and one that failed after the latest disconnect is
  queued again at most once a day. An outage or a refused key is retried as before. A void can't finish while the invoice
  has a completed Checkout waiting for staff (`checkout_review`), which may outlast its 25 attempts, and neither can the
  refund job while an invoice that collects a lost payment again has one. So `queueReviewedVoids` queues that job again once
  the review ended, whichever way: at once when staff settle it (`settle-checkout`), else in the same hourly run. A job that
  used up its attempts after the review ended is left alone, unless its last attempt failed on that review
  (`checkout_review`), or on the bank debit the review ended with (`bank_debit`), as the queue stores its error's code, and
  none of the lesson's invoices waits for either any more. It is then queued once more; a failure for any other reason, such
  as a refund Stripe refused, never is. The booker's email then says the gym refunds the
  payment itself (`refunded_by_gym`, or `refunded_rest_by_gym` when part was already refunded). Otherwise `kept`. The booking becomes `cancelled` with `cancelled_by_kind` and `cancel_returned`, audited
  `privates.booking.cancelled` with the outcome. `erasure: true` (a member's erasure; only `by: 'gym'` by staff, or by the system actor, which cancels nothing else) also
  cancels a `held` booking, clearing its hold, and marks the notice `memberNotice: false`, so the student gets no email.
  Wiring: `configurePrivateCancellation({ jobs, payments })`.
* `erasure.ts`: `queueErasedMemberCancellations`, called in the member erasure's transaction, queues one
  `privates.erasure.cancel` job per held or confirmed booking of the member that starts later (keyed
  `privates.erasure.cancel:<bookingId>`, payload the booking and the erasing staff user, or the booking alone for an
  erasure by the system, 25 attempts, a minute after the erasure). `cancelForErasedMember(gymId, memberId, { userId })`,
  called by the member erasure route after commit, is their head start: it cancels each such booking with
  `erasure: true`, as the erasing staff member (the job without a staff user cancels as the system, audited with the
  system actor); a failed one is
  logged (`members.erasure.private_cancel_failed`) and the others go on. The job runs the same cancellation; it does
  nothing for a booking no longer held or confirmed or whose member isn't erased, and finishes without retrying when the
  cancellation refuses (the lesson has ended since). It has no `moduleId`.
* `cancel.jobs.ts`: the refund and void jobs, and `privates.booking.cancel_notice` (notices lane, keyed
  `privates.booking.cancelled:<bookingId>`): the student's email through `MemberEmail` (the member-email switch and their
  preferences; none without their own address, and none once they're erased) saying what happens to the credit or
  payment (a credit kept although the terms gave it back, because its pack was refunded, reads "The credit stays used."
  without naming the cutoff; a refund says the gym refunds in person what is still owed back on the invoice's manual
  payments (`manualPaymentsOwed`, so a cash refund staff recorded before the job ran isn't promised again), and that
  what's left of the card or bank part is refunded when a processor payment has money left after the refunds made
  before the cancellation; a card-only refund says "What's left of your payment will be refunded." (`refunded_rest`)
  when such a refund took part of the card or bank payments, and the refund in full otherwise; with neither left of a
  payment taken it says the payment was already refunded (`handed_back`), or that a refund is already under way while
  one of those refunds is still `pending` (`refund_under_way`); a Stripe test-mode payment counts for none of this, and
  a lesson paid only that way says no money was taken (`nothing_taken`)). A student since moved to another household, and, for a
  lesson not paid with a credit, a student of the paying household who isn't its payer get the neutral `cancelled`
  result: the email says only that the lesson is cancelled. Not the payer means a member-scope portal login of their
  own, or no login while the household has a login that may manage billing and the student's email (trimmed, any case)
  is none of those logins' account emails (`loginEmails` of `infra/auth/portal-invitations.ts`, read once with each
  login's scope) and isn't the household's billing address (`households.email`, where its invoice emails go). The
  payer's emails, a credit-paid lesson's, and those of a student without a login whose household has no such login or
  whose address is one of theirs or the billing address are built from the outcome. A payer whose portal login isn't
  linked to their member record, with a member email that is neither their login's nor the billing address, reads the
  neutral result; the portal's invoice shows what happened. And the instructor's
  staff notice (their login's address; first name, or "a student" once erased, and time only). Both emails are in
  their recipient's own language, else the gym's. Each recipient has its own delivery key, so a retry
  sends nobody a second copy. None of these jobs has a `moduleId`: they finish while private lessons are off. Wiring:
  `configurePrivateCancelNotices(createPrivateCancelNotices({ accounts, prepare }))`.
* `list.ts` and `list.routes.ts`: the staff list (`from`, `to` at most 92 days apart, `instructorId?`, `status?`),
  detail and attendance (`attended` or `no_show`, from `confirmed` or the other mark, only after `starts_at`, else 409
  `not_started`; never an `attendances` row), all `privates.teach`, and cancel (`privates.book`); without
  `privates.book` only the viewer's own instructor's bookings are reachable (404 otherwise). A credit booking's
  `creditExpiresAt` is its `use` row's lot's `expires_at`; `creditWithheld` says the lot's sale stands refunded now
  (more `reverse` than `reinstate` entries, or the sale refunded in full) for a booking not cancelled; `creditExpired` is the lot's `expires_at` at or
  before the clock's now for a booking not cancelled, and for a cancelled one true only when its credit wasn't returned,
  its terms at `cancelled_at` gave it back, no `privates.credits.return_withheld` audit names it, and the lot had expired
  by `cancelled_at`. The portal shows these and `cancelReturned` only for the household that paid (null otherwise); its
  list computes them by the same rules from the household scope's rows alone (`privateBookingPage` gives the lot's
  expiry, the booking's terms, and `creditReturnWithheld` and `creditSaleRefunded`, false unless that household paid),
  and its cancel answer reads `creditExpired` from the outcome. These staff routes stay
  while private lessons are off. The portal's list (`privateBookingPage` through the household scope, only the grant's
  members) and cancel (`by: 'booker'`, after `privateBooking` through the household scope reads the one booking by its
  ID, 404 otherwise; the answer is that read with the cancellation's changes) are `moduleId: 'privates'`; both show
  `payment`, `amountCents` and `currency` only on bookings the reader's household paid for (null otherwise), and
  `invoiceId` only to that household's payer. The cancel's `outcome` is the cancellation's for the household that paid
  and `cancelled` for any other; a login of the paying household that can't read invoices (not `billing.manage`) also
  reads `cancelled` for a lesson an invoice paid, so `voided` or `refunded` doesn't tell it the invoice's state.
* `portal-booking.ts` and `portal-booking.routes.ts`: the portal's options, open times and booking, all
  `bookings.self` and `moduleId: 'privates'`. The student is the login's own member, or with `memberId` another member
  the grant allows (`bookings.household`), read through the household scope and not `cancelled` (every other status
  books); anything else is 404. Options add `pay`,
  the ways other than a credit the gym's payment rule allows while billing is live (`gym` only while it isn't). Open
  times keep the gym's notice and booking window. Booking calls the shared booking service as a `member` booker with
  the Checkout return paths `/portal/privates` and `/portal/privates/book` and the login's `portal` identity, so the
  service checks the grant again after the member lock, before even a replay answers (404 and nothing written when the
  login no longer holds the member or the member is cancelled); a non-payer's answer carries no invoice ID.
  Wiring: `configurePortalPrivateBooking(createPortalPrivateBooking({ clock, paymentsConfigured }))`; without it the
  routes check no payment keys, so billing on offers what the rule allows.
* `routes.ts` and `jobs.ts` collect one part file each per screen or surface, so each can change on its own.
  A route or job registered with `moduleId: 'privates'` exists only while the gym has private lessons on.
