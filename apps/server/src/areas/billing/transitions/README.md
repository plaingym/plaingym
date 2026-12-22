<!-- SPDX-License-Identifier: AGPL-3.0-only -->

`createTransitionNotifications` accepts optional `sms` from
`createTransitionSmsNotifications({ settings, resolver, prepare, scope?, clock? })`.
Its receipt and dunning calls deliver both channels independently: one channel's
failure does not prevent the other, and retries use each channel's durable state.
Staff notices and staff-requested receipt resends remain email only; the resend
job passes `{ emailOnly: true }` to `receipt`.

Texts select `householdNoticePhones` for this invoice's household only: a consented
billing phone wins (including a parent without a member record); otherwise only
notices-consented members at the billing email are selected. A shared phone gets
one text for the household's children. `MemberSms` rechecks notices consent, the
phone, the gym's member-SMS switch, provider and daily cap at delivery.
`prepare(gymId)` supplies a trusted canonical origin and optional translator
independently of SMTP. Text amounts use shared minor-unit formatting.

SMS keys are `billing.sms.<purpose>:<invoiceId>:<generation>:<recipientId>`
(`receipt` or `dunning`). The suffix is the household's ID for its billing phone, so
erasing or adding a covered member never changes it, and the consented member's ID
for a fallback phone. The final check before sending supplies the covered members.
After selection, each recipient group checks the notice is still due, then commits
its own reservation, signed pay/update-card links and remembered link IDs just
before preparing its send. A group already in flight is skipped so the other
groups can proceed, and the effect then fails so a retry can send that group if
its attempt ends in a definite non-send. No token,
phone or message body goes in delivery state. Accepted
and uncertain sends never mint or send again. A `cap_reached` or `no_provider`
suppression is recorded with the link IDs, revokes its links and completes the
effect without retry or next-day delivery. An email failure cannot revive that
text on an effect retry; only its cleanup is repaired. Other definite non-sends revoke their
links and permit retry; a retry repairs any failed revocation before creating
fresh links. A crash after reservation commit keeps that attempt uncertain and
its links usable. Later groups remain available on retry. SMS never reuses email's token.

Dunning notices use the shared card minimum and currency-step check. If an invoice
cannot be charged, its email and text ask the payer to contact the gym for a manual payment,
without minting pay or card-update links. Receipts and staff notices keep their usual
behavior. Billing skips recipients whose key is already accepted or uncertain.
An in-flight key reports a conflict before SMTP preparation. Billing shares one
SMTP lookup across recipients eligible for a send and checks the origin before
reserving each key. A broken SMTP setting or origin reserves no key and mints
no link. Definite non-send cleanup
(`releaseUndisclosed` in `infra/email/deliveries.ts`) tries both revocations and
releases the reservation even if a revocation fails, since no credential was disclosed.

Every notice sends through `createEmailDeliveries`, under the key
`billing.<purpose>:<object>:<generation>`, and a staff notice under one key per recipient,
`billing.<purpose>:<object>:<generation>:<recipient hash>`. Member notices use `receipt` or `dunning`.
Staff notices use the purpose for that notice, such as `refund_missing` with the missing refund's ID.
The object is the invoice, payment or refund the notice concerns. The generation is the persisted
work that asked for it: the effect, or the receipt job for a requested resend. Only `dispute_lost` names the invoice there
instead, beside the dispute's ID, since a dispute can queue it more than once (Disputes, below). So a repeated job sends
nothing more, each new failure or resend has its own key, and a member's address changed between retries
gets no second notice. A member notice's key holds no address, so an erased member's address leaves
nothing in delivery records (`infra/email/README.md`). A staff notice tries every recipient before it fails, so one refused address
doesn't hold up the others, and its retry reaches only the staff it provably did not reach. Each staff recipient reads the
notice in their own language, else the gym's: `staffRecipients` lists each address with its saved staff language, and a
bare address reads the gym's. The key doesn't name the language, so a reader whose language changes between retries gets
no second copy. A notice already accepted, or possibly
accepted, mints no links. A refused or suppressed dunning attempt revokes its links.
A worker that finds the key in flight leaves the sending worker's links alone.
A link that may have been delivered stays usable and is never sent again.

`paymentProcessing` records the intent in `invoice_payment_intents`, beside the invoice's
processing audit, and timestamps
its pending attempt when present. On a terminal invoice it updates and audits a matching
pending attempt, or records (with its audit) a late row for an unrecorded Checkout
intent without an attempt. The invoice keeps its terminal state. It takes
`holdGymSettings` before the invoice, so a late row recorded while the gym switches
to live waits for the switch and gets its ID, which the hourly check and the
dashboard look for. `cardSucceeded` records a settled debit as
`bank_debit`. A cycle or assignment invoice returns to past due after a bank
failure, and a past-due assignment invoice stays past due on a later card
decline, which sends the payer its failed-payment notice. A one-off charge
returns to open. If staff charged its saved method (the runner's
`mode: 'staff'`), or the runner charged an open assignment invoice on its own
(`mode: 'automatic'` or `'retry'`), and the card was declined or needs
authentication, the payer still gets the failed-payment notice once (email, and
a text where SMS is on and consented) with pay and update-card links; the
invoice stays open and nothing retries. A closed account is revoked by its
processor method ID and the household receives an update-method link. When the
household has no saved row for the account, the transition sets `revoked_at` and
the invoice on the household's `unsaved_payment_methods` row for that processor
method ID, once, under the household row lock, and records
`billing.payment_method.unsaved_revoked` with the invoice ID and processor method
ID beside it as history; the webhook handlers read the row, so a later webhook
never saves the account. The
invoice's stopped-retry audit also cancels work already queued. `processingFailed`
handles a reported failure or cancellation for the current processing Checkout
intent. It records the normalized failure code in the invoice audit. For an
unusable Checkout method it retrieves the failed intent before starting the
transaction. `releaseProcessing` is the staff release of a flagged Checkout
debit, called after the payments service read the intent from Stripe as failed
or cancelled. Under the invoice lock it is ignored unless the invoice is still
processing that intent; otherwise it makes a cycle or assignment invoice past due
and any other open, clears the Checkout session fields and records
`billing.invoice.processing_released` with the intent and failure code. With
`payment_method_unusable` and the debit's `paymentMethodId`, it takes the gym
settings lock before the invoice lock (the order of `processingFailed`) and, after
the release, revokes that method with `revokeBankMethod`; an ignored release
revokes nothing. It sends no notice, starts no dunning or retries and changes no
payment, attempt or other saved method. Both store how the debit ended on its
`processing` row: `failure_code`, and `staff_released` for a release. A later release
of a review hold (`queueHeldDebitNotice`, `../payments.README.md`) reads them, never
the audits. When a processing debit fails or is released
and the household's last member was erased after it started (a runner debit whose
intent row the audit catch-up hasn't added yet counts from its attempt's processing
time), `holdErasedDebit` also
puts the invoice on review hold (`billing.invoice.held`, reason `household_anonymized`),
as the erasure did for the household's other unpaid invoices, so nobody added to the
household later is charged for it. A failed debit held this way queues no failure
notice either, so that person doesn't hear of the erased person's invoice. The
last member is the one erased when everyone else there was erased already or joined
later: `erasedSinceDebit` compares `members.household_joined_at`, `anonymized_at` and
the debit row's `started_at`, all written from the database's clock
(`lib/database-clock.ts`) under the household's or the invoice's lock, so app
processes whose clocks differ can't misorder them, and a longtime member moved there
after the erasure counts as joining after it. A row an earlier release wrote has no
`started_at`, and its `recorded_at` counts instead: the app's time, read under the
invoice's lock (its `created_at` can be from before a wait for that lock). For a debit
in flight across the upgrade, migration `0096` sets a start when the app's clock was
ahead of the database's. A member's join from before the upgrade, and a debit started
during a rollback, are ordered against a later erasure only as well as the two clocks
agree. `recordFlaggedDebit` is the owner's record
of a settled Checkout debit the sweep flagged for a `customer_mismatch`, called
after the payments service read the intent from Stripe as succeeded with the
invoice's amount and currency. In one transaction under the invoice lock it is
ignored unless the invoice is still processing that intent, the intent has a
`customer_mismatch` finding and any charge-runner attempt on it is this invoice's
and `failed`; otherwise it records the payment as `cardSucceeded` does (in the same
transaction), except that a canceled attempt doesn't ignore it, and adds one
`billing.invoice.flagged_debit_recorded` audit naming the customer Stripe reports
and the household's. With `linkId` (the signed link the debit's Checkout was started
from, as Stripe reports it) its `activate_memberships` effect also completes that link
(below). A webhook for the intent that arrives later finds its payment
and is ignored; one that recorded it first leaves this transition ignored.

