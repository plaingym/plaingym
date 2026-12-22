<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Demo mode

The demo entry host's root serves a server-rendered product page. **Try the demo**
opens the showcase start page directly. While the showcase is starting, the button
is disabled and the page asks visitors to reload in a minute. The repository link
is labelled **GitHub** for a GitHub repository and **Repository** for other source URLs.
Both controls lead with an inline SVG icon in the hero, the "How the demo works"
section and the header. The hero shows the schedule screenshot beside the pitch.
The header is sticky at the top of the screen on every width and links to the three
top-level sections; the page's scroll padding stops a section reached from a link
below it. From the `md` breakpoint the header is a row. Below that it keeps **Try
the demo** and a menu button that opens the same links in a popover, fixed just
below the header wherever the page is scrolled, with a `<details>` fallback where
popovers are missing. Escape or a tap outside closes the popover. A small script
closes either phone menu after an unmodified primary click follows a link and
moves keyboard focus to the heading for section links. Without the script a
followed link leaves it open, so the scroll padding accounts for the panel's maximum
height. Longer menus scroll inside the panel. The footer lists source, license and
self-hosting links beside the running version. For other source URLs the license and
guide links open the configured source via `/source`.
The page uses the public stylesheet and native links. Its content security
policy allows only the current content-hashed menu script, or disallows scripts
when that asset is unavailable.
Its controls have their own hover, active and keyboard-focus styles in light and
dark, and colour transitions stop under reduced motion.
Below the hero, **What's new** has a card for each feature in `newKeys` (`landing.page.ts`),
with that feature's title and lead, linking to its section; it isn't in the header's links.
With several flavours, the `packs` section repeats the hero's links to the other showcases.
Fifteen feature sections have inline SVG icons and seeded screenshots; each lists the
`<key>BulletN` entries the locale file has. A feature with no bullets in the
supplied catalogue lists its English bullets. Images use light/dark sources,
responsive densities and lazy loading (the hero's loads first). Native popovers
enlarge them without JavaScript; on a phone held upright an enlarged screenshot keeps
its own width and scrolls both ways inside the lightbox, with the close button fixed
in view. Full-size links work in browsers without popover support.
After the features, **What it costs** shows the two services a gym pays directly:
Stripe's standard US card rate and Twilio's approximate US text and number prices,
each with `<key>BulletN` entries listed the same way (`cardFees`, `sms`). **Security
and privacy** follows with eight short cards summarizing
[the security model](../../../../docs/security-model.md). Neither section is in the
header's links. Keep both true when prices or protections change.
Only the entry host serves `/demo-assets/:file`, from an exact asset allowlist.
Content-hashed WebP images, the page's stylesheet (`landing-<hash>.css`), and
its menu script (`landing-menu-<hash>.js`) cache for a year. The server reads
each asset on first use and caches it in memory. A missing deployment asset
returns a 404 and is logged once.
`screenshots/landing.css` styles popovers, backdrops, fallbacks, scroll padding
and safe-area gutters. It sets the menu's variable-based height cap, and
Tailwind utilities handle the menu's scrolling.
The server build copies these files beside the bundle in `screenshots/`.
The sandbox start page uses the app's cards, role icons and numbered join steps,
including a test-card copy button with a selectable fallback.
Refresh images with the manual command in
[`e2e/ux-pass/PRODUCT.md`](../../../../e2e/ux-pass/PRODUCT.md).
The entry host has no gym or account, so the product page reads in a listed language
named in `?lang=` (kept in the `lang` cookie), else the cookie's, else English; footer
links switch between the languages, and **Try the demo** carries the choice to the
showcase in `?lang=`, as the demo's copy controls do to a new copy.
Its screenshots are in the page's language too: `screenshots.json` lists the English set,
`screenshots.localized.json` each other maintained language's own set of the same screens,
and a language with no set shows the English ones. The demo's seeded
gym stays English; its screens, refusals and messages to visitors follow their
language, and the demo menu offers the choice.
An old entry-host `/demo` link redirects to `/`. Gym hosts keep their own roots
and `/demo` start pages; ordinary installs have no product landing page.
Creation announces pending work immediately, prevents duplicate
activation and offers explicit retry feedback. Structured `demo.seed_started`,
`demo.seed_completed` and `demo.seed_completed_all` logs report step and total
durations in milliseconds. Failures retain the step, safe error classification
and elapsed duration; no credentials or signed-link tokens enter these logs.

The entry button opens `showcase.<DEMO_DOMAIN>` (another flavour's: `showcase-<id>.<DEMO_DOMAIN>`, see
**Flavours**), a shared, read-only gym with the
same role logins and kiosk. `demoRequestGuard` runs after tenant resolution and
before sessions and routes. It refuses mutations with `forbidden` and
`details.reason: [demo_showcase_read_only]`, including kiosk, booking, public
intake, signed links and gym deletion. One-click demo login and sign-out remain
available. Magic-link requests are refused so visitors cannot change the shared
outbox. The SPA and public intake forms offer a private copy. Scheduled gym
enumeration, job execution and shared payment webhooks exclude the showcase and
pooled gyms. A ready seed replaces the fixed hostname when the date changes in the
gym's timezone (UTC for demo gyms), and at the latest 24 hours after promotion:
**Birthdays today** stays current, and a new week doesn't leave the board empty,
since it counts only the current week and the showcase gains no check-ins. If the
cap delays replacement, the current showcase keeps serving until the swap.

A pool gym waits up to a day, so it may have been seeded yesterday, or last week.
Just before one is handed out or becomes the showcase, the pool tops up its sample
check-ins to what a gym seeded that day would have (`topUpBoardCheckIns`,
`demo.displays_topped_up`), removing none. It writes only a gym still in the pool or
claimed and not yet handed out, and adds nothing when the seed or an earlier top-up
already filled it that day. It then moves the sample birthday member's birth date to
the gym's today, keeping their age (`topUpBirthday`, `seed/member-notes.ts`), and checks
them in to the latest adult class of that day that has started (or books them into the next one
that takes reservations when none has) when they have no check-in that day and no booking there yet
(`seedBirthdaySession`), so the dashboard's **Birthdays today** has someone and that
session's roster marks the birthday; it too changes only a gym still in the
pool or claimed and not yet handed out. A failure is logged (`demo.top_up_failed`)
and the gym is shown anyway.

Each seed records the running release (`seedRevision`, the version and commit
`createDemoRuntime` passes to the service) when the gym becomes ready. A ready
gym with another release's stamp, or none, is outdated: refill replaces an
outdated showcase as soon as a current pool gym is ready, never promotes an
outdated one, and leaves outdated pool gyms out of the pool size, so it seeds
current ones and then retires the outdated ones (sooner, one at a time, when the
cap refuses a reservation). Allocation hands out current gyms first. Keep every
app process on one release, or each treats the other's gyms as outdated.

`DEMO_POOL_SIZE` (default 5, 0 through `DEMO_MAX_SANDBOXES - 3`) maintains ready gyms.
Startup reserves three slots for the showcase, its replacement and a private copy
(with several flavours, every flavour's pool and two slots each, see **Flavours**).
One install job seeds at a time across processes using the worker's renewed lease.
On shutdown (SIGTERM or SIGINT) the pool stops before the worker: a running refill
finishes the step under way (a seed, or a cleanup that can wait up to a minute for
a gym's jobs) and returns, rather than refilling the whole pool first. Its job then
queues a new refill, which another process runs at once, or the next process does.
Reservations and creation tickets live in gym settings; claims and handoffs use
row locks. Ready pool gyms go to the oldest live ticket before a new visitor
(except while the default flavour changes, see **Flavours**).
Position includes unready pool seeds ahead of the ticket; lapsed and expired tickets
release their reservations without seeding them, and a lapsed ticket's gym that is
already seeded goes to the pool without the ticket. Before it seeds anything,
each refill trims a flavour's pool that is over size (a lapsed or failed claim gave
a gym back after its place was taken, or a seed was interrupted): it retires gyms
that aren't ready, an interrupted seed first, then the newest unstarted one. A ready
gym is kept, and so is the one gym an empty pool needs while the showcase is due for
replacement. A gym the same refill failed on, or recovered from a reservation not yet
set up (a visitor's request may still be on it), doesn't count towards the size until
a later refill. Allocation first records a durable claim,
then commits the private transition and its audit in that gym's transaction. A
request finishes its own claim first and still finishes the other committed claims
if its own transition fails. Its own unfinished claim then goes back to the pool in
a new transaction (`demo.allocation_released`) and the visitor gets an error and no
ticket; only if that fails too (`demo.release_failed`) is it left for refill to
finish. A transition that did commit (its answer was lost) is logged
(`demo.allocation_failed`) and the visitor gets that copy.
Failures finishing older visitors' claims
are logged and left for refill to recover, so they do not fail the new request.
A visitor with no ready gym gets a queued reservation, and their ticket is stored on
it. If storing it fails, the request looks again: a ticket that was stored (its answer
was lost) is logged (`demo.ticket_store_failed`) and given to the visitor; otherwise
the empty reservation is deleted at once, freeing its slot, and the visitor gets an
error. If that fails too (`demo.release_failed`), or the process ends in between,
refill retires a queued reservation that is still without a ticket five minutes after
it was made, and a request that stalled past that is refused rather than reviving it.
Once a visitor's ticket is stored on a finished copy or a queued reservation, a
later failure doesn't fail the request: if building the answer fails
(`demo.copy_answer_failed`), the visitor gets the ticket and polls it. A failure to
wake the refill is only logged (`demo.wake_failed`); the scheduled refill does the
same work.
A restart also completes unfinished claims. A restart discards an interrupted seed and seeds a fresh gym instead
(none when the pool is full without it); waiting tickets move to the replacement. A durable `demo.replace-seed` job saves
the ticket before deletion and resumes an idempotent replacement bootstrap once
the original gym is gone. A pool reservation counts toward the configured pool
size while a live job lease delays its preparation.
Stripe rate limits back off with the
same idempotent request. The cap includes the showcase, ready pool and pending
reservations. Keep settings consistent across processes and leave room for daily
showcase replacement.

Creation returns completed fields or a pending result (`ticket`, `position`,
`retryAfterSeconds: 2`). Poll `GET /api/demo/creations/{ticket}` on the entry or
showcase host. Completed copies carry a handoff token; the browser removes it
from the destination fragment and exchanges it through `POST /api/demo/handoff`
on that sandbox. The ten-minute, single-use token is bound to its gym, seeded role
and allowlisted local page. Detail URLs fall back to the role's home. A waiting
ticket lapses when nobody polls it for five minutes: it then answers as ended
(404), the tickets behind it move up, and refill frees its reservation without
seeding it, or gives it to the pool when its seed has already finished. While a
seed recovery replaces the ticket's gym, polls answer from the recovery job until
the ticket's hour ends, and the replacement starts a fresh five-minute lapse. Each poll moves the lapse on (written at most once a minute, five to
six minutes ahead, without revising the gym), and nothing moves it past an hour
after the ticket was issued. The copy controls poll every `retryAfterSeconds` (2),
so an open page keeps its place; the copy dialog says the place ended when a poll
finds it so. A served ticket answers with its copy until its hour ends, and for at
least the ten-minute handoff window after it was served.
If login fails, the handoff bearer is restored for a retry. Only a successful
login consumes it permanently.

Private copies have a random hostname, seeded content packs, identities and a kiosk.
`DEMO_IDLE_HOURS` (default 2, greater than 0 through 24) starts on hand-out, with
activity persisted at most every five minutes and a hard 24-hour lifetime.
Background discovery polls do not count as activity.
The guard shares its gym snapshot with activity updates and demo liveness checks
for that request only. Progress looks up the ticket hash in SQL and wakes the pool
only when no seed is in progress. `pool.listEligibleGyms()` supplies the scheduler
with one system query; `pool.jobPolicy()` defers pooled and unfinished gyms with
the worker's growing deferral delay without spending a job attempt, and skips
the showcase and retired gyms. It accepts the tenancy job policy's lazy gym
reader as its second argument so composition can share one lookup per job.
The app accepts `demoGuard` after flood protection, before session handling; the
composition must pass the guard there rather than wrapping tenant resolution.
Kiosk tokens are derived from the install key and gym ID; only their hash is stored.
Ready sandboxes do not retain bootstrap email. No bootstrap email is sent.

`DEMO_MODE=true` requires `TENANCY=multi`, `DEMO_DOMAIN` (a lowercase hostname with
wildcard DNS/TLS), and optionally `DEMO_MAX_SANDBOXES` (up to 1000 and at least
`DEMO_POOL_SIZE + 3`, default 50, or the several-flavour total under **Flavours**), `DEMO_FLAVOURS` and
`DEMO_FLAVOUR_POOL_SIZE`.
`demoBootCheck` rejects live Stripe keys in the environment; `verifyDemoStoredKeys`
also decrypts and checks existing gym Stripe configuration before startup.

Optional billing uses `DEMO_STRIPE_TEST_KEY` (`sk_test_…` or `rk_test_…`) and
`DEMO_STRIPE_WEBHOOK_SECRET` (`whsec_…`) from the install environment. A configured
key requires the signing secret; live keys and other key formats refuse startup.
Without the key, creation succeeds and logs `Demo billing seed skipped` with the
missing variable name. Payments and the Stripe health tile report unconfigured.
With the key, the portal seed leaves billing on, so each sandbox's `/join` takes
test-card payments through the shared account. `GET /api/demo` on a sandbox host
reports a boolean `join` beside `expiresAt`, without any key or secret. The
composition supplies `service.setJoinReadiness(joinService)` after configuring
the join service. Discovery uses that service's `ready(gymId)` check: billing
on, payments configured for this sandbox, and one to eight current waiver
documents. Without that connection it reports false. A sandbox created before
the key was added, or whose owner turned billing off, therefore keeps joining
unavailable until its own readiness check passes. The start page selects its
walkthrough and student billing copy from this flag; otherwise it shows a
one-line note that joining is currently unavailable.
Webhook requests pass through to the tenant route, which returns 503
(`Payments are not set up for this gym`) for a sandbox without the shared key.

Configure one Stripe test-account endpoint at
`https://<DEMO_DOMAIN>/webhooks/stripe`, subscribed to the events in
[`webhookEvents`](../infra/payments/setup.ts). Its signing secret is shared by
all sandboxes. Body limits and the restore gate run before this install route;
tenant and session middleware run afterwards. Only active, ready, unexpired
sandboxes are destinations. `gym_id` metadata selects a candidate; the provider
verifies the signature and ownership. Unknown, expired and unrelated events are
acknowledged and discarded when the shared key is configured, including when no
active sandboxes remain. Untagged refunds and disputes resolve their parent
through gym-scoped providers.

For local development, run `stripe listen --forward-to
http://127.0.0.1:3000/webhooks/stripe` in test mode on the same Stripe account as
`DEMO_STRIPE_TEST_KEY`. Set `DEMO_STRIPE_WEBHOOK_SECRET` to this CLI listener's
signing secret, then restart the development server. A Dashboard endpoint secret
is different from a CLI secret. Forward to the API port directly; the demo
install endpoint chooses the sandbox from verified provider ownership.

Distinguish a CLI authentication/reconnection failure from the status of its
local forwarded POST. A local signature failure returns 400 (`webhook_invalid`);
an accepted event returns 200 and is then processed asynchronously in the inbox.
Check both receipt and processing. Restarting a listener does not prove an older
event was replayed. For a missed setup event, the authenticated Checkout return
or restarting that link's card setup can recover the saved card after verifying
the current Stripe objects. Reopening an expired or completed setup creates a
new usable Checkout session. Never print keys, signing secrets, signed-link
tokens or full event payloads when diagnosing this flow.

The install credential is resolved directly for both seeding and normal sandbox
payments; it is never copied into gym rows. This avoids duplicating a shared
secret in every disposable sandbox and keeps key rotation at install scope.
Customers, saved cards, collection and staff payment actions use that same test
account with each sandbox's gym ID. Billing seed effects use the existing runtime
publisher for receipt/dunning and default day-3/7 retry jobs.

The cap uses unique `sandbox-1` through `sandbox-N` slugs, so it holds across app
processes and concurrent requests. Failed or unfinished allocations occupy a slot
until deletion. Their temporary reservation marker lets expiry recover a crash
between audited gym reservation and seeding. Creation is limited to three requests
per client address per hour (an IPv4 address, or an IPv6 /56, the block a home
connection is commonly given, so its /64s share one count), refusing with `details.reason: ['demo_copy_limit']`
(the copy controls show the hourly-limit wait only for that reason with a whole
`Retry-After`, and capacity text for other 429 refusals); login is limited to 20
per minute per gym/address. Both are counted in PostgreSQL, so every app process
shares them.
The login's internal magic-link sign-in uses the same 20-per-minute rule instead of
the ordinary sign-in limit of five.
Untrusted forwarded headers do not change the bucket. Use the trusted-proxy options
when Caddy is the sole peer. Configure the same cap on every app process.

Direct service provisioning failures roll back using the gym's current revision,
since seed steps can change it. The pool discards failed or interrupted seeds
before preparing fresh reservations. If upload deletion fails, the gym stays
`deleting` for expiry to retry; each cleanup failure is logged independently so
other expired gyms and pool work can continue.
The original provisioning error is preserved even if rollback also fails. Structured
`demo.seed_failed` logs identify the gym and seed step; `demo.provisioning_failed`
and `demo.cleanup_failed` distinguish the original failure from rollback failures.
Error details use the server's sanitized logger. Unexpected HTTP failures return a
generic 500 with the request ID, also recorded by `http.unhandled`.

`OutboxEmail` implements `Email` with no SMTP dependency. It records text and HTML,
never delivers to an external mailbox, and rejects calls inside transactions.
The outbox is owner/admin-only, uses cursor pagination, and scopes detail IDs to
the current gym. Both list and single-message JSON responses return text and metadata
without HTML. HTML is served only by the preview. Its frame loads the shared
`demoContracts.preview` path, `GET /api/demo/outbox/{id}/preview`
(same permission), which serves the message under a policy of its own: inline styles
and `data:` images only, no script (`sandbox`, matching the frame's `sandbox`
attribute), no network requests, and framing only by the app's own pages
(`frame-ancestors 'self'`, with `X-Frame-Options: SAMEORIGIN`). A `srcdoc` frame would
take the admin page's policy, which blocks the emails' inline styles.

Identities use the existing account provisioner and auth service. Demo login captures
and consumes a request-local magic link without an email transport, then returns the
normal signed, secure, host-only auth cookie. It never implements another session
format. Student data is linked to a household; staff roles stay in `staff_roles`.

Only demo mode configures gym deletion; on every other install `DELETE /api/settings/gym`
returns 404. The delete route checks revision, marks the gym `deleting` (no longer reachable, its jobs held), and waits for its
running jobs to finish or their leases to expire before cleaning uploads outside a
transaction. A one-minute job-drain timeout or a storage error leaves a `deleting` gym that an install cleanup job can
retry. Scheduled expiry skips gyms with live leases. If a lease starts during a
sweep, cleanup checks again after that mark and leaves the gym and uploads for
the next run. A single gym deletion cascades all rows carrying its `gym_id`, including jobs,
sessions and audits. Deleting a sandbox also removes its three deterministic
`owner/coach/student.<gym-id>@example.invalid` identities in the same transaction,
after the gym's rows and each in its own savepoint: an identity that another gym
still references (a staff role, a household login or a portal invitation) stays,
so it never blocks or rolls back the deletion; so does one whose delete deadlocks
with another deletion. The `demo.sandbox_deleted` log line names the kept ones
(`keptLogins`, e.g. `owner,student`). The same deletion then sweeps up to 50
seeded-form logins, in ID order, whose gym no longer exists and that nothing
references, each in its own savepoint, so a login kept for another sandbox goes
once that sandbox is deleted too. Ordinary install-wide
identities remain shared. So that no gym comes to reference another sandbox's
identity, demo mode refuses an address in another sandbox's seeded form wherever a
visitor names a login's address (staff invitations, household logins and `/join`),
with that form's usual invalid-address error; the sandbox's own seeded addresses
and ordinary ones are accepted.

## Running the demo

The [demo installer](../../../../deploy/demo/README.md) sets up the server, wildcard
TLS, and S3 configuration. Open its printed link, then **Try the demo** to explore
the showcase. **Make my own copy** creates a private sandbox. A new sandbox
opens on its start page (`/demo`), which offers one-click owner, coach and student
logins, the members who joined, the public join with the test card, the kiosk, and
**Gym screens** (below).
The private copy's start page ends with its current deletion time from `expiresAt`,
that activity moves it later (up to 24 hours after allocation), and the outbox/upload limits. The showcase has no deletion notice.
Every page of a sandbox has demo controls: a **Demo menu** button and, on a wide enough
screen, the sandbox and its expiry. In the admin and member portal they sit in the shell's
header (`DemoHeaderControl`; the button reads **Demo** on a phone), so they cover nothing
of a page. Elsewhere they float (`DemoNotice`) in the bottom-right corner, out of the
page's flow and under dialogs, and the root layout leaves room below the page so they never
cover its end. A sign-in error with no page card to show it appears in that corner.
On the showcase, **Make my own copy** is on the start page and in the menu. The menu (a bottom sheet on phones, a side panel on
wider screens) groups **Sign in as** (the three roles and the joined members),
**Go to** (start page, the website when it's on, admin, member portal, kiosk, **Weekly leaderboard**, **Gym
display**, **Round timer**, the join page when the sandbox takes joins, the private lesson booking page `/privates` while
private lessons are on, outbox) and **About this demo**. From
**Go to**, **Gym admin** and **Demo outbox** sign a signed-out visitor in as the
owner, and **Member portal** signs them in as the student. A visitor signed in
as the owner or an admin keeps that identity when following these links; any
other signed-in visitor is signed in as the owner by **Gym admin** and **Demo
outbox**. **Member portal** keeps the session of a visitor with member access and
signs one without it (an owner or coach) in as the student. Each hint
shows only where it is used: the sample household on the kiosk's Name and PIN search,
the test card on the start page's join step, and the outbox note on a private
copy's `/login` page after requesting a sign-in link. The showcase's `/login`
page offers the seeded roles. No command line setup is needed in a sandbox.

### Gym screens

Every demo gym has its [gym displays](../../../../docs/gym-displays.md) set up by the
displays seed (below). The leaderboard has its own card on the start page, above the
others: a picture of its podium with the sample members' avatars, its link (and, on a
private copy, a QR code of it), a line on member photos and the board styles, a link to
the board in each style, and
where the student turns their photo on the board off (**Household**, **Stop showing my
photo**; on the showcase, in their own copy). The picture is the product page's gym displays screenshot, served
on the sandbox's own host by `GET /api/demo/leaderboard-picture/{variant}` (`light-1x`,
`light-2x`, `dark-1x`, `dark-2x`; 404 outside demo mode and outside an active demo gym).
`?language=` takes a maintained language pack's tag and serves that language's screenshot (the
English one when it is left out), so each language's picture is cached at its own address; the
start page names its own language there.
The **Gym screens** step then offers the display's first page, **Creed or rules** (the
flavour's text creed; `bjj`: the student creed) and **Round timer** (its first timer;
`bjj`: **BJJ rounds**), each as a link under a label that names no discipline. A private
copy adds a QR code of the same address to each
and says that the owner can start the timer from a phone. The showcase offers no codes,
on either card or in **Settings → Gym displays** and **Settings → Timers** (their links
stay): the daily and new-week swaps move its hostname to another gym with another display link, so a tablet left on the old gym's page would find it gone at its
next read. The menu's **Weekly leaderboard**, **Gym display** and **Round timer** lead to the
leaderboard, the first page and that first timer.

