<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Waivers and agreements

User-facing validation and conflict messages use `locales/<language>/waivers/validation.json` through `messages.ts`,
in the request's language. A signed copy's PDF labels are in the signing member's language, else the gym's, whoever
downloads it; the template's own text and the recorded names and dates are as signed.

`createWaiversService({ uploadsFor, documentDelivery?, clock?, scope? })` manages versioned templates,
signature uploads, signing, signed-copy reads and PDF downloads. All changes are
audited without copying names, document text, IP addresses or signature bytes into
the audit log. The image is stored through `Uploads`, never in the database.

Template names identify families. Version one is their permanent lock anchor;
publishing appends a version after checking `expectedVersion`. Retirement marks
only the latest version. Lists select the latest version before filtering, so an
old version cannot reappear. Name and kind cannot change within a family.
Create and publish reject unsupported template characters with their visible
characters and Unicode numbers. They trial the actual PDF layout and size bounds,
reserving two pages for signing details, before storing a template version.

Signing locks the member against erasure and the template family against edits.
The complete snapshot is stored as serialized `text` and hashed as UTF-8.
No signature update path exists; the database also denies updates. PDFs verify
the stored bytes and image digest and never read the live template or member.
Text copies put SHA-256 of those exact stored bytes on every page. Uploaded PDF
copies retain the original pages without stamps and append the generated signing
details and snapshot SHA-256 footer.
Signing checks an uploaded document's stored size and hash as it streams, never holding
the whole document, and preflights only its signing details page outside a transaction;
text templates preflight their full layout.
The original PDF was validated at publication and is merged only for download. Signing then locks and
rechecks the member, current template and idempotency key before insertion. A
failed render or a change during preflight leaves no new signature. Missing
glyphs in member/signer names render as visible replacements; they do not prevent
signing. The stored names and hash are unchanged.

Members under 18 on the gym's local signing date require a named guardian and
relationship. An unknown birthday also requires a guardian. Every signing path
(staff, portal, signed link and the public forms) refuses a signer name over 200
characters or a guardian relationship over 100, and either one holding a control
character, a line break or a bidirectional override or isolate, before it stores
a signature. Both drop-in forms and the private lesson page check these, and
the guardian rule (a visitor under 18 needs a guardian signer; these forms
require a birthday), before admitting their visitor, so a name, relationship or signer kind
refused this way leaves no admission behind: the native drop-in form checks
the name and relationship itself and passes its signers to the admission, and
the browser drop-in form and the private lesson page send them with the
admission. An admission without them (a page
loaded before they were sent) is admitted as before, and its signers are
checked when it is used. An agreement can
capture `commitmentEndsOn`, an optional local calendar date, in the snapshot;
this records the agreement and does not mutate or enforce a membership term.

The image upload binds its immutable key to a gym and member. PNGs are capped at
256 KiB and 1200×600 pixels; headers, chunk CRCs and bounded decompression are
checked. Unknown ancillary chunks are skipped; unknown critical chunks fail.
Text chunks (`tEXt`, `zTXt`, `iTXt`) are limited to 8 KiB each and animated PNGs
(`acTL`, `fcTL`, `fdAT`) are refused, because the PDF renderer's PNG reader reads both.
Signing checks the image digest, then rechecks member/template state in
a short transaction. Storage and rendering occur outside transactions. Retrying
the same image and signing details returns the original signature; reusing that
image with different details conflicts.

Demo signing admits validated signature PNGs through a dedicated waiver operation;
general visitor uploads remain disabled. Before storage, each upload reserves an
audited admission under the gym row lock. A sandbox allows 64 signature-image
admissions over its lifetime (at most 16 MiB of PNG data), shared across members
and app processes. Invalid or unauthorized requests consume none; failed or
abandoned writes retain their admission until sandbox deletion. This keeps retries
and concurrent requests bounded without holding a transaction open over storage.
Normal installs have no demo admission cap.

Downloads expire after five minutes. Rendered PDFs are tombstoned immediately
for the normal deferred storage sweep, so generated copies do not accumulate
indefinitely. Existing signed URLs remain usable until expiry. Signature images
are marked for deletion by the member-erasure service. The daily
`waivers.signature-images.sweep` job (batch lane) also marks unsigned images
older than seven days, including those of removed members, which no signature
can reference. Referenced images are always retained. Signing records an image claim under
the member lock before rendering; that claim grants a fresh seven-day grace period.
Cleanup takes the same lock, checks for signatures and recent claims, then records
a durable deletion decision before calling storage outside the transaction.
Signing rechecks this decision before insertion, so a cleanup that won the lock
cannot leave a new signature pointing at a deleted image. A failed storage marker
does not stop the run for the other images, and retries on the next run; abandoned signing claims expire after seven days.
The claim (its latest time) and the deletion decision (kept once made) are gym markers in `gym_markers`
(`waiver.signature_image.claimed`, `waiver.signature_image.deleted`), each with an audit row of the same name as
history; the rules read only the markers, so a deleted image is never claimed again whatever happens to old audit
rows. These markers contain only image UUIDs, with no signature bytes or personal data.
A claim or deletion that an earlier release recorded only as an audit row (while an install was rolled back) becomes a
marker through the audit catch-up (`areas/health/markers.catchup.ts`), within 15 minutes of upgrading again.
Physical removal uses the existing backup-aware storage sweep.

