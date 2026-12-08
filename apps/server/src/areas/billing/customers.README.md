<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Household Stripe customers

`createCustomersService({ paymentsFor, scope?, clock? }).ensureCustomer(gymId,
householdId)` returns the household's stored customer ID or creates and links one.
Signed-link Checkout calls it for payment, card updates and onboarding. Existing
and imported IDs stay unchanged; email matching is not part of this service.

Before Checkout uses a stored ID, signed-link Checkout calls
`readableCustomer(gymId, householdId, customerId, provider)`. Every stored ID is
adopted, one read per Checkout, including a customer this service created and linked
or a link campaign matched: the gym can delete it in the Stripe dashboard, and a
Checkout for a deleted customer fails at Stripe. Adoption writes nothing for a
customer already tagged with the gym; an untagged imported customer is tagged and
audited (`billing.customer.adopted`, `source: checkout`), as a charge does. Every
adoption audit (Checkout, charge, card import and detach) is written once per
household and customer in its own short transaction retried once (`customer-adoption.ts`):
the transaction sets `adopted_at` on the pair's `household_stripe_customers` row, dated by
the audit (a household deleted meanwhile gets the audit alone), and a pair already
marked writes nothing (adoption alone makes no link);
when the audit fails twice, the Checkout, charge, import or detach fails with that error
and the tag stays unaudited (a later call sees the customer tagged and writes none). When the account
answers 404 `resource_missing` (an imported ID from another account, or a typo), or
reports the customer deleted (`CustomerDeleted`),
it clears the ID only while it is still the stored one, writes a
`billing.customer.unlinked` audit (`reason: 'unreadable'`, or `'deleted'`) and creates a new
customer through `ensureCustomer`, but only with a live key (`provider.keyMode`):
a test key can't see live-mode objects, so a live customer (one imported from the
gym's own account) looks missing to it, and the ID is kept and the Checkout refused
(`customer_unreadable`); a deleted customer is kept the same way. Any other failure is raised
and the ID is kept. Settings → Payments writes the same audit when a gym switches
from test to live (`reason: 'stripe_test_cleared'`), for each household whose
customer the app linked and each one with a creation reservation (one may be in
flight); imported IDs stay.

A `billing.customer.unlinked` audit starts a new creation generation. Unlinks and
reservations are written under the household's row lock, and each reservation
records the unlink it followed (`after.unlinked`; none before any unlink). An unlink
clears the household's reservation, so only
the current generation's reservation counts: a day-old reservation for the old
customer neither blocks nor replays a new one. The next creation's key is
`household:<household UUID>:customer:after:<unlink audit UUID>`, so it never reuses
the old customer's key. A creation whose generation changed while Stripe was called
is never linked; the service starts once more in the new generation, with the
provider resolved again. The link step first takes a key share lock on the gym row,
which a settings save holds for its whole transaction, so it waits for a switch in
progress. A creation reserved after the switch looked for reservations, with the
provider resolved before the switch committed, is abandoned the same way when the
gym's switch snapshot changed meanwhile (`stripeSwitchSnapshot`: the latest
`integrations.stripe_test_cleared` audit, the latest Payments save that changed
the Stripe mode, or the latest setup Stripe step save that changed or removed a
stored mode, kept with why in the gym's `gym_stripe_states` row): the service
writes the unlink audit itself with that reason (`stripeSwitch`: `'stripe_test_cleared'`
after a clear or a save that cleared test data, `'stripe_removed'` after a setup step
`skip` removed the key, or `'stripe_mode_changed'` after any other of those saves),
then starts once more. The lock and audit comparison
use `stripeWriteCurrent` in `stripe-writes.ts`, shared with the runner, refunds and
webhook writes. Card setup starts record their customer, so a session made
for an earlier customer is never reused (`signed-link-checkout.ts`).

The creation state is read from the household's `stripe_customer_creations` row
(`customerCreation`, `currentReservation`), never from the audit log, which stays
history. Each write updates the row beside its audit, under the household's row
lock, and stores the audit's ID and time: an unlink sets `generation_id` (through
`recordCustomerUnlinks`, also used by the test-to-live switch) and clears the
reservation, attempt and holds; a reservation sets `reservation_id`,
`request_hash`, `reserved_at`, the attempt and `last_reserved_at` (which an unlink
keeps, so the switch still finds every household that ever reserved); a retry sets
`attempt_id` and `attempt_at`. Campaign matching writes the release, ambiguity and
changed-details hold markers (`areas/links/campaigns.README.md`). The row goes
with its household (`forgetHouseholdCustomers`).

An earlier release that runs after the upgrade (a rollback and a second upgrade, or
its process still running during an update) writes only the audit rows. Two steps of
the audit catch-up (`customers.catchup.ts`; `areas/health/README.md`) then bring the
tables up to date:

