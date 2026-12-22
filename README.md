<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<div align="center">

<h1>PlainGym</h1>

<p><strong>Free and open source gym management for martial arts academies and boutique gyms.</strong><br>
Run your gym on your terms, with your data on your own server.</p>

<p>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License: AGPL-3.0"></a>
<a href="https://github.com/plaingym/plaingym/actions/workflows/ci.yml"><img src="https://github.com/plaingym/plaingym/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

[Install](docs/install.md) · [Try the demo](https://tryplaingym.app) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

</div>

<p align="center">
<a href="apps/server/src/demo/screenshots/members-light-2x-61df464679d30359.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/members-dark-2x-78351c50a425c91f.webp">
  <img src="apps/server/src/demo/screenshots/members-light-2x-61df464679d30359.webp" alt="A member profile in the PlainGym admin, with household details and membership tabs" width="100%">
</picture>
</a>
</p>

> [!NOTE]
> PlainGym has been stable since 1.0.0; see the [changelog](CHANGELOG.md) for the
> current release. Patch releases (x.y.Z) carry fixes only and installs apply them each
> night, with rollback ([versioning](docs/versioning.md)).

## Why PlainGym

PlainGym runs a whole gym from one install: the staff admin, members and families,
classes and booking, ranks, a check-in kiosk, a member app, billing, waivers and an
optional website.

- **Your own data.** Member records and payments stay on a server you control.
- **Open standards.** PostgreSQL, Docker and a documented API keep your setup portable.
- **Open source.** Read, change and share the code under the AGPL-3.0 license.
- **Free to self-host.** Install it on your own server at no cost. Payments go through
  your gym's own Stripe account, and PlainGym takes no cut.

## Features

### Members and households

Families, contact details and member records in one place. One payer per household,
statuses, tags, photos, emergency contacts, staff-only notes and medical notes. Each
profile shows the member's age beside their birth date and marks their birthday, the
dashboard's **Birthdays today** lists the active members celebrating one, and a
session's staff roster marks members whose birthday falls on that session's date. A
profile also says when an opt-out holds announcement emails back, and staff can clear
it when the person asks to get them again.

<p align="center">
<a href="apps/server/src/demo/screenshots/members-light-2x-61df464679d30359.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/members-dark-2x-78351c50a425c91f.webp">
  <img src="apps/server/src/demo/screenshots/members-light-2x-61df464679d30359.webp" alt="A member profile with household details" width="100%">
</picture>
</a>
</p>

### Credentials

Governing body memberships, background checks, safeguarding courses, first aid: each gym names the
types it keeps, for members, coaches or both, with numbers, expiry dates and history. Warnings,
reminder emails, a weekly staff digest and a dashboard tile show what is about to lapse, and
optional rules can require a credential to check in, be promoted or coach a class. Members and staff
send in renewals with a photo or PDF for staff to approve, a CSV import brings in existing records,
and background checks stay with owners and admins. Every staff role, front desk included, sees the
Credentials report and tile. `CREDENTIAL_PROOF_RETENTION` decides whether a
proof file is kept or deleted once its record is approved ([docs/credentials.md](docs/credentials.md)).

<p align="center">
<a href="apps/server/src/demo/screenshots/credentials-light-2x-b431bc9bbd35d7c0.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/credentials-dark-2x-5da577e66a4e5ebb.webp">
  <img src="apps/server/src/demo/screenshots/credentials-light-2x-b431bc9bbd35d7c0.webp" alt="The credentials report: governing body memberships, first aid, safeguarding and background checks, the lapsed and expiring first" width="100%">
</picture>
</a>
</p>

### Ranks and promotions

Belts and stripes, or kyu and dan. Set criteria for classes, time at rank and age,
see who is ready, promote several members together, and keep an optional certificate
or registration number on any promotion; members see that number in their portal's
promotion history.

<p align="center">
<a href="apps/server/src/demo/screenshots/ranks-light-2x-820ccb57fcd23e09.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/ranks-dark-2x-4a9d2d586d9723e8.webp">
  <img src="apps/server/src/demo/screenshots/ranks-light-2x-820ccb57fcd23e09.webp" alt="Rank settings and promotion readiness" width="100%">
</picture>
</a>
</p>

### Schedule and booking

Weekly class templates with capacity limits, a waitlist that moves people up on its
own, a cancellation cutoff, and attendance taken by coaches. Coaches can ask for cover
and take each other's classes.

<p align="center">
<a href="apps/server/src/demo/screenshots/schedule-light-2x-9cb2ab6d4a22dd8b.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/schedule-dark-2x-e17258ebe8e34779.webp">
  <img src="apps/server/src/demo/screenshots/schedule-light-2x-9cb2ab6d4a22dd8b.webp" alt="A weekly class schedule" width="100%">
</picture>
</a>
</p>

### Billing with your own Stripe

Memberships, signup fees, family discounts, promo codes and class packs. Stripe
collects card details and, when enabled, US or Canadian bank account details
through Checkout. Failed payments can be retried through a payment link.

<p align="center">
<a href="apps/server/src/demo/screenshots/billing-light-2x-41330870e360d311.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/billing-dark-2x-7c9b92091ea6671f.webp">
  <img src="apps/server/src/demo/screenshots/billing-light-2x-41330870e360d311.webp" alt="Membership plans with prices and billing periods" width="100%">
</picture>
</a>
</p>

### Leads and reports

A leads board with sources, conversion and search by name, email or phone, member activity, revenue by plan,
attendance by program and class tag, a heatmap of check-ins by weekday and hour that shows when the gym is busy,
classes taught by each coach, and member emails.

<p align="center">
<a href="apps/server/src/demo/screenshots/reports-light-2x-1433d1588107f35a.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/reports-dark-2x-b52102c9aeb27579.webp">
  <img src="apps/server/src/demo/screenshots/reports-light-2x-1433d1588107f35a.webp" alt="A heatmap of the attendance report's check-ins by weekday and hour" width="100%">
</picture>
</a>
</p>

### Join, trial, drop-in

Public sign-up straight through to the member portal, trial requests sent to staff,
and drop-in waivers signed before class.

<p align="center">
<a href="apps/server/src/demo/screenshots/join-light-2x-fc0169b78947e84f.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/join-dark-2x-d75e641f15953f2e.webp">
  <img src="apps/server/src/demo/screenshots/join-light-2x-fc0169b78947e84f.webp" alt="The public join page with membership plans" width="100%">
</picture>
</a>
</p>

### Member portal

An installable app for members: book classes, show a check-in QR code, follow rank
progress, pay invoices and manage the household. A heatmap shows their last 12 months of
visits day by day, with this week's count and how many weeks in a row they've trained; staff
see the same on the member's page. A household's login can say which adult uses it, so a
parent who only pays is never mistaken for a member who trains.

The gym's own look reaches it, and the kiosk, public pages and display screens: an accent,
background and card color, bundled or uploaded heading and body fonts, corner rounding and a display
background image, under **Settings → Gym details → Brand**, with text contrast checked when saved.

<p align="center">
<a href="apps/server/src/demo/screenshots/portal-light-2x-1be7dc944ed041c0.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/portal-dark-2x-513687fd23a79a3d.webp">
  <img src="apps/server/src/demo/screenshots/portal-light-2x-1be7dc944ed041c0.webp" alt="A member's year of attendance as a heatmap in the phone-sized member portal" width="55%">
</picture>
</a>
</p>

### Waivers and onboarding

Waiver templates with guardian signing for minors and a PDF of each signed copy.
One link collects a payment method and a waiver, and offers a portal invite.

<p align="center">
<a href="apps/server/src/demo/screenshots/waivers-light-2x-b2490f69b32b6fbe.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/waivers-dark-2x-69213834238609bd.webp">
  <img src="apps/server/src/demo/screenshots/waivers-light-2x-b2490f69b32b6fbe.webp" alt="A waiver signing page" width="55%">
</picture>
</a>
</p>

### Check-in kiosk

A tablet at the front desk. Members check in with a name and PIN or a QR code,
families together. Payment issues stay off the shared screen.

<p align="center">
<a href="apps/server/src/demo/screenshots/kiosk-light-2x-300c9e2b2f7c16a8.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/kiosk-dark-2x-f5dc56b7a65703be.webp">
  <img src="apps/server/src/demo/screenshots/kiosk-light-2x-300c9e2b2f7c16a8.webp" alt="The tablet check-in screen" width="100%">
</picture>
</a>
</p>

### Your server, looked after

A one-command install and setup wizard, encrypted backups with restore, nightly patch
updates with rollback, an overnight server restart when an Ubuntu security update needs one,
health checks, CSV import and export, and an optional gym website.
The website can wear the gym's own design: the owner uploads a stylesheet with its images and WOFF2 fonts,
previews the draft, then publishes it, with **Roll back** and **Reset to default** always there. The server checks
the CSS before keeping it (no `@import`, no addresses on other sites, no script), and only the website's pages load
it, never the join pages, portal, kiosk or admin.
**Download design kit** gives an AI assistant what it needs to write that stylesheet (the current CSS, a copy of
each page and a ready prompt), uploads warn about names that match nothing and hard-to-read colors, and an uploaded
font can be the brand font too ([guide](docs/website-design.md)).
The same draft can hold the gym's own HTML for the header, footer and home banner, and up to 10 extra pages under
`/p/` in the menu, with placeholders such as `{{gym.phone}}` and live blocks such as `{{schedule}}` and `{{plans}}`
(no script, forms, frames or media; prices, classes and the join links always come from the app).
The installer keeps the server's passwords and encryption key in its private `.env` and
in a secrets volume, where the app reads them from files ([secret files](deploy/README.md#secret-files)).
A NAS runs it from one Compose file with two values filled in, reached through a Cloudflare Tunnel,
the NAS's own reverse proxy or router ports, and prints the setup link once the gym's address works.
On a Synology NAS, an install script run once from DSM's Task Scheduler checks the release's
signature, starts it and leaves the setup link in a text file.
Its updater sidecar, the only container that holds the Docker socket, installs nightly patch
releases with rollback there too. Where the updater container installs updates
(`UPDATER=sidecar`, as on a NAS), an owner can also ask for a newer release from
**Settings → Updates** with "Update now", and see how it went on the Health page; the updater
checks the release's signature and rollback floor itself before installing it.
A test install (`LOCAL_TEST_MODE=true`) lets you try the app on your own network first: every
screen says so, and it takes no real payment and keeps member emails and texts off until the full setup,
turning billing, member emails and member texts off at start if they were already on
([configuration](docs/configuration.md#address-and-network)).

<p align="center">
<a href="apps/server/src/demo/screenshots/server-light-2x-43c50482a5b59bfe.webp">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/server/src/demo/screenshots/server-dark-2x-625cb2d4ef754590.webp">
  <img src="apps/server/src/demo/screenshots/server-light-2x-43c50482a5b59bfe.webp" alt="The Health page with service checks" width="100%">
</picture>
</a>
</p>

Nothing in the app assumes one martial art. [Content packs](packs/README.md) bring the
rank systems for BJJ, judo, karate and taekwondo, and suggested programs, class tags and
round timer presets for those and for Muay Thai and functional fitness.

## Languages

PlainGym is available in **English** and **Português (Brasil)**: the setup wizard, admin,
member portal, kiosk, public pages, and the emails and texts it sends. The Portuguese was
machine translated and hasn't been reviewed by a person yet.

- Pick the gym's country and language in the setup wizard after **Start fresh**, or later in
  **Settings → Gym details → Language and region**. Dates, numbers and money follow the country.
  The wizard's first screen also offers its language, so a restore can be run in it.
- Members and staff can choose a language of their own, and visitors can switch on the
  public pages while the gym allows it. The kiosk shows the gym's language.
- What your gym writes, and the names that come from content packs, stay as written.

Better wording and new languages are welcome: see [translations](locales/README.md).

## Get started

You need a domain name, a small Ubuntu server (at least 1 GB of RAM) and about 30
minutes. The [install guide](docs/install.md) assumes you have never run a server before.

| Step | What you do | Guide |
| :--- | :--- | :--- |
| 1. Install | Point a name at the server and run one command. It prints a private setup link. | [Install](docs/install.md) |
| 2. Set up | Open the link and follow the setup wizard. Store the backup key it shows once. | [Setup wizard](docs/self-hosting.md#setup-wizard) |
| 3. Bring your members | Import from CSV, collect cards again and invite members to the portal. | [Importing](docs/importing.md) · [Cards](docs/card-recollection.md) · [Portal](docs/member-portal.md) |
| 4. Go live | Turn on billing and member emails. | [Going live](docs/going-live.md) |

```sh
curl -fsSL https://github.com/plaingym/plaingym/releases/latest/download/bootstrap.sh \
  | sudo sh -s -- --hostname gym.example.org --email owner@example.org
```

After that the server mostly runs itself: see [what happens each night](docs/updating.md),
[updating by hand](docs/update-by-hand.md) and [restoring after losing a server](docs/restoring.md).

On a NAS or another machine that runs Docker, each release's `compose.yaml` is the whole
install in one file: fill in your gym's address and your email, choose how visitors reach
it (a Cloudflare Tunnel, the NAS's own reverse proxy, router ports, or a local test on your
own network first), and start it as a Compose project. On a Synology NAS, the release's
`synology-install.sh` does all of that for you: fill in the same values at its top and run it
once from DSM's Task Scheduler; it checks the release's signature before it starts anything
and writes the setup link to a text file you open from File Station. Its updater sidecar
installs patch releases each night and the newer releases an owner asks for with Update now.
See [install on a NAS](docs/install-nas.md), which starts with the script and also says why a
small server is usually the better home for a gym.

## Try the demo

Try it at [tryplaingym.app](https://tryplaingym.app). Look around the shared showcase,
then make a private copy and switch between owner, coach and student without creating
an account. Copies are deleted within 24 hours, and billing uses Stripe test mode. To
run the same [sandbox demo](docs/demo.md) on your own computer or server, see its guide.

## How it works

```mermaid
flowchart LR
  people["Staff, members<br>and the kiosk"] -- HTTPS --> caddy["Caddy<br>certificates"]
  caddy --> app["PlainGym app<br>admin · portal · kiosk<br>website · API · jobs"]
  app --> db[("PostgreSQL")]
  app -- payments --> stripe["Your Stripe<br>account"]
  app -- email --> smtp["Your email<br>provider"]
  app -- encrypted backups --> s3["S3-compatible<br>bucket"]
```

- **One install, one gym.** Docker Compose runs three containers: Caddy, the app and
  PostgreSQL. It fits in 1 GB of RAM with swap, on amd64 or arm64.
- **Strict separation.** Every query is scoped to the gym and checked by PostgreSQL's
  row-level security; a member only ever sees their own household.
- **No lock-in.** Stripe, email and storage sit behind small modules, and **Export gym data**
  downloads a ZIP with one CSV per dataset.

The details are in the [architecture](docs/architecture.md) and the
[security model](docs/security-model.md).

## Documentation

| For | Start with |
| :--- | :--- |
| Gym owners | [Install](docs/install.md), [self-hosting](docs/self-hosting.md), [importing](docs/importing.md), [member portal](docs/member-portal.md), [going live](docs/going-live.md) |
| Operators | [Configuration](docs/configuration.md), [install reference](docs/install-reference.md), [update reference](docs/update-reference.md), [restore reference](docs/restore-reference.md), [Cloudflare](docs/cloudflare.md) |
| Contributors | [Development](docs/development.md), [architecture](docs/architecture.md), [security model](docs/security-model.md), [versioning](docs/versioning.md) |

Every page is listed in the [documentation index](docs/README.md).

## Development

You need Node **24.24.0**, pnpm **10.34.7** and Docker. Copy `.env.example` to `.env`,
fill in its secrets as described in [development](docs/development.md#local-development),
then:

```sh
pnpm install
pnpm dev:up    # PostgreSQL and Mailpit
pnpm dev       # server on :3000, web app on :5173
pnpm verify    # types, lint and the tests your branch affects
```

[Development](docs/development.md) covers the rest: the sandbox demo over local HTTPS,
builds, and how the tests and checks work.

## Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: you sign the
[Contributor License Agreement](CLA.md) once, and you keep your copyright. AI agents
follow [AGENTS.md](AGENTS.md). Please report security issues privately as described in
[SECURITY.md](SECURITY.md), and follow the [code of conduct](CODE_OF_CONDUCT.md).

## License

PlainGym is licensed under the [GNU Affero General Public License v3.0 only](LICENSE).
If you run a modified version for others, the AGPL asks you to offer them its source;
every running install links to its own source code. Third-party notices are in
[THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