## A completed Checkout that can't be recorded

`refuseCheckout` (`refused-checkout.ts`) decides whether a completed payment Checkout's payment can be recorded on its
invoice: the one storing the session, else the one the session or its payment names. Webhooks, reconciliation, the pay
link and a Stripe disconnect ask it before they record or release anything, after reading Stripe. It locks the gym's
settings, then the invoice, like `paymentProcessing`, and answers one of four:

| Answer | Meaning |
| :--- | :--- |
| `matches` | Nothing to review: the caller records the payment as usual. Also a payment this invoice already has, and a bank debit it already waits for, which has its own reviews (below) |
| `open` | The payment names another invoice (`invoice`), Stripe customer, `currency` or `amount`, or the page completed with a payment Stripe neither finished nor is settling (`unresolved`). One `checkout_refused` review row holds it, with one audit (`billing.checkout.refused`) and one staff notice naming the invoice and the Stripe payment |
| `settled` | Staff already decided, or a switch to live cleared it: nothing is recorded, whatever Stripe sends later |
| `failed` | Stripe took no money: the review ends by itself and the invoice lets go of the session |

Another gym's object is never reviewed: the caller still refuses it. The review row decides, never the audit log, and a
gym has at most one per Stripe payment, so a replayed or late report never records, notifies or attaches twice.
While a review is open, the invoice stays `open` or `past_due` and keeps its session, so an earlier release running on
this database after a rollback also refuses to charge it. Charges (`eligibility`), the void, cash and check payments
and a new Checkout refuse with the reason `checkout_review`. A review of `unresolved` ends by itself (`matched`) when the
payment later succeeds and matches; any other waits for staff.

Owners and admins settle the review (`settle-checkout`, `../payments.README.md`) with one of two transitions, each of
which rechecks under the lock that the review is still open, so two staff members can't settle it twice:

* `recordRefusedCheckout` pays the invoice for its own amount, as `cardSucceeded` does, stores what Stripe took
  beside it, and puts the disputes the review keeps (below), as Stripe reports them now, on the invoice. It is ignored
  when a refund or a dispute was reported since Stripe was read.
* `releaseRefusedCheckout` clears the session if the invoice still stores it, and records nothing. The invoice can be
  collected, voided or paid by hand, and staff refund the payment in Stripe.

A refund Stripe reports for a payment still waiting only marks the review (`refund_reported_at`), and one for a payment
let go of records nothing. A dispute of either is kept on the review with its latest status (`disputeRefusedCheckout`,
audited as `billing.checkout.refused_disputed`), so its event is done and recording the payment finds it however much
later that is: the first one in `dispute_id` and `dispute_status`, any others in `other_disputes`. Staff get one
`checkout_disputed` notice per dispute, unless it is already final when it is first reported. A payment already recorded on the invoice it names, while the invoice whose page it paid has the review, takes its
refunds and disputes there as usual, before and after staff let go of that page.

A payment recorded in the invoice's currency takes refunds and disputes like any other, with these differences:

* Stripe took less: the app refunds no more than that (`refund_not_charged`), and the invoice is `refunded`, with its
  class credits taken back, once all of that is given back.
* Stripe took more: the invoice never counted that excess (`excessCents`), so refunds made in Stripe give it back first.
  Their rows always add up to what all of Stripe's refunds of the payment return beyond the excess, so for 150.00 taken
  for a 100.00 invoice a refund of 50.00 records nothing, and the next one counts in full. The writer passes Stripe's
  whole list, and `applyOverpaidRefund` records only the part of a refund the others leave. When one fails, what another
  one's row no longer returns ends too (`canceled`, audited as `billing.refund.replaced`), so the order of the reports
  never matters. Refunds the app sends, and those staff recorded by hand (below), count in full. A Stripe refund of no
  more than the excess is never matched to such a record, even with the same amount. Refunds within the
  excess have no `refunds` row, so the review keeps the list of all that give it back (`excess_refunds`, audited as
  `billing.checkout.refused_refunded`), from when staff record the payment on. What they leave of the excess, lost
  disputes take before they take anything of the invoice's amount (below).

One recorded from another currency can be refunded in Stripe only (`refund_in_stripe_only`). Its refunds add no
`refunds` row and leave the invoice paid: the review is marked as refunded only while Stripe's succeeded refunds return all it took, so a partial or failed
one doesn't count (`refundRefusedCheckout`, `refunds.ts`). What staff recorded by hand for it stands for those refunds
together. The first report that one of them failed ends that record (`failed`), with the `refund_failed` notice, unless
the others, pending ones too, still return all Stripe took. The review lists every failure it has seen in
`excess_refunds`, with no amount, so a replay, or a failure from before staff recorded the refund, never ends a later
record. A record made after Stripe's refunds were listed fails the report, which lists them again. `stripeAmounts` (`../refused-checkout.ts`) turns these rules into what there is to give back of each
payment and what is left of the excess beside it, which a cancelled private lesson's refund, what staff still owe
(`../alerts/refund-owed.ts`) and a lost dispute's share all start from, so a change of the mark also settles the payment's
reversals again (below). Switching from test to live ends open reviews (`clearTestReviews`, `test_cleared`).

## Disputes

`recordDispute(context, { payment, dispute })` (`disputes.ts`) records a dispute's current status on its payment's invoice,
under the invoice's lock, with a `billing.invoice.disputed` audit. Webhooks and the restore check reach it through the
writer in `../disputes-refunds.ts`, which also publishes the owner's alert of a dispute new to the invoice. An invoice can
have several disputes, and each has its own `invoice_dispute_records` row with its status, payment and amount. The invoice
names one of them (`dispute_id`, `dispute_status`): an open one as long as it has any, else the one recorded last. A won,
lost or closed dispute never reopens, so a repeated or late report changes nothing.

The first report that a dispute is lost takes its money out of the books (`settleReversals`), also when nothing was reported
of it before, as with a returned bank debit:

