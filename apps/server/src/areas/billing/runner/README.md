<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Charge runner

Voided invoices are never eligible for automatic, retry or staff collection.
Reconciliation still applies a late successful card outcome to the transitions,
which record it as a duplicate and refund it while keeping the invoice void.

Each completed restore report records `stripeMode` from the provider's `keyMode`
(or null without a known mode). Go live accepts a Stripe report only for the mode
currently saved, so checking a test account does not clear live billing. Account
IDs are not exposed by the payments interface.

`createChargeRunner({ scope?, clock?, settings, transitions, payments, jobs, staleAfterMs? })`
exposes the same controllable entry points used by the jobs and PostgreSQL scenarios:

| Entry point | Behavior |
| --- | --- |
| `daily(gymId, run?)` | Generate household/date cycle invoices oldest first, then collect eligible cycles and assignment one-offs. Returns generated-period and collection counts, each failed invoice's ID and cause (`provider_outage`, `needs_reconciliation` or `unexpected`), and whether an outage stopped the collection (`stopped`). Logs contain identifiers and safe error classifications, without raw error messages. `run.runId` keys a stopped run's failure report (the job passes its ID). |
| `charge(gymId, invoiceId, options?)` | Collect an eligible issued invoice. Returns an outcome object, or `{ status: 'skipped', reason }`. Provider errors propagate and leave any committed reservation for reconciliation. |
| `collectAssigned(gymId, householdId, issued?)` | Immediately collect that household's open, unattempted assignment one-offs after the assignment transaction commits, first holding every invoice overdue more than seven days that staff haven't released and the assignment didn't issue (`issued`: `{ membershipId }` for the new membership's invoices, or `{ invoiceId }`); without `issued`, only those issued over seven days earlier. It neither holds nor charges an invoice it didn't issue that was created in the last 15 minutes, such as another assignment's; with no Stripe key it reads only $0 invoices. Returns collection counts and errors; never call it from `onAssigned`. |
| `retry(invoiceId, jobContext)` | Transition-effects callback. Recheck the original first-failure date and the invoice's saved retry windows at 09:00 gym time, then expire/reconcile Checkout before reserving another attempt. |
| `reconcile(gymId)` | Read stale pending attempts and bank debits in processing for more than ten days by intent ID. The result reports issues for runner charges and Checkout debits separately. Works while billing is disabled. |
| `postRestore(gymId, snapshotAt)` | Require billing disabled; refresh unresolved IDs and enumerate provider changes with a five-minute overlap. Return `readyForOwnerReview`, unresolved references and `stripeConfigured`; record the report in an immutable audit event. Never enable billing. A gym with no payments provider is checked against the database only (below). |
| `chargeFailures(gymId)` | The last 90 days' stopped-run failure reports, oldest first, each with only the invoices that still need staff. |
| `dismissChargeFailures(context, runIds)` | Staff (a user actor) dismiss what the named reports still list, with an audit per report; a report written after the caller read the list is not named, so it stays open. The gym's dismissals run one at a time (a transaction-level advisory lock), so two at once write one audit per report; the lock is the gym's `chargeFailures` entry in `gymAdvisoryLocks` (`packages/db/src/locks.ts`), and the dismissal reads only the named runs under it. Foreign, unknown, expired and already-dismissed runs are skipped; the response names only invoices actually dismissed. |
| `onAssigned` | Inject into `createMembershipService`: issue calculated first-period proration and sign-up-fee invoices in the assignment transaction. Never call the provider there. |