All of them are `GET /api/demo/screens/{screen}` (`display`, `leaderboard`, `creed`,
`timer`; `screens.ts`), which redirects to that page under the gym's own display link as
it is now, so no page of the app holds the token. The
leaderboard's link may add `?style=` with a board style (`list`, `podium`, `pips`,
`week_grid`, `race`, `pulse`), which the redirect keeps (any other value is left out): in
a demo gym the leaderboard page then shows that style for that visitor only. That page also has a row of buttons,
one per style, that does the same: nothing is saved, so it works on the read-only
showcase, the page's refresh keeps the style, and the gym's own setting decides again
without it. Outside a demo gym the page has no buttons and ignores `?style=`
([gym displays](../../../../docs/gym-displays.md)). The timer is the display link's timer page, which has
the run controls. The creed and timer links look for the creed title and first timer
name of the sandbox's own flavour (its settings' `flavour`; absent, the default), so a
document or timer named as another flavour's doesn't take them. On a private copy whose
owner has changed the displays, a missing timer or creed gives way to the first text
document or timer, or without one to the display's first page, a leaderboard
that is off to the first page, and with the link off all four lead to the start page.
The route answers 404 outside demo mode and outside an active demo gym. The display
link already opens these pages for anyone who has it, and anyone in a sandbox can sign
in as its owner and read it, so the redirect opens no boundary inside a sandbox. On the
showcase the timer controls run the countdown on that screen only and nothing is saved.

