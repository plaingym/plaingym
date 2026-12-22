<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Invoice screens

The invoice page and detail route use the shared page/state components. Lists and
line items use stacked rows. One-off editors use the shared `Dialog` and searchable
household `Autocomplete`. Receipt, cash/check, saved payment method confirmation, refund,
pay-link, void and review-hold views stay inside invoice details,
with a back control and focus restored to the action button that was clicked, except
after a charge or refund that didn't succeed, when the focus goes to its message,
and after a success that removes or disables that action, when the success message
takes it, or, with none (cash, check or a refund), the household heading above the
invoice's details. Each action view names the invoice and its amount (record-debit
and Stripe-refund views name their own amount instead) and says what
the action does before its button, which names the result (**Record $X payment**,
**Charge $X**, **Void invoice**); void and refund buttons are destructive, and
**Void invoice** sits apart from the other invoice actions. Status badges are
colored by status, and a review hold adds its own **Review hold** badge, in the
invoice list's rows as in the invoice's details. The badge, and the details'
warning, show only while the invoice is open or past due, or has a payment
processing that can still fail: a held invoice that is then voided or paid shows
neither.

Household billing and invoice details share `CardList` for payment methods and
their confirmations. Household billing is available before an invoice exists. Staff with
`payments.record` can choose **Import cards from Stripe** there or in invoice
details. The action queues bounded jobs and offers **Refresh payment methods** to read their
results. The household page has one import control, including when an invoice
dialog is open. Refresh invalidates only this household's method lists and charge
eligibility. Default and removal actions require `payments.record`, and refresh
these queries on success and error because local removal can precede a Stripe outage.
A success shows its message; when the list read again drops the button that opened
the confirmation, the message takes the focus.
Card rows show the network, last four digits and the expiry in MM/YYYY when both
parts are available. Bank rows show the bank name when available and the
account's last four digits. Revoked rows show **Removed from Stripe** once a
detach is recorded (`removal: 'finished'`), **Removal pending** with **Retry
payment method removal** while a staff removal or erasure detach is still
outstanding (`removal: 'pending'`), and **Removed** with no retry button when
no Stripe detach was queued (a bank method revoked after failed debits or a
test card cleared on a switch to live). Removal help identifies
the method, and promotion help appears only for the current active default,
including after a failed removal refresh.

Imports preserve the selected default and never restore a removed card. When a
default needs replacing, import, removal and test-card clearing share the newest-first
order: processor creation time when known (local time otherwise), then local
creation time and row ID. They skip expired cards using the gym's local month,
falling back to the newest if every card has expired. Unknown expiry stays eligible.
Imports audit stale ownership refusals, skip cards stored for another household,
and restart refused cursors at most three times before settling a partial import.
The linked Stripe customer must already be tagged for this gym; conflicting
household metadata is refused. The campaign's card filter uses stored cards.

In the Packs tab, a successful manual payment, saved payment method charge or refund starts
a minute of follow-up credit reads. The invoice action invalidates billing once;
the follow-up callback only sets that read window. Failed or pending processor
answers do not start it. Releasing a hold or sending a pay link may settle much
later; use Refresh credits after those actions to read the latest balance.

The invoice list and detail show a muted **Processing** badge for processing
invoices. Select **Processing** in the invoice list's **Status** filter to show
only processing invoices. On the gym's invoice list, **Only lessons owed back** shows
the invoices with a cancelled private lesson whose cash, check or other payment is
still to hand back, or whose card or bank payment a Stripe disconnect left to staff;
the billing dashboard's **All invoices owed back** opens the
list with it checked (`?refundOwed=cash`). The box and the URL stay in step: the
list follows the URL, and checking or unchecking the box replaces `?refundOwed=cash`
there, so the admin nav's **Invoices** link, Back and a reload show the list the
URL names. **Only lost disputes** (`?dispute=lost`) works the same way and shows the invoices with a
payment a lost dispute took back; the billing dashboard's **Lost disputes** tile opens it.

An invoice a lost dispute took money back from keeps its status and adds a **Reversed** or **Partly
reversed** badge in the list and the details (`collect-again.tsx`). Its details say how much was taken
back, that nothing charges it again by itself, and what can still be collected, and link the
invoices made to collect it. Staff with `refunds.create` get **Collect again**: the form names the
amount and its button (**Add $X invoice**) adds one new invoice, which the page then links to, and
charges nothing. Other staff are told to ask an owner or admin. The new invoice links back to the
original and is collected with the usual actions. Payments and the receipt view list each reversal
with the day it was recorded.

The registered member profile tab resolves the member's household and requests
that household's invoices. Cache keys include gym, household/member, filters and
pagination. A created one-off invoice opens its detail so staff can record cash or
check, select **Charge saved payment method**, or send a signed pay link. Currency
comes from the bootstrap gym summary. A typed amount converts to minor units with `parseMinorUnits` from
`@plaingym/shared/money`, without floating-point rounding. A card refund takes only whole steps
of the currency, as Stripe does (no 1.255 KWD); a cash or check refund takes any minor unit.