The restore job and go-live rerun share a per-gym PostgreSQL session lease before
calling `postRestore`. The dedicated connection holds no transaction while checking
the provider. A busy job queues one follow-up check a minute later
(`queueRestoreCheck`, keyed by the job's ID and attempt) and succeeds, since the holder
can end without a usable result. The follow-up (`followUpRestore`, under the lease)
does nothing when billing is back on, when its restore isn't the latest, or when the
latest check is already clear for the saved Stripe mode, so it never replaces a
clear result the owner may be reviewing. It decides these skips before it reads the
Stripe credentials, so a follow-up with nothing to do succeeds even when they can't
be read, and it reads the switch snapshot (below) before its key. It then decides again
and records its start in one transaction holding the gym row lock that turning
billing on takes. If it finds a newer snapshot there, or Stripe settings saved since
it found none (a first connection), `followUpRestore` throws `StripeTestModeSwitched`
before recording a start or calling Stripe. Whatever the key mode, a switch seen during its
check throws too, with no report and no further Stripe call; so do Stripe settings saved
before its report by a follow-up that found none. When a follow-up or retry meets a Stripe
switch, the restore job handler queues one follow-up check a minute later
(`queueRestoreCheck`, keyed by the job's ID and attempt) and succeeds, like a busy job, so a switch
never uses up the job's last attempt.
A start it records keeps billing off until its report, and a report with issues
retries as a first check's does. Credentials that can't be read, when there is a check
to start, don't stop it from recording that start: it then records an unresolved
report, so go-live shows a result, and the job's attempt fails. A retried attempt of the original restore job
(an earlier attempt failed, or the queue reclaimed it after it may already have
written a clear report) runs as a follow-up does, deciding under the gym row lock
whether it still needs to run: it succeeds with no check when billing is on, the
restore isn't the latest, or the latest check is already clear for the saved Stripe
mode. Only the first attempt (but see the `restores` step below) and the go-live
rerun skip that decision and start a new check even after a clear report; they still refuse while billing is on and leave
a restore that isn't the latest unchecked (a job for a restore that is no longer the
latest ends with no check and no failure). Those two find the latest restore as the newest `gym_restores`
record (`completed_at`, then ID) and match it by the `restore.completed` audit row it keeps (`restore_audit_id`, also
its ID), which the restore job payload and the rerun name. A restore an older release ran after a rollback has only its
audit row; the audit catch-up (`areas/health/restore.catchup.ts`, every 15 minutes, and before the restore job and the
rerun when `ensureCaughtUp` finds it due) gives it the record, under the audit row's ID, so a check after that runs
for it. While that `restores` step isn't done, the newest record may not be the latest restore. The rerun then answers
503, and the restore job's first attempt runs as a retried one does (above) when its restore has its record
(`restoreRecorded`), so the job keeps all its attempts. Without the record, or for a job that names no restore, that
attempt fails without checking, and the queue's retry, which needs no record, runs the check. Other retries and
follow-ups don't wait for the step, and another unfinished step holds none of them back. With the step done, which
restore is the latest stays decided by `completed_at`. Queueing the restore job, follow-ups, retried attempts and
the go-live page still find the latest restore from the `restore.completed` audit rows. A busy rerun answers 409. The lease has no elapsed-time takeover and is released when the call finishes or its
process exits. Abandoned audit markers do not reserve a check.

Generation locks one household and its due memberships in each short transaction.
It commits invoice lines, numbering, date advances and audits together. Membership
lines store the full-period `billedUnitAmountCents` and named `billedDiscount`
before a final discount cycle is consumed, including first-period and upgrade
invoices. These immutable terms supply later upgrade credits. Cycle generation
passes its existing pricing snapshot to invoice issuance,
preserving those terms without rereading memberships or live applications. Independent
due dates get separate invoices; the cycle uniqueness constraint backs up the lock.
The calculator receives `annualAnchorOn` only for non-null persisted anniversaries;
legacy rows retain the calculator's fallback. Frozen periods advance without charges;
a due scheduled resume waits for the membership lifecycle job. A membership assigned
onto an already-issued period gets a separate one-off for that period with
`needsReview`; its due date advances and later household cycles continue. The
existing cycle, including paid and void invoices, stays unchanged. An audit links
the held invoice to the conflicting cycle and records the period.

The lines the runner writes itself (the family discount, a sign-up fee, and through
`pricing` a plan switch's upgrade credit) are stored in the gym's language when the
invoice is created (`invoiceText`), whether a job or a staff request creates it; an
issued invoice keeps its lines when the gym's language changes.

Before pricing each membership due in a cycle, generation passes the locked row
to `applyScheduledSwitch` (`../memberships.plan-change.ts`) and prices the row it
returns. An active membership whose scheduled switch is dated on or before its due
date takes the switch's plan, quoted price and interval in the same transaction,
so the cycle bills the new plan's price and taxes and its line records the new
plan. A frozen membership's skipped cycles leave the switch in place; the first
cycle billed after the resume applies it. Missed days catch up cycle by cycle, so
a cycle before the switch date still bills the old plan. The household lock makes
a second or concurrent run that day find the cycle already built, so a switch
applies once.

Cycle and assignment invoices over seven days overdue are held with `needsReview`
on the next daily run, including first-period proration and sign-up fees. Staff
confirmation uses the staff invoice `release-hold` action (owners/admins). The
release audit is the confirmation: released invoices are never held again, and
the next daily run collects them unless staff charge or record a payment first.
The overdue query selects only cycle and assignment invoices and excludes released
invoices using the gym/action/target audit index. Recording cash/check also
confirms a held invoice and audits the payment that cleared it. Merely rerunning
the daily catch-up sweep does not confirm it. The daily run's hold leaves out an
assignment invoice created in the last 15 minutes, and so does its due query when
that invoice is over seven days overdue: the assignment's own collection, which
runs right after its commit, charges it or skips it (for a household that pays at
the gym or has no saved card), and a later daily run holds it if it is still open.
One created in the last 15 minutes and due within the last seven days stays in the
daily due query, which charges it at most once.
The daily due query filters cycle and assignment invoices in SQL with the same
assignment predicate as the overdue query.

A household whose `collection` is `manual` (**Pays at the gym** in its billing
settings) owes its invoices in person, so none of its invoices is held: neither
by the overdue query nor as a cycle issued more than seven days late. The daily
due query leaves out its invoices but $0 ones (which settle without a charge), so
the run spends no charge on them; `eligibility` still answers `manual_collection`
for a household switched mid-run. Switched back to `automatic`, its overdue
invoices are held before anything charges them: on the next daily run, or on a
later one for an assignment invoice created in the last 15 minutes. Assignment collection
(`collectAssigned`) first holds every invoice of the household the overdue query
matches that the assignment didn't issue, in the same way and with the same
audit, so a membership assigned before that run charges only its own new
invoices, never an earlier one staff haven't released. The assign route names
the new membership (its invoices are those with a line for it) and the plan
switch route its invoice. What the assignment issued is never held, so a
membership whose start date is in the past is still charged when it is assigned,
though its invoices fall due on that date. A call that names neither holds only
invoices issued over seven days earlier. A named call also leaves alone every
invoice it didn't issue that was created in the last 15 minutes, such as another
assignment's, holding and charging neither: that assignment's own collection
charges them, and the daily run holds
one it leaves open and overdue, so two assignments at once each charge their own
invoices in either order. While the optional `paymentsConfigured(gymId)` answers
false (the gym has no Stripe key), every household pays at the gym: the run holds
no invoice of any household, and its due query and an assignment's collection
read only $0 invoices, which they settle. A resolver that throws, or none
passed, counts as a key saved, and the run holds and collects invoices as before.
The runtime passes the payments resolver's answer, as for go-live.
Zero-value invoices settle through `InvoiceTransitions.settleZero`. They require
no saved card, attempt, provider resolution, customer adoption or Checkout calls.
Billing enablement and review holds still apply. Settlement records no payment
and sends no receipt, but queues normal membership activation.

Cycle pricing reads live discount snapshots in one batch for the household's due memberships.
The engine's due-date `prorated` flag determines whether to consume an allowance. A billed full
cycle consumes one `once` or `cycles` allowance in the same transaction as its
invoice and due-date advance; the last marks the snapshot `completed`. An
off-day monthly stub gets its prorated discount without using a cycle. Frozen
skips and trials consume none. First-period assignment invoices also receive
the snapshot's discount; a prorated one consumes no cycle, while one that bills
a whole period consumes one in the assignment transaction. A signup fee waiver
suppresses the fee invoice. Catalog edits do not alter locked-in terms.

Automatic collection includes cycles and one-offs with at least one line whose
lines are all membership, sign-up fee, discount or tax. Staff one-offs with a
`charge` line, including mixed invoices, never auto-charge, and neither does one
that collects a reversed payment again (`collects_invoice_id`,
`../payments.README.md`): only a staff charge takes it. The assignment route
must call `collectAssigned` after commit to collect proration and fees immediately;
the daily sweep recovers uncollected assignment invoices after downtime.

`charge(..., { mode: 'staff', context })` is the authorized staff caller's
**Charge saved payment method** path. The context must contain this gym and a user actor;
the route still owns permission enforcement. It allows another attempt after a
decline, and an explicit charge before the due date, while retaining billing,
review, unpaid-state and pending-attempt guards. Reservation, intent and result
audits use that user. One-off failures remain open and are never retried; a
declined or action-needed staff charge, or automatic charge of an assignment
invoice, sends the payer the failed-payment notice (`transitions/README.md`).
The default mode is automatic; the retry callback selects `{ mode: 'retry' }`.

Skip reasons include `billing_disabled`, `not_payable`, `needs_review`,
`pending_attempt`, `no_saved_card`, `already_attempted`, `outside_retry_window`,
`not_auto_collectable`, `not_due`, `checkout_changed`, `reservation_lost`,
`action_required`, `collection_changed`, `below_minimum`, `off_step`, `manual_collection` and `checkout_review`.
`checkout_review` skips, in every mode, an invoice whose completed Checkout waits for staff
(`transitions/README.md`), since Stripe may already hold its money. A retry skipped for it has used up its day: the
next one, or a staff charge, collects once staff let go of the payment.
`manual_collection` skips a nonzero invoice of a household that pays at the gym in
automatic and retry mode, and so in `collectAssigned`, before the amount and
saved-card checks: no attempt is reserved, and staff record its payment. A staff
charge (`mode: 'staff'`) still charges its saved method, and a $0 invoice still
settles, since neither is automatic collection. A card charge Stripe would
refuse reserves no attempt and reaches no provider: `below_minimum` when the total is under
Stripe's minimum charge for its currency (`minimumChargeAmount` from `@plaingym/shared/money`:
$0.50, ¥50, ...; currencies without a fixed minimum are left to Stripe), and `off_step` when
the total is finer than the currency's charge step (an amount stored before prices were
checked). Either invoice stays open for a cash or check payment. A default the gym's
currency can't charge (a bank account of the other currency's kind, or a Canadian PAD
without a mandate: the rule behind the staff list's `canBeDefault`, `defaultRefusal` in
`payments.mutations.ts`) is skipped as `no_saved_card` the same way, in every mode, before
any attempt is reserved. A read-only eligibility check runs before resolving the
provider or touching Checkout; reservation repeats the same checks under the
invoice lock. A skip is observable and is not a collection error.

