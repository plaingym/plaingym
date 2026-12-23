<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Stripe webhook inbox

`createWebhookInbox` takes the `Payments` resolver, job queue, gym settings accessor,
clock, and scoped database helpers. A resolver returning `null` produces a 503 with
"Payments are not set up for this gym". Configure the routes and dispatcher with
`configureWebhookInboxRoutes` and `configureWebhookInboxJobs` before mounting the
area registries. The `createWebhookInboxRoutes` / `createWebhookInboxJobs` factories
are available for isolated composition.

The runtime (`core/runtime.ts`) builds one inbox from `createPaymentsResolver`, the
Postgres queue and the gym settings accessor, configures the route and dispatcher
job, and configures replay for the command line. The route is served on each gym's
own host, after tenant resolution. Before the worker starts,
`composeBillingWebhooks` registers the [billing handlers](handlers/README.md).
Stored events with unregistered types are marked processed without side effects.
Demo installs with shared Stripe test credentials use the install-level route
described below.

The public POST `/webhooks/stripe` reads the body once as bytes and delegates all
signature and ownership verification to `payments.parseWebhook`. Only
`PaymentWebhookError('webhook_invalid')` becomes 400. An event not belonging to the
gym is acknowledged with 200 and dropped. Every other error fails the request,
including provider lookups, database writes, and queue insertion, so Stripe retries.

The inbox stores the normalized verified `PaymentEvent` (event ID, type, gym ID,
object kind and object ID), never a customer snapshot or signature, with `livemode`:
the mode of the key that verified it (`Payments.keyMode`; the Stripe adapter refuses
an event whose own mode differs), absent where the provider doesn't know its mode
and on events stored before it was recorded. Its event ID is
globally unique. Receipt commits before enqueue; 200 follows durable enqueue. A
redelivery repairs an interrupted enqueue with the same persistent job key, without
replacing the saved event or re-running a completed one.
The runtime passes the queue's recovery capability as `recovery` to
`createWebhookInbox` as well as `jobs`. A redelivery that finds the original dispatch
job failed first runs the audit catch-up, at the process's first call for the gym or if
it hasn't run for 20 minutes (and goes on if a step fails or is still running after 5
seconds), so resets an earlier release only audited count. So does one that finds no
dispatch job at all for an event with an error marker (the job was deleted): it runs the
catch-up before it queues the job anew, since a release that was rolled back may have
audited that event's exhaustion. It then locks the
stored event's row and, while it is still unprocessed, resets an exhausted original dispatch job with `retryFailed`, and audits
`billing.webhook.dispatch_retried` in the same transaction, keeping its ID, payload and key.
Concurrent redeliveries reset it only once; pending and running jobs are unchanged.
Queue or recovery errors fail the request so the provider retries.

The hourly `billing.webhooks.recover` job (minute 17) also resets failed original
dispatch jobs without another delivery. It pages the gym's unprocessed events in
groups of 100 using partial indexes for rows with and without an error marker.
The queue looks up failed original jobs by the stored event row ID. If a failed
dispatch left no marker, the sweep records `dispatch_failed`, with the failed
job's time as `failed_at`, so Health counts it as failed even during the cooldown.
When a reset dispatch fails again, the next sweep moves `failed_at` to the
job's latest failure on `dispatch_failed` rows. On `handler_failed` rows it
moves it only when `failed_at` is missing, or older than both the job's failure
and the latest reset's time since the last exhaustion (the reset dispatch
failed before its handler recorded a time); either way the marker stays.
Before any of that, it puts back an event whose own requeue job used its attempts
without doing so (below).

