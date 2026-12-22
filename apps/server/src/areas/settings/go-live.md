<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Go-live switches

`createGoLiveService({ smtpConfigured, paymentsConfigured, smsConfigured, smsStatus, scope, clock, webhooks })` supplies the go-live
GET and PATCH contracts. Runtime composition calls `configureGoLive` with the gym's
SMTP resolver (or the demo transport's configured check). Until configured, routes
return 503. Route generation can discover both endpoints without opening a database
or loading credentials.

`memberSmsEnabled` is separate from member email and defaults off. Enabling it
requires a readable gym or demo provider. The checklist and enable check both
prefer `smsStatus` and fall back to `smsConfigured` when no status reader is
supplied. Omitting both means no provider. The enable check reads the provider
before the write transaction. After the revision guard, a missing or unreadable
provider returns `no_provider` and a failed read returns `unavailable` with
`details.memberSmsEnabled: ["read_failed"]`. Disabling needs no provider.
`settings.go_live.updated` audits all three switches.
A local test install (`testInstall`, from `LOCAL_TEST_MODE`) refuses turning any of them on as `test_install`.
At start, `turnOffSwitchesForTestInstall` turns off the ones on in each gym (a restored live backup, or an
install that was already live), under the gym row's lock, with a `settings.go_live.updated` audit whose actor
is the system, and keeps the names in the gym's `testInstallSwitchedOff` setting. The checklist's
`test_install` item names them. Called without `gyms` it covers every gym of the install, suspended ones too, since
one can be resumed while the app runs; a gym being deleted is skipped, so its deletion's revision still matches. A
gym with every switch off is left alone, and removing the flag later leaves the switches off.
The `sms_ready` item needs attention when either SMS configuration reader fails,
using the `check.sms_ready.read_failed` message. `smsStatus` also reports unreadable
saved settings as needing attention. A missing provider is not applicable with
texts off and needs attention with texts on.
Readiness checks configuration without sending a text or checking individual consent.
Restore turns billing, member emails and member texts off in the same transaction and
records all three in `restore.completed`. Shut down the old server before enabling them again.

Reads return only switches, revision, and the contract's complete readiness checklist.
Readiness checks are scoped to the gym: setup completion, non-erased members, class
templates, payment configuration, SMTP, and backup configuration. Paid active,
trial and pending memberships need a linked customer and an unrevoked default card
(a known past expiry month needs attention), except in a household that pays at the gym
(`collection: manual`), which needs no card. Active members need signatures on
every current, non-retired waiver/agreement family. An older signed version does
not satisfy the current version, and a retired latest version never revives an old
template. With no applicable memberships or waivers those checks are not applicable.
The `online_joining` item mirrors when the public join page is available and is
never not applicable: it is ready with billing on, a payment provider, one to
eight current (non-retired) waiver or agreement families, and at least one active
plan in the gym's currency (the plans the join page lists), and otherwise needs
attention. Its message lists each missing reason in order: billing off, no payment
provider, no current document, more than eight current documents, and no active
plan in the gym's currency. It advises and blocks nothing.
The `public_contact` item is ready while the gym published a public phone number or
email address in Settings → Website (the details the core public pages and signed
links show, with the website on or off; a saved value those pages wouldn't show
counts as none), and otherwise needs attention. An address alone doesn't count. It
advises and blocks nothing.
Payment configuration comes from the runtime's payments resolver
(`paymentsConfigured`), so demo sandboxes on the shared test account count as
configured; without it, the gym's stored Stripe settings decide. Turning billing
on reads the resolver before the write transaction. A failed read returns
`unavailable` with `details.billingEnabled: ["read_failed"]` after the revision
guard and before reconciliation or any writes. When the payments resolver fails,
the checklist shows Payments and Online joining as needing attention with their
read-failure texts; the other items keep the stored Stripe setting. Without a
resolver, the stored setting decides everything. A failed Stripe read (in the
checklist or a billing save) and a failed SMS read in a texts save are logged as
`settings.go_live.read_failed` with the gym ID, the read and the error name.

Webhook readiness uses `WebhookHealthQuery`, implemented by the real inbox by
default: a processed event that a webhook delivered (not one only read back,
`billing/webhooks/inbox.md`, Missed events) and no pending/failed events are ready. It
never returns webhook payloads. Reconciliation flags pending or processing payment attempts,
processing invoices, pending refunds and any restore whose latest check did
not succeed with zero unresolved objects.
Tagged refund reservations without a processor ID settle automatically once they
are 23 hours old, by the duplicate worker or the next hourly settlement job. Their
settlement removes that pending-refund blocker; untagged rows and refunds already
at Stripe still require reconciliation. If a reservation still blocks after 24
hours, the checklist directs an owner or admin to check Stripe and reconciliation.
Each check belongs to a specific restore receipt; each result belongs to that check.
An earlier restore's successful check cannot clear a newer restore, even when the
injected clock has the same instant for both. A delayed earlier check cannot replace
the newest check's result. A check that ran without a payments provider
(`stripeConfigured: false` in its report) read only the database, so it stops
counting once Stripe is connected: the item needs attention again until a check
with Stripe is clear. Without Stripe, the item is not applicable when nothing is
pending and the restore's check found no payment objects. Restored gyms
cannot enable billing until that check is clear: the PATCH returns 409 with
`details.billingEnabled: ["reconciliation_needed"]`, and the page says to check
restored payments again rather than that the settings changed. Turning it on is the
manager's explicit confirmation after reconciliation. The remaining readiness checks advise
the manager. Viewing the checklist does not require a live Stripe request.
The restore detail returns the last check's `stripeMode` (null when unavailable), and the `reconciliation_complete` item carries `modeChanged: true` when it appends the mode-change notice, so Go live and Payments mark the note by that flag while keeping the earlier counts visible.

Restore queues `billing.runner.restore` for each restored gym, using the manifest's
snapshot time and an idempotency key derived from that gym's restore receipt. The
queue is durable before the restore journal becomes complete. Repeating an
interrupted publication reuses the same job. The restore receipt's snapshot time
is also recorded for subsequent reruns.

`POST /api/settings/go-live/reconciliation` requires `go_live.manage`, the current
gym revision and `restoreId`. It rejects a different gym's restore, stale revision
and enabled billing. The page's **Check restored payments again** button calls
the same configured runner as the worker, outside any transaction. It displays
progress, safe errors, the last result time and inspected/unresolved counts from
`restoreReconciliation`, including `stripeConfigured` (null when no report records
it). A check without Stripe labels `inspected` as stored references and tells the
owner to connect Stripe and check again. Both the Payments settings save and the
setup Stripe save lock the gym and, if billing is enabled and the latest restore
check recorded `stripeConfigured: false`, pause billing and write
`settings.go_live.billing_paused_for_stripe` in the same transaction as the saved
credentials. The two pages explain the pause and the need to check again before
explicitly turning billing back on. A gym without a restore is unaffected.
A requested or interrupted check invalidates the prior
success until the new check completes. A rerun is refused (409, `details`
`{ restoreId: ["check_running"] }`) while the gym's restore check holds its PostgreSQL
session lease. Both manual reruns and restore-job retries take that lease, including
older jobs without a restore ID. A check has no age-based expiry: completion or
process exit releases its dedicated connection, and abandoned audit markers do not
block a new check. The lease is held outside the short gym transactions; provider
calls never run inside a transaction. Under the lease, a rerun first runs the audit
catch-up when that is due; while its `restores` step isn't done it answers 503 (`details`
`{ restoreId: ["catchup_failed"] }`) and records nothing, so the last check's result
stands. A rerun whose check fails records
`settings.go_live.reconciliation_failed`. The page waits up to five minutes for the
check, outside the settings save queue, so another section can still save. Past that,
it says the check may still be running. Its response does not overwrite shared settings.
Provider failures record an unresolved
result, as do stored Stripe settings that can't be read, whether the restore job, a
follow-up or a rerun meets them; managers can correct configuration or payment issues
and rerun. The check
never enables billing. Existing runtime runner configuration serves this action
without additional wiring.

