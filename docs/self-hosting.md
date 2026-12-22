<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Self-hosting

This guide takes a gym from an empty server to a running install, and covers
backups, updates and day-to-day operation. One install runs one gym on one
hostname. Step-by-step guides cover [installing](install.md), [nightly updates](updating.md),
[updating by hand](update-by-hand.md), [restoring](restoring.md), [importing](importing.md), [card re-collection](card-recollection.md),
the [member portal](member-portal.md), [going live](going-live.md) and [demos](demo.md).
For building images and the installer's internals, see
[`deploy/README.md`](../deploy/README.md); for every setting, see
[configuration.md](configuration.md).

## What you need

* **A server**: Ubuntu 24.04 or 26.04 LTS, amd64 or arm64, with at least 1 GB of
  RAM. The whole stack runs on 1 GB with swap (see the memory notes in
  [`deploy/README.md`](../deploy/README.md)). The installer adds 1 GB of swap if
  none is active.
* **A hostname** such as `gym.example.org`, with an A record pointing at the server
  and no AAAA record ([why](install.md#2-point-a-name-at-the-server)). Behind
  Cloudflare's proxy (the orange cloud) is recommended if your domain is on Cloudflare
  ([Cloudflare page](cloudflare.md)); otherwise use a
  DNS-only record. Other proxies fail the installer's DNS check.
* **Open ports**: TCP 80 and 443, and your SSH port.
* **A PlainGym release** to install, from the
  [releases page](https://github.com/plaingym/plaingym/releases). Each release has a
  signed manifest, the deployment files, a one-command `bootstrap.sh`, and an image
  for amd64 and arm64. The server never builds the image.
* **An email sending service** (Postmark, Brevo, Amazon SES or similar), for sign-in
  links, receipts and reminders. Optional: without email, staff sign in with
  passwords and the app sends nothing.
* **A Stripe account**, to take online payments. Optional: without it, staff record
  cash and checks; billing still needs to be turned on for monthly invoices
  ([going-live.md](going-live.md#taking-cash-and-checks)).
* **An S3-compatible bucket for backups** (Cloudflare R2, Backblaze B2, AWS S3,
  MinIO or similar), with an access key that can read, write, list and delete in
  it. Strongly recommended: updates take a backup first and refuse to run
  without backups.

## Install

On the server, run the newest release's `bootstrap.sh`:

```sh
curl -fsSL https://github.com/plaingym/plaingym/releases/latest/download/bootstrap.sh \
  | sudo sh -s -- --hostname gym.example.org --email owner@example.org
```

To install a particular release instead, use
`https://github.com/plaingym/plaingym/releases/download/vX.Y.Z/bootstrap.sh` with its
version in place of `vX.Y.Z`. Either way the install is pinned to that release's version.

`--email` is where the certificate authority sends notices about your certificate. The
bootstrap checks the release's signed manifest and deployment files before it installs
anything; a failed check changes nothing. The installer then checks that the hostname
resolves only to this server, installs Docker, turns on the firewall (SSH, 80, 443),
unattended OS security updates and swap, writes `/opt/plaingym/.env` (mode 0600) with six
independent random secrets, starts Caddy, the app and PostgreSQL, turns on automatic patch
updates (a systemd timer, see [Updates](#updates)) and prints a private setup link:
`https://gym.example.org/setup#token=…`. Re-running the same command is safe.

[Install PlainGym](install.md) walks a gym owner through it from an empty server, including
DNS and SSH. What the installer checks and does, the cloud-init and Compose routes, and
reading `bootstrap.sh` first are on the [install reference](install-reference.md); Cloudflare's
proxy is on [its own page](cloudflare.md).

## Setup wizard

Open the setup link in a browser. The token in it (`SETUP_TOKEN` in `.env`) proves
you control the server; without it no one can create the owner or restore a
backup. If you lose the link, print it again:

```sh
cd /opt/plaingym
sudo docker compose exec -T app gym-app setup-link
```

The wizard checks each field's format as you leave it ("Looks right", or what to
fix), and keeps what you typed into the open step, except passwords, secrets and
keys, in this browser until the step saves, so a reopened wizard picks up where you
left off. A skipped Google page and backups set up later are remembered on the
server. When a step fails, the message at the top of the step is scrolled into view.

The wizard's steps:

1. **Start fresh or restore a backup.** You can choose the wizard's language
   here before continuing. A restore needs the bucket, its credentials, the
   snapshot ID and your backup private key (see [Restore](#restore)), and skips
   the country screen below.

   When you choose **Start fresh**, **Where is your gym?** follows: find your
   country by its name (in English or its own language, such as Brasil) or its
   two-letter code. It fills the gym's language (the country's own when the app
   has it, else English; a language you chose on the first step stays), the
   country that sets date, number and money formats, and the billing currency
   (US dollars when the app can't bill in the country's currency); change any of
   them before you continue, or choose **Back** to return to the start screen.
   The wizard switches to the chosen language at once. The choice stays in this
   browser until the gym details step saves it, and **Change country** reopens
   the screen from steps 2 and 3.
2. **Owner account**: your name and email, and a password if the install has no
   email yet.
3. **Gym details**: name, timezone, address, billing currency and brand color,
   saved with the chosen language and country. The currency can't change
   once billing data exists.
4. **What do you teach?** Choose content packs (rank systems, programs, class
   tags), or none. Everything stays editable.
5. **Your website**: use the built-in public website, or link to the site you
   already have.
6. **Email delivery**: your sending service's SMTP details. The wizard sends a test
   message and saves the settings only if it is accepted, then stays on the step
   to say where it went until you choose **Continue**. Many hosting providers block
   outgoing mail on ports 25, 465 and 587: if the test says the app couldn't connect, use your sending
   service's alternative port, such as 2525. Follow your provider's SPF
   and DKIM instructions. Mail from a new sending domain often lands in spam at
   first, even when it is set up correctly: open the test message's **Show original**
   (Gmail; other providers have a similar view), check that SPF, DKIM and DMARC say
   PASS, and mark early messages **Not spam**. Once email works, sign-in switches to emailed links
   (`AUTH_PASSWORD_LOGIN=auto`).

   An optional **Google sign-in** page follows: enter a Google OAuth client's ID
   and secret to let staff and members sign in with Google, or skip it (see
   [Google sign-in](configuration.md#google-sign-in)). Before saving, the app asks
   Google whether it knows the client: a client Google refuses isn't saved. Google
   checks the redirect address only at sign-in, so after setup sign out and sign in
   with Google once. The wizard skips the page when `.env` already sets Google.
7. **Payments**: a Stripe restricted key (see [Stripe](#stripe)), or skip. After
   **Validate and connect** the page confirms the connection and shows the Stripe
   mode when known. It displays the webhook address when registration succeeds
   and points to Payments settings otherwise. Press **Continue to backups** to
   move on.
8. **Backups**: the bucket and its credentials. The endpoint is the storage
   service's address without the bucket name. The app checks the bucket, generates a
   backup key pair and shows the private key **once**: copy or download it, keep it
   somewhere safe off this server, then paste it back under **Confirm you saved the
   key**. Closing the wizard before that makes a new key next time. The wizard then
   says backups are on; the first snapshot runs at the start of the next hour. Or
   choose **Set up later**.
9. **Import or start fresh**: import members, households, memberships, history and
   (once the gym has a credential type) credentials from CSV exports, or start empty.

After setup, billing and member emails are still paused. Turn them on in
**Settings → Go live** once its checklist is clear: payments configured, cards on
file for paid memberships, current waivers signed, email and backups set up.
The checklist also has an **Online joining** line: it needs billing on, Stripe
connected and one to eight current waivers or agreements, so it clears only once
billing is on.

The admin's **Settings** covers the gym's details, booking rules, billing rules,
currency, drop-in fee, private lessons, go-live and Google sign-in. Its **Integrations** section
(owners only) changes what the wizard set up, or adds what was skipped, through
the same steps: see [After setup](#after-setup).

## After setup

Owners change email, SMS, Stripe and backups in **Settings → Integrations**.
Saved passwords, keys and the webhook signing secret are never shown
again, and every change is recorded in the audit log without them.

* **Email** shows the SMTP host, port, encryption and sender the gym uses, or that
  it uses the install's `SMTP_*` settings. New settings are saved only after a test
  email to an address you choose is accepted. **Remove** asks you to confirm
  first, then goes back to the install's settings, or to no email; the stored
  password can't be shown again. Either change can switch how people sign in
  (`AUTH_PASSWORD_LOGIN=auto`: emailed links with email, passwords without); the
  page says how before you save. Removing email is refused while it is your only
  way to sign in (your account has no password and the gym has no Google client).
* **SMS** connects your gym’s own Twilio account. Type the From and test numbers with
  + and the country code (for example +1 604 555 0123), or set the gym's country
  code in **Settings → Gym details** first. With no recognized country code set (a
  code such as `UK` isn't recognized; the United Kingdom is `GB`), a test number
  without + uses the From number's country code, and with a Messaging Service
  sender it must start with +. Enter its Account SID and either
  an auth token or an API key SID and secret, plus a From phone number or Messaging
  Service SID. The account is checked without sending a message, then one test
  text goes only to the number you enter. Credentials are saved encrypted only
  after both succeed, and are never shown again. **Remove SMS provider** asks you
  to confirm first and then clears them; the stored credentials can't be shown
  again. A failed test names the cause when the provider gives one. Before you
  connect Twilio, upgrade a trial account (a trial sends only Twilio's own
  templates, so the test text fails), wait until Twilio approves the account's
  Primary Customer Profile in **Trust Hub**, and buy an SMS-capable phone number
  under **Phone Numbers → Manage → Buy a number** to use as the From number, or
  add one to a Messaging Service. The number a trial's template texts come from
  belongs to Twilio and can't be used. Each text, including a test, is charged
  to your gym by the provider.
  Register your sender with the provider before sending: for example,
  [US A2P 10DLC registration](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc)
  or [toll-free verification](https://www.twilio.com/docs/messaging/compliance/toll-free/console-onboarding).
  Single-gym installs can use an HTTPS base URL for a Twilio-compatible provider
  such as SignalWire. Multi-gym installs accept only `https://api.twilio.com`.
* **Payments** shows the Stripe mode (test or live) and whether the webhook
  endpoint is registered. A new restricted key is checked and its webhook endpoint
  kept or replaced exactly as in setup. Stripe disables an endpoint it can't reach for
  several days; pasting the same key again turns it back on (so does restarting the
  app), and **Health** warns when webhooks stop arriving. The app then reads from Stripe the
  payments, refunds and disputes it missed. Stripe keeps them for 30 days: if no event had
  arrived for longer than that, some may be missing, and **Health** names the dates to check in
  Stripe. It also does when they still can't be read after a day, or when Stripe refuses to show
  one of them. Connecting the same Stripe account again after disconnecting it reads what it sent
  meanwhile in the same way, if the gym had taken or tried a card or bank payment there.
  If staff record an invoice as paid by hand and the app then learns of a Stripe payment the payer
  had made before that, it doesn't refund the payment or count it as revenue, since it may be the one
  they recorded. It emails owners and admins, who refund it on the invoice if the payer paid twice.
  A bank payment counts from when the payer started it. A payment made after staff recorded theirs
  is refunded automatically, and so is a second one made before it.
  Once any household has a Stripe customer,
  a card is saved or a card payment exists, the new key must be for the same Stripe
  account and the same mode: those customers, cards and payments belong to it.
  To go live after trying billing in test mode, paste the live key: the page lists
  what switching clears and what stays, and switches only after you confirm. Once
  the live key is checked, the Stripe customers and saved cards made in test mode
  and the open Stripe payment and card pages are cleared (members get a live
  customer the first time they pay or save a card, and their links keep working);
  invoices stay, and test Stripe payments stay on them, marked "Stripe test mode"
  (they can't be refunded: no real money moved). Imported Stripe customer IDs and
  cards stay too, since they may be your live ones. The switch waits while a
  payment or refund is still being processed. Once live customers, cards or
  payments exist, a test key is refused. If you skipped Stripe in setup and
  imported households with Stripe customer IDs, a key from any account is
  accepted. With a live key, a customer the account can't read gets a new one the
  first time that member pays or saves a card; a test key can't read live
  customers, so with one, those members' payment and card links aren't available.
  **Disconnect Stripe** deletes the stored key and removes the webhook endpoint.
  Turn billing off first, and wait for any payment or refund in progress. If a Stripe
  payment didn't match its invoice, settle it on that invoice first (**Check with
  Stripe**); the page names the invoices. The app
  closes the Stripe payment and card pages that are open, so nobody can pay on one
  afterwards. Members can't pay online and saved cards aren't charged until you
  connect again; staff still record cash, checks and other payments. Customers, saved
  cards and payment history stay, so connecting the same Stripe account and mode again
  picks up where you left off. Handle later refunds and disputes in your Stripe
  Dashboard, including the refund of a card-paid private lesson cancelled meanwhile:
  staff get an email and the billing dashboard lists it until an owner or admin
  chooses **Already refunded in Stripe** on its invoice. If Stripe refuses the stored key, or it can't be read, open pages can't
  be closed: the page asks you to confirm once more, and you then check the Stripe
  Dashboard for payments made over the next day, and record or refund them. Connecting the
  same account again within 30 days reads them from Stripe too, and leaves one you
  recorded for you to check. That needs a card or bank payment the gym took or tried
  before you disconnected: without one the app can't tell that the account is the same,
  and reads nothing. The same confirmation lets you
  disconnect while payments, refunds or updates from Stripe are unfinished, as after a
  Stripe account was closed, and says how many there are. They stay as they are, and
  connecting the same account again lets the app check how they ended (a bank payment
  about 10 days after it started). System health lists an update that still
  fails. Removed cards and erased members
  that still have to be cleared at Stripe wait until you connect the account again.
* **Backups** sets up backups skipped in setup, or moves them to another bucket,
  or replaces the backup key. As in setup, the app shows a new private key **once**,
  and nothing changes until you paste it back to prove you saved it; until then,
  snapshots keep using the current bucket and key. A new bucket is checked with its
  credentials before the key is made. A snapshot with the new settings starts
  right after you confirm. Snapshots under the old key stay readable only with
  that key until retention removes them, so keep the old key until then. After a
  move, the app no longer manages the old bucket: its snapshots stay there until
  you delete them. The section also shows the last restorable
  snapshot and the retention budget.

Owners also set up, replace or turn off Google sign-in in **Settings → Google
sign-in**, which shows the redirect URI to register with Google. The client secret
is never shown again (only that one is set), a change takes effect on the next
sign-in, and the audit log records each change without the client ID or secret.
Turning it off asks you to confirm first and is refused while Google is your only
way to sign in. When `.env` sets `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, the
section says so and offers no form: see [Google sign-in](configuration.md#google-sign-in).
Google links to an existing login only through a verified email address, and
without email (SMTP) set up a password login stays unverified. To let such a login
use Google, set up SMTP and sign in once with an email link; Google links from then on
(details: [Google sign-in](configuration.md#google-sign-in)).

## Stripe

To collect from bank accounts, make sure your Stripe account has **ACH Direct
Debit** (USD) or **Pre-authorized debits** (CAD) activated, then enable
**Accept bank payments** in **Settings → Integrations → Payments**. That switch
turns bank payments on and off: the app names the payment methods on each Checkout
page, so the Dashboard's on/off setting for the method doesn't apply. For Canadian
accounts, keep **Send Canada PAD mandate, debit initiation, and microdeposit
verification emails** on under **Settings → Business → Customer emails** in the
Stripe Dashboard so members receive mandate confirmations and debit notices.

Each gym uses its own Stripe account, and payments go straight to it. In the
Stripe dashboard, create a restricted key with:

| Permission | Access |
| :--- | :--- |
| Customers | Write |
| Payment Intents | Write |
| Checkout Sessions | Write |
| Payment Methods | Write |
| Charges and Refunds | Write |
| Webhook Endpoints | Write |
| Setup Intents | Read |
| Mandates | Read |
| Events | Read |
| Disputes | Read |

Paste it into the wizard's payment step (or, later, **Settings → Integrations**).
The app checks each permission without
moving money (a missing one is named), then registers its webhook endpoint at
`https://gym.example.org/webhooks/stripe`. Use a test key (`rk_test_…`) to try
billing first; a live key (`rk_live_…`) takes real payments, and replaces the
test key in **Settings → Integrations** once you confirm clearing
the test data. Members enter card and bank account details on Stripe's hosted pages.

## Sign-in

* **With email** (the gym's own SMTP, or the install-wide `SMTP_*` settings), staff
  and members sign in with a link emailed to them.
* **Without email**, staff sign in with a password. Once the gym has email,
  passwords stop working and everyone signs in with emailed links
  (`AUTH_PASSWORD_LOGIN=auto`). To keep passwords after email is set up, put
  `AUTH_PASSWORD_LOGIN=on` in `.env` and run `sudo docker compose up -d`. `off`
  turns passwords off even without email, which leaves no way to sign in until
  the gym has email (see [configuration.md](configuration.md)).
* **Passwords and the first emailed link.** With `AUTH_PASSWORD_LOGIN=on`, the owner
  made at setup and anyone who set a password by accepting an invitation can use
  either way to sign in. A member who set a password while claiming their portal
  login after joining online loses it the first time they open an emailed sign-in
  link, because nobody had confirmed that the address was theirs: their other
  sessions end, they get an email about it, and the audit log records it. They go on
  signing in with links, or staff set a new password for them.
* **Locked out?** Reset the owner's password on the server:

  ```sh
  cd /opt/plaingym
  sudo docker compose exec -T app gym-app auth reset-password owner@example.org
  ```

  Owners and admins reset other staff passwords in the admin.
* **Changing your sign-in email.** Everyone can see and change their own sign-in
  email under **Account** → **Your account** in the admin or member portal once
  the gym has email. The request asks for the current password where the login
  has one and password sign-in is on, or else sends a link to the current address
  first. The change applies when the link sent to the new
  address is opened. An owner who has lost the old mailbox moves their login on the
  server instead; every session ends, and they sign in with the new address:

  ```sh
  cd /opt/plaingym
  sudo docker compose exec -T app gym-app auth change-email old@example.org new@example.org
  ```

## Backups

With backups set up, the app takes an encrypted snapshot of the database and all
uploaded files every hour and uploads it to your bucket. Snapshots are encrypted
with [age](https://age-encryption.org) to your backup key's public half before
they leave the server, so neither the server nor the bucket's provider can read
them; only your private key can.

Retention keeps 24 hourly, 7 nightly and 4 weekly snapshots, plus up to two
pre-upgrade snapshots from the last 30 days, within an 8 GB budget. The snapshot
named by the schema guard is also kept until a later update replaces or clears
that restore point, regardless of age, while it remains complete; it counts toward the same budget.
If it is damaged, **Last backup** names it and normal pre-upgrade retention applies,
so it no longer blocks pruning after 30 days (or after newer pre-upgrade snapshots replace it).
If that restore point is pruned or removed outside the app, **Last backup** keeps
warning that it is missing while the active schema guard still names it.
See [updating](updating.md) for the protection and rollback availability check. Files that
didn't change are stored once and shared between snapshots. The **Health** page
in the admin shows the last successful backup and any failure.

**Keep the private key safe.** It is shown once, in setup or when you replace it
under **Settings**. Without it, the backups can't be opened by anyone.

After rotating the bucket's access key, use **Change storage credentials** under
**Settings → Integrations → Backups**: it checks the new key against the same bucket and
keeps the backup key and the existing snapshots. A failed backup and the Last backup tile
say when the destination rejected the access key, refused access to a key it knows (check
the key's permissions on the bucket), the bucket doesn't exist, or the endpoint couldn't be
reached.

Before a risky change, choose **Back up now** on the **System health → Last backup**
tile (owners and admins), or in **Settings → Integrations** (owners).
It queues a manual snapshot, shows progress, then the completed time and snapshot
ID. Only one manual request can be queued or running; a restore or incomplete
backup setup refuses the action. Manual snapshots count toward normal retention.
Without the admin, run `sudo docker compose exec -T app node /app/maintenance.mjs snapshot`
in the installation directory and keep the snapshot ID it prints.

### Restore

Restore onto a fresh install: install as above with the same or a new hostname, open the
setup link, choose **Restore a backup**, and give the bucket, its credentials, the snapshot
ID (the folder name under `snapshots/` in the bucket) and your backup private key. The restore
verifies the snapshot, loads the database and files, and re-encrypts the stored secrets for the
new install. Billing, member emails and member texts stay off; turn them on in **Settings → Go live** only
after shutting down the old server (billing also requires payment reconciliation). New
snapshots continue, but pruning is held until the owner confirms **the old server is gone** in
the backups section of Settings or on the Last backup tile. Once a held bucket reaches the
retention budget, new snapshots fail until the owner confirms.

[Restore after losing a server](restoring.md) has the steps, including the command-line restore
(`sudo ./restore.sh SNAPSHOT_ID CONFIG_JSON KEY_FILE`) and what to check afterwards; the
[restore reference](restore-reference.md) lists the errors. An interrupted restore resumes when
the app restarts.

## Updates

Releases are numbered `vX.Y.Z`. A patch release (only Z changes) holds fixes and
never changes the database; a minor or major release can.

### Patch releases install themselves

Each night the server installs the newest patch release of the version it runs:
from 1.2.3 it takes 1.2.4 or 1.2.5, never 1.3.0. The installer's timer runs
`update.sh --patch` once a night, in the three hours from the start hour the owner picks in
Settings → Updates (default 02:00–05:00), in the gym's timezone. It checks
the release's signed manifest and the image it names, takes a pre-upgrade backup, starts the
new version, checks that it stays healthy for a minute, and goes back to the previous version
if it doesn't. A release that fails is tried once more the next night; after a second failure
automatic updates wait for a newer patch release.

The **Health** page's **Automatic updates** tile shows the last night's result. Owners turn
automatic patch updates off, or on again, and pick the nightly window, in **Settings → Updates**;
they are on by default.
[What happens each night](updating.md) explains the tile's messages; to run tonight's check at
once, for example after setting up backups:

```sh
sudo /opt/plaingym/update.sh --patch --now
```

### Overnight restarts

Ubuntu installs its own security updates. When one needs a restart of the server, such as a new
kernel, the nightly run restarts it in the same three hours, at most once a night, also when
automatic patch updates are off. The gym is offline for usually one to three minutes, and everything
starts again by itself. To restart the server yourself instead, add `SERVER_RESTART=off` to
`/opt/plaingym/.env`; the updater's log (`journalctl -u plaingym-update`) then says each night that
a restart is waiting. [What happens each night](updating.md#overnight-restarts) has the
details and how to check which kernel runs.

### Minor and major releases

Once a day the app reads the newest release from GitHub's public releases list (no
token, nothing about your install is sent) for the repository in `RELEASE_REPOSITORY`,
the one the updater follows (`plaingym/plaingym` unless you set another). When a newer minor or
major version is out (on the nightly channel too, where that includes a nightly of the next
minor: the nightly update installs it only if it doesn't change the database), owners and admins see an "Update available" banner with a link to the
changelog, and the Health page's **Available update** tile shows the running and latest
versions. A newer patch release raises a banner ("Patch release not installed"; on the nightly
channel, a newer nightly of the running minor raises "Update not installed") only when the
nightly update won't install it; the banner says why ([updating.md](updating.md#when-a-patch-doesnt-install-by-itself)).
A fresh start shows nothing until the first answer has arrived, a moment later; if GitHub can't
be reached the last answer is kept and the check retries within the hour. A development build
isn't a release and never asks. `UPDATE_CHECK=off` in `.env` stops it (`docs/configuration.md`).

Update to a new minor or major release with:

```sh
cd /opt/plaingym
sudo ./update.sh ghcr.io/plaingym/app:vX.Y.Z
```

The updater pulls the image while the app runs, stops the app and takes a pre-upgrade backup
(it changes nothing and restarts the current version if backups aren't set up), starts the new
image, which applies its database migrations before it reports healthy, and records the new
image in `.env` only once it is healthy. If the new version fails to start, the updater
restarts the previous image when the recorded schema floor allows it, and
`sudo ./update.sh --rollback` goes back within that floor. [Update by hand](update-by-hand.md)
has the steps and the messages; the [updating reference](update-reference.md) covers rollback
floors and recovery. Keep previous and failed-release images locally until you are sure of an
update.

### Public website

**Settings → Gym details → Enable gym website** turns the built-in website on or
off. While it's on, `/` is its home page, with pages for programs, the weekly
schedule (with this week's cancelled, one-off and moved classes), memberships (the active plans, with "+ tax" where tax is added on top),
coaches (staff profiles marked **Show on the public website**) and location and
contact, plus a sitemap and `LocalBusiness` structured data for search engines.
**Settings → Website** sets the logo, up to eight photos, a tagline, an about text
and a public phone number and email, even while the site is off. Prepare the site
there before turning on **Enable gym website** in Gym details; saving website
settings does not publish it. Photos preview in Website whether or not the site is on. General has no
raw logo storage key input; upload the logo in Website.
**Settings → Website design** gives the website the gym's own look: upload one CSS file (up to 200 KB)
with the images (PNG, JPEG, WebP) and WOFF2 fonts it names by file name (up to 40 files, 5 MB in all),
choose whether it adds to the default theme or replaces it, preview the draft, then **Publish**. The
server refuses CSS with `@import`, addresses on other sites, `expression()`, `behavior`, `-moz-binding`
or `</style`, and keeps nothing from a refused upload. **Roll back** restores the design published
before, and **Reset to default** returns the website to its built-in look. Only the website's pages use
the design; `/join`, `/trial`, `/drop-in`, the portal, kiosk, displays and admin keep their own look.
**Download design kit** gives what an AI assistant needs to write the stylesheet, and uploads warn about
names that match nothing and hard-to-read colors: see [your website's design](website-design.md).
The same draft takes the gym's own HTML for the header, footer and home banner, and up to 10 extra pages
at `/p/<address>`, each listed in the website's menu. The HTML uses placeholders the app fills, such as
`{{gym.phone}}`, `{{links.join}}` and the live blocks `{{schedule}}` and `{{plans}}`, and the server refuses
scripts, styles, event handlers, forms, frames, media and images from other sites (the page lists the rules).
Set the brand color in **Settings → Gym details**;
the website uses its light tint for the footer and clears legacy accent colors on save. The logo and
primary color also brand `/join`, `/trial` and `/drop-in`, and the gym's name and
logo head every signed-link page (`/l/*`). `/join`, `/trial` and `/drop-in` also
show the address from **Settings → Gym details** and the public phone number and
email from **Settings → Website**, even with the website off, and signed-link pages
show that phone number and email. Without either, these pages tell people to ask at
the gym rather than to contact it, and **Settings → Go live** flags the missing
public contact details as needing attention. With the website off,
`/` sends visitors to the member portal and the website's other pages answer 404;
`/join`, `/trial`, `/drop-in` and the portal work either way.

**Settings → Gym details → Brand** can also set an accent color, background and card
colors, heading and body fonts (bundled ones, or a WOFF2 font uploaded to the website
design), corner rounding, light or dark display screens and a
display background image. These restyle the public pages, signed links, the member
portal, the kiosk and the display screens, not the website or the staff admin.
A background or card color too close to mid-tone to read text on is refused.

## Day to day

| Task | How |
| :--- | :--- |
| App logs | `sudo docker compose logs app` (one JSON object per line, rotated by Docker) |
| Access log | Off by default; `CADDY_ACCESS_LOG=stderr` in `.env` turns it on (`deploy/README.md`, "Access log") |
| Health | The admin's **Health** page: last backup, email, Stripe webhooks, charge runs, invoice effects needing attention (with owner/admin Retry and Dismiss), erased households whose details are still in Stripe, disk capacity and free space for uploads and backup staging (shown once when both directories are on one device and the capacity difference is at most 64 MiB and at most 0.1% relative to the larger total). The shared rows use the figures from the path with less free space and use uploads on ties. Staging is left out when it is unconfigured. The disk figures are for single-gym installs; on a multi-gym install the tile says whoever runs the install watches its disk space. The page also shows unacknowledged failed jobs with their oldest failure time, the running version, the last automatic update, available updates and Google sign-in (which names a malformed `GOOGLE_*` variable). Dismissing an invoice effect acknowledges its retained failed job. When the list of effects, or of a charge run's failed charges, can't be read again, the page keeps it, says so, and hides its Retry and Dismiss actions until a read works. |
| Automatic updates | On by default; owners switch them in **Settings → Updates**. The timer's log: `journalctl -u plaingym-update` |
| Restart | `sudo docker compose up -d` in `/opt/plaingym` |
| Restart the server | By itself at night when an Ubuntu security update needs it ([above](#overnight-restarts)); by hand: `sudo reboot` |
| Replay a Stripe event | `sudo docker compose exec -T app gym-app replay --gym <gym-id> <event-id>` |
| Replace the encryption key | `sudo ./rotate-key.sh` in `/opt/plaingym` (below) |

Run `docker compose` commands from `/opt/plaingym`. Everything the gym needs lives
in the Docker volumes and `.env`; keep a copy of `.env` somewhere safe, since it
holds `APP_ENCRYPTION_KEY`. Backups also carry that key, encrypted to your backup
key.

### Rotating the encryption key

`APP_ENCRYPTION_KEY` encrypts the secrets stored in the database: the Stripe key,
the email password, the backup storage keys, a Google sign-in client and the
gym's QR key. Replace it when a copy of it may have left your hands: a copy of
`.env` or of the whole server (a disk image, a snapshot at your provider) went
somewhere it shouldn't, or someone who had root on the server no longer should.
Never edit it in `.env` by hand: the stored secrets would no longer open.

```sh
cd /opt/plaingym
sudo ./rotate-key.sh
```

The app stops while every stored secret is re-encrypted with a new key (up to 30
seconds are spent waiting for open database sessions to close first), then starts again with it, and `.env` then holds the new key. Keep a copy
of the new `.env` somewhere safe and delete old copies. Backups taken from now on
carry the new key; older backups still restore, with the key they carry. A file
download link or a join a visitor is in the middle of stops working; starting it
again works.

If it stops partway (a lost connection, a reboot), run it again: it finishes the
same rotation, with the same keys. It first waits up to 30 seconds for the
database to accept connections, and changes nothing if it doesn't. If it says a
stored secret opens with neither key and no stored secret uses the new key yet,
nothing was changed by any run, even one that stopped partway: the app is started
again with the current key, so remove that setting in the admin and enter it
again, then rerun. If stored secrets were already changed, the app stays stopped,
so the admin is not available until a rerun succeeds.

A new key protects what is stored from now on. If a copy of the database may have
left together with the old key, also replace the credentials themselves: a new
Stripe restricted key, a new email password, new backup storage keys and a new
Google client secret.

## Turning on member texts

In **Settings → Integrations → SMS**, save a provider by sending a test to your
own number. Set the **Daily text cap** from 1 to 100,000 (default 1,000), then
turn on **Member texts** in **Settings → Go-live**. The switch requires a saved,
readable provider; each recipient must also have consent for that number and
message kind. You can turn it off at any time without a provider.

The cap counts send attempts per calendar day in the gym's timezone, including
failed or uncertain attempts. Further member texts are refused and counted;
**System health → SMS** shows today's attempts, refusals, cap, switch and last
owner test. Owner test texts bypass the switch, consent and cap. A restore turns
the SMS switch off, like billing and member emails. Shut down the old server before turning it on again.
Demo texts stay in the demo outbox and never contact a provider.
The daily cap remains editable in a demo sandbox and on an operator-managed
install. Removing the provider leaves the member-text switch on: System health
warns that texts cannot be sent until a working provider is saved. Go-live marks
text delivery not applicable when texts are off and no provider is configured.
If Go-live reports unreadable saved SMS settings, replace or remove the provider
in **Settings → Integrations → SMS**, even if member texts are off.

## Running several gyms

`TENANCY=multi` serves several gyms, each on its own hostname, from one install.
It requires an S3 bucket for uploads and install-wide SMTP, uses emailed sign-in
links only, has no in-process backups, and creates each gym with
`gym-app gyms create` or the operator API. The installer sets up single-gym installs only; the demo
deployment (`deploy/demo/README.md`) is an example of a multi-gym install. With
`OPERATOR_API_TOKEN` set, the install also serves the [operator API](operator-api.md)
for running its gyms.

By default gym owners can't change email, SMS or payments on a multi-gym install:
gyms send through the install's SMTP, and there is no install-wide Stripe key, so
a gym can't connect Stripe. `GYM_INTEGRATIONS=payments` lets every gym's owners
connect their own Stripe key while email and SMS stay the install's;
`GYM_INTEGRATIONS=gym` lets them set their own SMTP server, SMS provider and
Stripe key; see [Tenancy and demo](configuration.md#tenancy-and-demo).
