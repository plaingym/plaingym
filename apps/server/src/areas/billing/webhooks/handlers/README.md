<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Billing webhook handlers

`registerBillingWebhookHandlers(inbox, { transitions, disputeAlerts?, scope?, clock? })` registers
intent processing/success/failure/action-needed events, completed and expired Checkout, successful setup,
manual and automatic payment-method updates, Charge refunds, refund lifecycle
events, and dispute created/updated/closed events. Call it before starting the
worker. Handlers retrieve current provider objects from verified references;
unknown or ambiguous dependencies remain retryable.

A Checkout session the provider now reports expired clears `checkoutSessionId`
and `checkoutExpiresAt` of the open or past-due invoice that stores that exact
session, under its lock, and audits `billing.webhook.checkout_expired`. A newer
stored session, a paid invoice, a session still open, or a replay changes no invoice.
Every expired session is recorded once in `expired_checkout_sessions`
(`recordExpiredSessions`, `../../expired-sessions.ts`), a card setup session before
its signed link row (`signed_link_sessions`) is looked up, and a payment session also
when no invoice stores it any more. Clearing an invoice's session is always audited on
that invoice. Otherwise a session newly recorded gets one
`billing.webhook.checkout_expired` audit row (history only; nothing reads it): on the
link that started a setup session, or on a row of its own (target type
`checkout_session`). A session a disconnect or a skipped test-mode event already
recorded, and a replay, add none there.

A completed payment Checkout whose payment names another invoice, or doesn't match the
invoice's household customer, currency or amount, or isn't finished at Stripe, ends its
event without a payment: `refuseCheckout` stores its review, staff are told once, and
owners and admins settle it on the invoice (`../../transitions/README.md`). Payment,
refund and dispute events of that payment ask the same review first. They are done while
it is open or after staff let go of it: the review keeps a dispute, and recording the
payment puts it on the invoice. A payment already recorded on the invoice it names takes
its refunds and disputes there, whatever review another invoice's page has. A session or
payment of another gym still fails its event.

An invoice can store a newer page than the one that was paid: a Stripe disconnect leaves
open pages behind when the key no longer works, and a reconnect lets the payer start
another. The paid page's payment is recorded on the invoice, or reviewed, and
`closeOtherPage` then expires the page the invoice stores, so the payer can't pay twice.
For a recorded payment that comes last, after the card is saved and the link completed, and
also when one of those fails. A page Stripe can't close yet fails the event, whose retry
repeats all three without recording anything twice.

Intents use `applyChargeOutcome`; payment Checkout uses `cardSucceeded` without
an attempt ID. Charge IDs come from `latestChargeId`. Both paths request
`findCharge(reference, { includeSuccessTime: true })` and use the returned
`succeededAt` for payment and invoice timestamps, including delayed delivery and
replay. A missing success timestamp is retryable, never replaced by processing
time. Matching checks the gym, invoice, stored attempt/payment identities and
household customer, except for an intent whose payment is already stored on that
invoice (the owner may have recorded a bank debit made under another Stripe
customer): on the refund and dispute paths the stored payment stands and the customer
is not compared, and a late or retried `payment_intent.succeeded` or
`checkout.session.completed` for it succeeds without recording or changing the
payment or invoice again; only the completion of a signed link it paid for still
runs. When that Checkout also saves a card, the card is skipped: it belongs to the
other customer and is never saved on the household. The stored
payment row decides, never the audit log. An intent with no stored payment is still
refused wherever a payment would be recorded. Missing invoice metadata can be recovered from the stored
payment or attempt. A settling Checkout debit can enter processing and then
fail without a runner attempt. If the intent already failed when Checkout
completion arrives, the handler records processing and applies the normalized
failure code. Replays leave both transitions unchanged. A cycle invoice becomes
past due and a one-off invoice reopens. The failure starts dunning for cycle and
assignment invoices. An unusable bank account prompts the household to update
its payment method.

Dashboard refunds and disputes match through their parent PaymentIntent, not
their own metadata. `charge.refunded` uses the intent-scoped, paginated
`Payments.listRefunds(intentId)` and re-reads each returned refund before applying
it. No handler calls `listChangesSince`. Refunds and disputes are recorded by the
writer in `../../disputes-refunds.ts`, which restore reconciliation also uses. A
refund or dispute arriving before success first applies the current successful
payment with its provider timestamp; one whose payment hasn't succeeded stays
retryable. Refunds use the transition service, retaining an existing local
refund/reservation ID or a deterministic name-based UUIDv8 (SHA-256) for a new processor refund.
A refund takes a tagged reservation only by the row ID in its own metadata, with
the same amount, on the same payment (gym and payment ownership still come from
the parent, never that ID). Any other refund, such as one made in Stripe's dashboard,
is recorded as external under the UUIDv8, whether it ended succeeded, failed or
canceled, and leaves tagged reservations to the app's own refund. If it leaves no room
for them on the payment, Stripe can't have accepted those refunds, so the newest are
released as `failed`, with no processor refund. A staff reservation inside its retry
window sends no notice (one past it tells staff, as the hourly job's release does); a
duplicate-payment reservation tells staff what's left unrefunded (see the transitions
README). A refund that still turns up naming a released row is recorded as external. An untagged reservation,
from before `refunds.tagged_at`, keeps the older match: a refund with no named
reservation attaches to the payment's single untagged reservation of that amount, and
any other amount is an error. A refund naming a reservation the payment doesn't have
is external, and an untagged reservation it leaves no room for is released like a tagged one. Tagged duplicate-payment refunds reuse the worker's
reservation the same way, and the worker's own reconciliation takes only a refund
naming its reservation.

