<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Signed links

`createSignedLinksService` implements creation, metadata reads, sending, revocation,
token resolution, and single-use completion. Inject `scope` and `clock` for tests.
Every mutation and its redacted audit commit in one short gym transaction. Concurrent
completion and revocation lock the same link row; a second completion fails.
Revoking a used or already revoked link returns its metadata unchanged, without
writing another audit. A used link keeps its `used` state.

Creation returns a fresh 256-bit URL-safe token once. Only its SHA-256 digest is
stored. Get, list, revoke, and send return metadata without the token or digest.
The HTTP creation result and metadata responses use `Cache-Control: no-store`.
Creation and sending refuse expiries more than 90 days ahead, with an `expiresAt`
field error. Exactly 90 days is allowed; a past or present expiry is refused.

Announcement unsubscribe links use the same resolver and principal with one
member resource. They are created only by `issueUnsubscribeLink` in
`areas/announcements/unsubscribe.ts`; staff creation, send, metadata, revocation
and completion commands exclude them. Campaign recipient lists, tallies and
delivery also leave them out. Their 90-day, reusable preference page is described
in `public/links/README.md`.

`createMany(context, requests)` creates several links in one transaction, all or none,
and returns each `{ link, token }` in request order; `create` is the one-link case.
`createCardLink` creates the member portal's card link. It first takes an advisory lock
for the login and dates the link after the login's last one for that household, so
those links get creation times in the order they commit, whatever each process's clock says.
`createSignedLinksIn(tx, context, requests, now)` does the same inside a caller's
transaction (campaign creation). Every request is checked before anything is inserted:
one query per resource kind (households, invoices, waiver members, campaigns) and per
500 IDs, with waiver members locked in ascending ID order across the whole request. A
resource repeated in one call is refused first, with the contract's "may appear only
once" message. After that, the first failing request gets the error a one-by-one check
would give; a past expiry is found before any lookup. Request IDs are compared in
lowercase, as PostgreSQL compares UUIDs. Links and their `signed_link.created` audits then go in as two multi-row inserts
per 500 requests, with IDs ascending in request order. Rows, audits, tokens and digests
match one-by-one creation, except that every link and audit of a call shares one
`createdAt` / `occurredAt`.
`unusedBy(gymId, { householdId, purpose, createdBy, invoiceId? })` reads every link of
one login and purpose for a household (and invoice) that is neither used nor revoked,
newest first; the portal Checkout start uses it. With `inProgress`, it reads only links
that are also unexpired and either have a Checkout or were made less than 2 minutes ago
(`checkoutInProgress` in `in-progress.ts`): an older one without a Checkout belongs to a
start that died.

`resolve(gymId, token)` returns `active` with a `SignedLinkPrincipal`, or `not_found`,
`used`, `revoked`, or `expired`. When multiple conditions apply, used takes precedence,
then revoked, then expired, matching the campaign contract. Expiry includes equality.
An optional third argument, a pay link's Checkout receipt (`{ linkId, sessionId }`),
adds to a `used` result `processing: true` while that session's bank debit settles (on
an unrevoked, unexpired link), or `paid: true` once the invoice that session paid is
paid, partially refunded or refunded, which the return page confirms. Another
session's receipt adds nothing. With `{ withReader: true }` as the fourth argument, an
`active` result also carries `reader`, the locale of whoever the link was made for, read
in the same transaction from the link's own household; the `/api/links` routes use it.
The principal's resource fields are display metadata. Signed-link page handlers must
use `forHousehold({ kind: 'signed_link', gymId, linkId, now: clock.now() }, ...)`,
which reloads and verifies the actual link in its transaction. Recheck authorization
for each operation. Call `markUsed({ gymId, linkId })` only with a verified link ID
when completing its purpose; it rejects inactive links and returns safe metadata.

Email composition supplies `configureSignedLinkDelivery({ prepare })`, or injects a
`delivery` into the service factory. `prepare(gymId)` loads the gym's canonical origin,
name, member-email switch, translator, and an `Email` transport. Origins come from
trusted configuration, never an incoming request's Host or forwarded headers. The
preparation result must carry the matching gym ID. Delivery is unavailable until
configured; no credential is created in that case.

