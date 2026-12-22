<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Billing alerts

Optional `sms: createCardExpirySms({ settings, resolver, prepare, scope?, clock? })`
adds card-expiry texts to the existing scan through a separate `billing.alerts.sms.send` job. Its
`prepare` resolves the canonical gym origin and optional translator without SMTP.
The scan queues email only with member emails on and mail ready, under its existing
`billing.alert.card_expiry:<paymentMethodId>:<cycle>` key. SMS is queued only with
member SMS on, under `billing.alert.sms.card_expiry:<paymentMethodId>:<cycle>`.
Each channel can be enabled later in the window without the other spending its key.
SMS needs no SMTP or deliverable email; owner dispute alerts keep their existing behavior.
Card-expiry emails and texts render in the household's language, and dispute and refund-owed alerts in each staff
recipient's own language, else the gym's (`../payments.README.md`, Languages).

Text recipients come from `householdNoticePhones`, preferring the household's
consented billing phone over consented members at its billing email. Three children
on one household produce one text per phone. `MemberSms` checks the switch,
number-bound notices consent, provider and daily cap immediately before sending.
The shared card-cycle query reloads the card, household and due-date cycle at recipient selection, at each
group's reservation and again after preparation; a stale or replaced default card sends nothing. Neither channel
alerts a household that pays at the gym (`collection` is `manual`), since the billing run never charges its card; one
switched to it after its alert was queued gets nothing, and that cycle's key stays spent.
Text keys are `billing.alert.sms.card_expiry:<paymentMethodId>:<cycle>:<recipientId>`.
The suffix follows the transition texts' rule: the household for its billing phone,
the consented member for a fallback phone.
A text reserves its key and creates its own update-card link in one transaction
just before preparing that group's send, remembering IDs only. An in-flight group
is skipped and the effect fails, so a retry sends it only after a definite non-send. The shared lifecycle in `../transitions/notifications.sms.ts`
revokes a definite non-send's links, retains uncertain ones, and never sends or
mints again for an accepted or unknown attempt. A `cap_reached` or `no_provider`
suppression is remembered with its link IDs, revokes its links and completes the
job. It never retries or sends after a daily cap reset, including when an enclosing
transition effect retries because email failed. Cleanup retries repair revocation
without issuing another text. Card dates use the same long localized format and
gym timezone as email (`prepare` may supply `locale`, English by default).
Links have the same seven-days-
after-cycle expiry as email. Disputes send no text.

`createBillingAlerts` accepts the job queue, gym settings, account service, and a
`prepare(gymId)` resolver for the gym's mail transport and canonical origin, plus
optional `gymName` and display `locale` (English by default). The runtime supplies
the gym name from the settings service. Without it the
translated fallback is "Your gym". Both notices use the shared React Email layout,
with the gym name, heading, body, action button and footer. Card dates use `Intl`
display formatting after conversion through the shared time helpers.
`configureBillingAlerts` supplies the pre-registered job handlers before the worker
starts. The daily scan runs at 09:00 in each gym's timezone; the dispute scan runs
hourly at minute 41 and reads invoice flags written by webhook handlers. The runtime
configures these jobs before starting the worker.

`publishDispute(gymId, invoiceId, disputeId)` queues one dispute's notice right
after the shared dispute writer (`../disputes-refunds.ts`) records it, from a webhook
or from restore reconciliation. It applies the scan's readiness and owner checks and
uses the same delivery key, so the scan, webhook replay and repeated restore passes
send one notice. When mail isn't ready it uses no key and the hourly scan recovers;
the writer logs a failed publish instead of failing the recorded dispute.

Each email-enabled card scan and each dispute scan prepares mail once and validates the
origin before enqueueing anything. Preparation failure leaves delivery keys unused
so a later scan can recover after SMTP is configured. A dispute scan also requires
an owner email before reserving its key; recipients are reloaded at delivery.

The card cycle is the earliest next due date among the household's active, trial,
or pending memberships with a positive amount. A card is valid throughout its
expiry month. Reminders start 30 calendar days before that cycle, with catch-up
through the due date. Frozen, cancelled, and free memberships do not trigger them.
The send job reloads the default card, expiry, cycle, household address, opt-outs,
deliverability, and the member-email switch before sending. Signed update-card
links expire seven days after the billing date; undelivered links are revoked.