Disputes go through the `recordDispute` transition, which keeps each dispute of an invoice
on its own record and takes a lost one's money out of the books without changing the invoice's
status (`../../transitions/README.md`, Disputes). `won`, `lost`, and `closed`
(`terminalDisputeStatuses`) are terminal and cannot be reopened. A dispute new to its
invoice calls `disputeAlerts.publishDispute`, which queues the owner's notice
under its permanent per-dispute key. A failed publish is logged and never fails the
recorded dispute; it, and any dispute recorded without `disputeAlerts`, is found by
the hourly dispute scan. The adapter
normalizes closed inquiries, refunded disputes, and prevented disputes to
`closed`; this does not assert that either party won. The
transition first takes `holdGymSettings`, so it waits for a switch from test to live in
progress (which closes the open disputes of the card payments it marks `Stripe test
mode`), and leaves a dispute of a marked payment unrecorded (`unchanged`, with no
alert): it is in the test account, and the live key could never read or answer it.

Completed setup collects the attached card for the existing household customer.
The handlers' own transactions, including card collection and invoice transitions,
use the shared `stripeWriteScope` guard when dispatched by the inbox with a test
provider. The gym lock and switch-audit comparison run inside each transaction,
so a switch after matching but before a payment, refund or card write still skips
that test event. The signed-link completion hook (`afterCheckoutRecorded`) runs
after the payment or card is recorded, through its own service, and writes no
Stripe reference. It finds the link's Checkout only among the sessions the link's
starts kept in `signed_link_sessions`, not in the start audits, so another gym's link
or session finds nothing; the shared completion check it then calls still matches the
session against the link's start audits, which every start still writes. Stripe calls remain outside transactions.
A debit the owner records (`recordFlaggedDebit`) completes its link the same way,
without waiting for an event: the paid invoice's activation effect calls
`completeLink`, which `registerBillingWebhookHandlers` returns and
`composeBillingWebhooks` passes to the effects. A failed Stripe read retries the
effect; a link whose stored data can't complete it, or whose Checkout Stripe doesn't
have for this gym (another account since, say), is logged once as a
`billing.recorded_debit.link_not_completed` warning. The hook is idempotent, so a late
event before or after it completes nothing twice.
Payment Checkout collects only when `session.savesCard` is true and the payment isn't
one already recorded under another customer (above). A session
that needs to save its method remains retryable after its payment commits if
the method has not attached. When the provider confirms the bank method
belongs to the Checkout customer but has no usable last four digits, collection
logs the gym and method IDs and records one skip per household and method in
the household's `unsaved_payment_methods` row (`skipped_at`, with the mandate ID
and SetupIntent ID when available), writing a
`billing.payment_method.incomplete_bank_skipped` audit beside the first skip as
history. Collection reads the
method once more after the skip commits to catch digits that arrived during the
skip. A later payment-method update with usable digits finishes that household's
collection and carries over the recorded mandate. Once the method is saved, an
update also completes the recorded setup's card-update or onboarding link. That
completion runs on each update until it finishes once, recorded in the same row
(`collection_completed_at` and `collection_outcome`: `completed`, `abandoned`
when the SetupIntent failed, or `unlinked` when the link's stored data can't
complete it) with a `billing.payment_method.deferred_collection_completed` audit
on the household as history (the method and SetupIntent IDs, plus the outcome
when abandoned or unlinked;
each terminal outcome is also logged once as a
`billing.payment_method.deferred_collection_ended` warning). A thrown read, an
unresolved SetupIntent, an incomplete Checkout session, or a link-completion
hook error writes none, so the retried update runs it again; a pending or
action-required SetupIntent also leaves completion open, while later updates
after any recorded completion make no SetupIntent or Checkout reads. A replayed
update leaves the saved method and completed link unchanged. An account
revoked as unusable before it was saved is never saved: its row's `revoked_at`
says so. Every write of the row happens under the household row lock, and
the revocation, skip and completion reads use the row, not the audit log (the
default-change check below still reads audits); an upgrade copies the rows from the
earlier releases' audits (`packages/db` README, `0070`). What an earlier release
audits after that upgrade is added by the audit catch-up (`../methods.catchup.ts`;
`areas/health/README.md`, Audit catch-up): a missing row is inserted, and an
existing one only gains a revocation, skip or completion it lacks, or an earlier
skip with its mandate and setup in place of a later one. A payment Checkout still
uses its pay link and starts a join's memberships. Replaying a Checkout does not
pay twice.

