<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Portal household, billing and waivers

Member reads include SMS phone validity, normalized phone and independent notices
and announcements consent timestamps and sources. `PUT
/api/portal/members/{memberId}/sms-consent` gives or withdraws either choice with
the current revision. It uses `sms_consent.manage` and the profile-edit rule: the
member acts for themselves; a payer may act for a child they manage, never another
adult or a member with an unknown birth date. An adult non-payer sees
only their own phone and choices, and may change those choices. Phone edits remain
payer-only. `PUT /api/portal/household/sms-consent` uses `household.manage` and is
payer-only, changing the billing phone's notices choice. Neither route accepts
a household selector. Both cross the household boundary before any write.
Changing a phone clears its consents atomically. The screen explains why an
invalid phone cannot be opted in; each choice can be withdrawn in one tap.

`PUT /api/portal/members/{memberId}/leaderboard` (`{ hidden, revision }`) keeps a
member off the gym's check-in leaderboard or puts them back, and
`PUT /api/portal/members/{memberId}/leaderboard-photo` (`{ showPhoto, revision }`)
opts the member's photo in to showing on it or out. Both use `leaderboard.self` and
the manage check below (`requireManaged`), both ways: an adult decides for
themselves, and the payer for each child of the household. A payer's request for
another adult, and a child's own login's request, are 403, so an adult's own hide
sticks; a member outside the login's scope is 404. After the check the members
service writes the flag with the revision check and a
`member.leaderboard_hidden_changed` or `member.leaderboard_photo_changed` audit
(`changeSource: 'portal'`); the same choice again writes nothing. Member reads
report `leaderboardHidden` and `leaderboardPhoto` from the household query. The
household page shows both switches only while the gym's leaderboard is on, and a
member this login doesn't decide for (`manageable: false`) with their choices but
no switches.

`PUT /api/portal/members/{memberId}/language` (`{ language, revision }`) sets a
member's own language: a shipped pack's tag, or `null` to follow the gym's. It
uses `language.self` and the same manage check: an adult sets their own and the
payer each child's; a payer's request for another adult, and a child's own
login's request, are 403; a member outside the login's scope is 404. While the
gym has the language switcher off it is 403, and the portal hides its language
controls (staff still set languages on the member page). The members service
writes it with the revision check and a `member.language_changed` audit (no tag, only
`changeSource: 'portal'`); the same choice
again writes nothing. When the login saves its own member's language (null, the
gym's default, included), the answer also expires the browser's `lang` cookie and
`lang_choice` mark, so the next page follows the saved language rather than the
switcher's earlier choice. Member reads report
`language` from the household query, and `leadLanguage`, the language that
member's own lead chose on a public form (null when none), which both language
controls name on their gym default option: it counts as the member's language for
notices while none is saved (at an address or phone several members share,
`addressLanguage` decides, as it does for a saved one; `areas/members/README.md`).
The account menu in the portal's header
offers the login's own member's language when the login decides it, and reloads
the portal in it (a child's own login gets no choice; a payer who isn't on the
roster switches like a visitor, through `?lang=`); the household page offers each
member the login decides for. Both name a saved tag that no pack has by that tag,
and keep it until another is chosen. With none saved and a browser choice in
another language than the gym's, the account menu shows that choice as the current
one, an option of its own marked "this browser", so the plain language can be chosen
to save it, or the gym's default to clear it.