`cardChargeIssue` in `@plaingym/shared/money` centralizes these two amount checks
for the runner, Checkout and payment emails. Zero invoices still settle locally.
The dashboard's `billing.skipped-collections` provider lists due cycle and
assignment invoices needing manual payment; this does not create a staff email.

A switch from Stripe test mode to live (Settings → Payments) holds the gym row for
its whole save. The reservation first takes `holdGymSettings` (before the invoice
lock, in the switch's order), so it waits for a switch in progress, and compares the
gym's switch snapshot with the one read before the provider was resolved. The
snapshot (`stripeSwitchSnapshot`) is the latest `integrations.stripe_test_cleared`
audit, the latest Payments save that changed the Stripe mode, or the latest setup
wizard Stripe step save that changed or removed a stored mode
(`setup.stripe_configured` with `before.mode` set), so a mode change with no test
data to clear counts too; a same-mode key rotation, a first save and a setup audit
without `before` don't. Cleared test data is still identified by the clear audit
alone. Both are kept in the gym's `gym_stripe_states` row as those audit rows' IDs
(`switch_snapshot_id`, `test_switch_id`), each written beside its audit under the gym
row lock the save holds, so job payloads and other rows that stored an ID still compare. If a switch committed in between, the provider may hold the
old test key: nothing is reserved, and the charge starts again once with the
provider resolved again (a second change skips with `collection_changed`). Before
releasing an invoice's Checkout session or action-needed PaymentIntent, the charge
reads the latest switch again once the provider is resolved: a switch that committed
since the invoice was read cleared those test objects, and the live key can't release
them, so the charge starts again the same way.

The shared `stripe-writes.ts` guard also checks each transaction that applies an
outcome from the resolved test provider, including releasing an action-needed
intent or Checkout before reservation. A switch committed during that work makes
the charge resolve its provider again. Pending and restore reconciliation carry
the same snapshot into their writes, and a switch seen during either stops its
Stripe reads at once: the restore report is the incomplete one in the mode it ran
with (a follow-up writes none and queues another), and the hourly run reports nothing that
hour. Whatever the key mode, both compare the snapshot under the gym row lock
(`assertStripeSnapshot`) after a read that ends with no guarded transaction (nothing
found, a provider error, an unknown outcome, a page of changes), before cancelling a
PaymentIntent and before the restore report, so a switch committed during a read
stops the run the same way. A live provider isn't wrapped in the guard, but still
stops at the first switch it sees. Every caller carries the snapshot through
`withProviderWrites`, for any provider that doesn't hold a live key (a test key,
or a provider with no mode); the inbox never guards a live-mode event. The
charge's own recheck and the reservation's comparison stay for a provider resolved
after a switch committed: it holds the live key, so it runs outside the guard.
Restore excludes test disputes with the same `testModeDispute` query as alerts:
the dispute's `invoice_dispute_records` row says whether a switch closed it and names
its payment, with the invoice-level fallback used only when no payment is recorded.

