<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Billing health providers

The runtime supplies both providers to the generic health route through
`configureHealthStatus({ providers: [...] })` after building its payment resolver.

`createStripeHealthProvider({ configured, webhooks, silenceCheck, endpointDisabled })` uses the
inbox's `WebhookHealthQuery` and a boolean configuration resolver, such as
`async gymId => Boolean(await paymentsFor(gymId))`. It never reads inbox rows,
credentials or payloads. Failed counts include only events still unprocessed
(recent failures are errors; older unresolved failures and pending processing
are warnings). Silence becomes a warning 24 hours after the first Stripe charge
attempt that no event has followed, counting only attempts made since the gym's
latest Stripe save or webhook endpoint registration (every attempt when there is
neither). Older events don't hide it. Creating a charge sends an event at once, so a
gym that charges nothing stays healthy however long it receives none; before its
first event, the tile says no webhook has arrived yet. The optional
`silenceCheck(gymId)` is asked only before that warning; when it returns
`false`, as the runtime's does in demo mode, the warning is off and the tile
stays healthy.

The optional `endpointDisabled(gymId)` asks Stripe whether the gym's endpoint is
disabled; `createStripeEndpointDisabled` (`areas/setup/stripe-step.endpoints.ts`) is
the real one. When it is, the tile is an error that comes before every other message
and says to save the key again, which repairs the endpoint. An answer that fails or
takes over 3 seconds is logged (`health.stripe_endpoint_unread`), and the tile shows
what the database says. Its `enabledAt(gymId)`, asked only before the silence warning,
reads from the gym's stored Stripe settings when the startup check last enabled a
disabled endpoint again. Charge attempts from before that don't count either, so the
warning ends with the repair and comes back only when a later charge goes a day
unanswered. Its `missed(gymId, now)` reads from the same settings the dates whose events
couldn't be read back after the endpoint was off (`areas/billing/webhooks/inbox.md`, Missed
events). The tile then warns and names them, in the gym's timezone, after a disabled
endpoint and recent failures but before older failures, pending events and silence. Only
dates Stripe no longer has, which stay named for 30 days, give way to silence: webhooks
that stopped since need attention first.

`monitorChargeRunner(runner, { scope, clock, settings })` returns a runner whose
`daily` method records start and completion in append-only `audit_events`, with
actions `billing.runner.run.started` / `billing.runner.run.completed` and a
distinct run target. Wrap the runner before
passing it to `configureChargeRunner` / `createRunnerJobs`. Run audits contain
only timestamps, result, attempted invoice count and collection exception count.
Card declines are invoice outcomes; they do not mean the daily job itself failed.
Thrown exceptions are rethrown, without persisting processor messages. If writing
the failure audit also fails, that error is logged and the original runner error
is preserved. Billing
paused by the gym switch does not create a run record. There is no new cron job.

`createChargeRunHealthProvider({ scope, settings })` reads these durable audits,
ordering by run identity before completion time so an older concurrent run's
completion cannot hide a newer run.
An enabled gym with no recorded run is healthy for its first day: for 26 hours
after billing was last turned on, the tile says the first daily charge run hasn't
happened yet, and after that, with still no run, it warns that the daily run is
overdue. The start is read from the `settings.go_live.updated` audit that turned
billing on; with no such record, it is the gym's creation. The details say
`never_run` throughout. A failed or overdue run keeps showing after billing is
turned on again unless the pause skipped a daily run, that is, 09:00 gym time
passed while billing was off, after the run ended (or, with no end recorded,
started). Then the old run no longer counts: for 26 hours from that pause's
turn-on the tile says the next daily charge run hasn't happened yet, and after
that, with no new run, it warns that the daily run is overdue. A later pause that
skips no run doesn't restart those 26 hours. A pause that
began with a restore counts the same way whatever its length, because the
database has no runs from between the snapshot and the restore. Pauses are read
from the audits of the go-live switch, of a restore and of the pause for new
Stripe settings after one. The details still show that last run. Paused billing
is reported as not configured. Other failed
runs are errors. So is a stopped run's failure report while it
lists an invoice (`billing/runner/README.md`), whatever later runs recorded: the
message gives the count and up to five invoice numbers (the count alone when no
invoice has a number yet), and the tile clears once each invoice is collected or
closed, or staff dismiss the report (below). A run still reporting running after two
hours or a completed run started more than 26 hours ago gets a warning. A crash
leaves its start record visible until another run records progress. The runtime
passes the monitored runner to the scheduled jobs. Its retry attachment,
`onAssigned`, `collectAssigned` and staff payment service use the original runner;
only `daily` is monitored. All times come from the injected clock.

Both providers use the health framework's `settings.manage` permission (owner or
admin). Its error boundary turns failed reads into a safe unavailable tile.

## Charge failure routes

`charge-run.routes.ts` serves the reports behind the charge-run tile, with the same
`settings.manage` permission:

* `GET /api/health/charge-failures` lists the open reports, oldest first: run ID,
  local day, report time, and for each invoice that still needs staff its ID, number
  (null if it had none yet) and cause. It is the runner's `chargeFailures`, so an
  invoice that was collected or closed is already gone.
* `POST /api/health/charge-failures/dismiss` takes `{ "runId": uuid }` or
  `{ "runIds": [uuid, …] }` (one to 500; exactly one of the two) and calls the
  runner's `dismissChargeFailures` as the signed-in user, which writes one
  `billing.runner.charge_failures.dismissed` audit per report. The page's **Dismiss all**
  sends the run IDs it listed, so a report written after the list loaded stays open;
  it sends them in order, at most 500 to a request, so a longer list is several requests
  and one that fails leaves the earlier batches dismissed.
  A body that names no run is 400: there is no dismiss-everything call. It answers the
  invoice IDs those reports still listed; the invoices are unchanged. A run that never
  reported, another gym's, or one whose report is older than the 90 days listed, is skipped,
  and the rest of the request is still dismissed; dismissing a report twice is a harmless
  200 that lists nothing, and two dismissals at once write one audit.
  The charge-run tile's page reads the list only while the tile is an error.

The runtime passes the runner to the routes with `configureChargeFailures(runner)`.
Until it does, both routes answer 503.
