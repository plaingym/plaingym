<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Card re-collection guide

After switching payment systems, each paying household needs a default payment
method. Send a private link to collect it. Members enter card or bank account
details on Stripe's hosted pages. PlainGym stores the Stripe reference and
masked payment method details.

This is done **before** you turn billing on. Saving a payment method charges nothing.
For USD or CAD, enable **Accept bank payments** in **Settings → Integrations → Payments**
and enable the matching method in Stripe. Members can then save a US or Canadian
bank account on update and onboarding links. The link shows the bank name, when
available, and the last four digits. Cards remain available if Stripe refuses bank payments.

## Before you start

* **Stripe is connected with your live key.** Payment methods saved while the gym uses a test
  key (`rk_test_…`) are cleared when you switch to the live key
  ([self-hosting.md](self-hosting.md#after-setup)), so collect real payment methods only after
  the live key is in **Settings → Integrations**.
* **Members and memberships are imported** ([importing.md](importing.md)), so each
  household has its membership and an email address. A household without an email
  is shown as "No household email" and can't be sent a link; add the email on its
  profile, or collect a payment method in person (below).
* **Member emails are on.** Campaign links go out only while **Member emails** is on
  under **Settings → Go live**. That switch is separate from **Billing**, which stays
  off. It also lets receipts, reminders and signed links be sent, so check your
  email delivery first (the checklist's *Email delivery* item).
* **Waivers are ready**, if you will use the *Onboarding* purpose: it asks the
  household to sign every current waiver as well as saving a payment method.

## Send the links

1. Open **Campaigns** (`/admin/campaigns`) and choose **New campaign**.
2. Name it, and choose the **Purpose**:
   * **Update card** asks the household to save a payment method.
   * **Onboarding** asks the household to sign the current waivers and save a payment method.
     A household that already has a usable default payment method (for example a card
     imported from your Stripe account, below) can keep it instead of entering one again.
   * **Sign waivers** asks members to sign the current waivers, with no payment step
     ([Re-signing waivers after a switch](#re-signing-waivers-after-a-switch)).
3. Set **Links expire** (a date within 90 days; links end at the close of that day in
   your gym's timezone) and, optionally, **Reminder days**: up to ten increasing days
   after creation, separated by commas (for example `3, 7`). Reminders go out within the
   hour after 9 am gym time to households that haven't finished. Leave it blank for
   none.
4. Pick the **Households**. **Find households** searches by name. The **Needs a card**
   filter keeps households with no active saved payment method, leaving out households that
   pay at the gym, which need none (you can still pick one by hand). **Select matching households**
   adds everyone visible. Selections survive changing the filter. A campaign takes
   up to 2,000 households. With **Sign waivers**, you pick **Members** instead: the
   list holds only active, trial, visitor and frozen members still missing a signature
   on a current waiver, shown as "First Last, Household" with the household email that
   the link goes to. **Find members** searches member name, household name and email.
   Changing the purpose clears the selection.
5. Choose **Create and send**. The first emails are queued straight away.

Each household gets one private link, good for one household only. Opening it
leads to Stripe's page to save a payment method. A household that is new to Stripe gets a
Stripe customer then. On an **Onboarding** link, a household whose default payment method
is still usable (a card not expired, or a bank account your currency can charge, a Canadian
PAD only with a mandate) sees **Keep this card** beside **Use a different card**. Keeping it
completes the link once every waiver is signed, without visiting Stripe; signing alone
never completes it. A **Sign waivers** link goes to one member and completes when that
member has signed every current waiver.

## Follow up

Open the campaign to see how many links are **Pending**, **Completed**, **Expired**
or **Revoked**. **Who's left?** lists the households that haven't finished, and
**Remind pending households** sends them another email now. A link counts as
completed when Stripe reports the payment method saved, even if the member closed the tab
straight after.

Each link is emailed at most once a gym-local day, scheduled and manual reminders
together, and the link's expiry never moves. A reminder replaces the earlier link in
the member's inbox: if the member says it doesn't work, use the newest email.

Back on **Settings → Go live**, the *Saved cards* item turns *Ready* when every
household with a paid membership has a usable default payment method. Chase the rest by
reminder, by phone, or in person.

## Households that don't respond

A payer who is signed in to the member portal can save or change their payment method on
**Billing** (`/portal/billing`), which opens the same Stripe page; see
[member-portal.md](member-portal.md). For a household that ignores email, create a
small **Update card** campaign for just that household after fixing its email
address, or invite its payer to the portal.

## Cards already in your Stripe account

If your old system used **your own Stripe account** (the one connected here),
you may be able to reuse its saved cards and compatible bank accounts:

* Map **Stripe customer ID** and **Stripe payment method ID** columns in the people
  import. A usable imported default counts toward the *Saved cards* check.
  The [import guide](importing.md) explains the currency and mandate checks for bank accounts.
* Without those columns, customers created by another system are **not** matched by
  email, even when the address is identical, and their payment methods aren't reused. A
  campaign matches a household only to a customer PlainGym created for that same
  household; any other customer with its email is left alone. Opening a link then
  creates a new customer.

With imported default cards, an **Onboarding** campaign lets those households keep
their card and only sign, and a **Sign waivers** campaign asks for signatures alone.

## Re-signing waivers after a switch

Signed waivers from your old system aren't imported, so every member signs again in
PlainGym. Once a waiver is published, the kiosk sends each member who hasn't signed it
to the front desk at check-in. Publish the waivers and send a **Sign waivers** (or
**Onboarding**) campaign before members start checking in, or expect those front-desk
check-ins until they have signed. Keep the old system's signed copies in your gym's own
records; PlainGym doesn't store them.

## Afterwards

Staff with payment collection permission can import attached cards and compatible
bank accounts from the household's linked Stripe customer on a member's
**Invoices** tab or in invoice details. This also works for a customer linked by a
people CSV: the import tags it for the gym first. A customer tagged for another gym or
household, or a deleted one, is refused.
Choose **Import cards from Stripe**, then **Refresh payment methods** after the background
import finishes. The import also fills in the brand, last four and expiry of a card the CSV
import saved by ID only, and skips a card tagged for another gym or household.
Both views let staff make a payment method default or remove it, including
before the first invoice. The audit trail records import outcomes and skipped payment methods.

Removing a default payment method promotes the newest remaining method the gym's currency
can charge (a card, or US bank accounts in USD and Canadian PADs with a mandate in CAD)
with no expiry or whose stored expiry has not passed in the gym's timezone. Methods are ordered by processor creation time
when known (local creation time otherwise), then local creation time and row ID.
If all such methods have expired, the newest is promoted. A bank account the currency
can't charge, or a Canadian PAD without a mandate, stays on file but is never promoted.
If none remain, automatic payments stop until another method is saved. A Stripe detach error
can occur after the local removal; the method then shows **Removal pending** with
**Retry payment method removal** until Stripe has detached it, then **Removed from Stripe**.

* A card whose expiry month has passed makes the *Saved cards* check show *Needs
  attention*, and members get card-expiry emails while member emails are on.
* A household can replace its default payment method from the portal or from a new
  **Update card** campaign.
* Go on to [going-live.md](going-live.md).
