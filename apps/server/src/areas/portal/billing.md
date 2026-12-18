<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Portal billing reads and payment actions

Every read reloads the login's household grant and uses `forHousehold`. Answers
name the current household and use `Cache-Control: no-store`.

| Route | Access and response |
| --- | --- |
| `GET /api/portal/credits` | `profile.read`: payers see household members with usable credits; adult non-payers see only their own. Returns member ID, first and last name, positive balance and soonest expiry, with no ledger, sale, invoice or money fields. |
| `GET /api/portal/invoices` | `billing.manage` (payers): issued invoices, filtered and paged; no drafts. |
| `GET /api/portal/invoices/{invoiceId}` | Payers: one household invoice and its lines. |
| `GET /api/portal/invoices/{invoiceId}/receipt` | Payers: a five-minute PDF download for a paid, partially refunded or refunded invoice, including its successful refunded amount. Works in demo sandboxes. |
| `GET /api/portal/payment-methods` | Payers: masked, current saved cards. |

Credit balances sum only positive lot remainders with no expiry or an expiry
strictly after the injected clock's current instant, matching `usableLots` even
before the expiry job runs. The soonest expiry ignores permanent lots unless
every usable lot is permanent, when it is null. Exhausted or expired members are
absent from the answer, and so are erased members, whose lots remain; no credits
returns an empty array. Signed links cannot
read credit balances.

Payers can start Stripe Checkout with
`POST /api/portal/invoices/{invoiceId}/checkout` or
`POST /api/portal/payment-methods/checkout`. Those actions require the open
household header and the existing signed-link Checkout runtime configuration.
Once its Checkout opens, a start revokes the login's older unused links for that
invoice, or for the card, so only the newest start's link stays usable. It leaves
a newer link alone (by creation time, then ID), since that start may still be
running. A login's card links are created one at a time, so a newer start always
finds the older link. A start whose link a newer simultaneous start revoked answers 409 with
reason `checkout_in_progress`, and the page asks the payer to try again. When
both starts got the same Checkout from Stripe, that start leaves it open, so the
other tab's payment page still works. A start that took over an earlier
Checkout and then finds that another tab's start stored its own also answers
409 `checkout_in_progress`, and leaves that Checkout open. The card section
words a `checkout_in_progress` answer as a card update, not a payment. A start
never takes over the open Checkout of a newer start of the same login for that
invoice while the newer start's link is still usable: it answers 409
`checkout_in_progress` and leaves that Checkout open, while a newer start still
takes over an older one's. A newer start that failed has its link revoked; from then
on the older one opens its own page instead, unless the login has started again
since: then the newest start gets the page. An older start that comes to
store its Checkout once a newer one has closed or replaced it gets the same answer,
also while the newer one has yet to reserve its own. So does a start that comes to
store a Checkout Stripe has since closed. A newer link whose Checkout never opened
counts only for 2 minutes after it was made, for an invoice and for the card; after
that its start has died, and an older start gets the plain refusal. Credit reads require no additional runtime wiring and offer no purchase or adjustment action.

Refund totals use the household invoice grant and sum only successful refunds
across that invoice's payments. Other invoices and households cannot contribute.
An invoice whose payment a lost dispute took back keeps its status, so it is never payable
again, and sends `reversedCents`: the page and the receipt say what the bank returned to the payer.
An invoice staff made to collect it again is an ordinary open invoice.
A receipt is written in the request's language, with money, dates and counts in
its formats; dates use the gym's timezone.
Demo receipts use a dedicated generated-PDF path, capped at 1 MiB, and reuse a
content-keyed copy until sandbox cleanup. A refund changes the content key.
