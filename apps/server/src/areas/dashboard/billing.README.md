<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Billing dashboard

`createSkippedCollectionsProvider({ settings, paymentsConfigured })` supplies the admin dashboard's
`billing.skipped-collections` shortlist through the existing count/items extension.
Register it with `configureDashboard` alongside the other alert providers. It requires
`billing.read`, lists up to 20 due open/past-due cycle or membership-assignment invoices below the card minimum,
off the currency step, or of a household that pays at the gym (`households.collection = 'manual'`, reason
"pays at the gym"), and links each to its invoice for a manual payment. While the optional
`paymentsConfigured(gymId)` answers false (no Stripe key), every household pays at the gym, so every due invoice
is listed; a resolver that throws, or none passed, counts as a key saved. An invoice held for review
(`needsReview`) is listed with the reason "held for review" when its household pays at the gym or the gym has no
Stripe key, and left out otherwise; listing it releases nothing. An invoice with several reasons is listed once,
with one reason: "held for review" if it is held, else its amount reason, else "pays at the gym". It counts
all matches in SQL with a capped row query, excludes zero invoices, hides when empty or billing
is disabled, writes nothing and sends no email.

`configureBillingDashboard({ settings })` supplies the
settings accessor. Metrics use an aggregate read through
`forGym`; tests can supply `scope` for their isolated database. The runtime configures
it with the same settings accessor used by staff billing routes.
The area barrel registers `/api/dashboard/billing`, and the dashboard page mounts
`BillingDashboardPanel`. HTTP responses are never
cached; browser queries are separated by gym and staff roles. The route and panel
require `billing.read` (owner, admin, front desk). Coaches cannot fetch the panel.

Definitions, also explained on each widget:

* MRR is active membership dues before family discounts and tax. Annual dues are
  divided by twelve, summed with monthly dues, then rounded once to integer cents.
  Trial, frozen and cancelled memberships do not contribute.
* Past due includes `past_due` invoices and unpaid `open` invoices due before
  today in the gym's timezone, with positive amounts only. Invoices held for review
  still count. The kiosk and dashboard share `isOverdueInvoice` and its SQL counterpart.
  Draft, processing, settled and zero-amount invoices do not count.
* Upcoming charges cover today through six calendar days later in the gym's
  timezone. Active and trial memberships estimate one consolidated cycle per
  household and due date, before discounts and tax. Issued cycle invoices replace
  estimates with their actual totals; paid, void, processing and past-due cycles suppress the
  estimate. Only open invoices count here; past-due invoices belong in Past due.
  Open one-off invoices are added separately. The count is labelled Charges,
  because it includes household estimates. This is a preview and
  never generates invoices, advances billing dates or calls a payment processor.
* Open disputes count flagged invoices until `won`, `lost`, `closed` or
  `warning_closed`. Amounts are invoice totals, not the
  disputed amounts. This widget and the independent `billing.disputes` alert are
  omitted when there are no open disputes. An invoice with several disputes counts once, as long as any is open.
* Lost disputes (`lost_disputes`) totals what disputes lost in the last 30 gym days, today included, took out of the
  books, and counts them, by the day the app recorded the loss. It sums what they reverse now, so a refund recorded later
  lowers it, while the revenue report's **Lost disputes** column counts that in the month of the refund. It is omitted when
  there are none, and links to the invoice list filtered to them (`dispute=lost`), which lists those of every date.
* Owed back (`refundsOwed`, beside the widgets, omitted while nothing is owed) counts the cancelled private
  lessons the cancellation audited as `privates.booking.refund_owed` (the lesson came back and was paid by cash,
  check or another way, so no money moved; `areas/privates/README.md`) whose invoice's manual payments still hold
  something after the refunds staff recorded, failed and canceled refunds giving nothing back. It totals what is
  owed per currency, since a lesson paid before a currency change keeps its own. It is the lasting record of that
  money beside the `private_refund_owed` email alert, which a gym without email settings never receives. Recording
  the refund on the lesson's invoice removes the lesson. A lesson whose audit has `stripeDisconnected: true` also
  counts what its card and bank-debit payments still hold (not test-mode ones, and less what a lost dispute took), and
  any lesson counts one Stripe took in another currency, which the app can't refund. Those leave the count when their refund
  is recorded here: one made in the app or reported by Stripe's webhook, both only with Stripe connected again, or one
  staff record as already refunded in Stripe, connected or not (`areas/billing/payments.README.md`). The payments of the
  invoices that collected a lesson's lost payment again count too, on the invoice that holds them, so one lesson can have
  two owed invoices and still counts once. The answer names up to 20 of those invoices (`invoices`,
  by invoice number), each with what it still owes back, and the panel links each one; `invoiceCount` counts every
  owed invoice, and the panel says how many it shows when it lists fewer; **All invoices owed back** opens the invoice list filtered to them (`refundOwed=cash`, built
  on the same owed lessons).

After reading settings, the service calculates all five metrics and the money owed back in one SQL
statement inside a short gym-scoped transaction. Membership estimates are grouped
by household and due date in SQL; issued cycles suppress those estimates before
open invoices are added. Annual normalization sums twelfths using PostgreSQL
numeric arithmetic and rounds only once. No memberships or invoice histories are
paged into Node. Each endpoint holds at most one connection at a time, so loading
the mat and billing endpoints together holds at most two of the eight app pool
connections. Unrelated paid history does not contribute.
The shared `terminalDisputeStatuses` constant defines terminal disputes for the
SQL filter, dashboard and existing alert provider. Lost disputes are read by their day
(`invoice_dispute_records_reversed_idx`); nothing else needs its own index.

All five metrics and the money owed back share one statement's snapshot. Settings are read in a separate
short transaction, so a concurrent settings change may appear on the next refresh.
All metrics use the gym currency. A membership that is active or due by the
window's end, or an invoice that is past due, open and overdue, due in the
window or openly disputed, in another currency fails closed
instead of displaying false zeroes: MRR, Past due and Upcoming charges come back with `status: 'unavailable'` and a placeholder amount of 0, which
the panel never shows (it shows them as unavailable). Open disputes comes back the same way (with its count of open
disputes in any currency) while one is open and is left out while none is, while the money owed back, which totals per currency, still shows. Lost disputes is unavailable only when one of its own
payments is in another currency. The panel refreshes every five minutes,
on focus, and through Refresh billing. Calendar dates are formatted in UTC to
keep their calendar day unchanged in every browser timezone.