### Signing in again

A member who joined through `/join` can sign in again without the owner:

- `GET /api/demo/menu` lists the sandbox's joined members (the payer logins of the
  latest five households admitted through `/join`, newest first, by household name)
  and says whether the website (`website`) and private lessons (`privates`) are on. `POST /api/demo/login` takes `{ member: <id> }`
  for one of them as well as `{ role }`. It refuses any login the menu doesn't list,
  staff identities, and a household whose address no longer names its payer login.
- `POST /api/demo/sign-in-link` takes the address entered on `/login` and returns the
  link from the latest sign-in message to that address in this sandbox's outbox, as a
  path on the sandbox's own origin. It reads sign-in messages only; the rest of the
  outbox stays with the owner and admins.

All three answer 404 outside demo mode and outside an active sandbox, and read only
the sandbox's own rows, so another sandbox's member or message is a 404. Anyone in a
sandbox can already sign in as its owner and read the whole outbox, so these open no
boundary inside a sandbox.

The [mat seed guide](seed/mat.md) describes the sample households, schedule and
promotion history; the [portal seed guide](seed/portal.md) describes the student's
portal and the full demo walkthrough. Seeded households use kiosk PIN **2468**. On the kiosk, choose **Name and PIN**, then search by a **full
member name**, for example **Marcus Rivera** or **Elena Petrova** (an open training check-in of either adds to
their weekly leaderboard count), then enter that PIN. A broad search
such as "family" or "Ma" can match several households; the kiosk refuses ambiguous
matches. Staff can find other sample members' full names in the members page.

