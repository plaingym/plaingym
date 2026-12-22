<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Core public pages

In the shared demo showcase, intake writes return the demo read-only reason. The
join, trial and drop-in scripts offer a private copy, show its queue position and
open it through the destination-host one-time sign-in exchange. Ordinary gyms
keep their existing form behavior.

The shared shell on `/join`, `/trial` and `/drop-in` (including their status
pages) shows the gym's address, public phone and public email when configured.
The address comes from Settings → Gym details, its country code shown as the
country's name in the page's language; phone and email come from
Settings → Website and remain public with the website switched off. Missing
channels are omitted; with no contact details at all, the page has no contact card.
Messages that send visitors to the gym (an unknown mat fee; trial and drop-in requests,
online joining or private lessons unavailable; a failed or limited request; a join that
can't be paid, was closed, ended, lost or left unfinished; changing a private lesson;
the waiver document's help, retry and unavailable texts; the "forms are busy" refusal
of the trial, drop-in, join and private lesson requests, also in its JSON body)
say to contact the gym only while it published a phone number or email address; without
either they say to ask at the gym instead (`contactKey` in `page.ts`, the `…InPerson`
messages).
`publicBrandingReader(scope)` is the same read in its own short transaction; the
signed-link pages use it. The trial and drop-in requests' refusal and the document
retry pages outside `/l/` read only the contact (`publicContactReader` in
`contact.read.ts`).
Its footer links `/join`, `/trial`, `/drop-in`, the portal and the source code,
and `/privates` while the gym has private lessons on (the request's enabled
modules, passed to `publicLayout` as `privates`).
Owner setup guidance lives in the admin Website section. `/api/public/config` includes these optional
fields in its gym branding projection; it never returns the rest of the website
settings. The join pages use the same projection.

Native join refusals before admission preserve typed details and show the original
field or service problems in a focused summary. After admission, a refusal asks the
visitor to contact the gym without submitting again; outages keep a 503 response
and unexpected faults go to the app's error handler. Join cleanup settles interrupted submissions that assigned
no memberships and reserved no discount uses without counting them as voids.
See [join.md](join.md) for the submission and cleanup rules.

The join can activate memberships while the first bank debit is processing. The
welcome page shows the processing notice while the invoice is in that state.
If the debit later fails, the invoice becomes past due and enters dunning. The
completed join keeps the welcome page and sign-in path while a membership from
the join remains live, or remains pending with a settled invoice. Once every
membership from a completed join is cancelled or removed, the return page shows
an ended page and sends no sign-in link.

`configurePublicPages` supplies the real waiver service, gym uploads, a staff
notifier and an optional `dropInFeeFor(gymId, tx)` projection: `createDropInFee()`
(`areas/settings/drop-in-fee.ts`) reads the gym's chosen drop-in charge type at its
current price on each page load, inside the config read's transaction (`tx`; a
provider must use it, since opening its own gym scope there fails as nested), and gives null (so the page asks visitors to check
the fee with the gym) when none is chosen or the charge type is archived. `createPublicStaffNotices`
queues trial and drop-in staff notices: pass its `publish` as `notifyStaff` and give
its `send` to the `public.pages.staff_notice` job through `configurePublicStaffNotices`.
`publish` runs after the intake commits and enqueues only the kind and member ID,
keyed `public.<kind>.staff_notice:<memberId>`, so no visitor details reach the jobs
table. The job reads the intake when it runs (an erased one sends nothing), resolves
the gym's mail through `prepare(gymId)` (including the demo outbox), and mails
`accounts.staffRecipients(gymId, ['owner', 'admin'])` one message each, in that
person's own language, else the gym's, never the
visitor. That fixed recipient list is what exempts the notice from the member-email
switch; any visitor confirmation must apply the switch. Each recipient has its own
durable send-state key (`infra/email/README.md`), so a retry reaches only staff a
definite non-send missed. The public pages hand `notifyStaff` identifiers only. These
core registrations work with every optional module disabled. Unconfigured services fail
closed. The public plan and join routes are separate contributions.

A gym's first 20 intake notices in an hour go one by one as above. `publish` counts
them per gym and clock hour with the shared intake counters (`counters`, else the
runtime's, else this process's own); a counter that can't be written counts as within
the 20, so an intake never loses its notice. Later intakes in that hour send none, and
the first of them queues one `public.pages.staff_digest` job for a minute past the end
of the hour (keyed by gym and hour), so an intake counted in the hour's last moments is
in it. Their count is kept three days, longer than the digest's retries, so a digest
that runs late still finds it. It tells each owner and admin, in their own language, how many
more arrived, with a link to the leads list on the gym's origin (`prepare` returns it),
and never names a visitor. Each recipient and hour has a send-state key, so a retried
job sends no second digest. The intake limits are unchanged and nothing is refused
because of the count.

