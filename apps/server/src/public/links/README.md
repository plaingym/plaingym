<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Signed-link pages

Every signed-link page shows the resolved gym's name and its configured logo,
including unavailable, replaced, already-completed, return and cleared states.
The logo uses the same versioned public image route as the core public pages;
its storage key is never put in the HTML. Below the page's content, every page but
a shared tablet's and the cleared one shows the gym's public phone number and email
address from Settings → Website (shown with the website switched off too), the
contact card of the core public pages without the address. A gym that published
neither gets no card, and the messages that send people to the gym (unavailable or
replaced link, manual payment, card setup not available, a failed or limited
step, a waiver document that can't be opened; the document's retry page reads the
gym's published contact for this) say to ask at the gym
instead of to contact it, as they do on a shared tablet. The details change nothing
a link can do.
`brandingFor` optionally supplies these settings to `configureLinkPages` or
`createLinkRoutes`; by default the routes read them with the core public pages'
read (`publicBrandingReader` in `public/pages/service.ts`), with no additional
runtime wiring.

## Language

An open or completed `/l/<token>` page is written in the language of whoever the
link was made for: the link's member (their own language, else the one their lead
chose), else the choice among the household members with the household's email
address (`addressLanguage`, [`areas/members`](../../areas/members/README.md)),
else the gym's language. Dates
and money follow that language with the gym's country. A language the visitor
chose with the website's switcher (`?lang=` in the page's address, else the
`lang` cookie) comes first while the gym allows the switcher; signed-link pages
have no switcher of their own. The page accepts no query parameter besides
`lang`, `tablet` and `returned`. An
unavailable link (expired, revoked or unknown), and the return and cleared pages,
follow the request's language, so an unavailable page looks the same for a real
token as for a made-up one ([`docs/architecture.md`](../../../../../docs/architecture.md#languages)).
Link emails are written in the same reader's language; a text in that of the
member whose phone it goes to, else the same reader's.

An `/api/links` answer to an active link is written in the same language, even
in a browser with its own signed-in session: the language middleware runs before
the bearer is resolved, so the routes set the request's language again for the
link's reader (`withPrincipalLanguage`, `core/language.ts`), with the `lang`
cookie first under the switcher's rules. Without a switcher choice, the transaction
that resolves the bearer reads the reader's language too. The translated text in these answers is
the refusals of a signature upload or a waiver signing; the other refusals'
messages are English, and no answer carries a formatted date or amount. An
unavailable link is refused before any member's language is read.

The retry page of a waiver document opened from `/l/<token>/documents/` is
written in the same language once the link resolves as active or used (a tab left
open after signing; still 404). An unavailable link's, and the one for a client
over the read budget (refused before the link is read), follow the request's
language.

## Unavailable and unpayable links

Campaign reminders with a link rotate their token. An unresolvable token in the public
`campaign_` format renders a static **This link was replaced** page with instructions
to use the newest email or text. It returns 404, exposes no data or actions, and looks the
same for made-up tokens and tokens presented to another gym. The prefix does not
grant access; every active token still needs its current, gym-scoped stored hash.
Unmarked unavailable links also mention replacement in their general guidance.
No old tokens or token hashes are retained.

Card payment uses `cardChargeIssue` from `@plaingym/shared/money`, the same minimum
and currency-step check as the saved-card runner. An invoice below the minimum or
off the step shows manual-payment instructions and no Checkout action. The server
checks again before reserving Checkout or contacting the payment provider. Pay-link
emails also give manual-payment instructions without a card link for these amounts.
An open zero invoice shows only a note that no payment is needed, with no
payment action or manual-payment instructions.

`/l/<token>` renders invoice payment, card update, member waiver signing,
household onboarding, or one member's announcement preferences without a login.
Announcement links show only the gym name, member name and subscription state.
GET never changes that preference. The button posts `{ optedOut: true }` (or
`false` to subscribe again) to `/api/links/unsubscribe` with the existing bearer
credential. Neither request can choose a different member or household.

For mail clients, a cookie-less `POST /l/<token>` accepts only the RFC 8058 body:
exactly `List-Unsubscribe=One-Click` as `application/x-www-form-urlencoded` (an
optional UTF-8 charset is accepted), or `multipart/form-data` with that one field
and value and nothing else. Its separate route budget is 10,000 requests per gym
and client per minute, so junk from other addresses cannot spend a provider's
budget. `POST /l/<token>` is exempt from the app's general flood limit, allowing a
provider to unsubscribe more than 300 members from one address. An unknown token,
or one that the route's parameter check refuses, is also charged to
`oneClickGuessBudget` (a fixed 300 per gym and client per minute, the flood limit's default),
which refuses that address before any token lookup once spent. Known expired,
revoked, used and wrong-purpose links do not spend this guess budget. Link scripts show
their busy text only for a 429 with the `busy` reason and `limited` for any other. The preference
button/API keeps its 30-request per gym/client/minute budget and general flood limit.
It returns the same 404 for unknown, expired,
revoked, used, wrong-purpose and other gyms' tokens. Cookie-bearing requests
retain the normal same-origin CSRF check. Repeated opt-outs are no-ops. The
separate announcement preference never changes `members.email_opt_out`.

`areas/announcements/unsubscribe.ts` exports `issueUnsubscribeLink(tx, gymId,
memberId, now, token?)`: call it inside a send reservation transaction and use its token
for the message's link and one-click header URL. It stores only the token digest,
expires in 90 days and stays reusable, including after subscribing again. Staff
link lists, lookups, sends and revokes exclude this purpose.
An announcement may supply a cryptographically random 32-byte base64url token to
render before reservation; the helper generates one when omitted.

Add `?tablet=1` for a front-desk tablet:
large controls, a clear-screen action, and a two-minute inactivity reset. The
browser replaces the tablet page when leaving for Checkout, clears its document
on navigation, and reloads restored history entries. No bearer token is placed
in local storage, analytics, third-party assets, or Stripe return URLs.
The two-minute reset runs only on these pages: it cannot run while the tablet is
on Stripe's hosted Checkout page. Staff must clear an abandoned Stripe screen.

Every API request resolves the bearer token into the existing signed-link
principal. The runtime sends the purpose routes (`/api/links/onboarding`,
`pay-invoice`, `update-card`, `sign-waiver`, `unsubscribe` and their subpaths)
through normal session loading; they resolve their own bearer, and kiosk device
tokens grant no link access. The staff link routes keep the kiosk wrapper, so a
device token there answers 404 like other staff routes. Cookie-bearing browser requests keep the normal same-origin CSRF checks.
Its declared purpose permission runs before validation. Reads use
`forHousehold` with the verified link ID and the request clock. The narrow shared
projections exclude contacts, medical data and unrelated invoices or members;
requests cannot add resource selectors. A used credential displays only the
friendly completion page; used, revoked and expired credentials cannot call the
APIs. Pages and responses use `no-store`, no-referrer and noindex headers.
A waiver or onboarding answer's `signatures` contain the newest signature for each
member and current template, newest first. One distinct-on read returns the newest
signature per member and template, so repeated signatures can't hide another signed
template. All reads stay within the link's household or member grant.
Checks before an upload, signature, document or onboarding Checkout read members
and templates without signatures or payment methods they do not use.

Waiver uploads and signatures call the additive `uploadSignedLink` and
`signSignedLink` methods on the waiver service. Each of that service's short
transactions locks and rechecks the link and the member's household, including
after image storage and PDF preflight. The original signing implementation
validates the image, guardian details and current template and persists the
immutable snapshot. The page never supplies document text or a snapshot.
A member waiver link completes with the member's last missing current signature
in the same transaction. The browser reloads after each signature. Pages show
previews only for templates still unsigned, and each unsigned template is
framed once across the household. Document reads have a separate 300-per-minute
budget per gym/client, with a plain retry page for a refused frame or open link.
PDF queue overload shows a retry message rather than a changed-document warning.
Tablet mode
clears only when the server reports completion. An already-fully-signed member's
link completes on first open under the same link lock and shows "already done",
so it needs no dummy signature. Current means the latest version of each family,
excluding retired families. The shared waiver-service check also governs onboarding.
Onboarding keeps the link active until every current document
for its household members is signed and its card setup is confirmed.

The signing form refuses a signer name of only spaces, or a guardian's empty
relationship, before it uploads the signature. A signer name or relationship the
server refuses, such as one with a tab or another control character, gets a
message that names those fields. A member's own signature the server refuses
because a parent or guardian must now sign (their birth date was corrected after
the page was drawn) gets a message asking for one, which names the form's
guardian choice. A form's submit scrolls the page to its message,
which stands near the top. Images are uploaded only on submitting a signature. A
failed sign or an abandoned request can still leave an unsigned image. The waiver
area's daily image sweep marks those once they are unreferenced and past their
grace period; this page does not delete potentially signed images.

## Checkout and completion

`createSignedLinkCheckout` lives in `areas/billing/signed-link-checkout.ts`.
It locks/rechecks the link before reading the stored household customer. Both
payment and setup mode use that customer ID; neither uses customer-email mode.
If no customer is linked, the customers service resolves the configured provider,
reserves creation under the household lock, and creates and links a gym-tagged
customer outside the transaction. Existing/imported IDs stay unchanged. Missing
payer details, configuration failures and unresolved creation keep the translated
contact-the-gym state and emit a diagnostic log with identifiers and a reason.
See `areas/billing/customers.README.md` for reservation safety and staff recovery.

Pay links save a payment method for off-session use only for cycle invoices or
assignment invoices (nonempty lines containing only membership, sign-up fee,
discount and tax), matching the daily runner's shared rule. Other one-off pay
links leave the household's saved methods and default alone. Update-card and
onboarding links use setup mode. When the gym enables bank payments, both modes
offer ACH for USD or pre-authorized debits for CAD beside cards. A refusal of the
bank payment method records an audit and retries Checkout with cards.

Setup links reuse an open session only after retrieving its current provider state.
The persisted start association identifies the current attempt. A completed or
expired session advances to a new idempotency key derived from that session ID;
concurrent clicks and lost creation responses still share one attempt. Creation
responses are retrieved again before redirecting, because an idempotent POST can
replay its original open snapshot after the session has become terminal. Unknown
sessions stay unavailable until their state can be resolved.

An authenticated setup return, or restarting a completed setup, can recover a
missed webhook. It verifies the gym, link, household customer, persisted session
association, successful SetupIntent and attached method before calling the same
idempotent payment method writer used by webhooks. Revoked methods remain revoked
and late webhooks remain safe. Invoice link completion waits for the accounting
writes. The link's own tagged bank Checkout can complete the link while the
invoice is processing. An onboarding return refreshes the page after its bounded
checks even when waivers remain, so the saved payment method becomes visible
without completing the unfinished onboarding or clearing a signing tablet.
Only the server-rendered payment method status is updated in place. Waiver
inputs, signature canvases and the existing Checkout button remain intact
during automatic or manual checks.

Invoice Checkout reserves its idempotency window in `checkout_expires_at`, then
calls the payment provider outside the transaction. The returned session ID is
saved before its URL can leave the service. Both transactions check payable
state, review holds and unresolved runner attempts under the invoice lock.
Concurrent calls share one session. An unknown/lost creation response may be
retried with identical parameters for 23 hours, within provider idempotency
retention. After that, an invoice with no stored session ID receives an audited
new reservation and key under its lock. The previous URL was never disclosed:
a session is saved before its URL is returned. One that can't be saved is expired,
except when the start's last write failed because its link stopped working or the
database failed. That start reads the invoice again first. It leaves the session
open when the household's current customer can still pay the invoice and the
invoice either stores the session (another start may be showing it) or stores none
and keeps the same reservation (another start may be about to store it, and the next
start gets it again), and also when that read fails too. Late responses
cannot overwrite a newer reservation. The old key is never reused. A stored
session is replaced only after the provider confirms it expired. When another
pay link opens an invoice's open, link-tagged session, the service expires it,
re-reads it and renews under the invoice lock. If payment wins that race, starting
returns a conflict. When two links take over one invoice's session at once, the
one that finds the other's new session stored answers 409 with reason
`checkout_in_progress` and leaves that session open. A start that comes to save its
session and finds another start saved it first reads it from the provider again, and
answers the same 409 when it has expired. If that read fails, it hands out the session
it got. A start that saves a session `signed_link_sessions` already holds reads it again
too, since reconciliation clears an expired session from the invoice and keeps its
reservation; then a failed read fails the start. A start locks its link
`FOR NO KEY UPDATE` before the invoice, so another link's start can store the
session both got from the provider, under the link that reserved it, without the
two deadlocking. A member portal start never takes over the open session of a
link the same login minted later for that invoice while that link, or another one
minted later, is still usable (not used, revoked or expired): it answers the same 409
and leaves that session open.
It also answers that 409 when it comes to store its session, the reservation or
stored session is no longer its own, and such a link is still usable. A link that
never got a Checkout counts only for 2 minutes after it was made. Untagged
sessions remain shared. Network or revocation errors never authorize a wider resource.

Starting Checkout does not use the link. The browser receives an authenticated,
HTTP-only return receipt containing the session and link IDs. The provider sees
only the configured origin's `/l/return` URL. The receipt uses AES-256-GCM with a
dedicated HKDF-derived encryption key, authenticated gym/link binding and expiry.
It is HttpOnly, Secure and SameSite=Lax; its path must be `/` to serve both
`/l/return` and `/api/links/*/complete`. In production it is named
`__Host-plaingym_link_checkout`, otherwise `plaingym_link_checkout`
(`core/cookies.ts`); in production only the prefixed name is read, and clearing
the receipt expires both names. Neither its bearer token nor metadata is
readable in the cookie. Old plaintext receipts are rejected; restart Checkout
to obtain an encrypted receipt. It does not grant
any account access. A browser return merely triggers a completion check. A
Checkout a signed-in portal login started marks its receipt `portal`; once such a
link is complete (and not still processing), its return redirects to
`/portal/billing` instead of showing the used link's page. A pay link's other
returns (`?returned=1`, not on a front-desk tablet) to a link the provider's webhook
already completed show the same "You're all set" payment confirmation the open page's
script shows, with the member portal link, and clear the receipt, but only when the
receipt's own Checkout session paid the invoice (`resolve` reports `paid`). Opened any
other way, including after a Checkout this browser started and abandoned, a used link
shows the generic "Already done" page.

**Webhook-only completion:** Checkout and its setup/payment intent carry `linkId`.
Each Checkout start keeps its session in `signed_link_sessions` under that
immutable link ID, beside its start audit. A session that only has a start audit (an
earlier release started it after the upgrade that added the table) gets its row from
the audit catch-up (`areas/billing/signed-link-sessions.catchup.ts`), under the link
that started it first and only while that link exists. After the payment/card writer commits, webhook dispatch awaits
the same `complete` check used by browser return, before marking the event
processed. Setup/payment-intent events find their Checkout only through this
persisted association. Completion never infers a link from a customer, email,
card timestamp or the rotating bearer token. A successful payment intent whose
correctly associated Checkout is still open records the payment without failing
the event; the session-completed event finishes the link. Gym/link mismatches and
missing associations still fail dispatch. Older events without link metadata
retain their existing payment/card behavior. Their browser returns use the
original checks: a paid, partially refunded or refunded invoice, or a completed
setup for the gym and household customer with an unrevoked recorded card.
Onboarding still requires its current waivers. Tagged sessions always require
the exact link and persisted start association.

When the payer completed a Checkout whose payment doesn't match the invoice
(`areas/billing/transitions/README.md`), the invoice's pay links show that the payment
arrived and the gym is checking it, with no pay button, until staff settle it. Starting
or completing a Checkout answers 409 with the reason `checkout_review`, also in the
member portal, and the page's script shows the same message.

Pay links complete when the matching Checkout and invoice are paid or the bank debit
is processing. A payment already recorded on the invoice counts for the link whose
Checkout made it, also when the invoice has since stored another page or staff recorded
the payment themselves. A returning payer's matching encrypted receipt can show the processing
notice after the link has been consumed, or the payment confirmation once that
session's payment went through. A used token alone shows generic completion.
Setup completion requires the matching session and recorded method. A bank setup
saves the bank name, last four digits and mandate when available. Onboarding
additionally checks current signatures and stays pending until those are signed.
Only then does a locked, audited transaction use the link. Replay and concurrent
browser return succeed without a second consumption; revoked and expired links
remain refused. Closing the tab after successful Checkout still completes the
link. A different pay link for the same invoice stays pending when that payment
arrives. Canceled or unfinished Checkout leaves it active. Browser return continues
to check the same results and can finish onboarding after signing. A lost browser
receipt can be recovered by starting Checkout again; provider idempotency
preserves an existing setup within its retention window.

**Keeping a saved card.** When an onboarding link's household already has a
usable default payment method (`keepableCard`: a card not expired in the gym's
time zone, a bank account of the gym currency's kind, a Canadian PAD only with
a mandate; its last four digits on record, and the household still linked to
its Stripe customer), the page shows **Keep this card** (`data-keep-card`, with the
method's masked text) beside **Use a different card**, which opens Checkout as
before; without one the page is unchanged. The offer is read without the link
lock, so a page opened while a completion holds it doesn't wait; a link found
used by then renders the *alreadyDone* page (200, without the bank-processing
note, which a reload shows). The keep button posts
`{ "keepCard": true }` to `/api/links/onboarding/complete`, the only complete
route that takes a body field (the other two refuse one with 400). The link
completes only once every waiver is signed, and the method is checked again
under the link lock, with no provider call; otherwise the link stays open
(`areas/links/campaigns.README.md`) and the page reads itself again: when it
still offers the method it says `keepUnsigned` (sign the documents below, then
keep again); when it no longer does, it redraws the card panel from the page
it read (its help text, method rows and buttons, with no keep offer) and says
`keepGone` (use a different card); when it finds the link completed meanwhile,
it shows the completed message.

## Composition

The public-area barrel includes these routes. The runtime calls
`configureLinkPages` with:

- `waivers`: the configured waiver service, sharing uploads and clock;
- `checkout`: `createSignedLinkCheckout({ paymentsFor, originFor, clock })`, using
  the same per-gym provider as the webhook inbox and a trusted canonical origin;
- `receiptKey`: a stable secret of at least 32 bytes, derived from the install's
  encryption key with a distinct context, never generated per process;
- optional `brandingFor(gymId)` for the gym name, logo, public phone and public email
  on every page, including announcements; by default the core public pages' read
  gives all four once.
  Branding, password requirements and locale reads run concurrently;
- optional `links`, the signed-link service that resolves tokens and reads their
  readers' languages; `createSignedLinksService()` by default;
- the default translator and asset readers. An optional `localeFor(gymId)` resolver
  replaces the language of the HTML, dates and money (see [Language](#language)).
  Production defaults read `./public/links.css` and `./public/links.js` from the
  server working directory once per process. Missing files log once and return
  an explicit 503; build the files and restart the server to retry.

`pnpm build` calls `buildLinkAssets` from `styles.build.mjs` after the web build,
writing into `apps/web/dist` before copying public assets into the image. It also
makes the timer screen's script, `timer-screen.js` (`areas/timers/README.md`). The
asset-only command from the repository root is:

```sh
node apps/server/src/public/links/styles.build.mjs apps/web/dist
```

Signed-link pages follow the device's color scheme, unless the gym's own
background or card color sets light or dark. They load the gym's brand from
`/public/pages/theme.css`, which adjusts contrast in both modes, and
show the gym logo on a light tile. A waiver's text body is part of the page and
follows it; an uploaded waiver document, emails, receipts and PDFs keep a light
palette.

This uses the pinned web Tailwind version and shared design tokens, plus the
existing esbuild toolchain. Browser code is built separately, avoiding server
transpiler helpers in the browser. Generated CSS and JavaScript are not committed.
The stylesheet takes its classes from `page.ts` and `*.page.ts` files under
`public/`, `modules/` (the website), and `demo/` (the public copy prompt), plus the staff invitation page
`areas/staff/profiles.accept.ts` and shared footer `areas/health/build-label.ts`. A new public file that renders markup must be
named `*.page.ts` or added explicitly to the sources, or its classes get no CSS.
`pnpm dev` builds into the ignored `apps/server/public/` directory once at startup,
before starting the server and web watcher. After changing the link styles or
client script, rerun `node apps/server/src/public/links/styles.build.mjs apps/server/public`
or restart `pnpm dev`. From the repository root, using the pinned Node version:

```sh
pnpm dev
```

Rebuild and restart the development server after changing these assets. Production
never builds assets on request.

## Checks

`links.test.ts` exercises real PostgreSQL, production `createApp` registrations,
the real waiver and invoice-transition services, the existing webhook handler,
and fake storage/payments. It covers permission denials, cross-purpose/gym and
household isolation, replay, concurrent operations, expiry and revocation races.

With the separate `e2e` dependencies and their Chromium installed, run:

```sh
pnpm --filter @plaingym/server exec tsx src/public/links/tests/browser-check.ts
```

The bounded check verifies all four screens at 360 px and desktop in the light and
dark color schemes, each with an axe scan, 44 px controls,
PNG signature capture, two-document waiver and onboarding signing flows, tablet
clearing and inactivity reset, and saves screenshots
under the server's ignored `coverage/signed-links/browser` directory.