The production runtime connects the boot checks, outbox delivery for login and
signed links, upload restrictions, tenant-free entry routes, and cleanup timer.
Open `https://<DEMO_DOMAIN>/` and choose **Try the demo**. Sandbox creation accepts
the install and showcase hostnames. Every shell shows the demo controls before login guards;
the outbox navigation appears only in a sandbox.

Set `UPLOADS_S3_BUCKET`, optional `UPLOADS_S3_ENDPOINT` and `UPLOADS_S3_REGION`,
and credentials via `UPLOADS_S3_ACCESS_KEY_ID` / `UPLOADS_S3_SECRET_ACCESS_KEY`
(or the provider's normal credential chain). Use a dedicated uploads bucket,
separate from backups. The runtime wraps every uploads adapter with `demoUploads`.

Waiver signing accepts only validated PNG signatures through its dedicated,
member-authorized path. Each sandbox has 64 audited signature-image admissions,
reserved before storage under a database row lock, shared by all members and app
processes. Failed writes retain their admission. The 256 KiB / 1200×600 PNG checks
bound each image; generic photo/file uploads remain disabled. Signatures use the
normal immutable snapshot, digest, PDF and erasure behavior. Onboarding completes
after both the saved card and every current household waiver are confirmed.

Portal receipts use a household-authorized generated-PDF path, capped at 1 MiB
per PDF. A digest of the receipt content names its immutable cached copy;
repeated downloads reuse it, while a refund or other content change creates a new
copy. Concurrent requests share generation, and sandbox deletion removes these
copies with the rest of its upload prefix. Once a sandbox holds 64 cached
receipt copies, a new receipt is served from a fresh copy marked deleted at
once, and repeat downloads of the same content within five minutes reuse that
copy; sandbox cleanup removes them. Only digest-named copies count toward the
64. Each app process keeps that count in memory and lists the sandbox's receipts
again once it is ten minutes old (sooner after it deletes one), so concurrent
first downloads or several app processes can store more than 64. This path
accepts no visitor files.

`gym-app seed <gym-uuid>` and `pnpm seed <gym-uuid>` run the registered seed steps.
`--flavour <id>` picks the kind of gym the sample content shows (below); without it, a demo sandbox gets
its own flavour again and any other gym the default, `bjj`. An unknown id is refused with the list of flavours.
A demo sandbox takes only its own flavour (`bjj` when its settings name none): any other is refused, naming
both, and nothing is written, since the sandbox's replacement and screen links follow the flavour it stores.
Demo and gym-deletion HTTP contracts live in `@plaingym/shared/contracts`.

## Flavours

A flavour is one kind of sample gym: everything the seed writes that depends on the discipline. Each is one file in
`seed/flavours/` (`bjj.ts`, a Brazilian jiu-jitsu academy, is the default), exporting a `DemoFlavour` as `flavour`
with `id` equal to the file name, and has its own test calling `expectValidFlavour` (`flavour.test-helper.ts`).
`pnpm generate` lists the folder's files in the git-ignored `flavours.gen.ts`, so adding a flavour edits no shared
file. A flavour holds the content pack, the gym's name, whether the pack has ranks (`ranks`; without them the seed
sets no promotion criteria and records no promotions), the adult and kids (or teen) programs, the weekly classes with their
tags, coaches and capacities, the class whose next session is cancelled, the criteria targets (a flavour with ranks only),
each sample member's promotions, the student's promotions and waitlist class, the coaches' ranks and bios, the cover
requests, the website text and contact details, the private lesson descriptions, the round timers, the display's
creed and rules sheet, and its credentials (`credentials`: its governing bodies, none in `functional-fitness` and two in
`judo`, and the class tag whose coaches need the safeguarding course: **Kids**, which every kids or teen class carries and
no adult class does; the mat seed creates it when the pack has no such tag). Members, households, ages, attendance patterns, billing, waivers, SMS and the coaches' names are
the same in every flavour.