The third alert kind, `private_refund_owed` (`refund-owed.ts`), tells staff that a cancelled private lesson's cash,
check or other manual payment is owed back: the private lesson refund (`areas/privates/cancel.ts`) refunds only card
and bank-debit payments through the processor and queues this alert, payload `{ kind, bookingId, languages? }`, in the
transaction that completes its refund command. Its send reloads the booking (still cancelled with its payment given
back) and the amount still owed: each manual payment of the invoice less its refunds that weren't released, so a
refund staff recorded meanwhile sends nothing. One message per language (below), outside the member-email switch,
addresses the deduplicated staff who record payments (`owner`, `admin`, `front_desk`) with the student (or "a student" once erased),
lesson type, time, amount and invoice number, linking to `/admin/billing/invoices/<invoiceId>`. It has 18 attempts,
and its outcome audits (`billing.alert.private_refund_owed.sent` or `.uncertain`) target the invoice with the booking
ID, under the same delivery rules as a dispute's. Whether or not it is delivered (a gym without email settings gets
none), the billing dashboard counts the lesson as owed back until its refund is recorded
(`areas/dashboard/billing.README.md`).
When a Stripe disconnect left the lesson's card or bank-debit refund to staff (the owed audit has
`stripeDisconnected: true`), the same one alert asks them to refund what those payments still hold in the Stripe
Dashboard, after checking there that nobody has (test-mode payments are left out), then to have an owner or admin choose
**Already refunded in Stripe** on the invoice, and adds a line for a manual part. When the app had asked Stripe for that
refund and got no answer (`unansweredCents` in the audit), it says the refund may already have been made and to look in
Stripe before paying anything back.
What a lost dispute took of a payment is left out, as the bank repaid its payer, and the rest is asked for
(`lostToDispute`, from `disputed_amount_cents` in the dispute's record). A lost dispute recorded without its amount, by an
older release or because Stripe reported it in another currency, counts as the whole payment, and so does one Stripe
reports at 99% or more of the payment (exchange rates can make it report 79.93 of 80.00). When Stripe took more than the
lesson's invoice, lost disputes take what its refunds left of that excess first (`stripeAmounts`,
`../transitions/README.md`), and only the rest is left out here. A payment with an open dispute stays in the amount, and the alert first says that it is disputed and to check the dispute in
Stripe. So does a lost dispute an older release recorded without its payment, since nothing says which payment it repaid.
Of a payment staff recorded from a Checkout that didn't match its invoice, only what Stripe took is asked for
(`chargedAmounts`, `../transitions/README.md`). When Stripe took more than the invoice, its refunds give the excess back
first, so the amount to refund in Stripe also includes what is left of it (`excessCents`), and a line says how much that
is. One Stripe took in another currency can't be refunded by the app, so it is
left to staff the same way without a disconnect, as soon as the lesson is cancelled (`stripeOnly`,
`processorPaymentsForStaff`). The alert then says why, and asks for the whole payment. Nothing is owed once Stripe
refunded all of it or staff recorded that.
The amount covers the lesson's invoice and those that collected its lost payment again (`saleInvoices`,
`../sale-invoices.ts`). When several of them still hold money, the one alert names each with its own card and cash amounts
and links each (`parts`, the `...Several` messages), as the billing dashboard does, and the dispute warning names the
disputed one. Its outcome audit targets the first.