An ordinary install without SMTP skips staff mail while still recording intake:
`prepare` returns null and the job completes quietly. Publication or notification
failures are logged with the request ID and safe error metadata, never visitor
details; visitors still receive the same successful response after their record
commits.

`createRootRedirect` is core's `GET /`: it sends visitors to `/portal` unless the
gym has the website module on, when it hands the request on to the module's home
page (`modules/website/README.md`). It is mounted before every other route.

`publicLayout` is the Hono JSX shell for core pages. It escapes gym and document
text, uses `t()`, keeps `/source`, and serves only same-origin assets under a strict
CSP. The join, trial, drop-in, signed-link, staff invitation and sign-in email
confirmation pages follow the device's color scheme, as does the demo landing
page; a waiver's text body is part of the page and follows it. The public
website, uploaded waiver documents, emails, receipts and PDFs use a light palette.
CSS reuses the signed-link Tailwind asset. `/public/pages/theme.css` serves the
gym's validated brand (`theme.ts`, **Brand tokens** below). In light mode it
darkens a pale primary color as needed for 3:1 contrast against white for primary
fills and checked controls. In dark mode a saved color with less than 7:1 text
contrast on the page or card background is brightened in its own hue to 7:1, so
it doesn't look muted; a color already at 7:1 or more is used as saved. Each mode picks a
contrasting button foreground for its rendered color. The saved brand color
stays as configured.
Core public pages and signed links show the logo on a light tile.
Logos are streamed through the gym upload wrapper; foreign keys and SVG are refused.
Core pages address logos by a short hash of their immutable upload key, so unrelated
settings saves keep the same URL and replacing the logo changes it.
`/public/pages/logo/{version}` accepts only the current key's hash, and matching
images carry `Cache-Control: public, max-age=31536000, immutable`.
### Brand tokens

Beside its logo and primary color a gym may set, under **Settings → Gym details →
Brand** (`gymBrandingSchema`, `@plaingym/shared/brand`): an accent color
(headings and soft highlights), a background and a card color, heading and body
fonts, corner rounding, a light or dark look for its display screens, and a
display background image. All are optional; a gym with none of them looks as it
does with its primary color alone.

A background or card color must read under one of the app's two palettes (all
their text colors at 4.5:1) and both must use the same one, or the save is
refused. Choosing one makes the themed pages light or dark for everyone,
whatever the device prefers. The primary and accent colors are never refused:
they are adjusted as above until they read.

`/public/pages/theme.css?screen=page|display|app` builds the stylesheet from the
saved values: `page` for core public pages and signed links, `display` for the
gym's displays and timer screens (which follow their own light or dark setting
and show the background image, mostly washed out), `app` for the member portal
and the kiosk. The `app` stylesheet is empty until the gym sets a token beyond
the primary color. The staff admin and the public website don't use these tokens.

A heading or body font is one of the bundled ones
(`apps/server/src/assets/brand-fonts/`, served from `/public/pages/fonts/{file}`)
or a WOFF2 file uploaded to the website design (`upload:` and the start of its
hash). Saving copies a newly chosen file into the gym's brand folder, which
`/public/pages/brand-font/{version}` serves without sign-in, cached as immutable,
only while the brand names it. The display background is uploaded and removed by
`POST` and `DELETE /api/settings/display-background` (`settings.manage`; PNG,
JPEG or WebP, up to 2,000,000 bytes) and served from
`/public/pages/display-background/{version}`, which, like the logo, needs no
sign-in and answers only the current image of the gym the hostname names.

`publicBrowserScript` is standalone browser JavaScript, with no server bundler
helpers, hydration or build entry point. Native POST forms also work: signature PNG files
replace the canvas when JavaScript is unavailable.

Trials create an independent prospect and household and notify staff. Public
requests never look up or modify an existing household by email, link a login,
change a membership, or return member/account IDs. A matching email receives the
same status, body, headers and confirmation page as a new address. Staff reconcile
duplicate intake records after contacting the visitor.

Every public form refuses a date of birth in the future or before 1900-01-01.