Each charge commits immutable amount, currency, customer and saved-method fields
before adopting the stored customer or creating an unconfirmed PaymentIntent. A
charge that tags an untagged customer audits `billing.customer.adopted` (`source:
charge`) once per household and customer in its own transaction retried once before
creating the PaymentIntent. Keys are `<invoiceId>:<attemptNumber>:create` and
`:confirm`. An exit before `createCharge`, including failed customer adoption, a
failed adoption audit, or billing being disabled, immediately marks the unstarted
attempt `failed` with `create_abandoned`.
Once create starts, an unknown result stays pending for reconciliation. The one
exception is `PaymentMethodUnusable`: the provider no longer has the saved method
for the customer, so no intent exists and none ever could. The runner passes it
straight to the transitions' `cardFailed` with outcome `method_unusable` and no
intent ID, which rechecks under its own locks (the gym row, the invoice, the
attempt, the household) that billing is on, the household's customer is the
attempt's, the saved method is still saved and, for an invoice that can still move,
it needs no review and has no open Checkout. The runner answers by its outcome:

* `abandoned`: something changed during the read. The attempt is marked `failed`
  with `create_abandoned` (with its audit), the method and the invoice stay as they
  are, and the runner answers the reason, `billing_disabled` (billing turned off
  wins) or `collection_changed`.
* `applied`: the attempt fails once with that code, the saved method is revoked,
  and the invoice moves as for a decline (a cycle invoice goes past due and into
  dunning; a staff-charged one-off stays open with one notice). The runner answers
  `failed`.
* `recorded`: the invoice was paid, voided or left processing (also through
  Checkout, whose session ID it keeps), or another attempt or intent took over,
  after the read. The attempt is still recorded `method_unusable` and the
  method revoked, but the invoice stays as it is. The runner answers `failed`.
* `ignored`: a reconciler had already abandoned the attempt, which keeps its code
  and revokes nothing. The runner answers `reservation_lost`.

A failed attempt counts as attempted, so the next daily run answers
`already_attempted`, and a retry finds the household's next active card or answers
`no_saved_card`. Every
other create or confirm error is still abandoned by reconciliation and tried again.
The intent ID is saved
only if the attempt is still pending, unresolved and has no ID. A worker losing
that compare-and-set never confirms it, and cancels only when the attempt does
not already hold the same intent ID. Before confirming a saved ID, the runner
rechecks invoice state, Checkout, review hold, the household customer, saved-card
ownership/revocation and billing enablement. A changed collection (or billing
paused mid-charge) is cancelled and its result reconciled.