A class belongs to its track's program unless its template names others (`programs`; the open session names none).
In `bjj`, `judo`, `karate`, `taekwondo` and `muay-thai` the adult classes are in the pack's adult program and the kids classes in its
kids program, and each class carries one level tag, **Fundamentals** or **All Levels**. The adult beginners' class
is the **Fundamentals** class (in `functional-fitness`, **Foundations**, in the pack's own beginners' program). Sample
members train by the class's track, and the one-click student, past the beginners' class, neither visits nor books it.

`judo.ts` (Riverside Judo Club) and `karate.ts` (Riverside Karate Dojo) use their packs' kyu and dan ranks for adults
and the pack's junior kyu ranks for the children. `taekwondo.ts` (Riverside Taekwondo School) uses geup and dan for
adults and geup and poom for the children, one of whom holds a first poom. In all three the same members are ready for
promotion as in `bjj`. Every flavour
creates its pack's timer presets by naming them (`presetTimers`, `seed/pack-timers.ts`; a flavour may give one its own
name), so their settings stay the pack's. The tests of a flavour with ranks are `rankFlavourTests` (`flavours/rank-flavour.test-helper.ts`): a sandbox
of the flavour, checked against its file and compared with the default academy.

Two flavours have no ranks, as their content packs have no rank system: `muay-thai` (a Muay Thai gym, with an adult
and a kids program and a gym creed) and `functional-fitness` (a strength and conditioning
gym, where the households' children train in **Teen Strength**, the text document holds the gym rules and the rules
sheet covers lifting safety). Their timers are the pack's presets, with **Tabata** added for Muay Thai, and both use
the same website photo as `bjj`. Their tests seed a sandbox through `rankless-seed.test-helper.ts`.