The trial, drop-in and join JSON routes take an optional contact `address` only in
the household address shape: `line1`, `line2`, `city` and `region` up to 200
characters, `postalCode` up to 20, and `countryCode` as two capital letters; any
other key is refused with 400. The native forms send no address. Applicant and
contact names and the phone number are refused when they hold a control character,
a line or paragraph separator, or a bidirectional embedding, override or isolate
(U+202A to U+202E, U+2066 to U+2069); right-to-left text without them is accepted.
So are a join or drop-in waiver signer's name (over 200 characters is also refused)
and a guardian's relationship (over 100), and the drop-in step checks them before
it signs anything. Both drop-in forms and the private lesson page check their
signers before admitting, so a refused signer leaves no admission behind: the
native `POST /drop-in` form checks them itself and passes them to the admission,
and the browser drop-in form and the private lesson page send them to
`POST /drop-in/signatures` as `signers` (one per signature, in order), which
refuses a bad one with 400 before it records or reserves anything. The admission
also refuses a `self` signer for a visitor under 18 by the gym's local date
(the admission requires a birthday) with the guardian error, "A guardian must sign for this
member", before it records or reserves anything. The browser drop-in and private
lesson forms show a message naming the signer fields for either refusal (and for
the same refusals from the signing step), instead of the generic failure, and
mark the signer fields the refusal names (below). `signers` is optional: an admission without it (a drop-in or private
lesson page loaded before the field existed) is admitted as before, and its
signers are checked when it is used. The staff notice collapses any run of
whitespace in a stored value to one space, so each value stays on its own line.
Staff reads show a stored household address that doesn't parse as empty rather
than failing the list.

## Fields of the sign-up forms

The join, trial, drop-in and private lesson forms mark only their optional fields in
their labels, in the server's HTML (`optionalLabel` in `page.ts`). The other typed
fields and each document's consent box carry `required`, and a select or radio choice
always has a value. A guardian's relationship says it is required for guardians, and a
signature image file is offered as the alternative to drawing. A field has one name
on every form; the trial and drop-in forms put headings over the participant's and
the contact's fields.

Their scripts share `fieldScript` (`browser.ts`). It replaces the browser's own
bubbles, which still apply without the script, and before posting anything checks
the required fields (text of only spaces counts as empty), the email address by
the server's own rule, dates, a chosen time, each signature, consent and a
guardian's relationship. Each wrong field gets a message under it, `aria-invalid`
and `aria-describedby`; the first takes focus, what was typed stays, and the
summary above the submit button names the marked fields. Editing a field removes
its mark, as do filling it from the contact name on the join page and choosing
another date or lesson type for a mark on the times.

A 400 to one of these posts names the fields it refuses in `details.fields`, as
paths of the request body (`contact.email`, `member.dateOfBirth`,
`members.0.signatures.1.signer.name`; a path ending in `signer` or `signers.N` is
a child who needs a guardian to sign). The join service names its own, and
`namesRefusedFields` (`refused-fields.ts`) adds them to a refusal without details:
from the route's schema, or else from the applicant and signer bounds. It reads
only what was sent, never names the hidden honeypot field, and leaves the status
and message as they are. The scripts mark those fields, and the phone or discount
code that `sms_phone_required` or `code_refused` is about. The summary keeps a
refusal's own message where it has one, names the marked fields otherwise, and is
the generic one only when no field is named. The line above the button takes an
error's look (`data-refused`, styled by `feedbackClass`) for a refusal only, never
for the progress message.

Without the script, a refused `POST /trial` or `POST /drop-in` answers 400 with the
same form again: what was typed is filled back in (escaped; never the hidden field),
each refused field has a message under it, `aria-invalid` and `aria-describedby`,
and a focused summary above the fields names them (`intake.form.ts`). A page can't
keep a chosen file, so the drop-in form asks for the signature again, and signer
details and their messages return only to the document and version they were typed
for. When the documents changed, the summary says so. A body that
isn't a form, and a drop-in whose documents can't be listed, get the generic
refusal page.

