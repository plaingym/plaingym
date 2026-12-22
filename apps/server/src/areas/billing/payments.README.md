<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Staff payments

`createPaymentService` implements the staff invoice list/detail, one-off invoice
issuance, saved-method collection, cash/check recording, refunds, masked saved-card
management, and receipt resend. `createPaymentRoutes` mounts the shared billing
contracts. The invoice navigation and member profile tab are registered by
`features/billing/invoices/registrations.ts`. The list's `refundOwed=cash` filter
keeps the invoices the billing dashboard counts as owed back for cancelled
private lessons (`owedBackInvoiceCondition` in `alerts/refund-owed.ts`), and
`dispute=lost` those with a payment a lost dispute reversed (`reversedInvoice` in
`dispute-records.ts`), before counting and paging.

One-off charges use `calculateOneOffInvoice`, including immutable tax snapshots,
and allocate a gym-local invoice number. They never join a household billing
cycle. Invoice transitions change an issued invoice's state. Zero-total one-offs
settle through `settleZero` immediately after issuance. The hourly transitions
sweep recovers a failed settlement once the invoice is due, including pack sales.
If settlement throws after issuance commits, both sale paths log
`billing.one_off.settle_failed` and return the issued open invoice successfully;
staff can inspect it without retrying issuance and creating a second invoice.
A failed or action-required positive one-off stays open without retries. A
declined or action-needed staff charge of its saved method sends the payer the
failed-payment notice.
`issueOneOff` shares tax locks, detach rechecks, invoice insertion and its audit
between ordinary one-offs and pack sales.

Saved-method collection calls the injected runner with `{ mode: 'staff', context }`.
The runner owns reservations, provider calls and reconciliation; a staff click
never adopts or drives an existing pending attempt. All skip reasons use the
existing error envelope's `details.reason` array. A zero-value invoice is refused
because the charge response requires an attempt. Without a runner, collection
returns unavailable. Charges require billing enabled, an active saved method
and no review hold or open dispute. A settling bank debit returns a processing
attempt.

Cash/check, the staff void and runner collection share `releaseActionNeeded`
and `releaseCheckout`. They cancel action-needed intents and expire open Checkout
sessions outside transactions, applying outcomes through reconciliation and the
invoice transitions. Reconciliation clears an expired Checkout reference under
the invoice lock, so cash works immediately without a webhook. A cancellation or
expiry that reveals success pays the invoice and refuses cash as already paid.
Pending and processing attempts block cash, and an expiry that finds a bank debit
left the invoice processing refuses cash and void with `pending_attempt`. A completed Checkout whose payment waits for
staff refuses charge, cash and void with `checkout_review` (below). Unavailable Stripe blocks any required release.
`releaseStoredCheckout(context, invoiceId, sessionId)` releases, the same way, the
session an open or past-due invoice still stores, and does nothing for another
session; a member erasure's job uses it for the household's held invoices.
The `checkout.session.expired` webhook also clears the session and reservation of
the open or past-due invoice that stores that exact session; an older session's
event leaves a newer one in place. That webhook can clear the session between
the app's own expiry and its next read: a release or a link restart that finds
the session it just expired at Stripe already cleared, with no other session in
its place, carries on as released.

Owners and admins may release a review hold through the audited `release-hold`
action, which clears `needsReview` under the invoice lock and records the staff
confirmation. It never charges by itself, but makes the invoice eligible for the
next daily run unless staff charge or record a payment first. The runner never
holds a released invoice again.