The one-off editor offers a custom amount only with `payments.custom` (owner, admin);
without it, staff pick a catalog charge type. Staff who may bill a custom amount start on one when the gym has no active charge type, and on a charge type otherwise. When the gym has no active charge type and a charge type is the source, the editor says so: staff with `plans.manage` (the right to add a charge type; owners and admins) are told to add one in the billing catalog, with `or use a custom amount` when they can bill one, and other staff are told to ask an owner or admin (adding `or use a custom amount` when they can bill one). On a custom amount the editor keeps the catalog hint for staff with `plans.manage` and shows nothing for others. Collection controls use `payments.record`, pay links use `links.send`, and refund,
void and review-release controls use `refunds.create`. Voiding an open or past-due
invoice requires a reason and explains that dunning, retries and pay links stop,
while memberships and future invoices stay as they are. Pending card or Checkout
payments must be resolved first. A processing invoice whose bank debit the sweep
flagged (the detail's `debitFlagged`) offers the same staff
**Stop waiting for this bank debit**: the server checks Stripe first and makes the
invoice collectible again only when the flagged debit failed or was cancelled;
a refusal (debit still open, paid, processing or not flagged, or Stripe
unreachable or with no record of the debit, no Stripe key saved, or a key that
can't read it) shows its reason in the form; a debit Stripe has no record of
can't be released here. After a release, or after a review hold is released, the
page says so, and says when the household has no default payment method the
billing run can charge (a failed debit on an unusable account removes that bank
account, and a default that can't be the default doesn't count); when the method
list can't be read, it says only that the release happened. When the debit was
flagged because its Stripe customer isn't the household's and has no charge-runner
attempt still open or succeeded (the detail's `debitMismatch`), owners (`integrations.manage`, the access's `settleDebit`) also
see **Record this settled bank debit**: its dialog reads Stripe when it opens and shows the payment
(intent ID, amount, the Stripe customer that paid, the household's Stripe customer
and the settled time), with **Record debit** disabled until that read answers; it
records exactly that intent and customer, and the page then says the invoice is
paid. A refusal of the read or the record shows its reason (a changed debit reads
Stripe again); long Stripe IDs wrap on a phone. An invoice with a `checkoutReview` (a
completed Checkout whose payment didn't match it) shows what Stripe reported and what
didn't match, and offers no charge, cash, pay link or void. Staff with `refunds.create`
get **Check with Stripe** (`settle-checkout.tsx`); others are told to ask an owner or
admin. Its dialog reads the payment when it opens and offers **It paid this invoice**
(**Record $X as paid**) and **It didn't pay this invoice** (**Let go of the payment**),
each disabled when the server would refuse it. A refused confirm reads Stripe again and
asks for the choice again. A payment recorded from another currency has no **Refund**
button and says to refund it in the Stripe Dashboard; one recorded for more than Stripe
took offers at most what Stripe took. An invoice with
`stripeRefundLeftCents` (a cancelled private lesson whose card refund is left to staff,
by a Stripe disconnect or since Stripe took it in another currency) offers staff with `refunds.create` **Already refunded in
Stripe**: the form names the amount, and its button (**Record $X refund**) records exactly that amount without
sending money, and the page then says it is recorded. Server routes enforce the same permissions. A
failed charge reports that the invoice remains open; unresolved outcomes tell
staff to check the invoice before collecting another payment. A refund that
comes back failed or canceled shows an error above the invoice saying nothing was
returned to the member, and a pending one says it is processing; a successful
refund shows no message. Save errors stay in
the open dialog, preserving the staff member's draft.
The error envelope's `details.reason` selects a translated payment message.
Pending attempts tell staff that the payment is still being resolved and to
check back shortly. Card charging is disabled on a review hold or without an
active default the billing run can charge, including when card loading fails; when
the household's default can't be the default, a short reason shows beside the
disabled button. Card lookup covers all
pages. The refund dialog displays the remaining amount after pending and
successful refunds and what a lost dispute took of the payment (the invoice
detail's `lostToDisputeCents`), and uses that amount as its initial input. When
a lost dispute took any of the payment, the dialog says how much and that a
refund made in Stripe's Dashboard is still recorded; the server's refusal of a
refund over what is left (`refund_lost_to_dispute`) shows its own message.
For a payment with `overchargedCents`, which only an invoice that collects lost
money again has, the dialog also asks whether the refund gives that overcharge
back or is goodwill (`refund-kind.tsx`). Staff must choose; neither is preset.

Receipt view reads the stored invoice lines, payments and refunds. Pay links use
the signed-link contracts directly, and are bound to one invoice and household.
A sent record displays confirmation of manual-payment instructions when the invoice
amount fails the shared card minimum or currency-step check. A card-payable send
replay still says a pay link was sent if its credential has since been revoked.
A zero invoice offers no send/share pay-link action. No Stripe Checkout
response is fabricated for a signed link.

The existing pay-link dialog also offers Send by text for the billing phone and
each household member. Choices without notices consent, a valid phone, or an
unerased member are disabled with the reason. Household members load across all
pages. Text sends include `channel: 'sms'` and a member recipient when selected;
the billing phone omits that recipient. Retry generations include the delivery
choice, so changing recipient cannot replay another recipient's send. Uncertain
sends show the same deliberate Send again confirmation for either channel.

`page.test.tsx` covers contract transport, household filtering, pagination, exact
cents, front-desk controls, admin refunds, error recovery, and signed-link sends.
Phone and desktop browser checks should cover the list, one-off editor, detail,
cash/check dialog, charge confirmation, pay link, receipt, refund, card removal,
review hold/release, pending payment errors, and member invoice tab at 360 px and desktop width, including axe A/AA, 44 px
controls, and absence of horizontal page scrolling.