Cancelling an intent that was never confirmed (the attempt is still `pending`) is
not a decline: the member's card was never asked. The transitions close that
attempt `failed` with `confirm_abandoned` and leave the invoice status, dunning
and retries untouched. This covers the runner's `collection_changed` and
`billing_disabled` cancels and the hourly reconciliation cancelling a stale
unconfirmed intent (a confirm that never reached Stripe). Like `create_abandoned`,
these attempts never block the daily run (`already_attempted`) or consume a retry
window, so the next daily run, or the next retry day if one remains, collects the invoice.
A past-due invoice is collected only by its retries, so when a retry on the last retry
day gives up on the attempt it reserved (`collection_changed` or `billing_disabled`:
the card was removed or billing paused mid-charge, before or after the intent was
created), the runner queues one more `billing.runner.retry` at 09:00 the next local
day. It doesn't for an invoice that was paid, held for review or given a pay link
meanwhile, nor for a retry that skipped before reserving anything. Each attempt is
inserted with the mode that reserved it (`reserved_mode`: `automatic`, `retry` or
`staff`), and a retry's attempt also names its callback's job (`reserved_job_id`); the
`billing.runner.reserved` audit beside it is history. So only an attempt that job
reserved counts, never a concurrent staff charge's; a replay of a callback that failed
after abandoning its charge (a settings read or lock error) skips before reserving and
still finds it. The `billing.runner.retry_extended` audit allows one per invoice and
stores the run time: a replay whose enqueue failed after the audit committed queues
the job again with it, and the key (`extend:<invoiceId>:<window>`) keeps a replayed
callback from queueing a second job.
That retry still falls in the unconsumed last window and goes through the normal
eligibility checks, so a paused gym or a still-removed card stops it, and a decline
sends that window's dunning email as usual; the runner sends no dunning for the
abandoned charge. A retry the hourly reconciliation abandons needs nothing extra: its
continuation (below) retries it.
Cancelling an action-needed attempt stays a decline (`intent_canceled`), so an
assignment invoice awaiting authentication isn't charged again every day.

`releaseActionNeeded` and `releaseCheckout` are shared with staff cash/check
collection. Provider calls run outside transactions and all results use
reconciliation and the transitions. Expired Checkout references are cleared under
the invoice lock with an audit, without waiting for a webhook. `releaseCheckout`
answers `review` when the session's payment waits for staff, also when its own read
of Stripe is what found that, so callers don't report a Stripe outage for it. All terminal
provider results use `applyChargeOutcome` with the provider's `latestChargeId`.
The runner does not set invoice processing, paid or failed states itself.

A saved bank account enters `processing` on confirmation. The runner ends the job
and skips further collection while the debit settles. A Canadian PAD confirm uses
the saved mandate. Webhooks apply settlement and the hourly job retrieves the intent
by ID after more than ten days in processing. For a processing invoice without an
in-flight runner attempt, the hourly job uses the intent ID and time of the invoice's
last `processing` row in `invoice_payment_intents`, by `sequence`. It records a payment
when Stripe reports success and
applies the processing-failure transition when Stripe reports a failure or
cancellation. The invoice failure audit carries the normalized failure code.
For `customer_mismatch`, `pending` or `attempt_resolved`, the sweep leaves the
invoice unchanged, reports the intent as `checkout_debit` and records one `review` row
per invoice, reason and intent, with a
`billing.runner.checkout_debit_unresolved` audit beside it. The
hourly job completes for these findings and can check the intent again on its
next run. An intent Stripe still reports as `processing` continues settling.
Staff with billing access see the affected invoices in the dashboard's bank
payment count. A restore still counts an unsettled invoice as unresolved.
Owners and admins can stop waiting for a flagged debit (`release-processing`,
`payments.README.md`) once Stripe reports it failed or cancelled; the invoice is then
no longer processing, so the sweep and the count skip it. A `customer_mismatch` debit
that settled stays unrecorded by the sweep; when it has no charge-runner attempt, or
one that ended as failed or canceled, the owner can record it after checking it
(`record-flagged-debit`, `payments.README.md`), which pays the invoice.

When a Checkout debit starts processing on an already closed invoice, the
transition records the intent as a `late` row in `invoice_payment_intents`, once per
invoice, intent and latest switch from Stripe test mode to live, with a
`billing.invoice.late_processing` audit beside it. After ten
days the hourly job reads it by ID. If it settled, the invoice retains its
state and the transition records the duplicate payment and reserves its refund. One
the payer started before staff recorded the invoice as paid by hand is left to staff
instead (`../transitions/README.md`, Payment transitions).
If Stripe reports a failure, the sweep resolves the intent's `late` rows and records one
`billing.invoice.late_processing_resolved` audit per invoice and intent under
the invoice lock. Future sweeps skip that intent. The sweep also skips recorded
payments and late rows from cleared Stripe test mode. It continues
reading processing intents and settled intents with a customer mismatch.