`past_due_dates` lists every active membership whose `next_due_on` precedes the
gym's local today, including annual renewals and dates imported from another
system. Dates equal to today are excluded. The response's `pastDueMemberships`
contains membership/member IDs, member and plan names, due dates and revisions;
it is optional on the contract for compatibility, and this service always supplies
it. The web page lists them and requires explicit confirmation before enabling
billing. The PATCH sends `confirmedPastDueDates` as `{ id, revision, nextDueOn }`
snapshots. The service locks the matching memberships and compares the whole set
when billing changes from off to on. A changed date/revision, newly past date at
midnight, missing membership or duplicate/foreign confirmation returns 409 and
leaves both switches unchanged. Turning billing off and editing member email
remain available without a date confirmation.

Updates compare revisions and audit the before/after switch values in the same short
transaction. Credentials and other gym settings never appear in responses or audits.
Confirmed dates get a separate `settings.go_live.past_due_dates_confirmed` audit
containing membership IDs, dates and revisions, with no names. The SMTP resolver
and webhook accessor run outside transactions because they open their own gym
scopes. Calendar dates use the injected clock and the gym's IANA timezone.

The web settings registration requires `go_live.manage`, renders every returned
checklist item, and reloads current values on a revision conflict. It uses the
503 response details to show the SMS or Stripe read failure message. The shared
phone/full-screen confirmation dialog shows the Stripe message during a failed
billing enable and uses an explicit checkbox. Once no save is running, it closes
and clears the checkbox if a failed settings or checklist read has locked the
switches (the page behind it shows the error and **Try again**), billing is
already on or the past-due list is empty. The section's heading takes the focus
when the dialog closes for billing on or an emptied list with no message left (a
message that stays takes the focus instead), after a confirmed save from the
dialog, and when a read shows that the billing, member-email or member-text
switch holding the focus changed elsewhere (never while a save is running). The
Stripe message is put away whenever a read shows billing on, with or without the
dialog; if it held the focus, the heading takes it.