* **Links and imports** (`stripe_customer_links`). Each `billing.customer.linked`,
  `link_campaign.customer_matched` or `billing.customer.adopted` audit naming a
  customer adds its missing `household_stripe_customers` row or fills that row's empty
  link or adoption. Each `payment_method.created` audit (only the people import writes
  one) adds the missing `payment_method_imports` row, so a later switch to live keeps
  that card. The switch runs the catch-up first, at the process's first call for the gym
  or when it hasn't run for 20 minutes, and answers 503 with nothing changed while a step
  it reads (both of these, `stripe_state` or `signed_link_sessions`) isn't caught up:
  failed, waiting up to a minute after a failure, or still running after 5 seconds. What
  is already there stays.
* **Creations** (`stripe_customer_creations`). For each household an unlink,
  reservation, retry, release, ambiguity or hold audit names, the step works out the
  row from all of the household's such audits, as the migration that first filled it
  did, and writes it under the household's row lock only when it differs. The
  generation is the unlink audit's own ID, so the next creation uses the same
  idempotency key and request hash the earlier release would. A generation,
  reservation or attempt gives way only to an audit that is later both by
  `created_at` and by ID: `created_at` is set before a writer waits for the lock, so
  alone it can put two writers in the wrong order. `occurred_at`, which other steps
  compare, isn't used for this: a switch to live takes it before it writes its unlinks.
  An earlier release's unlink also ends a reservation this release made in the old
  generation before the step ran; a creation then in flight isn't linked and starts
  again under the new key. To avoid that, the signed-link Checkout passes the catch-up
  as `caughtUp`, which `ensureCustomer` runs before it reads anything; if a step fails,
  the creation goes on. `last_reserved_at` only moves forward.

Neither step adds a row for a deleted household or payment method.

The service first reads the household in a short gym-scoped transaction. Existing
IDs return immediately, even without configured Stripe or payer details. Missing
email or a blank name fails without reserving. It resolves the provider outside
the transaction, then locks and re-reads the household in a second transaction.
Only then does it write a `billing.customer.creation_reserved` audit before
calling `createCustomer` outside the transaction. The key is
`household:<household UUID>:customer` (with the unlink suffix above after an
unlink). The reservation
stores a SHA-256 digest of the exact request, keeping names and emails out of the
append-only audit log. Concurrent callers use identical parameters and the same
provider key. A final short transaction locks the household, saves the returned
ID only while `stripe_customer_id` is null and writes `billing.customer.linked`
with a `household_stripe_customers` link row (`link_source: created`;
`recordCustomerLink` in `customer-adoption.ts`). A link campaign's email match writes
one too (`matched`). Link rows stay when the household's customer is later cleared,
so the same ID written back still counts as the app's own; they go only with their
household. A test-to-live switch clears the customers these rows name
(`areas/settings/README.md`).
A concurrently imported ID wins. Linking leaves the household revision
unchanged: the ID is hidden from staff, so an open staff edit still saves.

A lost response or failed database save retries the reserved request for at most
23 hours. The reservation is never renewed: Stripe can discard idempotency keys
after 24 hours, and creating again could duplicate an existing customer. If the
reservation expires or the name/email changes while creation is unresolved, the
service refuses another create request. Gym staff must reconcile the original
customer before linking an existing ID through the people import. An empty
Stripe search result is never proof that creation failed.

Each retry of a reserved request writes `billing.customer.creation_retried`
(naming the reservation) under the household lock before calling Stripe. It
doesn't move the 23-hour deadline, which still runs from the reservation. It renews
the reservation's 15-minute lease (`creationLeaseMs`), which holds off campaign
email matching while a creation may still make a customer.
`campaignCreationLease(tx, household, now)` (`areas/links/campaigns.customers.ts`)
reports the current generation's reservation as `active`, `expired`, or `released`
once campaign matching found no customer naming the household after the lease and
wrote `billing.customer.creation_released` (naming the reservation and the attempt
whose lease ended), and whether its `requestHash` (`customerRequestHash`) still
matches the household. A release changes nothing here: the next creation replays
the reservation and its key, and renews the lease
(`areas/links/campaigns.README.md`).

Only the typed in-flight idempotency conflict is retried automatically, with at
most three backoffs of 100, 250 and 500 ms and a 2.5-second retry scheduling budget.
Every attempt rechecks the reservation's deadline. Other failures, including
HTTP 400 responses, retain the reservation: a status code alone does not prove
that no concurrent request created a customer. Staff reconcile these requests
with Stripe rather than renewing the reservation or using a different key.