`GET /api/portal/context`, which the portal reads first after a sign-in, settles
the browser's choice while the gym has the switcher on. When the login's own member
has a listed language saved, it wins: the `lang` cookie is expired, also for a
child's own login (`preferSavedLanguage`, which the shell bootstrap applies too; a
request asking with `?lang=` keeps it; the web app repeats the `?lang=` a page started
with on every later context and bootstrap read, so the page holds its language until it
is reloaded, except that a password sign-in forgets it; the next load without `?lang=`
shows the saved one). With none saved, a choice made with the
sign-in page's switcher (the `lang` cookie and the `lang_choice` mark naming the
same shipped pack) becomes the member's own (`changeSource: 'sign_in'`) when the
login decides for that member (the same manage rule; never a child's own login),
and both cookies are expired. Any other `lang` cookie, such as a `?lang=` link's,
stays in the browser and saves nothing. A failure is logged and never refuses the
answer.

The context also says whether the gym keeps credentials for members
(`memberCredentials`: a type members hold, not archived and not restricted, read
through `forHousehold`), which the portal menu uses to list its Credentials page.
A failed read is logged and answers no, never refusing the context.

These portal routes act for the household chosen with the session
(`auth.md`). No request body, query or parameter selects a household. Each route
declares its member permission, `createPortalAuthorization` reloads the login's
role, and every read goes through `forHousehold` with the user's identity, so a
revoked login or a resource outside the household returns not found.

Within a household, the payer sees every current member, the household's contact
details, invoices, receipts and saved cards. An adult who is not the payer sees
only their own profile, memberships and waivers; every other route answers 404
for them, as it does for other households, other gyms, staff and devices.

## Household and profiles

`household.ts` serves the household (`GET /api/portal/household`), its current
members (`GET /api/portal/members`), one profile and that member's memberships.
Payers may edit the household's name, email, phone and address, their own
profile and children's profiles. `payerMayActFor` decides whom a payer acts for,
for profile edits and waiver signing alike: their own member, and members whose
recorded date of birth makes them under 18 in the gym's timezone. An unknown date
of birth proves nothing, so such a member is refused, as is any other adult; a
payer's edit to one returns 403. Member-only logins need a recorded adult date of
birth, so an adult with their own login is always refused. Edits run through the members
service, which checks the revision, refuses erased profiles and writes the audit
event with the member's user ID.

Membership state, the billing day, family discount, status, email preferences,
medical notes and check-in credentials are not editable here: the request
schemas reject those fields and no portal route changes a membership. A profile
update may only repeat the current photo key; photos change through their own
routes (below).

## Photos

`POST /api/portal/members/{memberId}/photo` (`{ revision, contentType, base64 }`)
uploads or replaces a member's photo, and `DELETE` on the same path
(`{ revision }`) removes it. Both use `photo.self` and the manage check: an adult
decides for themselves only, and the payer for each child of the household. A
payer's request for another adult, with or without a login of their own, and a
child's own login's request are 403; a member outside the login's scope is 404.
`managesMember` and `householdAdult` in `household.ts` hold the rule, which the
service's `requireManaged` applies after the household check. Adulthood is the
leaderboard's rule: a recorded date of birth decides (18 or older in the gym's
timezone); without one, a member is an adult when a payer login of the household
is linked to them or they are the household's only member, so an undated member
in a larger household with no payer login of their own is managed by the payer.
The household facts the rule needs come from `createHouseholdAdultFacts`
(`areas/members/household-users.context.ts`), an authorization read like the
login context.

Uploads keep the staff upload's file rules (`validatePhoto`: PNG, JPEG or WebP
by its signature, at most 512 KiB; the page resizes with `resizeMemberPhoto`
first) and its storage path (`createMemberPhotoService`): the member's revision is
checked, the old file is released, and each upload or removal writes
`member.photo.updated` or `member.photo.removed` with `changeSource: 'portal'`. A
wrong type or an oversized file is 400, a stale revision 409. In the demo the
gym's uploads are `DemoUploads`, so both routes answer 403 before the file is
examined. Until the runtime calls `configurePortalPhotos({ uploadsFor })` the
routes answer 503.

`GET /api/portal/members/{memberId}/photo` (`profile.read`) returns the image
bytes of a member the login may read, through `forHousehold`, with
`Cache-Control: private, no-store`; it is declared in `household.routes.ts`
rather than as a JSON contract. A child's own login sees its photo this way, and
the page shows it without the control. Member reads (`profile` and the payer's
list) carry `manageable`, the manage check's answer for the login, so the page
offers the control only where the server accepts it; photo answers set it too.