Drop-ins first review every current template. `POST /drop-in/signatures` validates
the applicant, honeypot, template versions and bounded PNGs before creating a
prospect admission. It uploads each image through the waiver service (including
the persistent demo admission cap), returning only the image capabilities needed
by the public drop-in contract. These keys must remain private. The final
`POST /api/public/drop-in` accepts only images for that public intake, with exactly
matching applicant and contact details. It never signs for an enrolled household.
After every immutable waiver has been signed, the prospect becomes a visitor.
Replaying the same final request reuses the original signatures and visitor.
An admission stays open for 24 hours. The nightly `public.drop_in.cleanup` batch
job removes expired, unsigned, unchanged prospects, their households and automatic
new leads, and marks their signature images for the storage module's deferred
sweep. Storage runs outside transactions. A durable cleanup marker permits retry
after a storage failure; other admissions are still processed. Completed visits,
partially signed waivers and records changed or followed up by staff are kept,
including their images. An unsigned expired prospect cannot submit even before
cleanup runs. A partly signed prospect can finish after the window, including
after cleanup retains it, only with an already signed image from that admission
and the same applicant and contact details. An unsigned or unrelated staff image cannot extend
the window. Completed visits can still replay their final request. Admissions grant no portal
access or membership. No payment provider, invoice or card operation runs.
The fee is informational and is collected by staff as a one-off charge. If no fee
is configured, the page directs the visitor to ask the gym; it never assumes zero.
The price is the charge type's catalog price, followed by "+ tax" when a tax rate
attached to it is active, exclusive and above zero (`plusTax`); no total or tax amount is shown.

Submission and upload budgets are separate, each ten per gym/IP per fifteen
minutes, shared across JSON/native forms, enforced before validation. They are
counted in PostgreSQL by the trusted client address, with IPv6 grouped by /56;
IPv4 and mapped IPv4 retain their individual address. Every app process shares
one window and a restart keeps it (`core/rate-limit-store.ts`). Whole requests are limited
to 1 MiB, each image to 256 KiB, and a visit to eight templates. Responses containing
intake data use `no-store`.

New trial, drop-in and join admissions share per-gym ceilings of **10,000
participants and 1 GiB of decoded signature images per fixed UTC hour**, plus
**4 GiB of decoded signature images per local calendar day**. The daily window
resets at the gym's local midnight, including daylight saving changes. A family
join counts each participant; decoded images round up to KiB per admission so
the integer counters represent the full allowance. Typical drawn signatures need
much less space than the maximum-size PNGs. The daily limit bounds repeated
uploads before abandoned admissions are cleaned up; reaching it closes new image
admissions for that gym until its next local day. Trials without images can still
use the remaining participant allowance.