## Switch inventory

`go-live.inventory.test.ts` inventories the production charge, customer, Checkout
and mail boundaries. Adding a direct outbound call requires classifying it and
pointing to regression coverage. `go-live.switches.test.ts` exercises persisted
switches with real PostgreSQL and fake payment/email providers.

| Entry path | Switch behavior / coverage |
| --- | --- |
| Daily/catch-up, retry, staff one-off/invoice, assignment proration/sign-up fee, zero settlement | Runner checks `billingEnabled`; `runner/runner.*.test.ts` and `go-live.switches.test.ts` |
| Signed pay links: cycle/assignment/one-off Checkout and lazy customer creation | Refuses paused billing before customer creation or Checkout reservation; also checks before provider Checkout and exposing new/reused URLs |
| Card/onboarding setup and lazy customer creation | Allowed with billing paused; setup does not charge. Cycle/assignment pay links save cards, ordinary one-off pay links do not |
| Existing provider results, saved-card webhooks, reconciliation | Continue accounting for payments already started while billing is paused; never create a new charge |
| Cash/check recording, refunds (including duplicate refunds) | Accounting/refunds remain available while new card charges are paused |
| Member-targeted mail | `MemberEmail` reloads the switch and member suppression flags |
| Receipts/resend and dunning/SCA | Check `memberEmailsEnabled` at recipient selection and immediately before each send, after asynchronous preparation; suppressed dunning links are revoked |
| Signed pay/card/waiver/onboarding email | Reloads the persisted switch immediately before delivery; suppressed undisclosed links are revoked |
| Card-expiry mail | Checks before scanning and rechecks before queued delivery; `alerts/alerts.test.ts` |
| Staff invitations, requested login links, duplicate-payment and dispute owner alerts, SMTP test | Staff/security/administrative mail remains available with member emails paused |

All switch regressions assert passing behavior against the real services and fake
providers. `go-live.readiness.test.ts` covers the GET, rejected unconfirmed PATCH
and confirmed PATCH through `createApp` and the real registrations.
`health/restore.billing.test.ts` and `health/restore.billing-recheck.test.ts` exercise
encrypted restore, durable publication, the production worker and go-live rerun routes
against PostgreSQL, including unresolved/resolved payments, provider failure and a
newer restore; `health/restore.resume.test.ts` covers interrupted publication.
`go-live.restore.test.ts` covers a restored gym without Stripe: a clear check with
no payment records, stored Stripe references listed without failing the job, a
check without Stripe that stops counting once Stripe is connected, a provider error
that still fails, and the rerun route's permissions and cross-gym refusals.