An earlier release writes only the audits. The audit catch-up
(`areas/health/README.md`) runs before the hourly job when its last run is over 20
minutes old, and its `payment_intents` step (`transitions/intents.catchup.ts`) adds the
missing `processing`, `late` and `review` rows and fills in a `late` row's missing
resolution, under the invoice lock. When it added a `processing` row to an invoice, or
the invoice's numbers don't run from 1 without a gap or repeat, it then numbers that
invoice's `processing` rows from 1 by `recorded_at` (rows recorded at the same instant
keep the order of their numbers), since the two releases can give two debits the same
`sequence`. The invoice itself doesn't change. The previous release orders an invoice's
debits by the numbers in their `billing.invoice.processing` audits, so a new audit's
`sequence` is above every one the invoice's audits carry (`nextProcessingAudit`), also
while the table lacks some of them.

A late debit recorded before the catch-up has seen an earlier release's switch to live
is stored under the previous switch. When the `stripe_state` step
(`areas/settings/stripe-state.catchup.ts`) moves the switch, it gives the unresolved
`late` rows recorded since then the new one, unless the debit already has a row with it,
so the sweep reads them. Their audits keep the old switch, and the `payment_intents` step
adds no row for an audit whose debit was moved this way.

Insufficient funds permits up to three failed bank attempts on the invoice;
an abandoned attempt, or one cancelled before it was confirmed, doesn't count. An
unusable account stops automatic retries and another active method can become default.

The default stale threshold is fifteen minutes, above the adapter's 20-second
request timeout. No-ID attempts are invalidated with a compare-and-set and an
audit; no charge could have been confirmed without saving the ID first. These
abandoned creates may be reserved again by the daily runner or within the same retry
window; they do not count as a collected retry. An empty sweep never
resolves the payments provider, so gyms without Stripe can run the hourly job.
No-ID reservations can also be abandoned without a provider; stored intent IDs
still require one, and resolution failures make the job fail loudly. With a saved ID,
reconciliation reads the provider and cancels stale pending work; Stripe's
cancel/confirm serialization decides the outcome. Unknown results remain pending
and block new attempts, including after the provider's idempotency window expires.
A stale intent the sweep cancels unconfirmed is closed as `confirm_abandoned` (above).

Retries read the anchor and saved days from the invoice's `dunning_started_at` and
`dunning_retry_days`; once `retries_stopped_at` is set the invoice has no retry windows.
The gym chooses 0 to 4 increasing days from 1 to 28, defaulting to `[3, 7]`.
Only legacy invoices without saved days (null) fall back to `[3, 7]`; an empty schedule
never permits an automatic retry. Later settings edits do not change an invoice's windows.
A start and a stop that an older release recorded only as audit rows (after a rollback and a second upgrade, or
while its processes shared the database) are filled in by the audit catch-up (`dunning.catchup.ts`, every 15
minutes, and before the retry job when `ensureCaughtUp` finds it due): each field from the first such audit row, and only while it is still empty, so a schedule the running
release started keeps its start and days. Attempt reservations are not caught up, since the app role can't update them.
The invoice lock and the creation times of attempts that weren't abandoned (`create_abandoned`,
`confirm_abandoned` or `test_cleared`) consume each retry window once. If
several retry jobs arrive late, only the latest due window is charged.
Failure never resets the anchor. Other Checkout
creators must honor pending attempts under the same invoice lock. A changed
Checkout ID fails the reservation check. Completed or uncertain expiry forces
reconciliation; if it reveals a paid invoice, the caller gets a `not_payable`
skip, and if a bank debit left the invoice processing, a `pending_attempt` skip
(staff void and cash refuse the same way). A still-unresolved session throws. Before a retry or explicit staff attempt
replaces an action-needed PaymentIntent, the runner cancels the old intent and
applies its result. If confirmation already won, that success settles the invoice
and no new intent is created. Unknown cancellation outcomes block the new attempt.

A retry with a pending attempt commits a `billing.runner.retry` continuation before
returning, using the injected shared job queue. Provider errors also queue this
continuation when they leave a pending reservation, or one that reconciliation has
meanwhile abandoned, then propagate. So does a retry whose reservation reconciliation
abandoned before its intent ID was saved (`reservation_lost`), and a retry that gave
up on its charge (`collection_changed` or `billing_disabled`) when the cancel answered
`unknown`, leaving the attempt pending. That continuation carries the retry's job ID
(`{ invoiceId, owner }`) and acts for it, so once reconciliation settles the attempt as
`confirm_abandoned`, a continuation that finds billing still paused or the card still
removed can queue the extra retry day. A skip beside someone else's pending attempt
queues nothing. Default queue
retries (three attempts), and the transition effect's twelve attempts with one-second
exponential backoff, can finish before the stale threshold plus the hourly sweep.
The continuation runs after the stale threshold plus 61 minutes (76 minutes by
default), leaving time for the hourly reconciliation. Its key includes the invoice
and source job ID, so replaying that source job cannot duplicate the continuation.
If reconciliation is delayed, the continuation can defer again. Eligibility is
checked afresh each time; pending or unknown outcomes never permit a new charge,
and completed retry windows never charge again. A queue failure propagates instead
of acknowledging the callback without its continuation.