Join and drop-in reserve only after applicant, plan/readiness, template and image
validation (and join's signer and code validation), before record creation and
storage. One PostgreSQL transaction reserves participants and both byte windows;
a refusal rolls every increment back, leaving room for smaller requests and
trials. Failed work after reservation keeps its allowance until each window ends
(a private lesson booking's prospect is the exception, below).
All processes and restarts share these counters. A ceiling refusal returns 429,
the page's busy-form text and `Retry-After` until the exhausted window ends, and
logs `public.intake.ceiling_reached` once per gym/resource/window per process,
with only identifiers and counts. A counter write failure returns 429 with the
short busy-retry text, `reason: busy` and `Retry-After: 1`; a database outage follows
normal error handling. Finishing an existing drop-in or join spends no new
admission/byte allowance, so a flood cannot close an admitted visitor's form.
Drop-in and join cleanup share the durable claim/storage/completion helper in
`admission.cleanup.ts`, reusing a successful storage lookup for the rest of the run
(the next candidate retries a failed one) and retaining staff work
under the same household/member locks as the eligibility checks. Neither waits for a
member another transaction holds, such as a waiver link being created: that drop-in or
join is left for the next run (logged as `public.drop_in.member_busy` or
`public.join.member_busy`).

`/privates` (`privates.ts`, `privates.page.ts`, `privates.routes.ts`,
`privates.browser.ts`) books a private lesson for anyone, member or not, and
exists only while the gym has private lessons on (404 otherwise). It lists the
lesson types with every instructor's price, loads a day's open times
(`GET /api/public/privates/open-times`), and books through the private lesson
booking service as a visitor (`booker.kind: 'public'`). With waivers asked for,
the page runs the drop-in waiver review and `POST /drop-in/signatures`, and the
booking carries those images: every current template must be accepted (else
409 `waivers_required`, nothing held), and `completeAdmission` (the helper
`/drop-in` also finishes with) signs them and makes the admission a visitor,
audited `public.privates.received`, without the drop-in staff notice; its
`drop_in` lead becomes a `private_lesson` one (audited `lead.updated`) unless
staff changed the lead first. Otherwise `prospect` makes a new prospect
household and member with a `private_lesson` lead, as the trial intake does. It
follows the intake rules above: the shared submission budget, the per-gym
participant ceiling, 1 MiB requests (413 above), the applicant bounds,
`no-store`, and no answer that tells a known email apart. The start is checked
open before any record is made, and the same request ID returns the first
booking only for the same details. The prospect's intake writes the request ID
and the new member to `public_requests` in its own transaction (the intake audit
still records the request ID, as history only), and a repeated request looks it
up there by its index, never in the audit log. An intake that an earlier release
recorded only in its audit (while an install was rolled back) gets its row from
the audit catch-up (`requests.catchup.ts`) within 15 minutes of upgrading again,
unless its member is gone or erased. Erasing or deleting the member
removes its row, so a later request with that ID makes a new prospect. Requests
sharing one ID take turns on a transaction lock, so two
at once make one prospect and the second replays the first's booking; the
ceiling's counter lives outside that transaction, so the second gives back the
participant it reserved. A request ID whose earlier prospects staff since
erased or changed (and that no booking holds) makes a new prospect; any update
of a prospect's member or household row counts as a change, also one that keeps
its details (a status or a PIN set by staff, an SMS STOP reply), while adding or
removing a tag does not. While an earlier one is as its intake made it, details
that no earlier prospect under its ID holds get 409 `request_id_reused`; every
earlier prospect under the ID is read, however many there are. When the
booking service then refuses (a time taken under the instructor's lock, a
lesson type the instructor no longer teaches) or the Checkout can't start, the
answer sets a signed visitor cookie (`plaingym_privates_visitor`, HttpOnly,
15 minutes) naming that prospect; the next booking from that browser reuses it
when it is still a prospect this page made with exactly the same contact and
student details (no new household, lead or intake participant), else makes a
new one, and a booked answer clears it. A signed booking cookie (two hours, like `/join`'s) lets
`/privates/return` show "confirming" until the payment is recorded and lets
`POST /privates/release` free the visitor's own hold at once;
`/privates/released`, where Checkout returns on cancel, never releases on a
`GET`. `/privates/cancel/{token}` checks the booking confirmation's cancel
link, shows the lesson and cancels it as its booker before the cutoff;
afterwards it says to contact the gym. `privates.test.ts` covers these against
PostgreSQL; `privates.mobile-check.mjs` renders the pages in Chromium at 360 and
1280 px, light and dark, for touch targets and axe.

Composition requires the runtime to call `configurePublicPages` with its existing
waivers, `uploads.forGym`, gym mail and staff recipients. The fee resolver should
read an explicitly selected charge type; there is no implicit name-based mapping.
That same call configures cleanup; the existing public area jobs register its
nightly batch schedule. No separate runtime registration is required.
The drop-in and join signature admission schemas and routes live in the shared
public contracts. The services still validate the decoded PNG and enforce the demo
signature allowance before storage.

`pages.test.ts` exercises real PostgreSQL and the production route registrations.
`mobile-check.mjs` renders the real pages and shared assets in Chromium at 360 and
1280 px, checks touch targets and axe, and submits drawn and file signatures.

The three browser checks (`mobile-check.mjs`, `join.mobile-check.mjs` and
`privates.mobile-check.mjs`) serve the pages with stand-in services, so they need
no database. The End-to-end workflow runs them on every run of its suite, after
the first shard's specs. To run one yourself, install the `e2e` package and its
Chromium (`pnpm --dir e2e install --frozen-lockfile`,
`pnpm --dir e2e exec playwright install chromium`), run `pnpm generate`, then
`pnpm --filter @plaingym/server exec tsx src/public/pages/mobile-check.mjs`.

## Language

The pages are written in the request's language
([`docs/architecture.md`](../../../../../docs/architecture.md#languages)): a visitor's
switcher choice, else a signed-in person's own language, else the gym's, with
`<html lang>` set and dates, times and prices formatted in that language with the
gym's country. While the gym's language switcher is on, each page's footer lists
the shipped languages as plain `?lang=` links, with no script
(`public/language.page.ts`); a page answered to a form post links to the address
that shows it again, and has no switcher where no address does (a join that failed
after its admission, and a private lesson's cancel answer, whose outcome only that
answer shows). What the gym typed (its name, plans, classes, waivers) is
shown as typed. A visitor who chose a language with the switcher has it saved on
the member and lead that a join, trial, drop-in or private lesson booking creates;
otherwise those follow the gym. The sign-in link a join sends and each staff
notice are written in their reader's own language, else the gym's. The lines a
join writes into its first invoice (the sign-up fee, the family discount) are in
the gym's language, as the charge runner writes the household's later invoices;
its refusals are in the visitor's.