* The record keeps what the dispute reversed (`reversed_amount_cents`) and when the app recorded the loss (`reversed_at`),
  audited as `billing.invoice.dispute_reversed`. It is the disputed amount, the whole payment when that isn't known or is at
  least 99% of it, and at most what the payment's refunds (pending ones too) and its other reversals leave. So refunds and
  reversals together never pass the payment. Every refund recorded later settles the reversals again: one that succeeds lowers
  them and one that fails raises them, and the day stays.
* Each change of that amount is also an entry in `dispute_reversal_entries`, written in the same transaction: the loss on its
  own day (0 when refunds left nothing), a later change on the day the app recorded it, negative when the reversal went
  down. The entries of a dispute add up to its `reversed_amount_cents`, and a repeated report adds none. The revenue report
  counts a dispute by its entries, so a refund never changes the month of the loss, which may be closed. Everything else
  reads the amount on the record.
* An earlier release running after a rollback changes the record and writes no entry. The revenue report then counts what
  the entries lack of the record's amount on the day of the dispute's last entry, or of the loss when it has none. The next
  change of the payment's reversals first enters it there (`enterReversals`), which moves no month. So a loss recorded that
  way keeps its day, while a later change loses its own day and counts in the month of the entry before it.
* Of a payment Stripe took more for than the invoice (above), the record keeps what the dispute is really over
  (`disputed_amount_cents`), also when that is more than the payment, and the disputes take first what refunds left of the
  excess (`takenByDisputes`, `../dispute-records.ts`). Of 150.00 taken for a 100.00 invoice, a loss of 50.00 reverses
  nothing and one of 120.00 reverses 70.00. A refund of 30.00 made in Stripe leaves 20.00 of the excess, so that loss then
  reverses 100.00, whichever is reported first, and 70.00 again if the refund fails.
* `invoices.reversed_cents` is the total over the payment that settled the invoice. A duplicate payment's reversal isn't part
  of it.
* The invoice keeps its status, paid or refunded. The charge run, retries, dunning and membership pauses take only unpaid
  invoices, so none of them touches it, and the membership stays as it is.
* Owners and admins get one `dispute_lost` notice per dispute (`disputeLostSubject` in `locales/en/billing/transitions.json`).
  One whose whole amount a refund took before it was sent, or whose payment a switch to live marked as a test one, says
  nothing and completes under the invoice's lock. If that refund then fails, the reversal comes back and queues the notice
  again, unless one is still to be sent or staff dismissed it. The delivery key is the dispute's, so nobody gets two.
* When the payment was for a class pack or private lesson pack, also through an invoice that collected an earlier loss
  again, the notice names the pack and its credits used and left, and asks staff to review it (`paidPack`,
  `../packs/lost-payment.ts`). With none left it only says so. Nothing takes those credits back by itself.
* When it was for a cancelled private lesson whose payment comes back, the notice says there is nothing to collect again
  (`returnedLessons`, `../sale-invoices.ts`) instead of how to do so.
* A payment left to staff because they had recorded its invoice by hand (`paidByHand`, `../paid-by-hand.ts`) never settled
  the invoice, so its reversal isn't in `reversed_cents` and the invoice can't collect again. It may be the very payment
  staff recorded, so they get the notice for it too, with wording of its own (`disputeLostPaidByHandBody`): the invoice
  stays paid and revenue doesn't count the loss, so if it was that payment, they record a refund on theirs.
* A refund that lowers a reversal after the money was collected again can leave the invoices made for it asking for more
  than is still owed (`overAsking`, `../collection.ts`). Owners and admins get a `collection_too_high` notice naming each,
  what it asks for and what of that is owed: void one that isn't paid, or refund the difference of one that is. Void
  invoices don't count. What a refund of a paid one gave back of the overcharge does (`refunds.overcharge_cents`, worked out
  by `applyRefund`; `../payments.README.md`), and a goodwill refund doesn't, nor does it lower what is owed. What Stripe never took or already returned of a
  payment staff recorded from a Checkout counts as given back too (`stripeAmounts`). One notice is queued for each lowering, in the
  refund's transaction, so a repeated report queues none. It reads what is still too much as it goes out, and
  completes unsent when nothing is: the refund failed, staff voided the invoice, or a switch to live marked the payment as a
  test one. Billing changes no invoice itself, and the reversal keeps its amount and day.

A dispute that was already lost when the app was upgraded is final, so it gets no reversal. Staff collect reversed money
again with a new invoice (`../payments.README.md`, Collecting a reversed payment again).

## Payment transitions

`createInvoiceTransitions({ scope?, clock?, paymentsFor? })` implements the frozen
`InvoiceTransitions` interface. Its billing-local type, `BillingInvoiceTransitions`,
widens `processingFailed` to accept every normalized Checkout failure code and
adds `releaseProcessing`, `recordFlaggedDebit`, `recordDispute` and the Checkout review's four
transitions (both above). Issued invoices are locked for every payment, failure and
refund. Processor intent/Charge IDs and local payment/refund UUIDs deduplicate commands. Reusing an identity with different money or ownership is
a conflict. Payment timestamps can differ between a runner result and a webhook;
the first accepted timestamp is retained. A missing attempt ID on a Checkout or
webhook does not bypass a stored intent cancellation, except that a void invoice
records a late success as a duplicate to refund it. Only `recordFlaggedDebit`
and `recordRefusedCheckout` (above) pay an invoice whose attempt on the intent was canceled.

`voidInvoice(context, { invoiceId, reason })` voids an open or past-due invoice.
Owners and admins use the payments area's `POST /api/billing/invoices/{invoiceId}/void`
route (`refunds.create`), supplying a nonblank reason of at most 1,000 characters.
The transition locks the invoice and its pay links in Checkout's lock order,
refuses any pending or authentication-needed attempt, any stored Checkout
session or unexpired reservation and any open Checkout review (`checkout_review`),
and audits `billing.invoice.voided` with the reason and before/after state. The
payments service's `voidInvoice` releases an authentication-needed attempt and a reserved Checkout at Stripe, and clears a
reservation with no session, before it calls the transition; other callers that
released nothing still get these refusals. It revokes unused pay links in the same transaction.
Link creation shares the invoice lock and refuses void invoices; a link created
while voiding waited causes a conflict so staff can retry with that link locked.
Repeating a completed void is ignored. It changes no membership or future bill;
cancelling a membership also leaves its unpaid invoices owed.

Voided invoices suppress queued dunning and retries and cannot be collected by
the runner or paid manually. A late card success, including one for an attempt
previously marked canceled, is recorded with `accepted: false`, reserves a full
duplicate-payment refund, and queues the existing durable refund and staff notice
effects. Replay creates neither another payment nor another refund. The invoice
stays void after the refund; it sends no receipt and activates no memberships.

`settleZero(context, { invoiceId })` settles an open or past-due zero-value invoice
under its invoice lock, provided it has no accepted payments. It sets `paid` and
`paidAt`, audits `billing.invoice.settled_zero`, and queues the same membership
activation effect as a payment. It creates no payment row and no receipt email.
Replay and concurrent settlement are ignored after the first commit; non-zero,
draft, void and processing invoices are refused. The in-memory fake implements
the same transition and accepts an optional clock as its third constructor argument.
The runner checks billing enablement and review holds before calling it, without
resolving a payment provider, checking a saved card, reserving an attempt or
touching Checkout. Thus free plans and full family discounts can activate pending
memberships through the ordinary effect job.