The adapter tags new customers with `gym_id` and `household_id`, validates the
returned ownership, and rejects provider calls inside database transactions.
Stripe not configured, missing household email and unresolved creation retain
the signed-link page's translated contact-the-gym state. No new public route or
member data access is introduced. Checkout logs one JSON line to stderr through
its injectable `log` option before returning the friendly state. The line includes
`gymId`, `householdId`, purpose and reason; sanitized error names, stack frames
and causes preserve diagnostics without logging messages, names, email or secrets.

| Reason | Staff action |
| --- | --- |
| `stripe_not_configured` | Check the gym's Stripe configuration and the sanitized cause. Fix configuration and reopen the link; failed provider resolution writes no reservation. |
| `missing_details` | Add the household email and a nonblank name, then reopen the link. No reservation is written for missing details. |
| `creation_expired` | Reconcile the reserved request in Stripe using the household ID/key and link the confirmed existing customer through the people import. Never create again blindly or delete the reservation. |
| `details_changed` | Reconcile the original request before linking an existing customer. If retrying within 23 hours, restore its exact original details only after checking the provider request. |

Unexpected failures log the error name instead of a reason, with a sanitized
cause chain. Investigate provider or database availability and retry the same
request within the reservation window; an unresolved expiry needs reconciliation.

Payment Checkout saves the card only for cycle invoices and assignment invoices
(nonempty lines containing only membership, sign-up fee, discount and tax), using
the runner's shared predicate. Other one-off payments do not save a card or change
the household's default. Card and onboarding links use setup mode and save cards.
Returned and reused sessions must match the expected card-saving policy.
Payment Checkout refuses paused billing before customer creation or reserving a
session, and rechecks before provider Checkout and returning new or reused URLs.
Card and onboarding setup, including lazy customer creation, remain available
while billing is paused.
The existing `checkout.session.completed` webhook handler persists the card and
records the payment; the next daily charge run uses that stored card explicitly.
No additional runtime registration is required: the existing
`createSignedLinkCheckout({ paymentsFor, originFor, clock })` composition constructs
the customers service internally.

`customers.test.ts` covers reservations, concurrency, restarts, retention expiry,
changed details, import races and gym isolation against PostgreSQL.
`customers.links.test.ts` creates a household through the admin API and exercises
the registered signed-link routes, webhook replay, card setup, onboarding and
next-cycle collection. The payments contract runs creation against the fake,
synthetic Stripe API and serialized transport replay.

## Importing saved payment methods

The household import job lists cards and the currency's bank account type
for a Stripe customer already linked to the household. USD imports US bank
accounts and CAD imports Canadian bank accounts. The job counts the other bank
account type as skipped. Gyms using other currencies list cards only.

The staff request checks the customer before queueing the job. A customer a
people import linked but never tagged is adopted first: the request tags it
with the gym (never the household) and, when this call wrote the tag, records
`billing.customer.adopted` (`source: card_import`) in its own short transaction
retried once under the household lock, once per household and customer,
even when a later check refuses the import or the enqueue rolls back (a tag whose
audit fails twice fails the request and stays unaudited). It then
checks the customer again; a customer tagged for another gym or household, or
a deleted one, is refused with nothing queued. A gym-tagged customer is not
adopted again.

The job fills the brand, last four and expiry of the household's own active
card rows that have none (a card a people import saved by ID only), records
`billing.card.import_details_filled`, and counts filled cards in
`billing.card.import_finished` as `filledCards` (omitted when zero); it leaves
their default and removal state as they are and never changes a row that already
has details or was removed.
A listed method whose own Stripe metadata names another gym or household is
skipped, counted and audited (`billing.card.import_skipped`, reason
`tagged_elsewhere`), and the import carries on. A change to the customer's own
metadata during the import still ends it as stale (`ownership_refused`) without
choosing a default.

Imported bank accounts store the masked digits and bank name supplied by Stripe
and use the same default selection as cards. The job stores a Canadian bank
account only when Stripe returns an active reusable mandate from off-session
setup. It counts an account without one as skipped. The completion audit shows
separate card and bank-account counts when the job imports or skips a bank
account, with a summary in the language of the staff member who requested the
import, else the gym's. It also counts accounts skipped because an existing Stripe key lacks
Mandates read access. Repeat requests keep the existing payment methods and
their default.

Each request and page records the gym's switch snapshot (`stripeSwitchSnapshot`)
and is finished as stale when it changes, or the household's customer does. A
request queued by an earlier release carries no version marker: it and its pages
are checked against the marker it was written with, the latest test-data clear. A switch after that request still makes it stale, because
the mode of a gym with a linked customer changes only through the Payments save's clear
(the setup wizard's Stripe step refuses a key in the other mode while the gym holds one,
comparing the latest saved key's mode when its `skip` left none stored).