A sandbox's settings name its flavour (`SandboxSettings.flavour`); absent, it is the default. `DemoService.reserve`
takes a flavour id (an unknown one is an invalid request), a replacement keeps the flavour of the gym it replaces, and
the gym is named after the flavour. The seed context carries the flavour (`SeedContext.flavour`, read with
`flavourOf`). A sandbox of the default flavour stores none, so gyms seeded before flavours read the same.

`DEMO_FLAVOURS` (`config.ts`: `enabledFlavours`, `installFlavour`, `chosenFlavour`) names the flavours the install
runs, the install's default first; unset, the seed's default alone, and the pool, hostnames and capacity check are
exactly the one-flavour ones. `demoBootCheck` refuses an unknown or repeated id with the list, and with several
flavours checks that the pools (`DEMO_POOL_SIZE` for the default, `DEMO_FLAVOUR_POOL_SIZE`, default 2, for each other),
two slots per flavour for its showcase and replacement, and one private copy fit in `DEMO_MAX_SANDBOXES`, printing the
numbers when they don't. The pool (`pool.ts`) keeps a pool and a showcase per flavour:

- **Showcases.** Each flavour's showcase is on its own host (`showcaseHostnameOf`): `showcase.<DEMO_DOMAIN>` for the
  default, `showcase-<id>.<DEMO_DOMAIN>` for each other. `promote` makes a ready pool gym of that flavour the showcase
  and moves the host to it in one transaction with the old showcase's retirement, so a swap never leaves the host
  without a showcase. When the install's default changes, the old default's showcase stays on the new default's host
  until the new default's showcase takes that host (its `promote` retires the holder there). **Make my own copy**
  there meanwhile copies the showcase on screen while the install runs its flavour, else the host's flavour, the new
  default (`copyFlavourAt`). This holds whether or not the install still runs the old default: if it does, its own swap
  to `showcase-<id>.<DEMO_DOMAIN>` waits until the new default has taken the host, so `showcase.<DEMO_DOMAIN>` is never
  left without a gym while a running flavour has one there; that showcase isn't replaced meanwhile. A swap waits while
  a job holds either showcase. `showcases()` offers only a ready showcase of the flavour on that flavour's own host, so
  until the swap the entry page shows a flavour whose ready showcase is still on another host (the old default's on the
  new default's host, the new default's on its former `showcase-<id>.<DEMO_DOMAIN>`) as starting. Offered there, it
  would mislead a visitor: the new default's host is about to show another flavour, and a former `showcase-<id>` host
  is no running flavour's showcase host, so the demo routes there don't treat the gym as a showcase and refuse a copy.
  Each showcase on its own host is replaced daily, weekly and after an update, as before.
- **Taking over the default host.** While another flavour's showcase is on `showcase.<DEMO_DOMAIN>`, the new default's
  showcase comes before the visitors: one ready gym of the default is kept from waiting and arriving visitors, the swap
  runs before tickets are served, and when the default has no pool gym on the way, one is reserved and seeded ahead of
  the tickets (a visitor then waits one seed longer, and tickets are still served in order). A seed that failed takes
  its turn in line instead, and a full `DEMO_MAX_SANDBOXES` leaves the visitors to go on. A request refused at that cap
  while a gym is kept back wakes the refill, so the swap doesn't wait for the scheduled one. A showcase still waiting
  there more than a day after it was put there is logged (`demo.showcase_parked`, with `ageHours`), at most once an
  hour per app process.
- **Copies and tickets.** `request(body, hostFlavour)` copies the flavour the body names, else `hostFlavour` (on a
  showcase host, what `copyFlavourAt` gives), else the default; one the install doesn't run gets the default. A ticket takes only a ready gym of its own flavour,
  waits only behind its flavour's older tickets, and its place in line counts only them. A ticket's own reservation
  is seeded as its flavour.
- **Refill.** A flavour without a showcase or a gym on the way gets one before any pool fills, then each pool fills
  to its size, the default first; one install job still seeds one gym at a time. A pool gym or showcase of a flavour
  the install no longer runs, and an unseeded ticket of a flavour no code knows, are retired (`demo.flavour_retired`)
  and removed by the expiry pass; a showcase still on a running flavour's showcase host is retired only by the swap
  that gives that host its next showcase. A gym orphaned between its reservation and its settings is recovered as the
  flavour its name gives (`gymName`). A gym whose cleanup, retirement or recovery failed, or whose flavour no code
  knows, isn't seeded in that run. A committed claim whose finish fails is logged (`demo.allocation_failed`) and left
  for the next refill, which finishes it; the run carries on. A prepared ticket still waiting behind a busy or failed
  older ticket of its flavour leaves that flavour's newer tickets, pool and showcase for the next refill; the other
  flavours carry on.