Each event's recovery state is a `stripe_event_recovery` row (gym-scoped, keyed by
the stored event's row ID), written under the event's row lock in the same
transaction as each reset or exhaustion audit; the audits stay as history and
the sweep and redeliveries never read them. The row holds the resets since the latest exhaustion
(all of them before the first one), the latest of those resets' own time and its
stamp, the exhaustion's stamp (`exhausted_at`) until a reset reopens the event, and the
latest dispatch audit's stamp. An open row can still hold an exhaustion that an earlier release
or the catch-up below left there; nothing reads it. A saved key's fresh start sets `restarted_at`
(below), which an exhaustion, and a reset that reopens one, clear. The
latest reset is the last one written, since every writer holds the row lock. A
reset's time is the resetting process's own clock read, the run time it set, which
its audit also records as `after.at`. A reset's `occurred_at` can be raised past
that clock to follow an earlier dispatch audit, so comparing against it could move
a later failure's time, and an earlier reset from a clock ahead doesn't count
against a later one. The upgrade that added the row copied it from each stored
event's audits: resets at or after the latest exhaustion audit, the latest of them
by `occurred_at` and then audit ID (its `after.at`, else its `occurred_at`), and the
latest stamp. An earlier release that runs after that upgrade writes only the
audits, so the audit catch-up (`recovery.catchup.ts`; `areas/health/README.md`,
Audit catch-up) rebuilds the row by the same rule, under the event's row lock,
when a dispatch audit is stamped after the row's latest stamp. A fresh handler
failure keeps the time
`dispatch` wrote. When the latest reset came from a process whose clock lags
the one that recorded the handler failure, its time can predate that failure,
so a reset dispatch that then fails before its handler leaves the older
`failed_at` in place.
It waits 15 minutes after an exhausted batch, then 30, 60, 120 and 240 minutes
after subsequent batches. The recovery row counts resets across restarts,
including those triggered by redelivery. The next terminal failure after five
resets records one `billing.webhook.dispatch_recovery_exhausted` audit and marks
the row exhausted with its count back at zero. Later sweeps exclude the
event before the queue lookup until a redelivery resets it (below), and it remains visible in Health for staff replay or redelivery. The sweep decides the cooldown from an unlocked read
and takes the event's row lock only when it may reset, mark or exhaust it; under that lock
(shared with redeliveries) it rechecks everything and commits each reset or exhaustion with its audit. It safely logs a failed pre-check
read and continues with the next page, and logs a per-event error
and continues with the page. Each sweep still reads every unprocessed event of the
gym once, including exhausted events and events whose dispatch job is gone: failed
dispatches are rare, and staff replay or a redelivery still recovers them.
The sweep uses the inbox supplied by `configureWebhookInboxJobs`.

A redelivery after exhaustion reopens automatic recovery. The sweep counts
only resets since the latest exhaustion, and the redelivery's own reset is the
first of them, so the sweep resets the event up to four more times,
after 30, 60, 120 and 240 minutes, before the next terminal failure records a new
exhaustion audit. When the exhausted event's dispatch job was already deleted, the
redelivery queues a new one, which counts as that first reset and is audited the same
way. Every dispatch audit (a reset from a redelivery or the sweep, or
an exhaustion) is written under the event's `stripe_events` row lock and stamped
strictly after the event's latest dispatch audit (by its own clock, or at least 1 ms
after that audit), so their timestamp order is the order they committed even when
app processes' clocks disagree. Stripe's automatic redelivery covers failures
reported by the endpoint in a non-2xx response.

`inbox.register(type, handler)` registers one handler per event type. The dispatcher
loads the saved event in the job's gym scope and passes the verified reference,
job context, and resolved `Payments` to the handler. Handlers must re-read current
objects through `readPaymentObject` and apply idempotent transitions: job delivery
is at least once, including a process dying after side effects but before recording
completion. No network I/O runs inside an inbox transaction. Unregistered types
are marked processed without side effects. Register the required billing handlers
before starting the worker.

