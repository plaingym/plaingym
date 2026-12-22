<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Architecture

PlainGym is one Node.js server, one PostgreSQL database and a file store. The
server answers the JSON API, serves the staff admin, member portal, kiosk and
setup wizard as one single-page app, renders the public pages on the server, and
runs background jobs in the same process. There is no queue service, no cache
service and no separate worker.

This page is the map. The details live next to the code, in the READMEs it links.

## Processes and containers

A self-hosted install runs three containers from `deploy/compose.yaml`:

| Container | Role |
| :--- | :--- |
| `caddy` | The only container with published ports. Terminates TLS (automatic certificates), forwards to the app. |
| `app` | The PlainGym server (`apps/server`, bundled to `server.mjs`), with the built web app beside it. Runs as `node` on a read-only root filesystem with all capabilities dropped and no Docker access. |
| `postgres` | PostgreSQL 18 on an internal network that only the app can reach. |

Caddy reuses its connections to the app and closes an idle one after two minutes. The app
keeps an idle connection open a little longer (125 seconds, `apps/server/src/listen.ts`), so
Caddy closes it first and the app's idle limit never closes a connection Caddy is about to
use. A different proxy in front of the app needs an idle time under 125 seconds for these
connections too.

The app's state is the database plus one data volume holding uploads and backup
staging (or an S3-compatible bucket for uploads). Several identical app processes
can share one database: job workers coordinate through the `jobs` table, and
process memory holds only short-lived state such as the general flood-protection counters.
Public intake budgets count atomically in PostgreSQL across processes, enabled by
`registerIntakeRateLimits` at startup. Named budgets separate join submissions,
admissions, payment/mail steps, trial/drop-in submissions and admissions, signed-link
claims, portal invitation acceptance and claim completion, staff invitation acceptance,
demo creation and demo login. The same store counts each gym's trial and drop-in staff
notices per hour, so past 20 an hour owners and admins get one digest after the hour
instead (`apps/server/src/public/pages/README.md`). Counters contain only the gym ID (null for
install-level requests), route budget, client address key, window and count. The
system-only table uses forced RLS and an hourly system job removes expired windows in
short batches. Each process also remembers, in memory, the budgets the database has
refused until their window ends, so a client over its limit costs no further database
work there.

On start, the container entrypoint (`deploy/container/`) checks the database roles,
resumes an interrupted restore and applies migrations as the `maintenance` role,
then starts the server as the `app` role. In multi-gym mode a separate one-shot
`migrate` service does that step instead, so the long-running app never holds the
maintenance credentials (`deploy/README.md`, "Which process holds the maintenance role").

## Repository layout

| Path | What it holds |
| :--- | :--- |
| `apps/server/src/core/` | Server composition: the app factory, tenant resolution, CSRF, CSP, rate limits, the route and job registries, and `runtime.ts`, which wires every area to real infrastructure. |
| `apps/server/src/areas/` | One folder per feature area: `members`, `staff`, `ranks`, `schedule`, `bookings`, `attendance`, `kiosk`, `portal`, `imports`, `billing`, `waivers`, `links`, `announcements`, `dashboard`, `reports`, `leads`, `health`, `settings`, `setup`, `public`, `privates`, `displays`, `timers`, `credentials`. Each exports its routes and jobs. |
| `apps/server/src/infra/` | The only code that talks to outside systems: `auth` (Better Auth), `jobs` (the PostgreSQL queue), `email` (SMTP), `sms` (Twilio REST), `payments` (Stripe), `storage` (local disk and S3), `pdf`, `age` (backup encryption). |
| `apps/server/src/public/` | Server-rendered public pages (`/join`, `/trial`, `/drop-in`, `/privates`) and signed-link pages (`/l/*`). |
| `apps/server/src/modules/` | Optional feature modules a gym can switch off; today the public website. |
| `apps/server/src/cli/` | `gym-app` commands: setup link, owner password reset, gym creation (multi-gym mode), migrate, restore, webhook replay, and `init`, which makes an install's secret files (`deploy/README.md`, "Secret files"). |
| `apps/server/src/demo/` | Demo mode: sandbox gyms with sample data. Not loaded unless `DEMO_MODE=true`. |
| `apps/web/` | The React app for `/admin`, `/portal`, `/kiosk`, `/setup` and `/login` (`apps/web/README.md`). |
| `packages/db/` | Drizzle schema, generated migrations, the security SQL, and the only code that opens database connections (`packages/db/README.md`). |
| `packages/shared/` | Zod contracts shared by server and web, the permission maps, time helpers and the registry types (`packages/shared/README.md`). |
| `packs/` | Content packs: rank systems, suggested programs, class tags and round timer presets, as versioned JSON (`packs/README.md`). |
| `locales/` | Translation catalogs, one folder per language listed in `languages.json`, validated by `pnpm generate` ([`locales/README.md`](../locales/README.md)). |
| `deploy/` | Dockerfile, Compose file, Caddyfile, installer and updater (`deploy/README.md`). |
| `e2e/` | Browser tests against the production image, and the VM test fixture (`e2e/README.md`). |