Discovery (`GET /api/demo`) names the gym's flavour on a showcase or copy, and on the entry host the flavour
`?flavour=` names (the default for one the install doesn't run) with that flavour's showcase. The product page takes
the same `?flavour=` for **Try the demo** and lists the other flavours' showcases under it (`flavour.<id>` messages in
`demo/product`, else the flavour's gym name). `GET /api/demo/flavours` on a showcase or copy gives the start page and
Demo menu their **Switch gym type** links and whether the gym has ranks: without them the start page's
**Ranks and promotions** step becomes **Class packs and attendance** (`features/demo/flavours.tsx`, `landing.tsx`).
Its response is `demoFlavoursResponse` in `@plaingym/shared/contracts`, which the web reads it with.

Each seed step is `shared` or `flavour` (`SeedStep.kind`). Shared steps never read the flavour, and every one of them
runs before every flavour step, so `runSeeds(context, steps, { part: 'shared' })` fills a gym that a later
`{ part: 'flavour' }` run turns into any flavour, row for row the gym one run would have written. Shared: the
households and members, billing, waivers, the student's PIN, waiver, check-in code and billing (`portal`), SMS, the
display settings and avatars (`displays`), the staff notes, an announcement opt-out and today's birthday (`memberNotes`), a sample website
design left as a draft (`website-design`), and a class pack and a discount that nothing has used
(`catalogExtras`). Flavour: the
content pack (`foundation`), the staff profiles (`staff`), the schedule, promotions and attendance history (`mat`), a
certificate number on a black belt promotion (`promotion-certificates`, in flavours with ranks), the student's
promotions, visits and bookings
(`portal-training`), the website, private lessons, cover requests, private lesson bookings, the credentials and the display's timers,
documents and week of check-ins (`display-content`). A module's whole factory (`membersSeed`, `portalSeed`,
`displaysSeed`) still runs both of its parts as one step for its own tests; a split run refuses a step without a kind.

## Composition

Runtime and shared composition use these exports:

- `demoBootCheck(env)` **before** normal auth/email/payment construction.
- `createDemoRuntime({ env, installOrigin, removeUploads })` after DB initialization.
  Use its `authConfig` (outbox counts as configured delivery), `sendMagicLink`, and
  `emailFor(gymId)` for **all** delivery paths, including signed-link email. Do not
  construct SMTP in demo mode. Honor `skipSetup` and wrap every upload provider in
  `demoUploads` before passing it to any feature.
- `/api/demo/sandboxes` on the install origin **before tenant resolution**. The
  other registrations in `demo.routes.ts` require resolved tenant context. Keep
  the install route out of the tenant routes when composing the app.
- `runtime.registerCleanup(queue)` returns `scheduleDue()`. Call it on startup and
  once per minute behind the restore gate. It queues one deduplicated install job
  per five-minute window and scans active, `deleting` and unfinished sandboxes.
  Normal installs register no demo cron jobs.
- `createUploadPrefixCleaner(store)` accepts an uploads object store; it refuses
  foreign prefixes. Supply the deletion callback appropriate to the install's
  storage provider. Never give this helper the backup destination.
- `DemoNotice` in the shared shell **before login/admin guards**, so an anonymous
  sandbox visitor can choose an identity from its menu; `TryDemoButton` on the demo
  entry page. The menu links to `/admin/outbox`; the shell enables its navigation
  entry only after the sandbox status check succeeds.
- `joinTestCardHint(service, t)` from `demo.routes.ts` returns, for a gym, the
  test-card note for the join page's payment steps (`joinStatusPage`'s
  `testCardHint`) in a sandbox that takes joins, and nothing elsewhere. Readiness
  results (including concurrent reads) are cached per gym for five seconds, with
  at most 256 entries; expired sandboxes never show a hint. A failed read is evicted
  and gives no hint, so a cosmetic note never fails the join page. The demo
  runtime exposes it and the server runtime passes it to `configureJoin`, so the
  join page shows the note on its `continue` and `cancelled` steps.