A bank debit that fails after its household's last member was erased is held
without a failure notice, though any dunning still starts. The release therefore also
queues that notice, in the release's own transaction, when the invoice is still
unpaid, its household's last member was erased after the
latest debit began (the hold's own check), and that debit failed with no notice
queued for it (keyed by the failed attempt, or, for a Checkout debit, any notice
queued since the debit began). It does so also when dunning never started, because
the method was unusable, the bank attempts were used up or the invoice is a one-off;
then there is no retry to move. A failure that sends no notice without a hold (a
one-off's Checkout debit that was declined, say) sends none on release, and without
dunning neither does a Checkout debit with no stored failure code, which staff may
have released before releases were stored. A failed attempt that a later one replaced gets
none, unless the later one was abandoned before charging. A debit staff stopped
waiting for gets none either, and its retries stay where they are: that release
sends no notice by design. The notice gives a bank failure's reason for a saved bank
method, and for a Checkout debit from the failure code stored with it (the general
wording when it has none, as for a debit that failed before codes were stored).
Releasing again, or a notice already queued, adds none, and the decision reads only
stored rows, never audit history. With the notice, the invoice's next unfinished retry moves to a day after the
release when it was due sooner; later retries keep their days, and a retry that
automatic recovery gave up on stays listed for staff to retry or dismiss. A retry whose
job failed and still waits for that recovery moves too, and its failed job is acknowledged
in the same transaction, so Health doesn't count it. Other
review holds follow the same rule, since stored state doesn't say why an invoice
is held.

Owners and admins may also stop waiting for a Checkout bank debit through
`POST /api/billing/invoices/{invoiceId}/release-processing` (`refunds.create`). It
applies only to a `processing` invoice whose latest processing intent the hourly
sweep flagged (`billing.runner.checkout_debit_unresolved`); otherwise it refuses
`not_processing` or `debit_not_stuck` without calling Stripe. It first runs the audit
catch-up when that is due; while its `payment_intents` step isn't done, a newer debit
may be only in an earlier release's audit row, so a `processing` invoice answers 503
`catchup_failed` and nothing changes. Outside any transaction it reads that intent from Stripe: a failed or cancelled debit releases
the invoice, `succeeded` refuses `debit_paid`, `processing` refuses
`debit_processing`, a pending or action-needed intent refuses `debit_open` (staff
cancel it in the Stripe Dashboard first), an intent whose ID, gym or invoice
metadata differs, or that Stripe holds for another gym or with no gym tag,
refuses `debit_mismatch`, and an unknown answer (Stripe has no record of the
intent under the gym's current key, for example after the key was changed or the
payment was deleted) refuses `debit_unknown`. A `debit_unknown` debit can't be
released in the app: the invoice stays `processing` (and on the dashboard's
count) until a Stripe read under the gym's key reports the debit failed or
cancelled. No Stripe key saved refuses `debit_unconfigured`; a read Stripe
refuses for a lasting reason (such as a restricted key that can't read payments,
or a key Stripe rejects because it was rolled or revoked) refuses
`debit_unreadable` and logs the error as `billing.processing_release.unreadable`;
an outage (Stripe unreachable, timed out, rate limited or a Stripe server error)
is 503 `payments_unavailable`, and so is a gym whose Stripe settings can't be
read, logged as `billing.processing_release.provider_failed` with the gym and
invoice IDs. The release transition takes the invoice lock, rechecks that the
invoice is still processing on the same intent, makes a cycle or assignment
invoice `past_due` and any other `open`, clears the Checkout session fields and
writes one `billing.invoice.processing_released` audit with the intent and
failure code. A release that loses that recheck refuses `debit_not_stuck` when a
new bank debit started meanwhile (the invoice is processing again, on a debit
not yet flagged) and `not_processing` otherwise.
When Stripe reports the debit failed with `payment_method_unusable` and names its
payment method, the intent's metadata names this invoice, and the debit's Stripe
customer is the household's, the same transaction revokes that household's saved bank method
(or records an unsaved one's revocation) as an ordinary bank failure does. It
makes no Stripe write, sends no notice, starts no dunning or retries, leaves
payments, attempts and other saved methods as they are, and doesn't count toward
failed bank attempts. A later failure for that intent finds the invoice no longer
processing and is ignored. The invoice detail (`GET /api/billing/invoices/{invoiceId}`)
carries `debitFlagged`, true only for a `processing` invoice whose latest
processing intent the sweep flagged, and the admin invoice page offers **Stop
waiting for this bank debit** only then. It also carries `debitMismatch`, true only
when that intent has a `customer_mismatch` finding and no charge-runner attempt
still open or succeeded (below). After a release, the page says so when
the household has no active default payment method left that the billing run can charge.

A debit the sweep flagged because its Stripe customer isn't the household's
(`customer_mismatch`) can't be released once it settles, so the owner may record
it instead through `POST /api/billing/invoices/{invoiceId}/record-flagged-debit`
(`integrations.manage`, owners only). It applies only to a `processing` invoice
whose latest processing intent has a `customer_mismatch` finding and either no
charge-runner attempt or one of this invoice's that ended as failed or canceled:
the sweep records nothing for such an attempt, and a webhook refuses the
mismatched customer. A debit with a pending, processing, action-needed or
succeeded attempt belongs to the runner. Otherwise it
refuses `already_paid` (the invoice is paid or refunded), `not_processing` or
`debit_not_flagged` without calling Stripe. Every call reads the intent from
Stripe outside any transaction, with its settled time, and refuses as the release
does (`debit_mismatch`, `debit_unknown`, `debit_unconfigured`, `debit_unreadable`
logged as `billing.flagged_debit.unreadable`, and 503 `payments_unavailable`, a
provider lookup that throws logged as `billing.flagged_debit.provider_failed`),
plus `debit_processing`, `debit_open` and `debit_failed` for an intent that hasn't
succeeded and `debit_amount_mismatch` when its amount or currency isn't the
invoice's; a succeeded intent without its settled time or Charge is 503
`payments_unavailable`. A body without `confirm` is the check: it returns the
debit (intent ID, amount, currency, Stripe's customer, the household's customer
and the settled time) with `invoice: null` and records nothing. A body with
`confirm: { paymentIntentId, stripeCustomerId }` records the debit only when
Stripe still names that intent and customer (else `debit_changed`): under the
invoice lock the `recordFlaggedDebit` transition rechecks the invoice is still
processing that flagged intent under the same attempt rule, records the payment
as the webhook would (`billing.payment.recorded`, `billing.invoice.paid`, the
membership activation and the receipt; an ended attempt becomes succeeded, a
canceled one too, since Stripe has just reported the success) and writes one
`billing.invoice.flagged_debit_recorded` audit naming the intent, payment, amount,
the accepted `customer_mismatch` and both customers. When the debit's Checkout was
started from a signed link (a join, a private lesson or a pay link), its completion is
queued in that same transaction and runs after it, once, whether or not a late Stripe
event completes it first; an expired or revoked link stays as it is, and the join or
lesson is still finished. The other customer's card or bank account is never saved on
the household. A payment recorded meanwhile
by the webhook, a repeat or a concurrent record leaves the transition ignored and
the request refused `already_paid`; a new bank debit, or a charge-runner attempt
that is open or succeeded by then, refuses `debit_not_flagged`. The admin invoice page offers owners **Record this settled
bank debit** on an invoice with `debitMismatch`, so not on a debit flagged only for
another reason; its dialog shows the check's answer and confirms exactly that intent
and customer. The sweep itself still records nothing for a mismatched customer.

A completed Checkout whose payment billing couldn't record (`refuseCheckout`, [invoice transitions](transitions/README.md))
shows in the invoice detail as `checkoutReview`: the Stripe payment, what didn't match (`mismatch`), the amount and
currency Stripe reported, and when. Owners and admins settle it through
`POST /api/billing/invoices/{invoiceId}/settle-checkout` (`refunds.create`, `refused-checkout.settle.ts`). Every call first
reads the payment and its refunds from Stripe, outside any transaction, and sends Stripe nothing. A body without `confirm`
is the check: it returns the payment as Stripe has it now, with `canRecord` and `canRelease`, and changes nothing. A body
with `confirm: { paymentIntentId, action }` settles it:

* `record` marks the invoice as paid for its own amount with this payment. It needs a payment Stripe reports as succeeded
  and not refunded, recorded on no other invoice, and an invoice still unpaid; else it refuses `checkout_not_paid`,
  `checkout_refunded`, `checkout_recorded_elsewhere` or `not_payable`. Refunds of no more than Stripe took beyond the
  invoice's amount don't count, so staff can give that excess back in Stripe before or after recording. A dispute reported
  while the payment waited is read from Stripe too and recorded with it; when that read gets no answer, recording refuses
  `payments_unavailable`.
* `release` lets go of the Checkout for good, so the invoice can be charged, voided or paid by hand. The payment is
  refunded in Stripe. It also works with no Stripe key saved, or for a payment the saved key doesn't know (`status` is
  then `unknown`), since the invoice would otherwise stay blocked.

After that commits, `record` saves the card the Checkout collected, as its event would have, when the payment's Stripe
customer is the household's. It becomes the default only when the household has no default that can still be charged
(`stillChargeable`: an expired card can't be), since the payer or staff may have chosen one while the Checkout waited. A
card on another customer is never saved: the settled message in the invoice detail names that customer and says how to
get the card. Either action also queues again the void of a cancelled private lesson the
review had stopped (`queueReviewedVoids`, `areas/privates/README.md`). A failure of either step is logged
(`billing.checkout_review.card_failed`, `billing.checkout_review.void_queue_failed`) and doesn't change the answer: the
card can still be imported, and the void is queued by the hourly run.

Both refuse `checkout_unfinished` while Stripe still processes the payment or waits for the payer,
`checkout_review_changed` for another payment than the one waiting or one that changed meanwhile,
`checkout_not_in_review` when nothing waits, `checkout_unreadable` when Stripe refuses the read for a lasting reason
(logged as `billing.checkout_review.unreadable`) and 503 `payments_unavailable` during an outage. Repeating a confirmed
action answers with the invoice, `payment: null`, and changes nothing. In the invoice detail, a payment recorded this way
from another currency has `refundInStripeOnly`, and one for less than the invoice `notChargedCents`, the part Stripe
never took, which the app can't refund.

When a cancelled private lesson's card or bank-debit refund is left to staff, because
Stripe was disconnected or took the payment in another currency
(`processorPaymentsLeftToStaff` in `alerts/refund-owed.ts`), the invoice
detail has `stripeRefundLeftCents`, what those payments still hold, and staff who
may refund can record it as already refunded in the Stripe Dashboard through
`POST /api/billing/invoices/{invoiceId}/record-stripe-refund` (`refunds.create`,
`stripe-refund-record.ts`). It never calls Stripe, so it works connected or not. The
body is the whole amount staff confirmed. Under the invoice lock it refuses
`pending_refund` while one of those payments has a pending refund,
`stripe_refund_not_left` when nothing is left (also on a repeat, or an invoice that
wasn't left to staff) and `stripe_refund_changed` for any other amount. Otherwise
each payment gets one succeeded refund with no processor ID and the reason
`refunded_in_stripe`, and the invoice one `billing.invoice.stripe_refund_recorded`
audit naming the staff member, amount and refunds. No email is queued. Stripe's own
report of that refund is then matched to the record
([invoice transitions](transitions/README.md)).

### Collecting a reversed payment again

A lost dispute or returned bank debit takes its money out of the books and leaves the invoice as it is
([invoice transitions](transitions/README.md), Disputes). The list and detail then send the invoice's `reversedCents`, and
the detail each reversal (`reversals`) and `collectAgain`: what is left to collect, the original invoice and the
invoices made to collect it. Nothing charges the payer again by itself. Owners and admins start it with
`POST /api/billing/invoices/{invoiceId}/collect-again` (`refunds.create`, `collect-again.ts`), naming the original
invoice or one made for it:

* It makes one new one-off invoice, due today, with a single line and no tax lines of its own, and sends and charges
  nothing. Staff then collect that invoice like any other: a saved payment method, a pay link, cash or check. The charge run and
  retries skip it (`not_auto_collectable`), also after a staff charge that failed.
* `invoices.collects_invoice_id` names the original. What is left is everything reversed on the original and on those
  invoices, which can be disputed too, less the amounts of those that aren't void. So voiding one lets staff collect again,
  and a goodwill refund of one doesn't. What a refund gave back of an overcharge (below) comes off those amounts. A payment that a switch from test to live marked as a Stripe test payment moved no money, so
  what a dispute reversed of it is never left to collect, and an invoice made for it in test mode takes nothing off what
  live disputes reversed.
* A cancelled private lesson whose payment comes back (`returnedLessons`, `sale-invoices.ts`) has nothing left to collect:
  the detail's `leftCents` is 0, and the request is refused with `lesson_cancelled`, also once the lesson's refund has
  finished. A late cancellation that keeps the payment can still be collected again.
* A refund reported late lowers a reversal, and can leave the invoices made to collect it asking for more than is still
  owed. Billing changes none of them: owners and admins get a notice naming them ([invoice transitions](transitions/README.md),
  Disputes; `collection.ts`).
* While they do, the detail says how much of each payment of such an invoice is an overcharge (`overchargedCents`), and a
  refund of it says whether it gives that back (`overcharge` on `POST /api/billing/payments/{paymentId}/refunds`). The server
  works out how much of the refund did, once, when it records the refund: at most what was overcharged, nothing for a goodwill
  one, and the overcharge first without an answer, as for a refund made in Stripe. It stores that in
  `refunds.overcharge_cents`, which **Collect again** and the notice both read. The refund holds the original invoice's lock
  before its own (`lockRefundInvoice`), so two refunds never count the same overcharge. A retry keeps the first answer, and a
  refund that fails gives its amount up. One that Stripe reports after its reservation was released keeps the
  reservation's answer. One from before the column has none: the notice counts it as given back, and
  **Collect again** as goodwill.
* The body is the whole amount staff confirmed. Under the lock of the original invoice, and then of those already made to
  collect it, it refuses `nothing_to_collect`, and `collect_again_changed` for any other amount, so two requests make one
  invoice, and a refund of any of them recorded meanwhile is counted. Each is audited as
  `billing.invoice.collect_again` on the original, beside the new invoice's own audit.
* What the original sold is found through `collects_invoice_id` (`sale-invoices.ts`). A pack's unused credits are
  taken back once refunds on its invoices returned its whole price and the gym holds none of its money (`packs/README.md`). Cancelling a private
  lesson refunds or voids the new invoices with its own (`areas/privates/README.md`).

Owners and admins may also void an open or past-due invoice through
`POST /api/billing/invoices/{invoiceId}/void` (`refunds.create`) with a required
reason. The void first releases what blocks it, outside any transaction: it
cancels an authentication-needed card attempt and expires a stored Checkout
session at Stripe, and clears a reservation with no session under the invoice
lock (audited `billing.checkout.reservation_cleared`). It refuses with
`not_payable` when either release turns out paid (the invoice stays paid), with
`checkout_changed` when the member restarted Checkout meanwhile, and with
`payments_unavailable` (503) when Stripe can't be reached. A pending attempt
still refuses with `pending_attempt` and no Stripe call. The transition itself
refuses unresolved payment attempts and reserved Checkout, audits the reason,
revokes pay links and stops dunning and retries. A late Stripe success is recorded as a duplicate and refunded. Voiding does not cancel a
membership; cancelling a membership leaves unpaid invoices owed. See
[invoice transitions](transitions/README.md).
Any staff member with `payments.record` may record cash/check on a held invoice;
the recorded payment confirms and clears the hold with an audit linked to that
payment. The transitions handle a card outcome that races another payment.

Refunds reserve their balance through the transitions before calling Stripe;
pending refunds count against the refundable balance. A new reservation the app makes
also counts what a lost dispute took of the payment (`lostToDispute`; a lost dispute
recorded without its amount, or one Stripe reports at 99% or more of the payment,
counts as the whole payment), so it refuses more than is left with its own reason,
`refund_lost_to_dispute`. Refunds recorded from Stripe, as a refund made in its
Dashboard is, are never capped by it. The invoice detail sends each payment's
`lostToDisputeCents`, and the admin refund dialog offers only what is left. A new Stripe refund reservation is
tagged (`refunds.tagged_at`) and its Stripe refund names the row in
`reservation_id` metadata, so a refund made in Stripe's dashboard during the
reservation can't take it (see the webhook handlers' README). A retry reads
the tag from the stored row, so its request never changes; a reservation from
before the column stays untagged and is sent without the metadata, as it was. A lost response leaves the
reservation pending, and an explicit retry reuses that reservation's key inside
the 23-hour window. A retry takes only a row the app sent under that key: a reservation,
or the app's own refund. A pending refund made outside the app (its row ID is derived
from its processor ID) or a duplicate payment's reservation is never retried, since its
key would be new and Stripe would make a second refund; a request beside one answers
`pending_refund`. The window is checked with the time read under the invoice lock, in
the transaction that records the send (`billing.refund.sending`, with a `sendId`) before
Stripe is called; the request records `billing.refund.sent` once Stripe answers or fails.
Duplicate reservations have `duplicate_reserved_at` set, and a staff request sets
`staff_requested_at` beside its `billing.refund.requested` audit;
a staff reason literally equal to `duplicate_payment` remains an ordinary staff refund.
Older duplicate rows are recognized by their reason, a null `staff_requested_at`,
and the payment's `accepted` field being false. Staff leave these rows to the worker
and answer `pending_refund`, even after the retry window.
Settlement waits until 23 hours **plus a five-minute clock-skew margin** after creation;
the staff send cutoff stays at 23 hours. This covers app clocks differing by up to
five minutes without letting a slower process start a send after settlement checked
for sends. Inside that margin staff answer `refund_in_progress`.
Past that margin, the duplicate-refund worker, an hourly per-gym job,
or a staff refund request on its own payment settles a tagged
reservation that has no processor refund, from `Payments.listRefunds`: the refund naming
the row is recorded, and with none the row is released (`failed`), since no retry can
reach Stripe any more. A staff request that settles one moves no money and answers `refund_reconciled`, so
staff decide again from the settled payment, and the stuck row no longer blocks the
switch to live, go-live or a restore check. A row released this way by the worker or the
job sends staff a notice naming the invoice and amount (see the transitions README); a
staff request that releases one is answered directly. Settling first waits for every send
a staff request started: under the invoice lock it reads the send records, and a row with
an unfinished send stays pending (a staff request answers `refund_in_progress`) until the
send records its end, since Stripe may still be making that refund. Only a crash leaves a
send unfinished; its hold lapses after an hour, far beyond the provider's 20-second
timeout. No request can start a send once the window has passed, so a settle that holds
the lock sees every send there will be. Ambiguous matches require staff resolution:
a staff request answers `refund_reconciliation`, and the hourly job leaves that row pending,
settles the rest of the batch and ends failed.
If Stripe completes a timed-out refund after its reservation was released, the
webhook/restore writer records it as external and queues one `refund_arrived`
staff follow-up correcting the release notice. The hourly effect publisher recovers
that follow-up if immediate publication preceded its commit.
The hourly job selects up to 100 lapsed tagged reservations, oldest first, in short
gym-scoped transactions, and calls Stripe only after those transactions commit, listing
each payment's refunds once. A reservation on a payment marked `Stripe test mode` is
released without calling Stripe: the live key can't read it, and the staff path never
sends one (below). It runs in the ordinary per-gym job lane alongside the duplicate-refund worker;
neither path sends a new refund after the window. It leaves reservations inside the
window and untagged rows alone. A row with a processor ID normally settles through its
webhook. One still pending from before the gym's latest Stripe disconnect, which removed
that webhook, is read from Stripe again and recorded as its event would be; every run reads
all of them, so ones Stripe can't find don't hide the rest. When Stripe can't be reached or
refuses the key, the run makes no further call to Stripe and ends failed, so stuck refunds
don't hold up the gym's other jobs; its retries and the next hour's run start again. While Stripe is
disconnected the job leaves every refund that needs Stripe pending and doesn't fail.
Repeated runs are safe.
External refunds are matched and recorded under the same invoice lock and transaction
that releases any unsent reservations they leave no room for. If the external refund
still exceeds the payment after removing those reservations, nothing is released.
The writer reads processor-bound pending refunds before the transaction and reconciles
failed or canceled ones under the lock, so a stale pending amount does not displace a
live reservation. A pending refund Stripe answers not found for (the refund itself, not its
parent) is released (newest first, before any unsent reservation, and only as far as an
external refund needs its room) with one `refund_missing` staff notice. If Stripe later
reports that refund succeeded, billing keeps it failed and leaves the invoice as it is, and
records the report once, with a `refund_found` staff notice, for staff to reconcile by hand.
A failure Stripe reports after that success changes nothing in billing either; it is recorded
once, retires a `refund_found` notice still queued, and sends a `refund_found_failed` follow-up
asking staff to check the payment in Stripe and billing and recheck any earlier manual correction.
A verified failure that commits before any success is recorded once without a new notice.
A later success then records nothing, and the original `refund_missing` notice can still
send. A verified failure read for that refund while recording another one counts the same way.
A pending refund whose read is otherwise unknown or doesn't match blocks any external refund
that still needs room after those releases, even with no unsent reservation, though never
the app's own, with a `billing.refunds.unverified` warn line, and a read that throws fails the write. Release notices run immediately after commit and count the
refund once it has succeeded (a pending one still doesn't count). If a staff refund or an automatic duplicate-payment refund ends canceled in
Stripe, staff receive one notice naming the invoice and amount; externally created
refunds send no cancellation notice. Stripe does not identify who canceled the refund.
Older pending refunds, untagged or already
at Stripe, require reconciliation. If a webhook releases the reservation between the
two steps of a request, nothing is sent to Stripe (`refund_released`). A pending refund
with a null reason can resume after a crash and save the requested reason. Settled
bank debits use the same Stripe refund path as card payments. A processor
payment marked `Stripe test mode` by a switch from test to live is refused
(`test_payment`) before anything is reserved: it lives in the test account, which
the gym's live key can't refund. Once the reservation commits, and before Stripe is
called, the refund uses `stripeWriteCurrent` to take `holdGymSettings`, compare the
switch audit read before resolving Stripe, and check the payment again: a switch in
progress holds the gym row, so it either sees the pending refund (and refuses to
run) or commits first, marking the payment; the refund is then refused
(`test_payment`) and its reservation ends `failed`, with no processor refund. A refund that
meets a Stripe disconnect there is refused as `stripe_disconnected`: a new reservation ends
`failed` the same way, and one an earlier request may have sent stays pending. A Stripe refund must be a whole step of its currency (whole ISK or UGX, a last
digit of 0 in KWD), as Stripe refuses others: one off the step is refused (`refund_off_step`)
before anything is reserved. Manual refunds record money already returned to the payer, in any
minor unit. Routes restrict refunds to owners and
admins; front desk may collect payments and remove a card.

A one-off from a charge type needs only `payments.record`. A custom-amount one-off
(`source: 'custom'`) also needs `payments.custom`, held by owners and admins. For
staff without that permission, the guard answers 403 for a JSON body that names
`source: 'custom'` before validating its fields, or 400 `Request body must be JSON`
when the body cannot be parsed. Owners and admins receive the standard validation
error for an unparseable body. The invoice editor hides the custom amount from
front desk, who bill catalog charge types priced by managers. Charging an existing
invoice is unchanged.

Staff can make an active payment method the default only when the gym's current
currency can charge it automatically (the same rule as promotion below): a card, a US
bank account in USD, or a Canadian PAD with a stored mandate in CAD. `setDefault` holds
the gym settings (`holdGymSettings`) before the household lock, as removal does, so it
waits for an in-flight currency change and can't deadlock with the Stripe test-to-live
clear, which locks the gym row and then households. It refuses a bank type the currency cannot charge with conflict reason
`payment_method_currency`, or a Canadian PAD without a mandate with
`payment_method_mandate`, leaving the default and audit log unchanged. The staff
payment-methods list (`listPaymentMethods`) reports this eligibility as `canBeDefault`
on each active row (omitted on revoked rows) so the UI hides Make default and explains
why, and warns on a default row the currency can no longer charge. A method collected by
a Stripe webhook follows the same rule: it becomes default only when the currency can
charge it (`webhooks/handlers/README.md`).

Removing a payment method first revokes it locally and clears its default flag.
Removing the default promotes the household's newest active method the gym's current
currency can charge: a card, or the currency's own bank type (US bank accounts in USD,
Canadian PADs with a stored mandate in CAD, and no bank type otherwise). Before reading
the gym currency, promotion holds the gym settings (`holdGymSettings`) so it observes
any in-flight currency change. It prefers a method with no stored
expiry or an expiry that has not passed in the gym's timezone, and falls back to the
newest when all eligible methods have expired. An account the currency cannot charge,
or a Canadian PAD without a mandate,
stays on file and is never promoted to the default. Eligible methods are ordered by processor
creation time when known (local creation time otherwise), then local creation time
and row ID descending, in the same transaction under the household lock, with a
`billing.card.default_changed` audit. Removing a non-default method leaves the
default alone. Removing the only active method leaves no default. The test-to-live
Stripe switch shares this promotion when it revokes a default and keeps an imported
active method.
Customer-card imports also use it after the final page or exhausted restarts.
Removing a method that is already revoked without a `billing.card.revoked` audit
(no removal state) changes nothing: it returns the masked row with no `removal`,
queues no job, makes no provider call, and writes no audit. Retrying removal of a
revoked method with a `billing.card.revoked` audit
does not change the default or repeat these audits. Removal then queues
a detach retry when a job queue is supplied, resets an exhausted `detach:<id>` job
on a retry when a `JobRecovery` is supplied, and attempts detachment outside the transaction.
If the inline detach is refused for ownership (for instance, a card saved on an untagged
customer by a people import) rather than a transient provider failure, the request
logs the error with identifiers only and returns `removal: 'pending'` only when a
job queue will finish it (on a first removal, or on a retry that reset a failed
detach job); without a job queue, without recovery on a retry, or with no failed
job to reset, the refusal reaches staff. If recording the detach audit fails after
Stripe removed the card, the request logs the error with identifiers only and
returns `removal: 'pending'` so the queued job finishes it; transient outages and
app errors (such as Stripe not being configured for the gym) still fail the request. A card
whose own customer was deleted at Stripe (`PaymentMethodCustomerDeleted`) can no longer be
charged, so the removal counts it as detached: it records `billing.card.detached` at once
and returns `removal: 'finished'`, with or without a job queue and with no error log. The
detach job does the same for such a card, logging `billing.card.detach_customer_deleted` at
info (gym, card and whether billing details were to be cleared); billing details at Stripe
stay as they are, since the deleted customer no longer reaches them. Revoked rows
remain visible so staff can retry removal after an outage. A detach call that returns, or
one refused because the card's own customer was deleted, writes one `billing.card.detached` audit (`recordCardDetached`, in its own transaction after
the call, from the removal request, the erasure route, or the detach job; a repeat writes none).
The staff list reports a revoked method's `removal` as `finished` with a
`billing.card.detached` audit, `pending` when it has a `billing.card.revoked`
audit (staff removal, erasure, or debit-account retirement) and no detach audit,
and omits `removal` otherwise (a bank method revoked after failed debits or a
test card cleared on a switch to live, which the card list shows as **Removed**
with no retry button); an active method has no `removal`. Once `billing.card.detached`
exists, the detach job skips calling Stripe for a staff removal (`redactBillingDetails !== true`),
while an erasure job still runs so Stripe clears billing details. A card Stripe detached on its own stays
`pending` until a retry finishes it. No processor IDs leave
the staff API. `detachCard(gymId, processorId, options?)` delegates to the gym's
`Payments.detachPaymentMethod`, idempotent for missing and already detached methods.
A staff removal passes no options and leaves the method's billing details. The detach
job passes `{ redactBillingDetails: true }` only when its payload carries
`redactBillingDetails: true`, which only member erasure sets.
When Stripe refuses the detach because the household's own customer has no gym tag
(a customer linked by a people CSV), the job tags that customer for the gym, audits
`billing.customer.adopted` with `source: 'detach'` in its own transaction retried once right after
tagging (only when it wrote the tag, once per household and customer), and detaches again. After a member
erasure has cleared the household's customer link, the job adopts the customer ID the
erasure read from that household, which its payload carries as `customerId`. A stored
link always wins. A job queued without the field (by an older release, a staff removal
or a debit-account retirement) adopts the stored link as before. The second detach still refuses a
method attached to any other customer. A customer
tagged for another gym or deleted is still refused. When the card's own customer was
deleted at Stripe (`PaymentMethodCustomerDeleted` from the first detach), the card counts
as detached: the job logs `billing.card.detach_customer_deleted` at info, records
`billing.card.detached` (system actor, once per card) and finishes without adoption, leaving the card's billing details at Stripe as they are. A
customer Stripe reports missing still fails the job. A detach queued before the erasure (no `customerId` in its payload) adopts the customer the household's latest erasure cleared (`erasure_customer_redactions`, which keeps it until its redaction, and after that while the detach is pending or running; members README), only when no unlink or later erasure of the household came after it (every unlink marks the household's erasures so). A rate limit, Stripe server error,
lost connection, rejected key or missing key permission is retried without adoption.
Without that operation removal returns unavailable.
The Jobs interface rejects enqueue inside a transaction and provides no
transactional enqueue. If a crash or enqueue failure occurs after local revocation,
staff can use **Retry payment method removal** on the retained revoked method.
That queues the same deduplicated detach job again before the immediate provider call.