## Surfaces and routes

| Path | Surface |
| :--- | :--- |
| `/` | The gym's public website when the website module is on; otherwise a redirect to `/portal`. |
| `/programs`, `/schedule`, `/plans`, `/coaches`, `/contact`, `/sitemap.xml`, `/robots.txt`, `/website/*` | The rest of the public website, its search-engine files, theme, photos and the gym's published design (`/website/style.css`, `/website/assets/*`). Only while the website module is on; 404 otherwise. |
| `/join`, `/trial`, `/drop-in` | Public sign-up, trial and drop-in pages. Always on. |
| `/privates` | Public private lesson booking, with its return, released and signed cancel link pages. Only while the gym has private lessons on; 404 otherwise. |
| `/l/*` | Signed-link pages: pay an invoice, update a card, sign a waiver, onboarding, announcement preferences. |
| `/display/<token>` | The gym's display pages for its tablet or TV, opened by the gym's one display link; 404 for any other token ([gym-displays.md](gym-displays.md)). |
| `/timer/<key>` | A round timer's public screen and the state it reads, with no sign-in and no controls; 404 for an unknown key ([gym-displays.md](gym-displays.md)). |
| `/webhooks/stripe` | The Stripe webhook inbox. |
| `/admin` | Staff admin. |
| `/portal` | Member portal, an installable PWA. |
| `/kiosk` | Check-in kiosk, authenticated by a device token. |
| `/setup` | First-boot setup wizard (single-gym mode). |
| `/api` | JSON API. `/api/openapi.json` is the generated OpenAPI document. |
| `/api/operator` | The operator API of a multi-gym install with `OPERATOR_API_TOKEN` set, with its own document at `/api/operator/openapi.json`; 404 otherwise ([operator-api.md](operator-api.md)). |
| `/.well-known/plaingym-hostname` | In a multi-gym install, whether or not the operator API is on: the one-time check token of the unverified hostname the request names, while the operator verifies it; 404 otherwise ([operator-api.md](operator-api.md#hostnames)). |
| `/healthz`, `/api/source`, `/source` | Liveness and the running release's source link. |

The join, trial, drop-in, signed-link, staff invitation and sign-in email
confirmation pages follow the device's color scheme, as does the demo landing
page. The public website, uploaded waiver documents, emails, receipts and PDFs
use a light palette.

## A request

`core/app.ts` mounts the server in this order:

1. **Request ID and body limits.**
2. **Install routes** that need no gym: liveness, source metadata, CSP reports, and
   the first-boot setup endpoints (behind the setup token, with their own CSRF
   check and rate limit).
3. **Restore gate.** While a restore holds the install, everything after this
   point waits or fails.
4. **Static assets**, so an empty install can still load `/setup`.
5. **Rate limit** (single-gym mode) per client address, install-wide. The install
   serves one gym for any hostname, so this is the same budget as per gym, and
   running it before the lookup means a refused request costs no database work.
6. **Tenant resolution** (`core/tenancy.ts`). Single-gym mode takes the install's
   one gym; multi-gym mode looks up the request's `Host` among the verified
   hostnames in `gym_domains`. No gym,
   or an inactive one, is a 404. Multi-gym mode then applies its **rate limit**
   per gym and client address.
7. **Session loading.** A staff or member session from Better Auth, a kiosk device
   token, or a signed-link token, each bound to the resolved gym.
8. **Language** (`core/language.ts`, see [Languages](#languages)). The request's
   language and formatting locale.
9. **CSRF.** Cookie-authenticated writes need a matching `Origin`.
10. **The route.** Every route is registered through `route()` in
   `core/registry.ts`, which requires a declared permission (see
   [security-model.md](security-model.md)). The handler validates its input with
   the shared Zod contract and reads data through `forGym` or `forHousehold`.

Responses use `{ data }`; errors use `{ error: { code, message }, requestId }`.

## Languages

Text goes through `t()` with catalogs in `locales/<language>/` ([`locales/README.md`](../locales/README.md)), and
`locales/languages.json` lists the shipped language packs (English and Brazilian Portuguese). A gym has a language
(`gyms.language`, default `en`), a country for formats (`gyms.region`, ISO 3166 alpha-2, none by default) and a
switch for letting visitors and members choose another language (`gyms.language_switcher`, on by default). Members,
staff profiles and leads have a language of their own (`language`, null to follow the gym's). A language is checked
against the list in the app, not by the database, so a new pack needs no migration. The owner sets the gym's
language, country and currency in the setup wizard after **Start fresh** (saved with the gym details) and later in
**Settings → Gym details → Language and region** (`PATCH /api/settings/language`). An adult member sets their own
language in the portal and the payer each child's (`PUT /api/portal/members/{memberId}/language`, the leaderboard's
manage rule), staff set any member's through the member update, and each staff user sets their own for the admin
(`PUT /api/account/language`, on their staff profile). Saving one's own language, the gym's default included, expires
the `lang` cookie and the sign-in page's mark beside it, so the saved language applies from the next page. While someone
has none saved and the bootstrap answers in another language than the gym's (a choice the browser keeps), the account
menu shows it as a current option of its own, marked "this browser": choosing the plain language saves it, and choosing
the gym's default clears it.

**After sign-in**, a saved language wins over a choice left in the browser (`preferSavedLanguage`): the shell bootstrap
(`GET /api/auth/bootstrap`, the first read of the admin and the portal) and the portal's context read expire the `lang`
cookie of a login that has a listed language saved, and the bootstrap answers in that language; a request asking with
`?lang=` keeps what it asked for. A page opened with `?lang=` holds that language until it is reloaded: the web app
remembers the `?lang=` the page started with (in-app navigation drops it from the address, not from the page) and
repeats it on every bootstrap read and every portal context read, window-focus refetches included, so none of them
expires the cookie. A password sign-in forgets it, so the saved language wins over a sign-in page opened with `?lang=`
(the destination reopens in it); a load without `?lang=` answers in the saved language. Someone with none saved keeps
the browser's choice. A choice made with the sign-in page's switcher, which the page marks in a `lang_choice` cookie
for an hour, becomes an adult member's own language at the portal's context read (`areas/portal/household.md`); a
`?lang=` link alone saves nothing. A page shows the one language it loaded, so a password sign-in answered in another
one loads its destination as a new page, and choosing or switching household in the portal loads the page again when
the bootstrap read after it answers in another language, if the person has stayed on the portal home and nothing is
being sent (`apps/web/src/features/portal/shell/README.md`).

**A request's language** (`createLanguageMiddleware`, after session loading): a listed tag in `?lang=` (which also
sets the `lang` cookie: first-party, `SameSite=Lax`, one year, holding only the tag), else the `lang` cookie, else
the signed-in staff user's or member's own language, else the gym's. An unknown or unshipped tag is ignored; while the
gym has the switcher off, and on the kiosk, `?lang=` and the cookie are ignored. The own language costs no transaction
of its own: the session's read of who is signed in loads it in the same transaction, inside the gym's scope, and carries
it with that request's principal (`carryOwnLanguage`); a principal made without it is read as before. A static file
the app serves is answered before gym resolution and the session, so it reads no one's language. A signed link's bearer is resolved
only after this, so the signed-link `/api/links` routes then set the language again under the same rules, with the link's reader
in place of the signed-in person ([`public/links`](../apps/server/src/public/links/README.md#language)). The session
middleware answers the auth library's paths (`/api/auth/*` but the bootstrap) itself, so the app sets their language
before it, under the same rules for an anonymous visitor (the switcher's choice, else the gym's), and keeps no cookie of
a `?lang=` there. A login link opened without a switcher choice by a browser signed in at that gym then follows the
signed-in person's own language, so the login switch page reads as their other pages do, while every sign-in mail still
takes its reader's. The sign-in
email change's confirmation page learns its link only when its script posts the token back to it, and answers that post
under the same rules with the account the link names ([`areas/staff`](../apps/server/src/areas/staff/profiles.md#your-account)). The request
context carries the result (`language`, `formattingLocale`), and `currentLanguage()` and `currentFormattingLocale()`
(`core/context-locale.ts`) read it anywhere in the request through `AsyncLocalStorage`, so one request's language
never reaches another's. The setup wizard runs before the gym holds its language, so it sends the one it shows with
each setup request and the setup routes answer in it ([`areas/setup`](../apps/server/src/areas/setup/README.md)).
Before an owner exists, the refusals core raises ahead of those routes' handlers (origin check, rate limit, body
size and validation, restore hold) read in it too; off those routes the header changes nothing.

**Jobs and anything sent to a person.** Each job starts in English, never in the language of the request that queued
it. An import run is the one exception: `start` keeps the locale its starter saw in the job's payload, and every attempt
writes the run's report in it ([`areas/imports`](../apps/server/src/areas/imports/pipeline.md)). Whatever is addressed
to a person (an email, a text, a document) renders inside
`withLocale(personLocale(theirLanguage, gym), ...)`: their own language, else the gym's, else English. For a message to
an email address or phone shared by members (billing notices, signed links, announcements, class notices), one rule
picks whose language that is (`addressLanguage`, `areas/members/household-recipient.ts`): the household's payer (a member
a payer login is linked to) decides when at that address; otherwise a language is used only if every member there has
it; else the gym's. At its own billing address, a household whose payer logins are linked to no member has its one adult
there as the payer, and these emails to that address follow its single adult who is a payer: billing notices, signed
links, household notices, announcements, class notices and sign-in links (not an email that another household's members
at that address get too, except a sign-in link, which reads only the login's own household). A signed link or invitation
that names a member, and a private lesson's emails, follow that member. A billing text first takes the language of
the first of its members, in its own order, who has one.
A message to staff goes in each staff member's own language, else the gym's: one sent to several staff (a cover request,
a dispute or a lesson payment owed back) is one message per language among them, each under its own delivery key.

**Invoice lines the app writes itself** (the family discount, a sign-up fee, an upgrade credit) are stored in the gym's
language when the invoice is created, whoever's request or job creates it (`invoiceText`,
`areas/billing/runner/store.ts`), so all of a household's invoices read alike and a public join's first invoice doesn't
follow the visitor's choice. An amount inside such a line is formatted in that language without the gym's country.
Stored text isn't rendered again: an invoice keeps its lines when the gym's language changes later. What staff typed
(plan and product names, charge descriptions) is stored as typed.

**Translators.** `createTranslator` (`@plaingym/shared`) shows a message the language lacks in English (never the
raw key) and picks plural forms (`<message>_one`, `<message>_other`, ...) with `Intl.PluralRules` from a numeric
`count`, which it shows formatted in its `formattingLocale` where it fills `{count}`. On the server,
`createContextTranslator(english)` builds a translator at module scope that reads the current language and formatting
locale on each call. The web app has one translator, `t` (`apps/web/src/lib/i18n.ts`): the entry point reads the
page's language with the shell bootstrap (`/api/auth/bootstrap` answers the request's `language`), loads that
language's catalog and only then imports the app, so translations read at module scope see it; a language change
reloads the page. The web bundle holds English; each other language is its own chunk, loaded only on a page that
shows it.

**Formats.** Dates, numbers and money are formatted in `formattingLocale(language, region)`: the language with the
gym's country (`pt-BR`, `pt-PT`, `en-CA`), or the language's own tag without a country, so an English gym with no
country formats exactly as `en` did. The shared formatters (`formatMinorUnits`, `formatCount`) take the locale; in the
web app `formatCount` and `lib/instant.ts` default to the page's `displayLocale()`.

## Areas, contracts and registries

Each area folder exports `routes` and `jobs` arrays that `core/registry-areas.ts`
collects. A route's request and response types come from a contract in
`packages/shared/src/contracts/`, so the server, the web client and the OpenAPI
document share one definition. Areas talk to each other through the interfaces in
`apps/server/src/core/interfaces/` (projections and aggregates, never database
handles), each with an in-memory fake for tests.

`core/runtime.ts` is the one place that builds real services: it gives each area
its infrastructure (storage, email, payments, the job queue, the clock) and
replaces placeholder routes with configured ones (setup's placeholders answer
503 "not configured" until it does).

Optional modules (`apps/server/src/modules/`) own their schema, routes and UI,
sit behind a per-gym switch in `gyms`, and aren't imported by core or areas
(enforced by lint). The registry checks the switch on every request and job, so a module's public routes answer
404 while the gym has it off. A module keeps small per-gym settings through
`areas/settings/module-settings.ts`, which saves them in the gym's settings under
the gym revision and audits each save. The public website
(`apps/server/src/modules/website/README.md`) is the first module.
Modules can register staff-only preparation routes in `settingsRoutes`; the registry
rejects other permission kinds, and a staff route whose capability is missing or is granted to
every staff role, and mounts these routes independently of the gym's switch.
The website uses this field for `/api/website` preparation and
`GET /api/website/photos/{photoId}` private previews (`settings.manage`, `no-store`), with
`GET /api/website/theme.css` for the draft preview's colors.
Preparing content does not enable the public pages or public photo routes.
Private lessons (`apps/server/src/areas/privates/README.md`, [private-lessons.md](private-lessons.md)) are part of
the core areas but switched per gym the same way: `gyms.private_lessons_enabled` adds `privates` to the gym's
enabled modules, so a route, job or navigation entry registered with `moduleId: 'privates'` exists only while it's on.

## Data

PostgreSQL holds everything except file contents. The rules that matter most:

* Every gym-owned table has `gym_id`, row-level security forced on, and composite
  foreign keys that include `gym_id`, so a row can't point at another gym's row.
* The app connects as `app` (no `BYPASSRLS`); `maintenance` runs migrations,
  backups and restore.
* Migrations are generated by drizzle-kit and are expand/contract: a column is
  never dropped in the release that stops using it. Patch releases carry no
  migrations.
* Money is an integer in the currency's minor units, as Stripe takes it (cents
  for USD, whole yen for JPY, fils for KWD), with a currency. Any currency is
  accepted; `@plaingym/shared/money` holds each currency's decimal places and is
  the only code that converts amounts for display or from a typed price. Prices,
  invoice totals and Stripe refunds land on the step Stripe charges in (whole units for
  ISK and UGX, a last digit of 0 for the three-decimal currencies); a saved-method
  charge below Stripe's minimum, or off the step, is skipped and left for a manual payment.
  Timestamps are `timestamptz`; billing dates are computed in the gym's timezone.
* Secrets stored in the database (Stripe keys, SMTP passwords, SMS credentials, backup credentials,
  the gym's QR key) are encrypted with `APP_ENCRYPTION_KEY`.
* State changes write an `audit_events` row, except a round timer's run actions (start, pause, resume, reset), which
  change transient state every few minutes.

The table inventory, the security SQL and the scoped-access helpers are in
`packages/db/README.md`.

Announcements can include an optional text body. Their separate SMS job, recipient
groups and outcome counts allow email to finish while texts wait for 08:00 gym
time. Texts require announcements consent, deduplicate normalized phones, include
the gym name and STOP line within 480 characters in every shipped language, and
pause outside 08:00-21:00.
The announcement service accepts the gym SMS resolver and keyed phone digest as
constructor options; see its [module README](../apps/server/src/areas/announcements/README.md).

SMS infrastructure stores number-bound notices and announcements consent on members,
and separate notices consent on household billing phones. Normalization uses
`@plaingym/shared/phone` with the gym country. `sms_deliveries` retains at-most-once
send state, `sms_daily_usage` bounds attempts per gym-local day,
`sms_opted_out_numbers` lists numbers that replied STOP, and `sms_outbox`
captures demo texts. These tables have forced gym RLS. The switch defaults off;
Go-live requires a readable provider before enabling it. The owner sets a daily
cap from 1 to 100,000 (default 1,000); the SMS Health tile reports attempts and
cap refusals for the gym-local day without phone numbers. Demo texts share the
email outbox and never contact a provider. The cap stays editable in sandboxes
and on operator-managed installs. Settings and delivery share one reader for the
encrypted provider config, ignoring newer top-level and nested keys after rollback.
Removing a provider leaves the switch on and Health warns that texts cannot be sent.
Go-live marks text delivery not applicable when the switch is off with no provider.
It reports unreadable saved settings and failed status reads as needing attention
regardless of the switch.
Class-cancellation and waitlist-promotion notice handlers accept an optional gym
SMS resolver and keyed phone digest. Both use notices consent and durable delivery
keys. Staff can choose email, text or both for a class cancellation. When both
channels are used, each handler attempts text after email, even if email fails.
Texts prefer each member's consented phone, then the household billing phone.
Email uses the member's own address, then the household billing address.
Cancellation notices group booked and waitlisted members by destination. They
list the members covered unless the only recipient is one member reached at
their own email or consented phone. A household fallback always lists the
members it covers. A restored class can send a "back on" notice to the members
whose places came back, by email, text or both, through the same consent, switch
and cap checks. See the
[announcements](../apps/server/src/areas/announcements/README.md#class-cancellation-notices)
and [bookings](../apps/server/src/areas/bookings/README.md#promotion-notices) module notes.
Billing's optional SMS services use
this infrastructure for receipts, failed-payment/authentication notices and card
expiry reminders, with independent links and durable send keys.
Staff signed-link sends support SMS,
and card re-collection campaigns can text consented billing recipients using
the same campaign credential. Delivery composition supplies the SMS resolver
and canonical origin independently of SMTP (`areas/links/service.md`).

## Background jobs

Jobs live in the `jobs` table and run in the server process (`infra/jobs/README.md`).
Workers claim with `FOR UPDATE SKIP LOCKED`, hold a 30-second lease with a
heartbeat, and run at most one job per gym and lane at a time (four per
process), so one gym's backlog never starves another. Long batch work (the daily
charge run, imports, exports, campaigns) and member notices about a class (a
cancellation or restore notice) each run in a lane of their own beside the gym's
other jobs. Jobs are at-least-once, so every
external effect uses an idempotency key. Cron schedules are evaluated per gym in
the gym's timezone. Finished jobs are pruned on a retention schedule.

A job every 15 minutes runs the audit catch-up: steps that fill or correct tables from
audit rows an earlier release wrote without them (after a rollback and a second
upgrade). Most billing jobs, a few other jobs and staff or operator actions, a payer's
card setup and a redelivered Stripe event run them first when the process hasn't yet,
or when they haven't run for 20 minutes (`areas/health/README.md`, Audit catch-up).

Producers that need a job to commit with application writes use
`withJobTransaction(forGym, gymId, callback)` and pass its caller transaction to
`Jobs.enqueue` as the optional fourth argument. Enqueue uses that same gym-scoped
handle for insertion and deduplication; ordinary enqueue inside a transaction is
rejected. Member erasure queues all of its cleanup this way (each revoked card's
detach, the release of the erased photo and signature images, and the last
household member's customer redaction), then calls the payment provider and file
storage after commit.

## Billing

Billing uses the gym's own Stripe account. The local `invoices` table is the
source of truth; Stripe is the processor. In outline:

* **Catalog and memberships** (`areas/billing/catalog.README.md`,
  `memberships.README.md`): plans, charge types, tax rates, memberships; the
  [class pack catalog](../apps/server/src/areas/billing/packs/README.md) manages
  revision-checked pack prices and tax links. Staff sell packs as one-off invoices;
  zero-total sales settle immediately (the hourly sweep recovers interrupted
  settlements when due), payment grants credits and a full refund
  reverses unused credits. Live check-ins spend one credit under the member lock
  unless an active or trial membership covers the visit; imports never spend.
  All staff may undo a live attendance through `attendance.manage`, deleting the
  visit and returning any spent credit to its original lot in one audited
  transaction. The kiosk refuses an exhausted pack holder with a neutral
  front-desk message; staff may still record the visit without a credit and see a
  notice that more credits are needed.
  The [discount catalog](../apps/server/src/areas/billing/discounts/README.md)
  lets owners and admins manage named percentage, fixed-amount and signup-fee
  waiver terms, with plan eligibility and optional codes. Staff can select one
  by ID or code when assigning a membership. Applications reserve uses under a
  row lock and retain their terms; recurring billing consumes an allowance only
  for a full cycle, in the transaction advancing the due date. Partial periods
  receive the discount without consuming an allowance, and waived signup fees
  produce no invoice. On `/join` a visitor may enter a code (never a discount ID):
  every refused code gets one neutral answer behind the join rate limits, and a
  join takes one use per person, all or none, with its memberships and first invoice in one
  transaction, so a replay takes none. A submitted join still unpaid on the
  seventh local day after submission is voided by the nightly join cleanup, once
  the payment provider confirms its Checkout sessions expired: its invoice voided
  (lines kept), its link revoked and its pending memberships cancelled, and its
  uses given back exactly once, including a submission interrupted before its
  invoice; the people, waivers, leads and household stay
  for staff follow-up (see the
  [join README](../apps/server/src/public/pages/join.md)). A join still waiting
  for payment confirmation on its 21st local day is marked stalled for staff
  follow-up and automatic cleanup checks stop.
  Owners and admins can add, replace or remove a live membership's discount with
  its revision, effective on the next invoice without proration. Plan switches
  keep its remaining cycles only when the applied snapshot allows the new plan;
  the preview reports whether it is kept or ended. Scheduled switches resolve
  that eligibility before the cycle is priced. Membership invoice lines retain the billed
  full-period unit price and discount so an immediate upgrade credits the terms that
  were billed, even after a later discount edit or its final cycle. An upgrade
  requires a current-period cycle or first-period bill; a previous switch invoice
  supplies updated terms but cannot replace a voided or refunded period bill.
  Membership changes also derive member status: any active membership, then any
  trial, then any frozen membership, then cancelled if all are cancelled and at
  least one ever left pending, as recorded in its audit history. An older join's
  `public.join.member_activated` counts for that member's own join membership even
  before its paid-invoice activation effect runs. Only pending live
  memberships, no memberships, or memberships that never left pending preserve
  the staff-set status. The memberships import uses this same reconciliation
  after inserts and updates; only inserts win existing leads, and imports never create
  leads. A pending join trial follows the same priority: an active sibling wins,
  and freezing the only started trial makes the member frozen. Voiding an unpaid
  join reconciles against the remaining memberships in the same transaction.
  Staff edits stand until the next membership change. The daily trial-end and
  resume-date job uses the same transaction and member revision guard; changes
  audit their causing membership. Even with pack credits left, a member whose
  memberships are all cancelled after a trial or activation goes to the kiosk's
  front desk. See the
  [membership status rule](../apps/server/src/areas/billing/memberships.README.md#member-status).
* **Invoicing** (`areas/billing/invoicing/`): pure calculation of invoice lines and tax.
* **Charge runner** (`areas/billing/runner/`) creates and confirms a PaymentIntent
  with separate idempotency keys. A settling bank debit puts the invoice and
  attempt, when present, in `processing`. Webhooks record settlement. The hourly
  sweep checks a debit older than ten days by intent ID. For a Checkout debit it
  records a confirmed settlement or applies a reported failure or cancellation.
  A customer mismatch, a pending intent, or an already resolved runner attempt
  produces one audit per invoice, reason and intent, and the hourly job continues.
  The staff dashboard counts affected invoices while the intent remains
  unrecorded and is the latest intent of a processing invoice, or its late
  debit is unresolved. Owners and admins can stop waiting for a flagged debit
  from the invoice once a Stripe read made after their click reports it failed or
  cancelled; the invoice becomes collectible again without dunning or retries.
  When the debit failed on an unusable bank account, its saved bank method is
  removed. A debit flagged because its Stripe customer isn't the household's
  that settles stays unrecorded by the sweep; when it has no charge-runner attempt,
  or one that ended as failed or canceled, the owner can record it from the invoice
  after checking Stripe's payment, which the server reads again and records once,
  audited, only if it succeeded with the invoice's amount and currency.
  The sweep also checks debits that began processing on terminal invoices. A settled
  debit on one of those invoices is recorded as a duplicate and reserved for refund
  once the customer matches, unless it was started before staff recorded the invoice as
  paid by hand (below). A late debit Stripe reports as failed is marked
  resolved, with an audit, which removes it from future sweeps.
  A failed bank payment can be retried on the gym's schedule until three bank
  attempts have failed. An unusable bank account is revoked and its invoice's
  automatic retries stop. A saved method Stripe no longer has for the customer
  (removed in its dashboard, or attached to another customer) fails the attempt
  once, before any PaymentIntent exists: the method is revoked and the invoice
  moves into dunning as for a decline (it isn't one of the three failed bank
  attempts). Other errors creating or confirming a
  charge leave the attempt for reconciliation, which abandons it to be tried again.
* **Transitions** (`areas/billing/transitions/`): the only code that changes invoice
  state; its effects (receipts, dunning, membership activation, class credit grants
  and full-refund reversals)
  run as jobs. Effects that exhaust automatic recovery remain on Health after job
  retention; owners and admins can retry them with a fresh recovery budget or
  dismiss them as handled by hand, acknowledging the retained failed job so Health
  stops counting it. These actions and automatic resets share the
  invoice lock and commit their queue changes and audits atomically.
  Optional SMS services send receipts and failed-payment/authentication notices
  to the household's consented billing phone, otherwise notices-consented members
  at its billing email, once per phone. Card-expiry texts share the existing alert
  job. Each text reserves its key and creates its own signed links atomically;
  definite non-sends revoke links, while accepted or uncertain sends retain them
  and never send again. Staff receipt resends send email only. Email and SMS have
  independent switches and outcomes.
  Owners and admins can void an open or past-due invoice with a reason once no
  card attempt is pending. The void first cancels an attempt awaiting
  authentication and expires a reserved Checkout at Stripe, outside any
  transaction, and refuses when either turns out paid or Stripe can't be reached.
  An expired Checkout's webhook clears the invoice's session and reservation.
  Voiding revokes pay links and stops dunning and retries. A late card success is
  recorded as a duplicate and refunded, keeping the invoice void. Voiding changes
  no membership or future invoice; cancelling a membership leaves unpaid invoices owed.
* **Webhook inbox** (`areas/billing/webhooks/`): verify the signature, store the
  event once, process it in a job. The hourly recovery sweep uses partial indexes
  on unprocessed events to find failed original dispatches with or without an error
  marker. It audits an exhausted retry budget once and skips the event in later
  sweeps until its dispatch is reset, which reopens recovery. A redelivery resets
  it, and so does saving a Stripe key of the event's account and mode, in Settings or
  the setup wizard. An event that fails again after such a save no longer blocks a
  Stripe disconnect. After a disabled or deleted endpoint is repaired, or a disconnected Stripe
  account is connected again, a job lists the events Stripe sent meanwhile and stores them in the
  same inbox. A Stripe payment made before staff recorded its invoice as paid by hand isn't
  refunded as a duplicate, however the app learns of it: staff are asked to check it.
* **Signed links and campaigns** (`areas/links/`): pay, update-card, waiver and
  onboarding links, sent one at a time or as a campaign.
  Announcement unsubscribe links (`areas/announcements/unsubscribe.ts`) are
  minted inside their caller's transaction and excluded from staff link actions.
  Their page and strict one-click POST change only the linked member's separate
  announcement preference through `forHousehold`.

Stripe-hosted Checkout collects cards and, when enabled, US bank accounts for
USD gyms and Canadian pre-authorized debits for CAD gyms. A bank debit can be
processing after Checkout completes. The member can open the portal while the
first payment settles, and the invoice updates when Stripe reports the outcome.
PlainGym stores processor IDs and masked payment details. Full card and bank
account numbers stay with Stripe. See [Stripe setup](self-hosting.md#stripe).

## Infrastructure modules

Waiver versions contain either text or an immutable uploaded PDF reference.
The waiver module validates PDF uploads through `infra/pdf/document.ts` and stores
their bytes through `Uploads`. Signing snapshots retain the original reference,
hash, page count and size; signed copies copy those pages and append generated
signing details. Reads never substitute a newer template. Document delivery uses
an injected stable signer and canonical gym origins: short-lived, gym-bound app
URLs give local and S3 storage the same response headers. See
[`areas/waivers/README.md`](../apps/server/src/areas/waivers/README.md) for composition.

Third-party SDKs are imported only inside `apps/server/src/infra/` (lint-enforced).
Each module has an interface, a production adapter and a fake, and a shared
contract suite runs against both (`core/registry-infra-contracts.ts`):

| Module | Production adapter |
| :--- | :--- |
| `auth` | Better Auth: sessions, magic links, passwords, optional Google sign-in (`infra/auth/README.md`) |
| `jobs` | PostgreSQL queue (`infra/jobs/README.md`) |
| `email` | Nodemailer over SMTP, with durable per-message send state (`infra/email/README.md`) |
| `sms` | Twilio Messages REST over `fetch`, a consent and daily-cap wrapper, durable send state, and demo outbox (`infra/sms/README.md`); its shared fake/provider contract suite is in that module |
| `payments` | Stripe, on the gym's own keys (`infra/payments/README.md`) |
| `storage` | Local disk or an S3-compatible bucket, plus the backup destination (`infra/storage/README.md`) |
| `pdf` | Bounded PDF rendering with pinned fonts (`infra/pdf/README.md`) |

None of them may be called inside a database transaction: services reserve and
commit, call out, then record the outcome in a new transaction.

## Tenancy modes

`TENANCY=single` (the default) serves one gym, created by the setup wizard, on
one hostname. `TENANCY=multi` serves several gyms from one install: each is
created with `gym-app gyms create` or the operator API and resolved by its hostname. Multi-gym mode
requires S3 uploads and install-wide SMTP, refuses password sign-in, and has no
in-process backups or restore. The code and schema are the same in both modes,
and no feature reads across gyms. A gym is `active`, `suspended` or `deleting`, and
only an `active` one is served or runs jobs; a browser opening a page at a
`suspended` gym's hostname gets a notice naming the gym instead
([operator-api.md](operator-api.md#suspend-and-resume)). With `OPERATOR_API_TOKEN` set, a
multi-gym install also serves the operator API under `/api/operator/`
([operator-api.md](operator-api.md)), its own app with its own OpenAPI document,
which names its gym in the path instead of resolving one by hostname.

## Demo mode

In demo mode, one install job maintains a ready seed pool and replaces a read-only
showcase when its local date changes, keeping it available until the swap commits.
Failed or interrupted seeds are discarded rather than replayed on partial data.
Gym metadata stores reservations, hashed queue tickets and copy
handoffs. Row locks protect claims and one-time consumption. The scheduler and
worker policy exclude showcase and pooled gyms from gym jobs. Private copies
record activity at most every five minutes and expire after two idle hours by
default, never more than 24 hours after allocation. Discovery polls do not count
as activity. See [demo.md](demo.md).

## Testing

Unit tests need no database; integration tests run against a real, disposable
PostgreSQL. The billing scenario suite (`areas/billing/scenarios/`) drives whole
billing flows through the fakes and, optionally, Stripe test mode. End-to-end
tests run the production image in Docker with a browser (`e2e/README.md`). A memory check
runs the shipped Compose stack under load and fails over its budget (`deploy/test/memory/README.md`).
`pnpm verify` runs types, lint, compliance and the tests a branch affects; CI runs
the full suite. See [development](development.md#checks-and-boundaries).
Verification generates shared inputs once, then calls the same `test:run` and
`compliance:run` bodies used by the corresponding package scripts.