Besides `voidInvoice`, `join-cleanup.ts` voids invoices for the public join's cleanup
(`public/pages/join.md`). `voidAbandonedJoinInvoice` covers an admission that was never
submitted. For a submitted join unpaid after seven days, `submittedJoinSessions` lists
the Checkout sessions the household's links started for the caller to confirm expired
with the provider (or, with Stripe disconnected, to find in `recordedExpiredSessions`:
those in `expired_checkout_sessions`), `checkSubmittedJoin` (under the caller's household lock) locks the
household's links, then its invoices, and answers `ready`, `link_busy` or `invoice_busy`
(another transaction holds one: `lockJoinLinks` and `lockJoinInvoices` never wait, since an
onboarding claim locks its link, and a pay link the invoice, before the household), `wait` (a paid invoice, a
link that can still start Checkout, an unended reservation or a session not confirmed
expired) or `keep` (another link but a spare revoked before use, which `joinFollowedUp`
also reports before any provider call, or another invoice, a used link, a payment, attempt or saved
card, or a review hold whose latest hold audit is not the runner's overdue hold,
or one staff released),
and `voidSubmittedJoin` voids the open invoice (`billing.invoice.voided`, lines kept)
and revokes the join's link in the caller's transaction. As on any void invoice, a
manual payment recorded later is refused as a conflict, and a late card success is
recorded as a duplicate and refunded.
The cleanup stops retrying a `wait` on the 21st local day after submission and
writes `public.join.void_stalled` for staff follow-up, leaving billing intact.

Switching Stripe from test to live closes action-needed test attempts as `failed`
with `test_cleared`, clears their error, updates `resolvedAt`, and audits each as
`billing.attempt.resolved` in the switch's transaction. These attempts count as
abandoned, so they never represent a card decline or consume a retry window.

Failures update attempt diagnostics, but cannot reopen paid, refunded or void
invoices, or change the invoice for an older attempt. A cancellation is a decline
only when the member could have acted on the payment. Cancelling a still-`pending`
attempt (its intent was never confirmed) closes it `failed` with `confirm_abandoned`
and changes nothing else: no invoice status, dunning or retry effects (on the last
retry day the runner queues one more retry itself; `../runner/README.md`). Cancelling an
action-needed attempt records `intent_canceled` and moves the invoice as a failure, but
queues no new failed-payment notice, for both one-off and recurring invoices. Neither
cancelled intent can later record a success or another outcome, except a success on a
void invoice or through `recordFlaggedDebit` (both above). `method_unusable`
(the processor no longer has the saved method for the customer, reported before any
intent exists) is the only outcome that takes a `null` intent ID; any other outcome
with one is refused. It reads `billingEnabled` with the gym row share-locked before
the invoice (a settings save turning billing off either committed first or waits),
and ends only an attempt still `pending` (one already resolved or abandoned answers
`ignored` and keeps its code). It then locks the household and rechecks what the
runner read before calling it: billing on, the household's customer the attempt's,
the attempt's saved method still saved, and, for an invoice that can still move
(not paid, partially refunded, refunded, void or processing), the invoice not held
for review and with no open Checkout. When any of these fails it marks the attempt `failed` with
`create_abandoned` (with the runner's `billing.runner.create_abandoned` audit),
revokes nothing, leaves the invoice and its effects as they are, and answers
`abandoned` with the reason `billing_disabled` or `collection_changed` (`ignored` if a
reconciler closed the attempt meanwhile). Otherwise it
records `failed` with `method_unusable` and at once revokes the saved method whatever
its type with `revokeBankMethod` (the household's next active card becomes the
default). When the invoice is terminal, a later attempt supersedes this one, or
another intent is processing, none of which moves the invoice, it answers `recorded`.
A paid or processing invoice that a Checkout payment left with its session ID is
recorded the same way. `cardFailed` reads the attempt locked, after the invoice, so a
reconciler's `create_abandoned` that commits meanwhile is read and answered
`ignored`, never overwritten.
`revokeBankMethod` called with any type (`anyType`) writes the unsaved-revocation
audit, as the bank codes do, when it finds no saved row at all, so a later webhook
doesn't save a bank method of that ID again (the webhook reads it only for a method
that isn't a card). `cardFailed` never reaches that case: its recheck has already
abandoned an attempt whose method row is gone. Otherwise it moves the invoice
as a card decline, with the existing failed-payment notice, and answers `applied`; it
doesn't stop retries as the bank codes do, and a bank attempt it fails
isn't one of the three failed debits that stop bank collection. `applyChargeOutcome`
records a cancelled intent that carries a processor Charge (`latestChargeId`) as a
decline first: its confirmation reached the card and was declined before the
cancellation, even if that response was lost and the attempt is still pending. Authentication-needed
attempts ignore generic failure snapshots. `applyChargeOutcome` accepts the
normalized `Payments` outcome, maps every `action_required` to `requires_action`,
and ignores pending/unknown outcomes. Consumers must obtain current provider
state, rather than apply old event snapshots. A success requires the actual
processor Charge ID as well as the PaymentIntent ID: `applyChargeOutcome` takes
it from the outcome's `latestChargeId` unless the caller passes one. Never derive
a Charge ID from a PaymentIntent ID.

Payments, attempt resolution, invoice changes, audits and follow-up instructions
commit together. Each instruction (an effect) is a row of `billing_transition_effects`
under its effect ID, inserted by `effect()` in the transition's own transaction, because
the frozen Jobs interface cannot enqueue in a transaction: a transition that rolls back
leaves no effect. The row keeps when the effect was created, published and completed.
The `accepted` field on the payment distinguishes an excess card payment from
the invoice's settlement: `recordPayment` sets it false only for an excess
payment on an invoice that is already paid or void, and every other payment
insert keeps the default, true. `accepted()` reads that field. The
`billing.payment.recorded` audit row keeps the same value as history. Only the
audit catch-up reads it (a source-scan test fails when other server code does): a
migration set the field false for each payment whose audit says it was not
accepted, and `refunds.catchup.ts` does the same for one an older release
recorded later.

`effect-rows.ts` reads and writes the rows on a caller's `forGym` transaction: insert,
read, list unpublished rows in a window, mark published, completed or dismissed (each
once), count a reset, open an exhaustion, close it by a staff retry (which restarts the
reset count), list open exhaustions and find an invoice's effect by its exact
instruction. The table and `payments.accepted` were first filled from the
`billing.transition.effect.*` and payment audit records by their migration, and a later
migration copied the effects recorded only as audit records in between, and a third
recomputed their recovery and dismissal state from the audit records
(`packages/db/README.md`). Older audit records stay as history: apart from the catch-up
below, no server code reads a `billing.transition.effect.*` audit action, which
`effects.audit-reads.test.ts` checks.

An earlier release that runs after those migrations (a rollback and a second upgrade, or
both releases during an update) records effects only as audit records.
`effects.catchup.ts`, a step of the audit catch-up (`areas/health/README.md`), merges
them into the table under the invoice lock, from each effect's whole audit history:

* A missing effect is inserted with its published, completed and recovery state in one
  statement, so a published one is never published again. One whose invoice is missing
  from the gym, or whose kind is unknown, is left out.
* `published_at`, `completed_at` and `dismissed_at` are filled only where null, and a
  completed effect is never dismissed.
* A staff retry later than `staff_retried_at` moves it, closes an exhaustion no later
  than itself and restarts the reset count. Only an earlier release's retries count,
  which name the `exhaustedId` they closed; this release's change the row themselves.
* An exhaustion opens only on an unfinished effect with none open, when it is later than
  `staff_retried_at` and no staff retry names it.
* `recovery_resets` becomes the larger of the row's count and the audited resets since
  the last staff retry, so recovery can allow a few more resets than five in total.

Staff Retry and Dismiss still write their audit record as history of the staff action.
Payment acceptance is read from `payments.accepted`, which a later migration re-synced
from the payment audit records. A refund's provenance and once-only markers are fields on
its row, and the invoice's earliest refund time is `invoices.first_refunded_at`: each is set
under the invoice lock beside its audit, which stays as history, and a migration filled them
from older audits. Audit retention must still preserve the `billing.refund.reversed` audits that
the revenue report and private lesson credits read.

After a rollback and a second upgrade, or while two releases share the database, an older release
leaves this state only in its audits. The audit catch-up's `refunds` step (`refunds.catchup.ts`;
[Audit catch-up](../../health/README.md#audit-catch-up)) then sets these fields, with a refund's
`duplicate_reserved_at` and `release_corrected_at` and a pack sale's `credits_not_granted_at`, under the
invoice lock. A payment only becomes not accepted, and the other fields are filled only while empty, with two
exceptions. The newest failure audit with a `releasedMissing` flag replaces a different `released_missing`,
since a report that came before the step can have stored a wrong `false`; a `billing.refund.provenance` audit
only fills an empty one. When such a `false` came from a report that the refund failed, the step also sets
`missing_failed_before_found_at` to that report's time, unless the refund was found. An earlier `billing.invoice.refunded` audit replaces a later `first_refunded_at`, which a
refund made before the step can have stored. The step sends nothing and undoes nothing done before it ran.

`createTransitionEffects` takes Jobs, gym settings, the same transition service,
MembershipLifecycle, a per-gym Payments resolver, notifications and a retry
callback. `publish(gymId)` dispatches up to 100 unpublished effects created in the
last 30 days, oldest first (the effect ID breaks ties), on the table's index of
unpublished rows. Each job's idempotency key is its effect ID, and the effect's
`published_at` is set under the invoice lock after the enqueue, so publishing again
after a lost acknowledgement enqueues nothing new. A retry runs on its day counted
from the effect's creation. Pass
`afterCommit: (gymId) => effects.publish(gymId)` to `createInvoiceTransitions` so
work is published as soon as its transition commits; a failed publish is logged
and never fails the committed transition. `createTransitionJobs` supplies an
hourly recovery sweep and the effect handler; both are already included through
the existing billing job barrel.
The runtime supplies `recovery`, the queue's `failedJobs`, `retryFailed` and
`acknowledgeFailed` capability, to `composeBillingWebhooks` (and so `createTransitionEffects`,
and `createInvoiceTransitions`, whose `releaseHold` acknowledges the failed job of a retry it
moves). After publication the
hourly sweep also checks published, incomplete effects, including those older
than the 30-day publication window, in pages of 100. A job that exhausted its
twelve attempts is reset in place, preserving its ID, payload and idempotency key;
recovery never enqueues a second effect job. Recovery waits 15 minutes after the
first failure, then 30, 60, 120 and 240 minutes after subsequent exhausted batches.
Within the first 15 minutes the sweep skips the invoice lock and job reread if
the effect still has resets left. The reset count survives process restarts in the
effect's `recovery_resets`. After five resets, recovery sets the effect's
`exhausted_at` once per recovery budget. Health's Invoice effects tile and list read
the effects with `exhausted_at` set that are neither completed nor dismissed, oldest
exhaustion first, so they remain in error even after queue retention removes the
failed job after 90 days. The sweep pages through published, uncompleted,
undismissed effects without an open exhaustion by ID on the table's partial index, so
later sweeps do not lock an exhausted effect's invoice again. A per-effect error is
logged safely and does not stop the remaining recoveries. Recovery rechecks the
failed job and the effect's state under the invoice lock; the job reset and the
effect's reset count commit in one caller-owned job transaction. The
handler checks completion and dismissal after taking that same invoice lock, and sets
the effect's `completed_at` under it once the work has run.
Recovered retry work
still calls the charge runner, which checks current invoice state and retry windows.
Settlement or publication failure does not stop this recovery pass.

Owners and admins can Retry or Dismiss any exhausted effect from Health, however
old it is. Retry uses that invoice lock and transaction to reset a retained failed
job or enqueue a missing job under the original effect key, clears the effect's
`exhausted_at`, zeroes `recovery_resets` and sets `staff_retried_at`. It writes
`billing.transition.effect.staff_retried` with the staff actor, the exhaustion's
time and the resets it had used, as history. A concurrent Retry while already queued
does nothing. Completed and dismissed effects refuse Retry.
Each staff retry starts a fresh five-reset automatic recovery budget. The list shows
the effect again only after a new exhaustion. Dismiss sets the effect's
`dismissed_at`, writes `billing.transition.effect.dismissed` (handled by hand) with
the staff actor as history, and acknowledges the effect's retained failed job in the
same transaction. The
failed-jobs tile stops counting the job, and retention deletes it on its usual
schedule. A job whose effect was dismissed by a release that did not yet
acknowledge jobs on Dismiss stays counted until retention deletes it or an owner
or admin uses **Acknowledge failed jobs** on the Background jobs tile. The sweep
leaves dismissed effects alone.
Duplicate refunds keep their existing reservation, reconciliation and processor
idempotency key; a staff retry cannot reserve or refund the money a second time.

Before publishing, the hourly job settles up to 100 due, open or past-due
zero-total one-off invoices without a Checkout session and not held for review.
This recovers a crash or failed settlement after issuance, including a pack sale.
It uses `settleZero` and its usual idempotent activation effect; it creates no
payment or card attempt. An invoice that fails to settle doesn't stop the others
or the effect recovery; the job then fails and runs again next hour.
The production publisher is inert until `configureTransitionEffects(effects)` is
called. No HTTP route is added by this service.

Activation uses MembershipLifecycle after committing a payment or zero-value settlement. It activates
pending/trial memberships on membership line items, and skips active, frozen and
cancelled memberships; a sign-up fee alone does not end a trial. Revision checks
protect concurrent membership edits. Activation derives the member's status from
all their memberships in the same revision-guarded, audited transaction: any
active membership takes priority, even while another trial remains. See the
[membership status rule](../memberships.README.md#member-status).
Replaying a partially completed activation
does not activate a membership twice. When its loaded invoice has a pack sale,
the effect then calls the packs grant directly,
which grants a paid or partially refunded pack sale once, including zero settlements.
The optional `afterInvoicePaid(gymId, invoiceId)`
then runs for every paid or zero-settled invoice, however it was paid; it must be
idempotent, since the effect runs it again until it completes, and a throw retries the
effect job. Last, for an effect that carries a `linkId` (only a debit the owner recorded
does), the optional `completeLink(gymId, linkId, paymentIntentId)` completes the signed
link as the payment's own Stripe event would. The link ID is stored with the payment, so
a crash after the record can't lose it; debits recorded by an earlier release have none
and are left as they are, and an earlier release ignores it after a rollback.

The separate hourly `billing.payments.settle_lapsed` sweep can settle a dead
`refund_duplicate` reservation once its 23-hour retry window and five-minute clock-skew margin have elapsed, provided
it is tagged, still pending, and has no processor ID. It reads Stripe refunds and
records a match or releases an unsent reservation; it does not issue a new refund.
Reservations with a processor ID, older untagged reservations, and work inside the
window still depend on their effect or webhook processing. Effect recovery retains
the existing reconciliation and idempotency-window checks before any refund call.

A refund that changes a pack sale's invoice to `refunded` queues `reverse_credits` in its
transaction. It reverses only unused credits from that sale's lot. Partial refunds
queue no reversal. Both credit operations lock invoice then member and audit with
the ledger write. A reversal still runs if the refund later fails and reopens the
invoice; that failure never restores credits. A delayed grant after a full refund
is suppressed by the durable reversal command, independently of the refund audits. Other invoices queue no credit reversal. See [class packs](../packs/README.md)
for expiry and replay rules.
The lookup reads the invoice's `first_refunded_at`, then searches commands from that time onward.

Cycle failures enqueue dunning and one schedule per invoice. The first failure
reads the gym's billing retry days (default `[3, 7]`) and saves them and its time on
the invoice (`dunning_retry_days`, `dunning_started_at`), beside a
`billing.invoice.dunning_started` audit kept as history. A bank failure that ends
collection sets `retries_stopped_at` once, beside its `billing.invoice.retries_stopped`
audit: queued retries then do nothing, unpublished ones get no job, and no later
failure starts a schedule. The gym can choose 0 to 4 strictly increasing
whole days from 1 to 28. An empty list leaves the invoice past due with one
dunning email and no retry jobs. Retries count from the first failure at 09:00
in the gym's timezone, including DST changes. Repeated failures and settings
edits never reset that schedule or move queued jobs. Legacy invoices keep their
original effects and jobs; the runner uses `[3, 7]` when a started invoice has no saved days.
Each failure of the latest attempt sends one dunning email, up to five from the
first failure and four automatic retries when member emails are enabled. The
cancellation of an action-needed attempt is the exception: its authentication
notice stands, and the cancellation sends nothing more.
Dunning for an older attempt is suppressed; an abandoned newer attempt
(`create_abandoned` or `confirm_abandoned`) doesn't count as newer. Retry jobs recheck
unpaid state and billing enablement; the injected runner must also check these
when reserving the attempt and expire/reconcile open Checkout sessions before
charging. A completed Checkout reconciled to paid is a skip, not a failed retry.
The runner also cancels an older action-needed intent before reserving another
attempt and applies the cancellation result; if the old intent succeeded, it
settles the invoice instead of creating another charge. Paid invoices suppress queued dunning/retries. The last unpaid retry
leaves the invoice past due. One-off failures return the invoice to open and
never enqueue retries. Only a declined or action-needed staff charge of any
one-off, or automatic or retry charge of an assignment invoice, enqueues the
failed-payment notice: `failedInvoice` reads the attempt's
`reserved_mode`, set when the runner reserved it, and marks that `dunning` effect `staffCharge`
or `assignmentCharge`. Cancelling an action-needed intent later (before another
charge or a cash or check payment) queues no new failed-payment notice, for
either a one-off or a recurring invoice. Automatic and retry card failures of a
one-off that isn't an assignment invoice, and Checkout card failures of any
one-off, send nothing.

Runner collection is explicit for staff one-offs. Daily collection includes only
cycles and assignment one-offs; the assignment route invokes `collectAssigned`
after commit for immediate proration/fee collection. Staff may deliberately
retry a declined one-off through the runner's user-attributed charge option.
Provider failures remain pending for reconciliation; skips carry reason codes,
and daily failures retain their invoice ID and message. Dispute reconciliation
uses the same `recordDispute` as webhooks (Disputes, above).

An additional card payment reserves its full duplicate refund, tagged in the same
transaction, and queues a staff notice. The worker reconciles existing refunds before
calling Payments.refund, using one stable idempotency key and the PaymentIntent ID
expected by that interface. A lost response for a tagged reservation is recovered
from `Payments.listRefunds(paymentIntentId)`, taking only the refund that names its
row. A reservation from before `refunds.tagged_at` keeps taking the payment's single refund and is sent with
no reservation ID, as it was, and still scans provider changes. It never retries
a create outside a conservative 23-hour idempotency window. Past it, a tagged
reservation uses the staff refund settlement rule: record the refund naming the
row, or release the row when none matches. The effect then completes without
sending a new refund. A refund that names the row but has other money counts as
external past the window, as it does for the webhook, so the row is released; inside
the window it stops the effect. Ambiguous outcomes remain errors for staff resolution;
untagged rows retain their existing reconciliation behavior. A failed
automatic refund is recorded as failed, which queues the failed-refund staff
notice below, and the effect completes. A reservation released with no processor
refund (a dashboard refund left it no room, or the worker, hourly job or a staff
request settled it past the window) also ends the effect, and queues a `notice: 'duplicate_released'` staff
notice. It runs without a delay and names what the payment's succeeded refunds leave
unrefunded. An external refund's identity, reservation releases and recording share
one invoice lock and transaction, so the notice counts the refund that caused the
release once it has succeeded. If recording fails, all releases and their notices roll back too.

A payment made before staff recorded its invoice as paid by hand is never refunded automatically, since it may be the one
they recorded. `cardSucceeded` decides that from the payment itself, whatever brought it: a webhook, an event read back, the
charge runner, its reconciliation, or the payment's own refund or dispute. When the invoice's accepted payment is a manual
one, recorded (`created_at`) at or after the Stripe payment's `paidAt`, the Stripe payment is stored with `accepted = false`
and the reference `recordedByHandReference` (`../paid-by-hand.ts`), reserves no refund, and queues one
`notice: 'paid_by_hand'` staff notice. `paidAt` is when Stripe created the Charge, so a bank debit counts from when the
payer started it, not from when it settled. A payment made after the manual one was recorded is a duplicate like any other.
So is a second one made before it: staff recorded only one, so an invoice holds back only the first the app learns of.

Staff refund the held payment from the invoice if the payer paid twice. The manual payment stands for it in the revenue
report and in a cancelled private lesson's refund, so the held payment, its refunds and its lost disputes don't count there.
When it was the payment staff recorded and they refund it, or lose a dispute of it (Disputes, above), they record a refund
on the manual payment too, as the notices say. A switch to live replaces its reference with the test one, as on any other
test payment.

A payment may hold a refund staff recorded by hand as already made in Stripe (succeeded,
no processor ID, reason `refunded_in_stripe`; `../payments.README.md`). A Stripe refund with
no row of its own may be that money or other money, such as a retry of a part that failed.
Neither times nor amounts can tell, since staff may record before making the refund and
reports come in any order, so the writer (`../disputes-refunds.ts`) lists the payment's
refunds at Stripe, outside the transaction, and passes those with no row of their own in
`pendingRefunds`, with the IDs of the records it saw in `listedForRecords`. When staff make
another record after the writer read its rows, the first or a later one, the list may lack the
refund that record stands for, so under the lock the report is refused as a conflict and
changes nothing. A webhook job's next run lists again; the restore check reports the refund as
an issue. The reported one is other money, handled as any other Stripe refund, when
the others of these that are succeeded or pending already cover every record. One the app
sent covers none, and neither does one larger than every record (it replaces them once it
succeeds), except that for a failed or canceled report every refund that succeeded counts,
whatever its size. One that succeeded or is pending must also fit beside the refunds recorded as
made and the pending ones Stripe confirms; other pending rows and app refunds not yet linked
to a Stripe one are settled as above. Every other one is matched to the record, so the money
counts once: the record of the same amount takes the processor ID, or a larger one is split,
the matched part keeping its time (`billing.refund.matched`). A pending report
that is matched changes nothing. A failed or canceled one is matched too and then reverses
that part as any failed refund does, with the `refund_failed` notice, so the money is owed
again. One larger than every record gets a row of its own. A success replaces the part of the
records that the payment's other succeeded Stripe refunds with no row don't cover, or more
where it needs the room to fit in the payment, at most its own amount: that part ends
`canceled` (`billing.refund.replaced`). A failed or canceled one
takes back the part of the records that the payment's other Stripe refunds with no row
(succeeded or pending, of any size, never one the app sent) don't cover, at most its own
amount: that part ends `failed`, the invoice status is recomputed, and the `refund_failed`
notice goes out, for a canceled one too. Both split a record they take only part of, and
audit each part as `billing.refund.reversed` (`takenBackBy` names the Stripe refund), dated
now. So the revenue of the months the records were made in stays as it was, and a replacing
refund, also dated now, cancels out with the records it replaces. A failed refund the app itself sent (it names a reservation) leaves the record alone.
Processor-bound pending refunds are read outside the transaction and terminal outcomes
are reconciled under the lock before deciding which unsent reservations no longer fit.
A pending row the processor reports missing (the read answers unknown with `missing: true`:
Stripe answered not found for the refund itself, because it was deleted or the Stripe
account changed) is released only when the external refund needs
its room, newest first and before any unsent reservation, and only as far as that need
goes. Each such release records the row `failed` and queues one `notice: 'refund_missing'`
staff notice naming the invoice and amount; a replayed webhook finds the row failed and
queues none. A missing row the external refund fits beside stays `pending`. A read that
throws fails the whole write, so a network error never releases anything.

A failure sets the refund's `released_missing`; its audit also records `releasedMissing` and, for a
release as missing, the notice's `missingEffectId`. A cancelled private lesson's refund the processor
never answered for, handed to staff after a Stripe disconnect (`handedOver`), is released as missing too,
with no processor ID, notice or `missingEffectId`: the alert about the money owed tells staff, and a refund
the processor reports later gets its own row. Inside their write, success and verified failure
reports check the found and failure-first markers (`missing_found_at`, `missing_failed_before_found_at`)
before `released_missing`. While that is null, on an older failure no audit classified, the first
report searches for the matching `refund_missing` effect and records the answer in the field, beside
a `billing.refund.provenance` audit with the status it reports (`reportedStatus`); later reports read the field. A processor refund report first checks itself under
the invoice lock (`provenanceNeeded`): a report for another payment, gym, currency or
charge, or on a processing invoice, asks about no refund. Otherwise it asks only about
the failed refunds it could reach: its own row, when it reports that row succeeded or
failed with the same amount and currency, and another failed row its pending read shows
failed with the same refund. A refund already marked found or failed before found needs
no provenance, as the write checks those markers first. When none of the remaining
refunds lacks a recorded release, the report applies in that one transaction. Otherwise
that transaction writes nothing, a second records their provenance under the invoice
lock, and a third applies the report without asking again, so a report that then fails
with a conflict keeps the provenance and a retry doesn't search again. Every writer rereads under the invoice lock, so a refund
gets at most one provenance audit. The restore check uses the same reads
(`knownRefundRelease`, `refundEffectSearch`) and the same writer
(`recordRefundProvenance`) in `refunds.ts`.

A release as missing stands if Stripe later reports the released refund `succeeded`: the row stays `failed`
and the invoice keeps its status and refunded total, even when the two refunds together
exceed the payment. The first such report sets `missing_found_at`, writes a `billing.refund.missing_found` audit,
queues one `notice: 'refund_found'` staff notice naming the invoice and amount, and logs
`billing.refunds.missing_found` at warn with the gym, invoice and refund row IDs. The report
counts as handled (the transition answers `ignored`), so the webhook completes, and staff
reconcile the payment by hand; a replay writes, queues and logs nothing more. A pending
`refund_missing` notice checks for that success before delivery and skips the obsolete email.
If Stripe then reports the same refund `failed`, the found notice's correction is no longer
due. Billing still leaves the row `failed` and the invoice, its refunded total, reservations
and credits as they are; the first such report sets `missing_found_failed_at`, writes a
`billing.refund.missing_found_failed` audit, queues one `notice: 'refund_found_failed'` staff notice in the same transaction, and
logs `billing.refunds.missing_found_failed` at warn with the gym, invoice and refund row IDs.
Both of these warnings are logged after the transaction commits. A rolled-back transaction emits
neither of them (`billing.refunds.unverified`, below, reports a refusal and is logged before it rolls back). The audit remains the durable record if the process exits before logging,
and the field prevents duplicate follow-ups and warnings on replay. A failure needs `missing_found_at`
set to create the follow-up, and a cancellation never creates it.
The webhook and reconciliation writers read Stripe before they take the invoice lock, so two
reads of the same released refund can commit in either order. A verified `failed` report
that commits while `missing_found_at` is null confirms the release: the
first one sets `missing_failed_before_found_at` and writes a `billing.refund.missing_failed_before_found`
audit (`processorId`, `amountCents`, `currency`) under the invoice lock and answers `ignored`. It queues no
notice and changes nothing else on the row, nor the invoice, reservations or credits, and the
release's own `refund_missing` notice still goes out. A later `succeeded` report for that
refund, such as one Stripe returned before the failure but whose write commits after it,
finds that field set and records nothing: no found marker, no `refund_found` notice and so no
follow-up. Only the processor refund path records this failure, and only for a row released
as missing whose processor ID matches the report; a cancellation, a failure for an ordinary
failed refund, and a plain `refund` call never do, and a replay adds nothing. A `failed`
read in `pendingRefunds` counts as such a report too: a write for another refund may read a
row while it is still pending, and a concurrent external refund may release that row as
missing before the write takes the lock. Under the lock, before its own write and on every
path (including a report for a refund already recorded), the transition applies each read
whose processor ID, amount, currency, gym and charge match a failed row: a released row
not marked found gets the failure-first marker above, one marked found gets the
follow-up above, and any other failed row is left alone.
When success commits first, it marks the row found and queues `refund_found`. The failure
that commits after it records the follow-up and queues `refund_found_failed`. A queued
`refund_found` notice checks `missing_found_failed_at` under the invoice lock and skips its email.
One already past that check may still reach staff, so
the follow-up stands on its own: it names the invoice and amount, says Stripe now reports
the refund failed and billing never changed the invoice, and asks every recipient to check
the payment in Stripe and billing and recheck any earlier manual correction. Each staff
recipient gets it once, under the usual per-recipient delivery key.
An unread, unverified or mismatched pending row still reserves its full amount. Unverified
means any other unknown read: the refund's charge or parent intent is missing, its gym
metadata isn't this gym's, or the read is uncertain. Such a row forces a retry whenever
the external refund still needs room after any missing rows are released, whether or not
an unsent reservation could make that room, and each refusal logs
`billing.refunds.unverified` at warn with the gym, invoice and refund row IDs; once the
processor confirms the refund, its outcome is recorded as usual. An external refund
that fits records normally, including when a pending row was linked after those reads.
The named `InvoiceTransitions.processorRefund` method accepts the processor refund,
those reads and the processor IDs reported missing; it first refuses as not found a refund whose gym metadata, charge or
currency is not this payment's, then selects an existing processor ID or matching app
reservation and records the outcome atomically. Plain `refund` handles local reservations and their outcomes;
processor reports cannot be passed to it. The fake and real transitions run the same
processor ownership, identity, reservation, cancellation provenance, release-notice and rollback contract cases.
A pending refund doesn't count, because it can still be canceled; if nothing is
left, no email is sent. The worker's refund is never reduced to the remainder,
since that would change a retried request. A pending processor refund is stored for
subsequent webhook/reconciliation updates.
Refunds of excess payments never reduce the original invoice's paid balance.
Pending refunds reserve their amounts, failed and canceled reservations release
them, and successful refunds advance accepted payments to partial/full refund.
Refund states move forward only, with one exception: when the processor reports
that a refund it reported as successful has failed (the stored refund has the same
processor ID), the refund moves from `succeeded` to `failed`, releasing its amount.
The invoice status is recomputed from its remaining successful refunds (back to
`paid` or `partially_refunded`) and audited as `billing.invoice.refund_reversed`;
the refund change sets `reversed_at` and is audited as `billing.refund.reversed`. A refund without a
processor ID (a cash or check refund) never reverses, apart from one staff recorded by hand as made in
Stripe (above), and a failed or canceled
refund never moves again. A processor cancels a refund only before it completes,
so a canceled report for a successful refund is ignored.
Every processor refund that ends `failed` (recorded failed from the start, moved
from `pending`, or reversed after success), apart from a pending row released as
missing (above), queues one `staff_notice` effect with
`notice: 'refund_failed'` in the same transaction, which tells the gym's staff
recipients (owners and admins at runtime) that the payer was not refunded; a
reversal's email says the refund had been reported successful. For a class pack
sale whose full refund had already reversed unused credits, the email also names
those credits, which staff add back by adjustment if the payer is still owed the
pack. For a private lesson pack sale whose credits a reversal took back, the
effect first puts the standing reversal back on the lot (`reinstatePrivateCredits`,
when the invoice is no longer refunded in full and the member isn't erased; a replay
writes nothing), or, when the refund took nothing back, returns the credits of lessons
cancelled while the invoice was refunded, then grants a pack whose credits were never
granted (`createPrivatePackCredits().grant`, once). The private pack reversal sweep
does all three within 15 minutes if the effect never runs. The email says how many private credits
were taken back and whether they were put back, or that they had expired (and how many new
credits the member was given for lessons the gym cancelled meanwhile), only when
this refund is the one that was reversed and, once they are back, the one they were
put back for; another failed refund's email names none. A class pack paid
after its member was erased grants no credits and queues a
`notice: 'credits_not_granted'` staff notice (once per sale) so staff can refund
the payer; a private lesson pack queues `notice: 'private_credits_not_granted'`,
with its own text, the same way. Any other reservation the app releases on its own (a system actor, with no
processor refund) once its 23-hour retry window has passed queues a
`notice: 'refund_released'` staff notice naming the invoice and the amount, and saying
the request never reached Stripe: staff last saw it pending, and the payer may still be
owed it. That covers the hourly job settling a staff refund no Stripe refund names,
including one on a payment marked as test, and a dashboard refund that outran a staff
refund past its window. A duplicate payment's reservation released this way gets the
`duplicate_released` notice instead. A staff request that releases one
is answered directly and queues none, and a reservation a dashboard refund outran inside
the window queues none either. The fake sends its release notices from plain `refund`,
as the real transitions do, so a release through `refund` and one a processor refund
forces notice the same way. The window
constant lives in `core/interfaces/invoice-transitions.ts` and is re-exported by
`lapsed-refunds.ts`; the send records that keep a staff retry
still in flight from being released, and the settling rule, live in `lapsed-refunds.ts`
(see the payments README). Because a failed
refund never moves again, a replayed webhook or rerun reconciliation queues no
second notice. A refund canceled at the processor (the Stripe adapter reports it as
`canceled`) is recorded as `canceled` and released like a failed one. If the app created
it (a staff refund or an automatic duplicate-payment refund), one `refund_canceled`
staff notice names the invoice and amount and asks staff to check what the payer is
still owed. Stripe does not identify who canceled it. A refund created outside the app
sends no cancellation notice, including one first recorded as pending. A canceled
automatic duplicate-payment refund completes its effect without retrying the refund.

A refund that names a tagged reservation released before it had a processor ID and later succeeds is recorded
as an external refund. `notice: 'refund_arrived'` tells staff it reached Stripe,
correcting the release notice once; the released row's `release_corrected_at`, set under the invoice lock
beside the `billing.refund.release_corrected` audit, deduplicates this follow-up, on webhook replay too.
A terminal invoice never moves for failed, action-needed and cancellation outcomes.
An attempt already resolved on it stays as recorded. An attempt still pending, processing or action-needed
(a charge that crossed a manual payment, say) is closed, so reconciliation stops
listing it. Late card successes still record and refund duplicates.

`createTransitionNotifications` sends localized receipts, signed pay/update-card
links, and staff notices (a duplicate card payment, a Stripe payment found after its invoice was recorded as paid by hand, a failed processor refund, a
canceled app-created refund, a missing processor refund, a later success for one and a failure after that success, a duplicate payment's released reservation, or a staff refund released after its window).
Runtime must supply a gym SMTP resolver (or demo outbox), trusted canonical origin and staff recipients; `prepare` may also
return the gym's name. A receipt uses the shared email layout (`renderReceipt` in `emails/billing/transitions.ts`)
headed with that name, or "Your gym" without one; dunning and staff notices stay one plain paragraph. Household email respects
the gym's email switch and matching member opt-outs/deliverability, through the
household recipient helper shared with signed-link delivery and billing alerts. Receipts and
dunning recheck the persisted switch immediately before each send, after preparing
the transport and links. Suppression revokes undisclosed dunning links. Staff
notices remain exempt from the member-email switch. Tokens are
never persisted in effect/audit payloads; definite non-sends revoke their undisclosed links.
Messages live in `locales/en/billing/transitions.json`; a supplied translator
falls back to the English catalog for missing keys.
The durable delivery key prevents another attempt after an accepted or uncertain
send. Dunning reserves that key and creates both signed links in the same short
transaction, remembering only their IDs. A crash before commit leaves neither
link nor reservation. A definite non-send revokes the links; an uncertain send
keeps them usable and a retry mints no new pair. Outcome-write failures are
reported rather than swallowed. Ordinary transition/webhook replay creates one
delivery job.

At startup, `composeBillingWebhooks` calls `configureTransitionEffects` and shares the
transition service with the webhook handlers, charge runner, staff payments and effect worker.
Its `afterCommit` callback publishes queued work, including missing-refund staff notices.
The runtime supplies the gym’s mail transport and resolves owner and admin email addresses.
Tests compose the real membership service, notification helper,
signed-link service and job registrations with FakePayments/FakeJobs/FakeEmail
against PostgreSQL, plus recorded synthetic Stripe fixtures through StripePayments.
Tests read and seed effects only through `effects.test-helper.ts` (an effect's work,
its created, published, completed and dismissed times, resets, open exhaustion and
last staff retry, and the history of its events), never through the audit rows
that store them, so a change of storage changes that helper alone.
