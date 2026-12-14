<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Billing catalog

Plans, tax rates and charge types are created and edited in a dialog. Each save
button names its record (**Save plan**, **Save tax rate**, **Save charge type**, and
**Save class pack** and **Save discount** in their own editors); "Save" below means
that button. Save
failures and revision reloads stay in that dialog. After a price change applies, the same
dialog is titled **Price change result** and shows its outcome. A plan price change replaces
the editor with its review dialog, and cancelling that review returns to the draft.

Changing a plan's price with current memberships opens **Change plan price**.
**New members only** saves only the plan; **All existing members** also moves
frozen memberships, leaving commitments and custom prices out until **Include
commitments and custom prices too** is checked. **Choose members** starts with
the preview's default ticks; exceptional memberships can be selected explicitly,
while memberships with a scheduled change or incompatible terms show why they
cannot move. Search and status, commitment and custom-price filters affect only
the visible list, never the selection. Phones show cards; desktop tables scroll
inside their own container. A truncated preview disables All.

Changing the price together with the billing interval or currency offers only **New members only**,
with an explanation that existing memberships retain their current terms and price. This path opens
without fetching a membership preview. The preview and apply steps word the price-change service's own
refusals (an invalid request, a passed date, a price off the currency's step, a missing plan or
membership) from the catalog by the response's `details.reason`, in the page's language; it never reads
or shows the server's message. Route validation, sign-in, permission and rate-limit errors use the
generic error message.

The effective date starts 30 days ahead in the gym's timezone. A changed date
requires a fresh preview. Email is checked by default and disabled with its
reason when member email cannot be sent. Review counts selected memberships and
distinct households, separating reachable payers, missing addresses, erased
payers and suppressed addresses (opted out or undeliverable). Staff must tell
unreachable households another way. An increase with fewer than 30 days' notice
or no email requires explicit confirmation; a decrease does not.

Other plan edits save first while keeping the old price; price-only moves skip that save.
The price-change apply uses the current revision or the revision returned by a needed save.
When a failed save already committed, re-reading matching intended fields recovers its revision.
A failed apply keeps the exact request,
including its key and membership revisions, for retry, and offers reloading the
plan as the way out. Conflicts require reloading and reviewing the plan. The result names scheduled and skipped memberships and
their reasons, and reports reachable households with a notice queued separately
from those that cannot be emailed. Delivery is rechecked by the notice job.

The plans page shows one section at a time, chosen by the buttons under its
header: **Plans**, **Class packs**, **Discounts**, **Tax rates** and **Charge
types**. They can't be used while a save is running.

The **Discounts** section is available only to owners and admins. It uses cards
at phone and desktop widths, shows price and signup-fee benefits, duration, uses,
code, eligible plans and the end date, and optionally includes inactive discounts
(**Show inactive discounts**, shown once there is a discount). Create or edit a discount to change
its name, optional code, limits, eligible plans and active state. Clearing
**Active** turns it off for new applications; existing memberships keep their
applied terms. Monetary fields use the discount's currency and minor units.

Price benefits can be a percentage or fixed amount, once, for a number of billing
cycles, or every cycle. A discount can also waive the signup fee, alone or with a
price benefit. Empty plan selection means every plan. Terms are disabled when
the catalog reports `termsLocked`, including after all historical uses
have been released. A revision conflict blocks saving until staff close and reload.
Duplicate names or codes, used terms, maximum uses and currency refusals show their
own messages with Save available. Changing used terms requires a new discount.
Cancel does not refetch billing data; a successful save or stale Close reloads only
discount queries. This section shares the plans and settings query with the catalog.
Membership cards explain fee-only and scheduled-plan refusals without blocking a
corrected selection. Household family percentages allow zero and decimal values such
as `.5`; invalid input has a field-level message.

The **Class packs** section lists active packs, with **Show inactive packs** (shown
once there is a pack) to include archived ones, marked **Inactive**. Its dialog creates
and edits the name, price, tax rates, 1–100 credits and
optional 1–3650 expiry days. Clearing **Active** archives a pack; checking it
restores it. A stale revision blocks saving until staff close, reload and reopen
the editor. Currency and inactive-tax refusals show their own messages and leave
Save available. It uses the pack's existing currency when editing. The gym's currency
cannot change once any class pack exists, including an archived pack.

The member profile's **Packs** tab requires `billing.read`. It shows the available
balance, remaining lots with expiry in the gym's timezone, and paged credit history
newest first. **Sell a pack** and **Adjust credits** require `payments.record`.
Selling opens the existing invoice dialog, whose collection and refund actions
keep their existing permissions. A sale adds credits only once paid. Adjustments
require a reason, and server refusals stay inside the form. The form keeps one
adjustment ID while it is open, so a retry after a lost response never applies a
second adjustment: unchanged values answer with the first one, and a changed count
or reason is refused once the first one was recorded. A failed adjustment reads the
credit history again from its newest page; when it may have been saved, the form
says to check that history before adjusting again. A sale, collection or refund
refreshes the credit balance, then checks every two seconds for one minute so
delayed effects appear. Viewing and closing an unchanged invoice starts no
follow-up reads. The **Refresh credits** action also reloads the balance and
current history page.

Credit history supplies invoice IDs beside their display numbers. Clicking an
invoice opens the existing dialog directly, without searching household invoices.
The catalog and sale form share one cached pack list.

The catalog edits plans, charge types and tax rates with the revision read when
the editor opened, and only a reload moves an open editor to a newer revision. A
revision conflict on an existing record refreshes the catalog and offers **Reload
record**. Save stays disabled until that reload succeeds. Reload keeps edited
fields, fills untouched fields from the latest record and uses its revision for
the next save. When staff and the latest record both changed a field, its latest
value appears beside the retained draft for review. Equivalent parsed amounts, sign-up fees and
tax rates do not show a clash just because their decimal formatting differs. Saves use that controlled
draft. Tax selections merge rate by rate: the draft's own ticks and
unticks apply to the latest list, and rates that no longer apply are removed.
Selections are also pruned whenever tax rates change, even if the record is unchanged.
Staff can keep editing the draft while deciding to reload, and review it before
saving. A failed reload keeps the draft and can be retried; a record missing
from the catalog keeps its draft visible but cannot be saved. A conflict on a
new record refreshes the catalog and leaves Save available, because there is no
record to reload.
Currency, inactive-tax and attachment conflicts show their own messages; other
refusals ask staff to review their entries. These leave Save available.

Removing inactive tax rates from a plan or charge type uses the revision shown
in the list, so a conflict there refreshes the list for the retry.

Archiving an attached tax rate first lists its charge types, class packs and plans and asks
staff to confirm removing it from them. An attachment conflict opens that
confirmation; revision conflicts use the reload flow. An archive confirmation that
hits a revision conflict closes and refreshes the catalog, offering reload when
the editor is still open.

The catalog and invoice transports use `readRefusal` from `lib/api.ts` to
read structured reason codes and report a 403 once. User messages come from locale keys; arbitrary
server messages are never displayed.