A Stripe test-mode event dispatched once the gym's key is live (stored before a
switch from test to live, or while one was saving) is finished without its handler
or any Stripe call, since the live key can't read a test object: it is marked
processed with a `billing.webhook.test_event_skipped` audit (target: the stored
event). An event stored without `livemode` counts as test mode when it arrived
before the gym's latest `integrations.stripe_test_cleared` audit (`latestTestSwitch`, kept in the gym's
`gym_stripe_states` row).

Dispatch reads the switch snapshot (`stripeSwitchSnapshot`: the latest test-data
clear, the latest Payments change that changed the Stripe mode or disconnected Stripe,
or the latest setup Stripe step save that changed or removed a stored mode) before resolving
its provider. For a test provider, `stripe-writes.ts` carries that snapshot through
the handler's separate transactions. Each takes the gym settings lock before invoice
or household locks and checks the snapshot again. A switch committed meanwhile rolls back the stale transaction
and finishes the event with the same skipped-event audit. Live events keep their
normal write path.

Disconnecting Stripe is refused while an event is unprocessed and its automatic
retries haven't run out (`unfinishedStripeEvents` in `inbox-unfinished.ts`), unless a
saved key queued it again and it has failed since (below). The expiry
and cancellation events its own page closings cause don't count: the disconnect
records those outcomes itself and marks the events processed (`finishStripeEvents`).
One verified before the disconnect commits and stored just after it is finished by
dispatch without its handler while Stripe is disconnected; a page's expiry is audited
(`billing.webhook.expiry_finished`, with the session ID). Dispatch records the session of
every expiry event it finishes without its handler, a skipped test-mode one included, in
`expired_checkout_sessions`, and the disconnect those of the expiry events still
unprocessed (`unprocessedExpiredSessions`): the unpaid joins' cleanup reads them
(`public/pages/join.md`). Any other event stored then
fails as unavailable and is kept, so a reconnect can still process it. In a gym that
never saved a key, every event with a handler fails that way.

With a key Stripe refuses, or one that can't be read, an owner can confirm the disconnect
anyway: events not processed yet are kept for a reconnect to the same account, except
that dispatch finishes an expiry or cancellation event without its handler, as above.

Saving a Stripe key in Settings → Payments or the setup wizard queues `billing.webhooks.requeue` in the
save's own transaction when the gym has unprocessed events (`keySaved`). Their retries may have
run out while no key worked, whether Stripe was disconnected or only refused the key. The
job queues each unprocessed event of the key's mode again, as a redelivery does: a failed
dispatch is reset with fresh attempts and audited, and one no longer stored is queued
anew. A key for another account queues none. Usually the save has read, with the new
key, a Stripe object the app made or linked, which proves the account. A gym with only
imported customers and cards has none, and those may be another account's, so there the
job queues an event only if the key can read the event's own object. Until then the events
stay counted in Health. Under a live key the job also queues the leftover test events,
whatever the account: no live key can read them, and dispatch finishes them without
their handler, as above. An event the job can't queue is logged and gets a requeue job of
its own, so its retries don't queue the others again.