Delivery keys are `billing.alert.card_expiry:<paymentMethodId>:<dueOn>`,
`billing.alert.dispute:<disputeId>` and `billing.alert.private_refund_owed:<bookingId>`. The queue hashes each together with the job
name and enforces its existing gym-scoped unique constraint. The send job uses the
same key for durable send state (`infra/email/README.md`), whose rows are permanent:
**keep these keys under any queue-retention policy**, and never prune their
`email_deliveries` rows. Completed jobs survive process restarts, repeated scans,
and webhook replay.
The dispute query excludes invoices with a matching `billing.alert.dispute.sent`
audit event (gym, invoice target type/ID and JSON dispute ID); the permanent queue
key remains the final guard against concurrent scans. Resolved but unreported
disputes remain eligible. An invoice names one of its disputes; the scan finds the others
through their records (`unalertedOtherDisputes`), so the owner hears of each once. For those it reads no audit: a record's
`owner_alerted_at` says that the owner was told, set with the alert's outcome audit, `.sent` or `.uncertain`. One that an
earlier release alerted has no mark, so the scan keeps finding it, and the permanent keys keep it from being sent again. That a lost
dispute took its money out of the books is a separate staff notice (`dispute_lost`, `../transitions/README.md`).
A Stripe test-mode dispute is never alerted (`testModeDispute` in `disputes.query.ts`),
read from the dispute's `invoice_dispute_records` row (one per invoice and dispute ID):
one a switch from test to live closed (the switch sets its `test_closed_at` beside
its `billing.invoice.disputed` audit with `reason: 'stripe_test_cleared'`), or one
whose record names a payment marked `Stripe test mode`, even beside cash or live
payments (the dispute writer records the disputed payment beside each dispute audit,
under the invoice lock). Only a dispute recorded without its payment (copied from an
audit that had none) falls back to requiring every invoice payment to be marked.
A dispute an earlier release recorded only as an audit row (after a rollback and a
second upgrade) gets its record from the audit catch-up (`stripe-state.catchup.ts`),
which fills a missing payment or closing time and never reopens a closed dispute. The
scan and each send run it first when it is due, and go on if a step fails, so an alert
can be late but is never lost. Restore uses the same query. The scan leaves it out, and a send job queued
or retrying before the switch finds it and sends nothing.

Send jobs explicitly allow **48 attempts for cards** and **18 for disputes**.
With the queue's default one-second exponential backoff capped at 24 hours,
the final attempts fall after 31 days and 12 hours, and 36 hours and 24 minutes,
respectively. This covers the card's 30-calendar-day window through the due date
(including DST), and more than one day for disputes. Every card retry rechecks
eligibility and stops without sending after the gym-local due date. Exhausted
jobs retain their keys; scans do not reset the retry budget.
Once SMTP accepted a notice, or may have (a lost reply, a partial acceptance, a
crash in flight), no retry sends it again. A card job checks the send state before
minting a link, so a delivered notice gets no second link; a possibly delivered
link stays usable rather than being revoked. Anything that provably did not send
the link (a refusal, a failed reservation, another attempt still in flight)
revokes it and retries. A notice whose send state outlived its audit (a crash in
between) gets the missing `.sent` audit on the next run. A dispute notice that may
have been delivered is audited `billing.alert.dispute.uncertain` and never resent;
the dispute scan treats that audit like `.sent`, so it stops finding the dispute.

Dispute email goes to `accounts.staffLogins(gymId, ['owner'])`, independent of the
member-email switch. Resolved disputes are still reported if resolved between scans.

A dispute or refund-owed alert addresses its deduplicated staff list in one message per language: each recipient
reads their own saved staff language, else the gym's. The languages are read when the alert is queued
(`staffLanguagesIn` in `../recipient-locale.ts`) and kept in the payload as `languages: { gym, staff }` (staff user ID
to language, only those that differ from the gym's; absent when none does), so every attempt groups the recipients
alike. The gym's language keeps the alert's plain delivery key (`billing.alert.dispute:<disputeId>`,
`billing.alert.private_refund_owed:<bookingId>`); another language adds `:<language>`. A group refused before
acceptance is retried, alone, after the other groups go; the invoice's outcome audit is written once no group is left
to retry, `.uncertain` when any message may or may not have been accepted.

The runtime adds `createDisputeAlertProvider()` to `configureDashboard`'s additional providers.
Its `billing.disputes` extension uses the existing count renderer and requires
`billing.read`. It derives its count directly from invoices, including unresolved
statuses and excluding `won`, `lost`, and `closed`. The unresolved count clears
immediately, without a cleanup job or additional persistence. The provider
returns `null` when the count is zero, so the registry omits the empty alert.
No new HTTP routes are added. The
dispute email links to `/admin/billing/invoices/<invoiceId>` on the gym's configured origin.

The `billing.checkout-debits` dashboard count requires `billing.read`. It counts
each invoice once when a reconciliation finding names a Checkout intent with no
recorded payment. A processing invoice counts only a finding on its latest
processing intent (the last `processing` row in `invoice_payment_intents`, as in the
hourly sweep), while one with no such row counts any finding. An
invoice not in processing needs a `late` row in that table for the same intent that
the sweep has yet to resolve, except one from Stripe test mode cleared by a switch
to live, which the sweep no longer reads. The widget is omitted when the count is
zero.

Card reminders take the household address and its opt-out/deliverability check from
the household recipient helper (`areas/members/household-recipient.ts`), shared with
signed-link delivery and transition notifications.