The method's immutable processor creation time is stored in nullable
`payment_methods.processor_created_at`. Every card handler transaction that
locks a household (the save, the incomplete bank skip and the record of a
finished deferred collection) holds the gym settings (a key share lock on the
gym row) before it takes the household row lock, the order staff default
changes and the Stripe key switch use. A collected or updated
method becomes default only when the gym's current currency can charge it
automatically, the rule staff default changes and promotion apply: a card
always, a US bank account only in USD, a Canadian pre-authorized debit only in
CAD and only with a stored mandate. A method it refuses is still saved and
audited, as non-default, and the household keeps its current default (or stays
without one); an existing row keeps its default flag, and the staff list warns
on a default the currency can no longer charge. Under the household row lock, a
collected method the currency can charge becomes default only when its
processor time is newer than the current default's; null counts as older, and
processor ID breaks equal-time ties. A current default the currency can't charge
is replaced by any such collection, whatever its processor time. The card of a
Checkout staff recorded after a review (`keepDefault`,
`../../refused-checkout.settle.ts`) follows another rule: it becomes default only
when the household has no default that can still be charged. There
is no collection audit watermark or payment-history lookup. Any collection of a
skipped bank method (the update bringing its digits and any later setup or
Checkout collection for it) first keeps any default chosen since the skip: when
a `billing.card.default_changed` audit on one of the household's own methods was
recorded at or after the skip's time, the current default stays and the bank
method is saved as non-default; otherwise, or when the household has no default,
the processor-time rule applies. A method saved for an event
the app read back (`readBack`, `../inbox.md`) may have been given at Stripe days before,
so it also keeps any default chosen since its processor creation time, by the same
audits: it is saved as non-default. With no such choice, or with a chosen default the
gym's currency can't charge, the rules above apply, as they do to every event a webhook
delivers, however late, and to a save while the payer is on the page. Reverse and concurrent
deliveries converge on the newer method. Outside deferred collections,
`payment_method.updated` and `payment_method.automatically_updated` refresh
known methods without changing the selected default. No event re-enables a
revoked method. Changes retain ordinary payment-method audits. The campaign
editor's "Needs a card" filter reads these rows in SQL, so each of these events
updates it with no Stripe call (`areas/links/campaigns.README.md`).

An update whose method resolves and is verified as this gym's, but whose
customer matches no household (its household was erased, which unlinks the
customer and redacts its cards, or a card added in the Stripe dashboard on a
gym-tagged customer the app never linked) changes, creates and audits nothing:
it is logged at info as `billing.payment_method.household_unresolved` with the
gym, method, customer and event IDs, and the event is finished. Only such a
method logs this line: a method Stripe can't resolve, or one whose customer
isn't tagged for this gym, ends earlier without it. If a
completed setup or a saving Checkout resolves the method but finds no household,
the inbox retries the collection. If the bank method lacks usable last four
digits and the customer has no linked household, collection logs the incomplete
method and finishes without a skip audit.

## Production composition

`composeBillingWebhooks` passes an optional `disputeAlerts` (the billing alerts
service) to the handlers. It constructs one `createInvoiceTransitions` service with
`afterCommit: gymId => effects.publish(gymId)`, the real membership lifecycle,
`createTransitionNotifications` and `createTransitionEffects`. It registers the
handlers and calls `configureTransitionEffects`. Its return value contains
`transitions`, `effects`, the shared `notifications`, and `attachRetry`.

`core/runtime.ts` creates the composition and attaches `runner.retry` with
`billing.attachRetry(runner.retry)` before the job worker starts. The runner and
staff-payment service share the returned transitions; receipt jobs share its notifications.

Supply the same payments resolver, Postgres jobs, gym settings, clock,
`prepare(gymId)` for gym SMTP or demo outbox and canonical origin, and
`staffRecipients(gymId)` for owner/admin notices. The existing transition job
barrel already registers the effect worker and hourly recovery publisher; do not
register those jobs twice. Runtime wiring lives in `core/runtime.ts`.

Events processed before handlers are installed have no billing side effects.
Use the existing `replay --gym` command for those events after wiring the handlers.

## Verification

`handlers.test.ts` uses isolated PostgreSQL, the real transitions and effects,
the adapter's recorded intent tapes and `stripe.handlers.synthetic.json`.
The latter records synthetic `StripeFixtures` API exchanges, not a live Stripe
account. Strict replay has no network fallback. To regenerate it intentionally,
set `RECORD_HANDLER_FIXTURES=1` for this test file, then rerun without that variable.
Every direct handler test rejects any call to the payment change feed. The
composition test uses production `createApp`, real inbox route/job registrations,
and a signed stale failure delivery that resolves to a current successful payment;
it asserts one paid invoice, payment and receipt after replay.