Erasing a household's last member revokes its active cards, clears its local
Stripe customer ID, and holds open and past-due invoices for staff review in the
erasure transaction. Other household members keep their cards and invoices, except
a bank account (pre-authorized debit, or a US bank account if Stripe refuses a blank
email there) the payer email clear leaves holding the placeholder
notice email: that one is revoked and detached (`areas/members/README.md`), so no new
charge attempt selects it. A charge the runner already created and released from its
final eligibility check before the revocation committed can still confirm once. If it was
the default, collection skips as `no_saved_card` while the household lacks an active
default. A member can set up a new method, staff can select an active method on file,
or a finishing card import can promote one even when it adds no new methods.
Retiring a non-default account keeps the existing default.
The erasure transaction also queues the same detach jobs (flagged to clear the
card's billing name, email, phone and address first), so they commit with it, and
after commit the erasure route attempts every card detach and records each
successful detach (`recordErasureDetach`) so erased cards read `finished` at
once; the runtime passes the shared `jobs` and `detachCard` to
`configureMembers`. A failed detach or audit write is logged and left to the
queued job, so the erasure response still succeeds. Erasure retains accounting history; the Stripe
Customer keeps its ID, metadata and payments, with its personal fields redacted
by a separate job (`areas/members/README.md`).

Each requested receipt resend is its own job, whose ID is the notice's send generation, so a retried job sends once and another resend sends again.

Pay links use the existing signed-link creation/send contracts, with purpose
`pay_invoice`, household ID, invoice ID, and a seven-day expiry. Creation can show
a link to copy; sending uses the configured gym mail delivery. No Checkout session
identifier is substituted for a signed-link identifier. Redemption belongs to the
signed-link public pages.

Checkout reservations use an invoice-wide idempotency key so an invoice has at
most one open session. If a response is lost, another link finds the reserving
link in the reservation audits and replays its exact Checkout request. The
session is saved, then provider-confirmed expiry permits a new reservation and
key for the requesting link. Completed sessions stay attached for reconciliation;
reopening the original link replays its own request.

Receipt view uses the invoice's stored lines, payments, and refunds. Resend queues
`billing.payments.receipt`; `createPaymentJobs` delegates delivery to the shared
transition notifications, honoring the gym's email switch and member preferences.

## Languages

Billing notices to a household render in its person's language: a text in that of the first member at that phone
number, in the caller's order, who has one; else (and an email) the one chosen among the members at the household's
billing address (the payer there decides, else all of them must agree: `addressLanguage`; when the household's payer
logins are linked to no member, its one adult there is the payer, [`areas/members`](../members/README.md)); else the
gym's. A member's language is their own, else the one their lead
chose (`householdLocaleIn` in `recipient-locale.ts`, rendered under `withLocale`). Staff notices and alerts follow
each staff reader's own language, else the gym's: a transition's staff notice is one message per recipient under its
own key, and a dispute or refund-owed alert one message per language among its recipients, read when it is queued
(`staffLanguagesIn`), the gym's language keeping the alert's plain key. Dates and amounts use the reader's language
with the gym's country; the amount stays in the invoice's currency. This covers receipts, failed-payment and
authentication notices, card-expiry emails and texts, and price-change notices. API messages follow the request's
language. The invoice lines the app writes itself are stored in the gym's language. The payment schedule on a
pre-authorized debit mandate, sent to Stripe Checkout, follows the household's billing-email language as above, never the
request's; it is kept with the Checkout's reservation, so a retry sends the same text after a language change. A card
import's stored summary is in the language of the staff member who requested it, else the gym's. The messages are in
`locales/<language>/billing/`.

## Composition

Runtime composition supplies `configurePayments(createPaymentService({ settings,
clock, jobs, recovery, paymentsFor, transitions, detachCard, runner }))`, constructed after the
runner and sharing the payments resolver, invoice transitions and job queue (`recovery` is
its `JobRecovery`) with the webhook composition. It also supplies
`configurePaymentDelivery({ notifications, detachCard, adoptCustomer })` before starting
jobs, where `adoptCustomer(gymId, customerId)` resolves the gym's payments provider and
calls its `adoptCustomer(customerId)`, so the detach job can adopt a CSV-linked customer
and retry once.
Register `createLapsedRefundJobs({ clock, transitions, payments })` alongside the
runtime's other job contributions. It schedules `billing.payments.settle_lapsed`
at minute 43 of every hour for each gym through `Jobs.schedule`. Its payments
resolver and transitions must be the same ones used by the duplicate worker and
staff refunds. No provider is required when the gym has no eligible reservations, or
when they are all on payments marked as test. The staff path, the job and the duplicate
worker share the send records and settling rule in `transitions/lapsed-refunds.ts`.
That module re-exports the window defined in `core/interfaces/invoice-transitions.ts`.
Routes and the receipt/detach jobs already contribute through their existing area parts.
The runtime delegates card detachment to the gym's payment adapter. Tests exercise the real area registrations
through `createApp`, the real PostgreSQL transitions, and the receipt/detach jobs;
the Stripe decline path also exercises synthetic Stripe API fixtures.