Send creates a fresh link, commits it, then emails the household's address using the
shared email layout. The URL is `/l/<token>` on the configured origin. The household
recipient helper (`areas/members/household-recipient.ts`, shared with billing
notifications and alerts) checks matching members' opt-out and deliverability flags;
waiver sends also honor the target member's flags. No member address is substituted for a missing household
address. Suppressed sends and transport failures that prove nothing was sent revoke the undisclosed credential
and return a generic unavailable error; a possibly accepted send keeps its link usable and returns the same error. Delivery reloads the persisted member-email
switch immediately before sending, after asynchronous preparation and rendering;
the prepared value cannot authorize a send after the switch is turned off.

Send refusals for email or text delivery keep their 503 (`unavailable`) status code and
carry one `details.reason` code: `household_email_missing` (the household has no valid
email), `email_disabled` (member email is turned off), `recipient_suppressed` (email
suppressed), `recipient_suppressed_sms` (the text recipient has no consent),
`delivery_unavailable` (delivery is not configured, the gym has no SMTP, texting is turned
off or has no provider, or the origin config is invalid), or `delivery_failed` (any other
delivery or transport failure, including the daily text cap or a changed phone). No reason, message, or log includes an
email address, phone number, token, or provider error text.

An invoice that is paid, voided or settled to zero after the link was minted, but before anything was sent, refuses with 409 `conflict` (`not_payable`, or `zero_invoice` for a zero amount) on both email and text, like one closed when the send began; an invoice gone mid-send answers 404 `not_found` on both. In each case, the undisclosed link is revoked and the send released first; if that cleanup fails, the send answers 503 `delivery_failed` instead.

`POST /api/links/send` requires `sendGeneration`, a UUID naming one send command: the client keeps it
while retrying and picks a new one for a deliberate resend. The delivery key is
`links.send.<purpose>:<household>:<generation>`, and its `email_deliveries` row is reserved and names
the link in the transaction that creates the link. A replay returns that link's current metadata and
sends nothing, once the first attempt was accepted or may have been (a crash mid-send counts); while
that attempt is in flight it is a conflict, and so is a generation reused for another resource. An
attempt that provably sent nothing revokes its link, and its replay creates a new link and sends again.
The expiry isn't part of the command's identity. Campaign sends and reminders have their own
occurrence reservations (`campaigns.README.md`) and don't use a generation.
The email transport runs outside transactions.

`channel: 'sms'` sends any of the four staff purposes by text. Omit
`recipientMemberId` for the household billing phone, or name a member of that
household. The separate recipient field leaves a waiver's resource `memberId`
unchanged. Email remains the default channel and refuses an SMS-only recipient.
For `pay_invoice` and `update_card`, the recipient must be the billing phone or
a member selected by `householdNoticePhones`: when the billing phone lacks a
stored number, a number that is current for the gym's country, or notices
consent, a consenting member at the billing email.
Other members are refused with `sms_payer_only`; onboarding and waiver links
still allow any consenting member of the household. Payer selection is checked
before minting and again after provider preparation at the delivery boundary.
The recipient must not be erased, must have notices consent, and must have a
phone that normalizes to its stored E.164 value. These checks run before minting,
in the same transaction. `MemberSms` checks consent, phone, the member-text
switch, and the daily cap again at the transport boundary. A household-bound
resolver also refuses a recipient moved out of the link's household during
provider preparation, immediately before the provider call. SMS needs no SMTP or
member-email switch. Texts use the same signed-link resolver, expiry and
single-use rules as email.

SMS uses `sms_deliveries` with key
`links.sms.<purpose>:<household>:<sendGeneration>`. Replay comes first; reserve,
link creation and remember commit together; the attempt runs outside the
transaction. The recipient participates in command identity. Accepted or unknown
attempts never send again; a definite non-send revokes the undisclosed link and
releases the reservation. An unknown replay returns `outcome: 'unknown'`.
Inject `smsDelivery` or call `configureSignedLinkSmsDelivery` with a
`prepare(gymId)` returning the trusted origin, matching gym ID, translator and
gym SMS resolver. Runtime composition supplies this independently of email.

For a positive invoice below the card minimum or off the currency step, send checks
the amount before minting and commits the new metadata record already revoked,
with creation and revocation audits. It emails manual-payment instructions without
a URL. Send refuses invoices other than open or past due before checking their amount.
Zero invoices refuse both sending and sharing before creating a credential: no payment is needed. Delivery still checks the invoice amount; if it omits a URL after
a concurrent amount change, send revokes that credential too. The manual preflight and
explicit revocation share `revokeSignedLinkIn`, including its row lock and audit.
Campaign creation can explicitly allow zero invoice records for delivery to skip and close.
The join service uses `allowZeroInvoices: true` only for an undisclosed association needed
to settle a free signup; staff create/share and send requests cannot opt into it.