A contact saved by staff without a relationship is shown as `-`, because the
portal contract requires a relationship; saving `-` stores no relationship.

## Billing

Only the payer reaches `/api/portal/invoices*` and `/api/portal/payment-methods*`.
Lists exclude drafts and revoked cards.

Paying an open or past-due invoice and updating the card reuse the signed-link
Checkout (`areas/billing/signed-link-checkout.ts`). The route mints a single-use
`pay_invoice` or `update_card` link for the household, created by the payer and
valid for a day, and starts that link's Checkout. The token never appears in a
response body or in the Stripe return URL. It is sealed into the same HttpOnly
receipt cookie that `/l/*` uses, so Stripe's return to `/l/return` reopens the
link's page, which confirms the result and can recover a missed card webhook; once
the link is complete the return redirects on to `/portal/billing`. If
Checkout cannot start, the link is revoked. Once a new Checkout starts, the
login's earlier unused links for the same purpose (and invoice) are revoked, so
only the newest stays usable; a payment or card completed in an older Checkout
is still recorded from the webhook. Customer creation, the card-saving
rule for cycle and assignment invoices, Checkout reuse and expiry, and webhook
completion are the signed-link behavior (`public/links/README.md`). Invoice state
changes only when the webhook or a verified return records the payment through
the invoice transitions; cards are written by the shared idempotent card writer.

`GET /api/portal/invoices/{invoiceId}/receipt` renders a PDF receipt for a paid,
partially refunded or refunded invoice and returns a five-minute link. It names the
gym, the invoice number, the payment date in the gym's timezone, each line and the
total, and shows the successful refunded amount and refund status. Refund totals
join payments to the household's invoice through `forHousehold`; pending, failed
and canceled refunds do not count. Gyms have no locale setting, so money and dates
use English formatting, as the signed-link pages do. The PDF is stored under
`<gymId>/receipts/` and marked deleted at once, like waiver PDFs, so the upload
sweep removes it. Demo sandboxes instead cache one generated PDF per receipt
content, capped at 1 MiB, until sandbox cleanup. Once a sandbox holds 64 cached
receipt copies, a new receipt is served from a fresh copy marked deleted at
once, and repeat downloads of the same content within five minutes reuse that
copy; sandbox cleanup removes them. Only digest-named copies count toward the
64. General uploads stay disabled.

## Waivers

The self routes (`/api/portal/waivers*`) cover the login's own member; the
household routes (`/api/portal/household/waivers*`) list every current member
and need the payer. The payer signs for themselves and, as guardian, for
children (`payerMayActFor`); anyone else, including a member with no recorded date
of birth, signs from their own login or at the gym, so a payer's upload or
signature for them returns 403. The waiver service's own guardian rule is
unchanged: a member with no recorded date of birth signs as a guardian, even from
their own login. Each lists pending documents (the latest version of each
family that is not retired and not yet signed by that member) and signed copies,
uploads a signature image, signs, and returns a signed PDF link. Members never
set an agreement's commitment end date: a portal signature that carries one is
refused with 400, and staff record the term when they sign for a member.

The signed list reads one page of signatures in SQL, and pending documents read
only which of the current templates each member signed, so neither loads the
signature history. Uploads and
signatures check the member against the household first, then call
the waiver service, which validates the image, the current template version and
the guardian rule and stores one immutable snapshot. A replay with the same image
returns the stored signature; changed details are refused.

## Runtime

`configurePortalBilling({ checkout, receiptKey, uploadsFor })` takes the runtime's
signed-link Checkout, the signed-link receipt key and the gym's file storage.
`configurePortalWaivers(waivers)` takes the configured waiver service. The
household routes need no configuration.