An event that had already failed may fail for another reason than the key, and would then
block a disconnect until its retries run out again. So the job gives each such event a
fresh start, also while its dispatch is still queued or running: its recovery row counts
from one reset again, with `restarted_at` set to that moment and no exhaustion audit. Once
the event fails after it, the event no longer blocks a disconnect, though its retries go on
and Health still counts it. An exhaustion closes the event and clears `restarted_at`, so after
a redelivery reopens it, it blocks again until it fails under a newly saved key. An attempt
that began before the fresh start may have used the old key, so its failure moves `restarted_at`
past itself and the event still blocks, unless it already counted as tried under the current
key. Dispatch tells by comparing `restarted_at` with the value it read before it resolved the
key, not by times, since processes' clocks can differ. The next save moves `restarted_at` in its
own transaction for the failed events an earlier save queued again, so they block until they
fail under the new key. `saved_restart_at` holds the start the latest save gave, set by that
transaction and by the save's requeue job. Such an attempt leaves it alone, and what clears
`restarted_at` clears it too. An event the job skips (another account's, a live event under a test
key, an object the key can't read, or every one when the gym has no key left by the time the
job runs) goes back to not blocking, with `restarted_at` set back to its failure time, once no
try of it waits or runs: the job reads this from the recovery row, so it holds also when two
saves came before their jobs ran. One whose dispatch job still waits or runs blocks until that
try fails. An event whose own requeue job fails its last attempt goes back the same way, wherever
that attempt failed, and the job still fails with that error. Where the job couldn't put it back
(its last lease ran out, or the put-back failed, which is logged), the sweep does at its next run,
before it resets any dispatch. The job's payload names the save's start the event counted from when
it was queued, and it puts the event back only while `saved_restart_at` still holds that: an event
a later save started again is left alone. Neither puts one back while another own job for it still
waits or runs, since that one hasn't tried yet; the last to fail does, or the sweep. An event
restarted before `saved_restart_at` was recorded has none, and `restarted_at` stands in for it, so
an earlier attempt's failure that moves it leaves that event alone. An own job's idempotency key
names the start its save gave, so a retry of the list's job queues no second one, and the sweep
finds the job by the event's `saved_restart_at`. It doesn't find one queued by a save that found
the recovery row locked, whose key names another start, until that job queues the event: the payload
carries its save's start too, which `saved_restart_at` then takes. Nor does it find an own job an earlier
release queued, which names no start, so its last attempt puts the event back whatever its start.
An event that first fails after the save blocks as any other does.

## Missed events

Stripe doesn't deliver what it sent while the gym's endpoint was off or deleted
(`infra/payments/README.md`, Webhook endpoint lifecycle), or while Stripe was disconnected. When the
startup check, a key saved in Settings → Payments or the setup wizard repairs such an endpoint, or one
of those saves connects a disconnected account again, one
`billing.webhooks.read_back` job (`inbox-missed.ts`) lists the account's events with
`listEventsSince`, newest first, and stores those of the registered types here, under the
IDs a webhook delivers them with. The unique event ID and the one dispatch job per event keep
each handled once, whether it comes by webhook, by the job or by both. The job reads each
event's object to tell whether it is this gym's, never the listed payload, and the handlers
read it again, so an old event applies the object's current state. The listing leaves out the
key's other mode. An event whose object the app can't read is logged
(`billing.webhook.missed_event_unreadable`) and passed over; an error from Stripe ends the
try.

One object that Stripe refuses for good would keep every older event from being read. So the job's
tenth and last attempt passes over an event whose object Stripe refuses by itself: it answers 400 or 403 for
that object, while the key can still list every kind of object a read touches. Each is logged and audited as
`billing.webhook.missed_event_refused`, with the event's ID, type and time, in the transaction that commits
its page, and Health names the dates for 30 days. An outage, a rate limit, a rejected key and a missing permission
are never taken for such a refusal, nor are several refused objects behind events of one kind on a page that shows none
of that kind: they fail the read as before, and nothing is passed over. The objects refused are counted, not the events:
one refused charge behind two refunds is one object, so both refunds are passed over.

A card or bank payment read back may already be in the books: staff may have seen it in Stripe and recorded its invoice as
paid by hand. Like any payment made before staff recorded its invoice, it isn't refunded as a duplicate; staff are told to
check it (`../transitions/README.md`, Payment transitions).

Likewise, a card or bank account saved for an event read back doesn't replace a default payment method chosen since
Stripe saved it (`handlers/README.md`).

An event the job stored has `readBack: true` in its payload. It says nothing about whether
webhooks arrive, so `createWebhookHealthQuery` leaves it out of the last received and
processed times that Health, Settings and the go-live check show, but counts it while it is pending or
failed. If Stripe delivers it after all, `receive` stores the delivered payload and time
instead, and it counts from then on.