Restore refreshes stored unresolved intents, payment Checkout sessions on open or
past-due invoices, pending refunds, and open disputes on any invoice by ID, except
a dispute in Stripe's test mode, which the live key can't read: one whose own payment
is marked `Stripe test mode` (the dispute writer records the disputed payment in the
dispute's `invoice_dispute_records` row), or, for one recorded without
it, one on an invoice paid only by marked payments. It reads
only reference columns and does not sweep historical paid-invoice Checkouts.
`Payments.listChangesSince` still discovers sessions changed since the snapshot,
including sessions on paid invoices. It supplies all pages of events and
creation-time intent/refund/dispute lists, including beyond event retention; its
adapter re-fetches objects at the pinned API version. The runner re-reads listed
references before applying them. Refunds and disputes match through PaymentIntent
or Charge identity, so dashboard objects need no invoice metadata. A snapshot
taken before an intent-ID commit can recover that ID on an unresolved reservation
before applying its success. Stored intent IDs also match when optional invoice
metadata is missing; conflicting metadata is rejected. Missing reservations, unmatched objects, unknown
results and pending refunds stay in the review report. A stored refund Stripe
reported missing during a check no longer needs action once the same pass records
its release as missing (the row `failed` with its `refund_missing` staff notice,
when an external refund needs its room); one still pending, read uncertainly, or
failed any other way stays in the report. The check reads the release from the
refund's `released_missing` field. For an older failure where it is still null, it first
searches the gym's effects for its `refund_missing` notice once and records the answer in
the field, beside a `billing.refund.provenance` audit with the system actor, in a short transaction of its own under the invoice lock
(`recordMissingRefundProvenance`), so later passes read it. Enumeration errors fail
the pass. There is no search-based outcome inference or automatic billing resume.
Refunds and disputes are recorded by the writer shared with webhook processing
(`../disputes-refunds.ts`): each dispute of an invoice has its own record, so the open ones
the invoice doesn't name are read too, won/lost/closed states are terminal, each change records
`billing.invoice.disputed` with before and after values, a dispute new to its invoice publishes the owner's
alert, a lost one is reversed (`../transitions/README.md`, Disputes), and refunds get the same local IDs as from webhooks. A refund or dispute
whose payment is already recorded costs no processor read. The optional
`disputeAlerts` option (the billing alerts service) receives those alerts; without it,
the hourly dispute scan still finds them.

A successful confirmation carries the processor's `succeededAt` (the adapter
expands the latest Charge), so recording it reads nothing more: a saved-card
charge makes five provider requests (customer adoption, the payment-method read
that also checks the payer, create, and the confirmation's read and request), and
seven when adoption first tags an untagged customer (adding the tag write and its
recheck read).
Any other success, including after restore or a cancel/confirm race, calls
`findCharge(reference, { includeSuccessTime: true })` and records its
`succeededAt`. Missing or invalid success times remain retryable; the clock never
supplies a replacement payment date.

The daily collection stops after three consecutive provider outage errors
(`isProviderOutage`: unreachable or timed out, rate limited, a server error, or a
rejected key; not a permission the key lacks, which fails only some charges).
Without the stop, each remaining charge would wait out the adapter's
20-second timeout and fail the same way, and the failed job would then rerun the
whole collection after one and two seconds. A charge outcome resets the count, a
skip or a $0 settlement (which never reaches the provider) leaves it as it is, and
any other error resets it, so a few households whose charges fail on their own
never stop the run. A stopped run enqueues one continuation,
`billing.runner.daily` an hour later with the payload
`{ continues: <gym-local date> }` and that date in its key (`continue:<date>`), so a
replayed run reuses it, and returns `stopped` instead of failing its job. The
continuation runs the daily pass again and collects what is left, including the
stopped run's `create_abandoned` attempts; an attempt whose create had started
stays pending until the hourly reconciliation resolves it. A continuation that
stops again queues nothing (its log says `continuesAt: null`), so each daily run
gets at most one; the next daily run collects the rest. A continuation delayed
past local midnight collects only its own day, as that day's run would have, and
leaves the next day to its own 09:00 run. The charge-run health tile records a
stopped run as failed until a run completes.

A stopped run's job succeeds, so no job retry reruns the collection into the outage,
and its failures the outage didn't cause (a refused customer, a charge outcome that needs
reconciliation) go in the run's failure report (`failures.ts`): one
`billing.runner.charge_failures.reported` audit per run, targeting the run's job ID,
with `{ day, failures: [{ invoiceId, number, cause }] }`. A replayed run keeps its
first report, and a second stopped run on the same day (a rerun) has its own. An
invoice leaves its report once it is no longer open or past due, or once a later
charge of it gets the provider's answer (paid, declined or awaiting authentication).
Abandoned attempts, including `test_cleared` from switching Stripe to live, do not
count as an answer and cannot clear a report;
`dismissChargeFailures` dismisses what is left (`billing.runner.charge_failures.dismissed`), and a report
older than 90 days drops off, as the failed jobs that listed these before did. While a
report lists an invoice, the charge-run health tile is an error naming the invoices
(`areas/health/charge-run.README.md`). Nothing fails on purpose, so the gym's
`failed_jobs` check stays clear; the continuation still collects what is left.
Dismiss all refreshes the list before each confirmation or retry and only sends
captured runs that are still listed, so a report aging out cannot block the rest.
The POST also skips runs that age out between that refresh and the dismissal.