Demo downloads reuse one immutable PDF keyed by the signature image, keeping the
same JSON response and five-minute signed URLs. The demo upload wrapper refuses
all ordinary puts; its waiver cache can create that copy. Concurrent requests
share a render, and later requests (including after a restart) only read storage.
If the cached PDF upload failed and left no stored copy, each download falls back
to a fresh copy marked deleted right away. This costs up to about seven storage
writes per download, still bounded by ten downloads per gym per minute.
The cache stays until image erasure also tombstones its PDF, or sandbox cleanup
removes the gym. Erasure during rendering prevents a fresh link and tombstones any
copy written in the meantime. Production downloads still render and tombstone a
new copy each time. The PDF route allows ten demo requests per gym per minute
across all client addresses, before storage reads or rendering. This uses the
process-local route limiter; deployments with several app processes need a shared
limit to retain the same total budget.

## Composition

`document-delivery.ts` exports `createWaiverDocumentDelivery({ key, originFor,
uploadsFor, clock? })`. Pass that service as `documentDelivery` when composing
waivers. The key must be stable across processes and restarts and derived for this
purpose; `originFor` must give the gym's canonical HTTP(S) origin. The area
registrations mount its download route. Without this option, document uploads and publication
are unavailable; text templates continue to work.

The app's body limits (`defaultBodyLimits` in `core/body-limit.ts`) allow
`/api/waivers/template-documents` up to `documentByteLimit` from
`infra/pdf/document.ts` (10 MiB), and a composition passing its own `bodyLimits` must
keep that entry: the default 1 MiB cap would reject larger documents before
the waiver handler. Like other large uploads, this route requires a valid `Content-Length` and refuses transfer
encoding before reading the body. A PDF over the limit is refused with the reason `too_large`, which the admin words
in the page's language.