What to read is kept as `missed` in the gym's encrypted Stripe settings
(`areas/setup/stripe-step.missed.ts`), beside the key that can read it. It is written before the
endpoint is repaired, so a repair cut short is read back from the next start or save. The read starts three
days and an hour before the last webhook arrived (Stripe gives up its retries of up to three days when it
finds the endpoint off) or, when that is later, before the repair whose read finished last, since that
read covered what came before it. It goes at most 30 days back, as long as Stripe keeps events; before any
event or finished read, the full 30 days. Each page of 50 commits its events, their
dispatch jobs and the place reached in one transaction, under the gym's row lock and only
while the settings still hold that read. So a restart goes on where it stopped, and a
disconnect, or a key for another account or mode, ends it with nothing more stored. A second
repair before the read finished replaces it with one that covers both gaps from the top.
The end is audited as `billing.webhook.missed_events_read` with the number stored.

A disconnect deletes those settings, so it keeps what a later read needs in its `stripe_disconnects` row: the key's
mode, when the last event arrived (or the last finished read's repair, when later), where the gap of an unfinished read
or the dates Health still names began, and the Stripe path of one of the gym's payments. If the settings can't be read, the mode is that of the last saved
key, and an unfinished gap they held is lost. When a key is saved for a gym without stored Stripe
settings, the check of the key asks for that payment of the latest disconnect. If the mode is the same and the key can
read it, the account is the one the gym left, and the save stores a read of everything since the last event or the
unfinished gap, as after a repair. Another account, the other mode, a gym with no payment or charge attempt at the disconnect, and
a disconnect by an earlier release start with nothing to read. While Stripe is down the save is
refused, as it is when the rest of the key check gets no answer. If Stripe refuses that one payment, the save goes on without a read
and logs `payments.disconnect_reference_unreadable`. While Stripe is disconnected, the gym takes in no events.

While Stripe is down or limits the rate, the job is deferred: it uses no attempt and tries again
after at most an hour, for as long as it takes. Any other error, a rejected key included, uses one of its ten attempts, and once
they run out the next start or key save queues the read again.
Health names the dates staff must check in Stripe: the whole gap once its read
is unfinished a day after the repair, and for 30 days the part of the gap that Stripe no
longer had at the repair or, for a read that waited, at its end. The app knows when the last event
arrived, not when the endpoint went off or whether Stripe sent anything on those dates, so
Health says that something may be missing.

## Events about payments a restore lost

A gym restored from a snapshot has no record of a payment made after it, so an event about that payment, its refund or
its dispute has nothing to apply to. The handlers finish such an event unread when all three hold:

* It was read back (Missed events, above). One a webhook delivers is news, such as a dispute with a deadline to answer: it
  fails and shows in Health.
* The database has neither the payment's invoice nor its attempt, by PaymentIntent or by the IDs in its metadata, nor a
  recorded payment.
* `gym_restores` has a restore that completed after the event and, when the payment took money, after it was made. A later
  event, such as a dispute opened weeks after the restore while the endpoint was off, is news too: it fails.

It is audited as `billing.webhook.restored_event_skipped` with the event's ID and type and the PaymentIntent, and
doesn't show as a failure. The check after a restore lists the payment itself
([restoring](../../../../../../docs/restoring.md)). Without a restore after both, an unknown invoice still fails
the event (`Webhook invoice is unresolved`), and an event about a payment the snapshot does have is applied as usual.

## Failures, demo installs and replay

A failed handler records only `handler_failed` and the failure time as
`failed_at`, preserves any existing `processed_at` (a failed replay cannot erase
a prior successful dispatch), and rethrows to the queue. When reading the stored
event throws, dispatch still logs the failure as `billing.webhooks.handler_failed`
(without `type`) and rethrows; a replay also records `handler_failed` and
`failed_at` on a best-effort basis, logging `billing.webhooks.marker_write_failed`
and keeping the original error if the marker write fails (originals are covered by
the recovery sweep). A successful dispatch
clears both `error` and `failed_at`. Health and the go-live webhook check count
only failures still unprocessed, so a failed replay of a processed event shows
only as a failed job. Health counts a failure as recent when its
`failed_at` is within the last 7 days; a row that failed before failure times were
recorded counts by its received time instead. If a handler failure's marker write
fails, dispatch logs `billing.webhooks.marker_write_failed`, keeps the handler's
error as the job's error, and still logs the original
failure as `billing.webhooks.handler_failed` with fields `handlerFailureFields` builds itself, none taken from message text:
`gymId`, `eventId` and `type`; `errorName` (the error's name when it is an
identifier, otherwise its JavaScript type) and `errorCode` (a short code of
letters, digits and underscores); `errorFrames`, the first 15 stack frames, read
by the shared logger's `stackFrames` only after the stack's exact
`name: message` header, so a multiline message never passes for a frame
(omitted when there are none); and `causeName` and `causeCode` for the error's direct
cause, without frames. The exception itself isn't passed to the shared logger,
so no query text or schema identifier is logged. A `reason` carries the message
only when both rules hold: the error is a plain `Error` whose message is one of
the billing handlers' own fixed texts, listed in `handlerFailureReasons` (a test
keeps that list in step with the handlers), and the message is letters and
spaces only, at most 100 characters. Any other message, a provider's, one
holding an ID or a name, or a fixed text with punctuation, is never logged.
Dispatch jobs allow ten attempts with the queue's backoff.
`createWebhookHealthQuery` exposes only per-gym webhook timestamps (of delivered events, not
those only read back: Missed events, above), the time of
the first Stripe charge attempt since the gym's latest Stripe save or webhook
endpoint registration (its first ever when there is neither), and unprocessed
pending/failed counts; it never returns payloads, audit contents or provider
errors.