The daily run is a batch job: its registration in `runner.jobs.ts` names the batch
lane (`infra/jobs/README.md`), so the run holds only that lane: webhook dispatch
(join completion included), transition effects and notices run while it collects; a
queue that registers it without the lane makes them wait for the run.

`core/runtime.ts` composes billing before starting the job worker:

1. It keeps the result of `composeBillingWebhooks` and shares its transition
   service and effect worker. It builds the runner from `billing.transitions`, then calls
   `billing.attachRetry(runner.retry)`; the composition has no `retry` option.
2. The runner receives that service, `jobs: queue`, and gym-scoped payments/settings
   resolvers; the payments resolver throws when Stripe is not configured.
   The membership service calls `runner.onAssigned` inside assignment, and the assign
   route calls `runner.collectAssigned(gymId, householdId, { membershipId })` after commit. Collection
   errors are logged; assignment still succeeds and the daily sweep recovers collection.
3. It calls `configureChargeRunner(runner)` before starting workers; the webhook
   composition already configures transition effects. The billing barrel includes:
   `billing.runner.daily` (09:00 local, and a stopped collection's continuation), `billing.runner.reconcile` (hourly at :17),
   `billing.runner.retry` (`{ invoiceId }`), `billing.runner.charge_failures` (a stopped
   run's other failures, queued by the previous release; it records them as that run's report), and `billing.runner.restore`
   (`{ snapshotAt, restoreId }`). A follow-up also carries the busy job's ID in
   `after`. Legacy jobs may omit `restoreId`. Restore queues
   one durable job per gym/restore before completing its journal. The normal retry path is the transition effect job callback;
   do not independently schedule another set of retries.
   The daily and reconciliation jobs throw `Charge runner is not configured`
   for an enabled gym if composition was omitted; disabled gyms may remain inert.
4. Staff release overdue holds on the invoice page, confirming collection on the
   next daily run unless they charge or record a payment first. Released invoices
   are never held again. Restore reconciliation returns an operations report;
   owner confirmation to resume billing is a separate operation. Each started
   restore check targets its restore audit; its result targets that check's audit.
   Only the newest check for the newest restore can clear the go-live gate.
   A provider failure during a started check persists an unresolved report and
   fails the job. A follow-up that fails to read its credentials retries before
   recording a start or report. A gym with no
   payments provider (the resolver throws `AppError` `unavailable`, which the
   runtime's resolver does only when no Stripe settings are stored; any other
   resolver error is a provider failure) reads only the database: with no stored
   Stripe references the report is clear (`inspected: 0, unresolved: 0`); each
   stored reference is an issue with reason `stripe_not_configured`, resolved by
   connecting Stripe and checking again. Such a report never fails the
   `billing.runner.restore` job, since a retry would find the same references, and
   records `stripeConfigured: false`, which go-live stops counting once Stripe is
   connected. Saving Stripe after such a check pauses billing with an audit in
   the same transaction. The hourly reconcile also lists unread stored intents
   as `stripe_not_configured` and completes the job. A provider error or other
   unresolved issue fails the hourly job with the affected sources named as
   `payment_attempts`, Checkout bank debits, or both. The public `reconcile(gymId)` method
   always resolves the gym's provider itself. Managers can rerun via go-live
   while billing is paused, using `rerunRestoreReconciliation`, which resolves the
   same configured runner as the worker. Rerunning never enables billing.

The PostgreSQL suite is split by concern over `runner.fixture.test-helper.ts`:
`runner.collection.test.ts` (reservation visibility, replay, concurrent runs,
recorded synthetic Stripe adapter fixtures, customer adoption, catch-up, local
dates, leap-day anniversaries, cross-gym isolation), `runner.assignment.test.ts`
(assignment invoices and review holds), `runner.review.test.ts` (eligibility
changes mid-charge, Checkout identity, staff charges, job configuration),
`runner.reconciliation.test.ts` (lost responses, both cancel/confirm race winners,
delayed creation, restore refunds/disputes, a restore check without Stripe), `runner.retry.test.ts` (retry windows,
Checkout exclusion and transition job composition) and `runner.breaker.test.ts` (the
outage stop and its continuation, a stopped run's failure reports, and a webhook dispatch
running while the daily run holds the batch lane). `concurrency.test.ts` holds the daily
run inside a confirm on the worker's batch lane and meanwhile runs reconcile (before and
after Stripe charged the card), retries of the held invoice and of another of the
household's invoices, and a success webhook with the effects it queues; each asserts the
run's lease is still live, one payment per invoice and no second charge.
`last-retry.test.ts` covers a retry that gives up on its own charge on the last retry day
(card removed, billing paused before or after create), an invoice given a pay link or
review hold meanwhile, a retry that skips before reserving, and an earlier retry day.
The service composition test uses `composeBillingWebhooks` and `attachRetry` with
the real membership, transition, and runner services. `core/runtime.test.ts` covers
assignment through the API and the configured retry callback. To re-record the local synthetic adapter
tapes, set `RECORD_RUNNER_FIXTURES=1` when running `runner.collection.test.ts`. Ordinary runs
strictly replay the tapes with no network fallback.