`configureWaivers` also configures the prewired daily image-sweep registration.
`core/runtime.ts` calls `configureWaivers({ uploadsFor: uploads.forGym, clock,
documentDelivery })` (the delivery key is derived from the install's encryption key)
before serving the existing area registrations. The prewired waiver routes and web
registrations need no barrel changes. Admin templates use `settings.manage`;
signing/signature uploads use `members.manage`; reads and PDFs use `members.read`.
These are staff routes, not portal or signed-link routes.

Template versions contain exactly one of nonblank `body` or a document reference
(`key`, SHA-256, pages and bytes). The database stores PDF versions with an empty
body and nullable document columns protected by an exclusivity check. Snapshots
include the immutable document reference; older snapshots omit it and still read.
The renderer's vendor boundary is documented in `../../infra/pdf/README.md`.

## Uploaded template documents

Staff with `settings.manage` upload raw `application/pdf` to
`POST /api/waivers/template-documents`, then use the returned reference when
creating or publishing a version. A version can switch between text and PDF.
Documents are limited to 10 MiB and 20 pages, validated before storage under a new
immutable `${gymId}/waivers/templates/<uuid>.pdf` key, and never logged. The demo
refuses these uploads with its existing uploads-disabled message.
A PDF over 1 MiB counts in the app's limit on large uploads running at once
(`largeUploadLimit`, `core/app.md`): one over it answers 429 with the `busy` reason,
which the ten-a-minute budget below doesn't count, and one that arrives too slowly
ends with 400 `too_slow`.
An upload that nothing names, such as one whose dialog was closed or whose save
was refused, is marked deleted by the daily `waivers.template-documents.sweep`
gym job (`template-documents.sweep.ts`, registered in `waivers.jobs.ts`) once it
is a day old, so within two days. A file any template version names, current, superseded or retired,
or any signed record's snapshot names is kept, as is any file under the prefix
not named like an upload; signature images and signed copies live under other
prefixes and are never read. A version may newly name only an upload less than 23
hours old (otherwise the save is refused and nothing is saved: upload it again);
it may always name a document any template version already names. The job lists storage and
marks files outside any transaction, and marking twice changes nothing.
Plain web, email and internal page links and a `GoTo` open action are accepted.
A destination-array open action is also accepted when its first item is one of
the document's own pages;
other annotations, actions, forms and embedded files are refused. Signed copies
verify the snapshot's document hash and size and retain bounded structural parsing,
without reapplying upload policy to a legal record. Document parsing and copying
allow one active job and eight waiting jobs, with at most two waiting per gym.
The slot is reserved before reading the stored document, after the signing page has
rendered; overload is a retryable `rate_limited` response (429 with the `busy` reason
and `Retry-After: 1`), distinct from a changed waiver. The staff screens show its
message, and the portal, signed-link, join and drop-in pages show their busy text
only for it; any other 429 (a rate limit, or a demo quota) says the limit is reached.

Staff document reads require `members.read`. Portal and signed-link reads check
the household credential and expose only current templates; public join and
drop-in reads also expose only current templates. Each returns a five-minute
gym-bound capability URL. Both disk and S3 documents are read through `Uploads`
and served by the app with `application/pdf`, `nosniff`, no caching, and a sandboxed
CSP permitting same-origin framing. Every signing surface offers a native inline
frame and an always-visible **Open the document** link before consent. Family forms
preview each template once, keeping separate consent for each member.
A frame and its document must share one origin (`frame-src 'self'`,
`frame-ancestors 'self'`). On a multi-gym install every document read above issues
the URL on the hostname the request came to, which the tenant resolver has matched
to the gym (`previewOrigin` in `document-delivery.ts`), so the preview shows on any
hostname the gym is served at. A single-gym install answers any Host header, so its
URLs are always on the configured origin, as is any URL issued without a page's
request. Readers must
open and read the document before confirming; an unavailable preview is not consent.
React previews retain their initial URL while the separate link refreshes, so a
refresh or a failed background request does not reset the reader's page.
URL issuance checks storage metadata; serving the PDF verifies its full bytes.
Every read streams the object once, withholding the last chunk unless its size and
digest match. Altered bytes truncate the response before its declared length;
concurrent readers each hold only a few chunks, without a verification cache.
A download whose streamed bytes fail the size or digest check logs
`waivers.document.integrity_failure` once with the storage key, so staff can find the
changed template (a stored size that differs from the record is refused earlier as
not found, without this log); signing and the PDF queue leave their
errors to the callers that already log them.
Document URL reads and template downloads have separate 300-per-minute limits per
client and gym, allowing families sharing a Wi-Fi address to read multiple documents.
Refused frames and explicit opens show a plain retry page, including `Retry-After`
on a 429; JSON URL requests keep the API error response. The retry page says to contact
the gym when it published a phone number or email address, else to ask at the gym; a
shared tablet's frame (`?tablet=1`, which its redirect to the download keeps) always
says to ask at the gym. Signed-link pages preview
only unsigned templates. Uploads have a separate ten-per-minute gym budget, independent of reads and
the demo's signed-copy budget. Invalid tokens cannot exhaust another client's budget.

Upload validation rejects malformed or encrypted documents, active actions,
attachments, forms, non-link annotations, alternate appearances, external-file references and optional-content layers. Flatten unsupported annotations before uploading. Ambiguous
incremental revisions and excessively complex object graphs are refused; save
a flattened new PDF in those cases. Single-revision Word hybrid files, linearized
files and predicted cross-reference streams are supported. Signing and rendering verify the original
document's bytes and hash. Retiring a family or publishing a new version never
deletes its original document. Abandoned uploads, like abandoned signature
images, are not swept by this area; cleanup must keep every document a version
or signature references. Waiver template exports include `document_key`,
`document_hash`, `document_pages` and `document_bytes`, including retired versions.

The web editor and signing form use the shared Dialog and mobile components.
Signed rows display the stored snapshot's template name/version, signer,
guardian relationship and signing time. A row whose snapshot the page can't read
shows instead the stored signing time, the hash, a warning to reload and the PDF
button; the other rows are unaffected. Current-version status uses a scoped
signature query for each visible immutable template ID, independently of history
pagination, and shows an error if the copy it reads can't be parsed. The member
tab reads the gym timezone from the existing staff-readable
schedule options endpoint and formats dates in the page's display locale.
Conflict messages and the demo's uploads-disabled message are displayed;
unexpected server errors retain a generic message.
`node apps/web/src/features/waivers/mobile-check.mjs` builds the standalone
`browser-fixture.html`, serves it on `E2E_LOOPBACK` and checks 360 px and desktop
layouts, including modal flows, 44 px controls, no horizontal page scroll and
axe WCAG A/AA. It requires `pnpm generate`, the existing e2e dependencies and the
selected browser: `chromium` (Playwright's, the default), `edge`, `firefox` or
`webkit` as its argument. It saves each browser's canvas PNG alongside the
screenshots for server validation. The fixture is not imported by the
application. The End-to-end workflow runs it in Chromium.