In demo mode pass `demoGyms` to the route factory and supply a resolver constructing
gym-scoped providers from the shared Stripe **test** account and endpoint secret.
Mount this one route on the install host before tenant/session middleware, after
body limits and the restore gate. It requires no tenant context. Raw `gym_id`
metadata only chooses a candidate from the supplied active sandbox list; the
provider must verify the unchanged bytes and confirm ownership before insertion.
Untagged events try the sandbox providers in turn, letting the provider resolve
refunds and disputes through their parent objects. Unexpected lookup errors remain
retryable. The install-level middleware acknowledges deliveries when no sandboxes
are active. With active sandboxes and no available provider, the endpoint returns
503.

Replay a stored event with `pnpm cli replay --gym <gym-id> <event-id>`. Runtime
composition supplies `configureWebhookReplay(inbox)` in the CLI process too. Replay
uses a new queue key and bypasses the processed guard, allowing failed, exhausted,
or completed events to run again. The gym must own the event; there is no raw-body
or signature input, and replay never runs a handler in the CLI process.

The ordinary hourly `billing.runner.reconcile` sweep inspects stale `pending`
payment attempts and bank debits in `processing` for more than ten days,
including those started in Checkout. It also reads, after ten days, a Checkout
debit that started processing on an already paid or void invoice
(`billing.invoice.late_processing`), and records a settled one as a duplicate
payment with its refund reserved. A late debit Stripe reports as failed is marked
resolved, and later sweeps skip it. The sweep resolves charge outcomes by
PaymentIntent ID and abandons stale creates that never saved an ID. It does not scan
action-needed attempts, Checkout sessions, refunds, disputes, SetupIntents or
payment-method updates. The separate
lapsed-refund sweep covers tagged, pending reservations past the retry window that
still have no processor ID (see [transitions](../transitions/README.md)). Broader
charge, Checkout, refund and dispute reconciliation runs after a restore; card
collection and saved-card changes remain webhook-owned. Recovering dispatch is
therefore needed even with hourly charge reconciliation enabled.