- `createSeedCommand()` for the CLI registry and a root `pnpm seed <gym-uuid> [--flavour <id>]` script.
  `runSeeds(context)` applies the shared steps (members, billing, waivers, the student's portal setup, SMS, display
  settings, member notes, website design, class pack and discount), then the flavour steps (foundation, staff, mat, the student's training, the attendance year, website, private lesson, cover,
  private lesson booking, credentials and display content seeds); see **Flavours**.
  The attendance year seed (`seed/attendance-year.ts`) gives the sample members who train, and the one-click student,
  older visits back to a year before the seed, or to the day they joined (the student's go back the whole year), so
  the attendance heatmaps are filled for the owner, coach and student logins. They sit at the flavour's class times,
  up to four a week with a week off now and then, and end where the recorded classes begin. They are written directly,
  in one transaction with one audit row, as imported visits in no class or program: they count toward no promotion,
  credit, leaderboard or display milestone. Each has a source key made of its member and time, so a retry adds only
  what is missing.
  The credentials seed (`seed/credentials.ts`) writes its rows directly in one transaction, only in a gym with no
  credential type yet: a restricted **Background check** (provider and reference only), a **Safeguarding course**
  (needed to coach classes with the flavour's kids tag, `required_to_coach` `tags`) and **First aid** (members and
  staff, a number, proof files and self-submission) for the four sample coaches, with dates around the seed's day
  (`demoStaffExpiry`: Sam's first aid lapsed, a few expiring within 30 days, Priya's safeguarding current); and the
  flavour's governing body memberships for every active sample member, the first needed to check in with 14 days'
  grace (Owen Murphy's lapsed 45 days ago, so check-in refuses him; Sofia, Tom and Kemi expire within 30 days), the
  second (`judo`) on six members. Every type warns, the ones that can remind do so 30 and 7 days ahead, and the gym's
  staff digest and dashboard tile are on. The one-click student holds the first governing body (never refused at
  check-in) and has a first aid submission waiting for review. Two sample certificates, PDFs rendered at seed time,
  are stored first through the seed upload resolver and checked as an upload is: on Jordan's first aid record (left
  out when `CREDENTIAL_PROOF_RETENTION` deletes files on approval) and on the student's submission. A run that finds
  types already there, or fails, releases them. Its tests (`credentials.test.ts`, and every flavour's sandbox test
  through `credentials.test-helper.ts`) read the seed as the owner, coach and student logins do.
  The member notes seed (`seed/member-notes.ts`) saves staff notes on Marcus Rivera and Grace O'Neill through the
  members service when they have none, opts Tom Becker out of announcement emails as his own unsubscribe link would
  (`demoAnnouncementOptOut`; his profile says so, and staff can clear it), and moves Kenji Watanabe's birth date to the gym's today at age 27 (24 on
  29 February, so the birth date is a leap year's), so the dashboard's **Birthdays today** lists him and his profile shows the
  birthday mark. The student seed's last step checks him in to the latest adult class of that day that has started, or books him
  into the next one that takes reservations when none has (`seedBirthdaySession`, never a youth class; once a day), so
  that session's roster marks his birthday for the owner and coach logins; the pool repeats the birthday and the check-in just before a waiting gym is shown.
  The private lesson seed turns private lessons on and adds a 30-minute and a 1-hour lesson type with the flavour's
  descriptions, taught by two sample coaches at their own prices, with weekday availability (rows written directly, once).
  The cover seed (`seed/cover.ts`) asks for cover through the schedule service as the owner or the class's coach
  login, with the clock set before each class starts: three past classes covered (taken twice through the cover
  action, once by the owner's coach swap), so the coaching report counts covers, and three upcoming requests (two
  open, one taken). It queues no cover email, needs the four sample coaches and an owner, and runs once
  (`demo.cover_seeded`).
  The private lesson booking seed (`seed/private-bookings.ts`) adds two lesson packs through the pack catalog, sells
  the first to the one-click student, records it paid in cash and grants its credits, then books sample lessons as
  staff, each two days before it starts: the student's past and upcoming lessons with a credit (one the gym cancels,
  returning its credit), other members' at the gym (past ones' invoices paid in cash, upcoming ones' left open and due
  30 days after the seed, so the kiosk doesn't refuse their households as past due). Past lessons
  are marked attended or no-show as the owner. Booking and cancellation emails aren't queued.
  It runs once (`demo.private_bookings_seeded`) and books nothing in a gym that has bookings already. Its invoices
  are the only ones a sandbox without the shared test account has.
  The displays seed (`seed/displays.ts`) runs once (`demo.displays_seeded`, written when its last part ends), so an
  owner's later changes are kept. Its shared part (`displays`) creates the display link, the leaderboard settings, the
  hidden adult and the avatars; its flavour part (`display-content`) runs last and adds the timers, documents and
  this week's check-ins. It creates the display link, turns the leaderboard on in the Podium style with member photos and without
  members under 18, adds the flavour's timers (for `bjj`, **BJJ rounds**:
  5 × 5:00, 1:00 rest, 10 s get-ready, 30 s warning; and **Tabata**: 8 × 0:20, 0:10 rest) and three documents:
  the flavour's text creed (`bjj`: a student creed), its rules PDF rendered at seed time and a poster image
  (`assets/demo/display-poster.png`), both stored through the trusted seed upload resolver and checked like a
  manager's upload. It hides one seeded adult (Kenji Watanabe) from the
  leaderboard. It gives ten adults, the student among them, an illustrated avatar as their member photo
  (`assets/demo/avatars/`, generated illustrations of no real person, uploaded through the photo service's checks)
  and turns on showing it on the leaderboard for all of them but Rosa Delgado; the Rivera household, the family the
  kiosk examples look up, has none, so a few places show initials. It
  records this week's open training check-ins up to the time of the seed, so ten adults fill the board and every day
  so far has check-ins, whatever the day. A member gets at most two of them on one day, at times between 06:00 and
  shortly after 21:00 (only on a Monday before 06:00, when the gym hasn't opened yet that week, are they dated
  earlier). While the week can't hold the full counts (11 down to 3 for the ten places, with one tie), the places are
  scaled down together, so early boards show lower counts and more ties; with room for them all, the ten places have
  one tie. Those already seen more often that week take the higher places, but only the first of those who show
  initials takes a podium step, and the others get no check-in that would bring them level with one. Where these
  check-ins alone could reach the lowest step, nobody else off the steps gets enough to reach it either, so an early
  board doesn't stand on its podium all at once. On a board filled
  late in the week the student holds third place; earlier, when their days before today can't hold that count, they may
  be lower. The student's QR code checks in at the kiosk too, so their visits are dated before today. On a Monday the
  student gets none and isn't among the ten places: their progress page then opens on the class visits of earlier
  weeks. Two of the
  adults, **Marcus Rivera** and **Elena Petrova**, are free to check in at the kiosk: none of these open training
  check-ins of theirs is dated today (on a Monday they get none, and stay below the ten places). From Tuesday on each
  has at least the count of the tenth place (one seen no more than that takes tenth, or sits level with it just below).
  A gym counts one open training visit per member a day, so a visitor's open training check-in of either adds a visit
  to their count for the week, and from Tuesday on the board shows it. The check-ins are written directly, up to two a
  day, which the check-in service wouldn't allow. A gym seeded on one day and shown on a later one, in the same week or
  the next, gets that day's check-ins the same way just before it is shown (above), on top of those it has, which count
  towards the two a day. A private copy still in use when a new week starts is left as it is.
  The SMS seed enables the sample gym's SMS switch, gives the three longest-standing active members with a phone
  fictional numbers and consent, and captures example texts once. It constructs
  no provider transport. The outbox lists email and SMS together in descending
  ID order with a shared cursor; only email has an HTML preview. Detail and
  preview reads remain scoped to the requesting gym.
  The website seed uploads a fictional academy photo (with the flavour's alt text) and logo through the trusted
  seed upload resolver, keeping existing images on retries. Once (`demo.website_published`) it
  fills in the flavour's tagline, about text, phone and email when the site's text is empty and the
  flavour's address when the gym has none (with that address's country, which sets the gym's
  formats, when it has no country either; its language and currency stay), and turns the public
  website on, so an owner who turns it off later keeps it off. Visitor uploads remain disabled. `demoRequestGuard` sends
  `X-Robots-Tag: noindex, nofollow` on every demo gym response, so search engines leave the
  fictional sites out even though their `robots.txt` allows crawling.
  The website design seed (`seed/website-design.ts`) uploads the same photo as a design asset and a short sample
  stylesheet that uses it, through the trusted seed upload resolver, and leaves them as a draft for the owner to
  preview and publish under **Settings → Website design**. It runs once: a gym with a design keeps it on a retry.
  The brand seed gives each flavour its own look (an accent color, heading and body fonts, corners) when the gym has
  no brand tokens yet, and uploads the sample academy photo as the displays' background when it has none. It sets
  no background or card color, so the portal and public pages still follow a visitor's light or dark choice. Once
  (`demo.brand_seeded`); an owner's later changes are kept on a retry. A sandbox keeps the brand's copy of the
  uploaded heading font after a visitor picks another font, so it can be picked again without writing a file.
  Both sandbox creation and the seed CLI use this composition. Billing receives
  the same scope and clock as the other seeds and a shared test-account provider.
  Each step owns its short transactions. The pool discards an interrupted seed and, while it has room, seeds a fresh gym.
  Billing also seeds one open equipment invoice on review hold, separate from the settled cycle history,
  so the invoice review and release screens can be inspected. Issuance and its seed checkpoint commit together.
