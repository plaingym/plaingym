<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Configuration

PlainGym reads its configuration from environment variables. A self-hosted
install keeps its values in `/opt/plaingym/.env` (mode 0600), which the installer
writes. Gym settings are not environment variables: the owner sets email, Stripe
and backups in the setup wizard (and changes them later in the admin's
**Settings → Integrations**), and the gym's details, booking and
billing rules in the admin's **Settings**. They are stored in the database, encrypted where
secret.

**Settings → Integrations → Payments** includes **Accept bank payments**, off by
default. USD gyms can offer ACH and CAD gyms can offer Canadian pre-authorized
debits in Checkout after enabling the matching method in Stripe.

Settings opens with Gym details and a section menu. Gym details contains the
single brand-color control; Website links back to it. The advanced logo setting
is a storage reference for an existing upload. Use Website to upload a logo.

Gym details ends with **Language and region**: the gym's country (which fills its
language and billing currency, each changeable before saving), its language, the
billing currency (it can't change once billing records exist) and **Let visitors
and members choose their language** (on by default). A language or country change
reloads the page in the new language and formats, unless a language of your own
wins (one set on your staff profile, or with none set there a language chosen in
this browser). Languages other than English are
machine translated; the panel links the translation guide (`locales/README.md`). A
gym without a country (one from before languages, or one created without the
wizard) keeps English formats, can save the rest of the panel without choosing
one, and its dashboard shows **Choose your country** to
those who can change it until one is saved.

`deploy/compose.yaml` has no `env_file`: the app container gets only the variables
its `environment:` block names. From `.env` it passes `GYM_HOSTNAME`, the `SMTP_*`
settings, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, `SOURCE_URL`, `APP_ENCRYPTION_KEY`, `AUTH_SECRET`, `SETUP_TOKEN`,
`POSTGRES_DB`, `APP_PASSWORD`, `MAINTENANCE_PASSWORD`, `NODE_OPTIONS`, `TRUST_CLOUDFLARE`,
`AUTH_PASSWORD_LOGIN`, `RATE_LIMIT_PER_MINUTE`, `CREDENTIAL_PROOF_RETENTION`, `UPDATE_CHECK`, `UPDATE_CHANNEL`, `RELEASE_REPOSITORY`, `DATABASE_POOL_MAX`,
`PUBLIC_ORIGIN`, `PACKS_DIR` and `UPLOADS_S3_*`; it fixes
`NODE_ENV`, `HOST`, `PORT`, `TENANCY=single`, `TRUST_PROXY`, `DATABASE_URL`,
`MAINTENANCE_DATABASE_URL`, `UPLOADS_DIR` and `BACKUP_STAGING_DIR` itself; and it
reads the Compose and Caddy variables at the end of this page. Empty values for
`AUTH_PASSWORD_LOGIN`, `RATE_LIMIT_PER_MINUTE`, `CREDENTIAL_PROOF_RETENTION`, `DATABASE_POOL_MAX`, `PUBLIC_ORIGIN`,
`PACKS_DIR`, `SOURCE_URL` and `UPLOADS_S3_*` count as unset: the server uses the defaults listed
below. Compose passes these values through without choosing a second default.
`PACKS_DIR` must name a directory inside the container; using custom packs requires
mounting that directory with a Compose override: `compose.override.yaml` in the install
directory. Compose loads an override file by default only while `.env` has no `COMPOSE_FILE`
line: the first that exists of `compose.override.yml`, `compose.override.yaml`,
`docker-compose.override.yml` and `docker-compose.override.yaml`, and only that one. The
first `COMPOSE_FILE` line the updater writes lists that file when there is one. Once the line
exists, add a Compose file you create later to it by hand, before `schema-compatibility.yaml`
(for example `COMPOSE_FILE=compose.yaml:compose.override.yaml:schema-compatibility.yaml`), and
remove its entry if you remove the file. Updates and rollbacks load the same files, so the
mount stays in place through them. With no overrides, a single-gym
install is served at `https://GYM_HOSTNAME` and keeps uploads on its data volume.

After changing `.env`, run `sudo docker compose up -d` in the install directory.
The app checks its configuration on start and refuses to start with a clear
message when a value is missing or invalid. The Google sign-in variables are the
exception: a malformed one turns off only Google sign-in from `.env` (see below).

A test (`apps/server/src/core/configuration.docs.test.ts`) fails when the server
or the image's start-up scripts read a variable, or `deploy/compose.yaml` uses
one, that this page doesn't list. `pnpm verify` always runs the documentation tests,
and the Repo compliance workflow runs them even for Markdown-only changes.

## Required

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `APP_ENCRYPTION_KEY` | none | 32 random bytes as 64 hex characters (`openssl rand -hex 32`). Encrypts the secrets stored in the database. Backups carry it, encrypted to the owner's backup key, so a restore can recover it; without it or a backup, stored Stripe, SMTP and backup credentials are lost. Never change it by hand: `rotate-key.sh` replaces it and re-encrypts the stored secrets ([self-hosting.md](self-hosting.md#rotating-the-encryption-key)). |
| `NEW_APP_ENCRYPTION_KEY` | none | Set only by `rotate-key.sh` for the one container that re-encrypts the stored secrets: the key replacing `APP_ENCRYPTION_KEY` (64 hex characters). Never put it in `.env` ([self-hosting.md](self-hosting.md#rotating-the-encryption-key)). |
| `AUTH_SECRET` | none | At least 32 characters. Signs sessions. Changing it signs everyone out, and holds queued payer email erasures at Stripe until the earlier value is back ([security-model.md](security-model.md)). |
| `SETUP_TOKEN` | none | At least 32 characters. Proves control of the server when creating the first owner or restoring a backup; the setup link carries it. Print the link with `gym-app setup-link`. |
| `DATABASE_URL` | none | The `app` role's connection URL. Compose builds it from `APP_PASSWORD` and `POSTGRES_DB`. |
| `GYM_HOSTNAME` | none | The gym's hostname, such as `gym.example.org`. Caddy requests its certificate, and the app builds login links and checks request origins with `https://` plus this name. Single-gym mode needs it or `PUBLIC_ORIGIN`. |

## Address and network

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `PUBLIC_ORIGIN` | `https://` + `GYM_HOSTNAME` | The origin browsers use, when it isn't `https://GYM_HOSTNAME` (development sets the Vite server's origin). Scheme, host and port only. With `HTTPS_ROUTE` set, the one-file Compose install's init refuses one other than `https://GYM_HOSTNAME`, the address Caddy serves. |
| `HOST` | `127.0.0.1` | The address the server listens on. Compose sets `0.0.0.0` inside the container. |
| `PORT` | `3000` | The port the server listens on. |
| `TRUST_PROXY` | unset | `true` makes the last `X-Forwarded-For` entry the client address (for rate limits and sign-in). Set only when a reverse proxy is the app's only peer, as Caddy is in Compose. |
| `TRUST_CLOUDFLARE` | unset | `true` (written by the installer, and by the demo installer, when the hostname is proxied by Cloudflare) reads the client address from `CF-Connecting-IP` when the address the trusted proxy forwarded is in Cloudflare's published ranges (`deploy/cloudflare-ranges.txt`); from any other address the header is ignored. Needs `TRUST_PROXY=true`. Any other value leaves it off. See [cloudflare.md](cloudflare.md) and its limits in [security-model.md](security-model.md). |
| `LOCAL_TEST_MODE` | unset | `true` makes this a test install, for trying the app on your own network before it has a public address: every admin, portal and kiosk screen, the sign-in page, the setup wizard (from its first step) and the Health page say so. While it is on, the server refuses live Stripe keys in setup and in **Settings → Payments** (test-mode keys only), and refuses to turn billing, member emails or member texts on in **Settings → Go-live**, whose checklist says why; turning one off still works. At start it turns off any of those three that are on (a backup restored from a live gym, or an install that was already live), audited as a system change (`settings.go_live.updated` with the system as actor), and the checklist names the switches it turned off; removing the flag later leaves them off until staff turn them on. Saving a test key over a stored live key still removes the live key's webhook endpoint at Stripe. Set up a Cloudflare Tunnel or router ports, then remove it to take payments and invite members; the data stays. Read at start; any other value leaves it off. The one-file Compose install sets it from its `x-https` line, with the NAS's own address and a certificate for it ([install on a NAS](install-nas.md#local-test-mode)). |
| `PLAINGYM_ORIGIN_NONCE` | unset | Written by the installer: a random value Caddy serves at `/.well-known/plaingym-origin`, which the installer fetches through the hostname before printing the setup link. Not a secret. The one-file Compose install keeps it in a file instead (`PLAINGYM_ORIGIN_NONCE_FILE`, made by `gym-app init`), and its setup-link service does the fetching ([deploy README](../deploy/README.md#https-routes)). |
| `PLAINGYM_ORIGIN_NONCE_FILE` | unset | Read by `gym-app init` and `gym-app init --setup-link` only, in the one-file Compose install: the file holding the value Caddy serves at `/.well-known/plaingym-origin`. With it set, the init keeps or makes the file (and local test mode's certificate beside it) and leaves the setup link to `gym-app init --setup-link`, which prints it once the value comes back through the gym's address. The file is also the sign that an earlier start had made every secret file: when those are all gone, the init refuses to make new ones. |
| `HTTPS_ROUTE` | unset | Read by Caddy, `gym-app init` and `gym-app init --setup-link` in the one-file Compose install, set from its `x-https` line: `certificate` (Caddy's own certificate, the default), `tunnel`, `proxy` or `local`. The Caddyfile serves the matching site; the init refuses an address that doesn't suit the route, such as a public name in local test mode ([HTTPS routes](../deploy/README.md#https-routes)). |
| `SOURCE_URL` | the source the image was built from (a release's `…/tree/<tag>`, baked into the image as `IMAGE_SOURCE_URL`), else `https://github.com/plaingym/plaingym` | Where the "Source code" link points (AGPL section 13). When the image carries its own link, the repository root counts as unset, so an older `compose.yaml` that passes it still gets the release's tag. A modified install must point it at its own source. |
| `IMAGE_SOURCE_URL` | set by the image build | The source link the image was built with, used when `SOURCE_URL` is unset, empty or only the repository root. Not set in `.env`. |

## Database

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `MAINTENANCE_DATABASE_URL` | none | The `maintenance` role's connection URL, for migrations, backups and restore. Single-gym installs give it to the app container; multi-gym installs give it only to the one-shot `migrate` service, and the app refuses to start in production if it is set. |
| `PGHOST` | `postgres` | The database host the image's start-up scripts wait for and prepare roles on, before the app connects with `DATABASE_URL`. Change it with the URLs when PostgreSQL runs elsewhere. |
| `PGPORT` | `5432` | The database port the image's start-up scripts use, as `PGHOST`. |
| `DATABASE_POOL_MAX` | `8` | The app's connection pool, 1 to 100. The default fits the shipped PostgreSQL settings (`max_connections=20`), which leave about one connection spare beside the app's sign-in pool, its backups and an update's snapshot; a larger pool there can make backups or that snapshot fail with too many connections. |
| `POSTGRES_DB` | `plaingym` | The database name. |
| `POSTGRES_PASSWORD` | none | The PostgreSQL bootstrap superuser's password. Used only to create the database and roles on first start. |
| `APP_PASSWORD` | none | The `app` role's password. |
| `MAINTENANCE_PASSWORD` | none | The `maintenance` role's password. |

Passwords must be URL-safe: letters, digits, `-`, `.`, `_` and `~` (the installer uses hex). Changing one in `.env` doesn't
change an existing database: the roles keep the password they were created with.

## Secrets as files

Each bootstrap secret can be given as a file instead of its variable
([deployment notes](../deploy/README.md#secret-files), which also list the paths and `gym-app init`, the
command that makes the files). The value is the file's content without trailing newlines. A variable that is set and
differs from its file, or a file that can't be read or is empty, refuses the start with a message naming the variable.
When `DATABASE_URL` or `MAINTENANCE_DATABASE_URL` is unset, it is built from the role password's file, `PGHOST`,
`PGPORT` and `POSTGRES_DB`.

An installer's install keeps all six values in `.env` and has them as files too: `install.sh`, `update.sh` and
`rotate-key.sh` write the files from `.env` and pass the app its five through `secret-files.yaml`, which they add to
their own Compose commands and no `COMPOSE_FILE` lists, so a plain `docker compose` command runs the app on `.env`
alone ([installs made by the installer](../deploy/README.md#secret-files)).

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `POSTGRES_PASSWORD_FILE` | unset | A file holding `POSTGRES_PASSWORD`. The PostgreSQL image reads it itself, and refuses it beside `POSTGRES_PASSWORD`. |
| `APP_PASSWORD_FILE` | unset | A file holding `APP_PASSWORD`; read by the app image and `postgres/01-roles.sh`. |
| `MAINTENANCE_PASSWORD_FILE` | unset | A file holding `MAINTENANCE_PASSWORD`; read by the app image and `postgres/01-roles.sh`. Refused in a multi-gym app container, as the variable is. |
| `APP_ENCRYPTION_KEY_FILE` | unset | A file holding `APP_ENCRYPTION_KEY`. |
| `AUTH_SECRET_FILE` | unset | A file holding `AUTH_SECRET`. |
| `SETUP_TOKEN_FILE` | unset | A file holding `SETUP_TOKEN`. |
| `INIT_REGENERATE` | unset | Read by `gym-app init` only: names of bootstrap secrets, separated by commas, whose missing file it may make with a new random value although other secret files exist (as `--regenerate <NAME>` does). Without it the init refuses, naming the file, since the install already uses the value the file held (unless an init that stopped part way was making it, which the next run finishes). It refuses too when every file is gone beside the `PLAINGYM_ORIGIN_NONCE_FILE` an earlier start left, unless all of them are named. It never replaces a file that exists. |

## File storage

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `UPLOADS_DIR` | none | Where uploads and exports are stored on disk. The server needs it unless `UPLOADS_S3_BUCKET` is set, but the image's single-gym start-up (the restore check before migrations) always requires it. Compose uses `/var/lib/plaingym/uploads` on the app's data volume. |
| `UPLOADS_S3_BUCKET` | unset | Store uploads in this S3-compatible bucket instead of on disk. Required in multi-gym mode. |
| `UPLOADS_S3_ENDPOINT` | AWS | The bucket's endpoint, for S3-compatible providers (Cloudflare R2, MinIO, Backblaze B2 and others). For AWS China, set it explicitly (for example `https://s3.cn-north-1.amazonaws.com.cn`) along with `UPLOADS_S3_REGION=cn-north-1`, so signed image URLs and the browser's image allowlist use the same origin. |
| `UPLOADS_S3_REGION` | `us-east-1` without an endpoint; `auto` with one | The bucket's region, used for both the S3 client and the browser's image allowlist. Set this to the bucket's region for AWS S3 outside `us-east-1`; `auto` suits most S3-compatible providers with `UPLOADS_S3_ENDPOINT`. |
| `UPLOADS_S3_ACCESS_KEY_ID` | unset | Access key for the bucket. Without the key pair, the SDK's default credential chain is used. |
| `UPLOADS_S3_SECRET_ACCESS_KEY` | unset | Secret key for the bucket. |
| `PACKS_DIR` | bundled | A directory of content packs (rank systems, programs, class tags, timer presets) to use instead of the bundled `packs/`. |

## Backups

Backups are set up in the setup wizard's backup step, or later (and changed) in
**Settings → Integrations**, single-gym mode only: the destination
bucket and its credentials are stored encrypted in the database, not in `.env`.
Updates refuse to run until backups are set up, and automatic patch updates skip
each night until then (see [self-hosting.md](self-hosting.md#updates)).

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `BACKUP_STAGING_DIR` | unset | Local scratch space where a backup is written and encrypted before upload, and where a restore is unpacked. Compose uses `/var/lib/plaingym/staging`. Single-gym mode only, and the image's single-gym start-up (the restore check before migrations) requires it; multi-gym mode ignores it. A server run outside the image without it has no backups or restore. |

Backups use the key created in the setup wizard or in **Settings**. Installs made
by earlier versions have an empty `BACKUP_RECIPIENT` line in `.env`; nothing reads it.

## Email

A gym's own SMTP settings, entered in the setup wizard or in **Settings →
Integrations**, take precedence over these install-wide values; removing
them there falls back to these. Use a sending service (Postmark, Brevo, Amazon SES or
similar): mail sent directly from a server usually lands in spam.

Member SMS is a separate **Settings → Go-live** switch, off by default and
enabled only with a saved readable provider. **Settings → Integrations → SMS**
sets a daily cap from 1 to 100,000 attempts (default 1,000). The cap uses the gym's
timezone and includes failed or uncertain attempts. **System health → SMS**
reports the switch, cap, today's attempts and refusals, and the last owner test.
Owner test texts bypass member switches, consent and the cap. Demo texts are
captured beside emails in the demo outbox without contacting a provider.
The daily cap stays editable in demo sandboxes and on operator-managed installs;
provider credentials still follow the integration policy. Removing a provider
leaves member texts on; Health warns that texts cannot be sent until a working
provider is saved. Go-live marks text delivery not applicable when texts are off
and no provider is configured. If saved SMS settings cannot be read, Go-live
marks them as needing attention even while texts are off.

In multi-gym mode gym owners change email and SMS only when
`GYM_INTEGRATIONS=gym`, and payments when it is `gym` or `payments`; see [Tenancy and demo](#tenancy-and-demo). A gym's own SMTP server there must
resolve only to public addresses, whichever way the variable is set. The check uses
cancellable A and AAAA DNS queries with a ten-second deadline. After one family
answers it waits up to 250 ms for the other; a DNS failure in one family is allowed
when the other supplies addresses, and every returned address must still be public.
It does not read the hosts file. Single-gym installs retain system lookup support
for hosts-file names.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `SMTP_HOST` | unset | The SMTP server. Without it (and without a gym's own settings), no email is sent and password sign-in is used. Multi-gym mode requires it. |
| `SMTP_PORT` | `587` | The SMTP port. |
| `SMTP_SECURITY` | `starttls` | `starttls`, `tls` (implicit TLS, usually port 465) or `plain` (development only). |
| `SMTP_FROM` | none | The sender address. |
| `SMTP_USER` | unset | SMTP user name. |
| `SMTP_PASS` | unset | SMTP password. |

## Sign-in and limits

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `AUTH_PASSWORD_LOGIN` | `auto` | `auto`: password sign-in only for a gym with no email set up, magic links otherwise. `on`: always offer passwords. `off`: never (required in multi-gym mode); a single-gym install without email then has no way to sign in. The value is case-insensitive, and surrounding spaces are ignored. |
| `RATE_LIMIT_PER_MINUTE` | `300` | Requests per minute per gym and client address before the app answers 429, from 1 to 100,000. A single-gym install counts them before looking the gym up, so requests that would get a 404 (before setup, say) count too. Sign-in, kiosk PINs, CSP reports and the two round timer reads (a timer screen's state and the staff timer list, 720 a minute each) keep their own limits; sign-in's, per client address and per account, have no setting (`security-model.md`, Sign-in). |
| `CREDENTIAL_PROOF_RETENTION` | `keep` | What happens to the photo or PDF attached to a credential record ([credentials.md](credentials.md), Proof files). `keep`: each credential type starts out keeping its file until a renewal replaces the record or the person is erased, and the gym may choose per type. `delete-on-approval`: types start out deleting the file once the record is approved (the record keeps its number and dates), and the gym may still choose per type. `always-delete-on-approval`: every type on every gym of the install deletes the file once the record is approved, and Settings shows this as fixed; files that approved records still hold are deleted within the hour. The value is case-insensitive; any other value stops the app at start. |
| `UPDATE_CHECK` | `on` | `off` stops the app asking GitHub once a day for the newest release (the "Update available" banner and the Health page's update tile), for an install that must not call out; so does any value other than `on`, `true` or `1`. It sends no token and no data about the install. A multi-gym install never checks. The banner reads the releases of `RELEASE_REPOSITORY` (see [Automatic patch updates](#automatic-patch-updates)). |
| `UPDATE_CHANNEL` | `stable` | `nightly` follows the nightly prereleases too, not for a gym's live data: the update check offers the newest release or nightly prerelease of the running major, and a newer major's release as an update by hand, and `update.sh` (which reads the same line from `.env` as Compose does, without surrounding spaces or quotes, or an inline ` # comment` after an unquoted value) takes nightlies, checked with `prerelease-signing.pem`. Any other value makes `update.sh` refuse every update. See [the updating reference](update-reference.md#nightly-prereleases). |
| `UPDATER` | unset | `sidecar` when the updater container, not `update.sh` under the systemd timer, installs this server's updates: **Settings → Updates** then offers owners "Update now" for the newer release the update check found, which the updater reads from `gym-app auto-update check` ([Update now](update-reference.md#update-now)). Any other value, or none, keeps telling owners to run `update.sh`. `deploy/compose.yaml` doesn't pass it; the one-file Compose install's `compose.yaml` sets `sidecar`, for its [updater sidecar](../deploy/README.md#the-updater-sidecar). Read once at start. |
| `GOOGLE_CLIENT_ID` | unset | The client ID of a Google OAuth client. With `GOOGLE_CLIENT_SECRET`, turns on **Sign in with Google** for staff and members (see below), and wins over a client the owner entered in the app. Set both or neither; an empty value counts as unset. A malformed pair (only one set, a space or line break in a value, or a value over 512 characters) doesn't stop the app: it starts without them and says which variable is wrong and why (see below). Ignored in demo mode. |
| `GOOGLE_CLIENT_SECRET` | unset | That client's secret. |

### Google sign-in

Google sign-in is optional. Its OAuth client comes from one of two places:

* **In the app (single-gym installs).** The owner enters the client ID and secret in
  the setup wizard's optional Google page, after the email step, or later in
  **Settings → Google sign-in**. The app stores them encrypted with
  `APP_ENCRYPTION_KEY`, and a save or removal applies to the next sign-in, with no
  restart. The secret is never shown again: the section shows the client ID and
  that a secret is set, and a change replaces both values or turns Google sign-in off.
* **In `.env` (either mode).** `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. When
  set, they win: **Settings → Google sign-in** then says the install's configuration
  sets Google and offers no form, and the wizard skips its Google page. This is the
  only source in multi-gym mode, where a gym owner never enters OAuth credentials.
  When the pair is malformed (only one of the two set, a space or line break in a
  value, or a value longer than 512 characters), the app still starts, without that
  client: it logs `auth.google_environment_invalid` once, naming the variable and the
  reason but never the value. On a single-gym install the **Google sign-in** tile
  and Settings report the problem until you correct `.env` and restart. A stored
  gym client is used meanwhile, and Health reports it in use with a warning.
  On a multi-gym install only the startup log reports malformed variables.

Before saving a client entered in the app, the wizard and Settings ask Google's token
endpoint about it with a made-up authorization code. If Google says it doesn't know
the client ID and secret, nothing is saved and the form says so. If Google can't be
reached or gives another answer, the client is saved with a warning that it couldn't
be checked. Google checks the redirect address only at a real sign-in, so after
saving, sign out and sign in with Google once.

Without a client the sign-in page shows no Google button. To set one up:

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials),
   create an OAuth client of type **Web application** (set up the OAuth consent
   screen first if asked).
2. Under **Authorized redirect URIs**, add `https://<gym hostname>/api/auth/callback/google`
   for every hostname a gym is served on: `GYM_HOSTNAME` for a single-gym install,
   each gym's hostname in multi-gym mode. The wizard's Google page and
   **Settings → Google sign-in** show the exact address for the gym you are signed in to.
3. Enter the client ID and secret in the wizard or in **Settings → Google sign-in**.
   Or put them in `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then run
   `sudo docker compose up -d`.

Google signs in existing logins only, the same staff and member logins that email
links and passwords use: nobody gets a new login through Google. The first Google
sign-in joins the login whose email is the Google account's address, and only when
both addresses are verified: Google's, and the login's own (an email link verifies
it). A login set up with a password on an install without email has an unverified
address, so it can't use Google: the sign-in page says the Google account can't sign in here yet.
To let it use Google, set up SMTP and sign in once with an email link; Google links
from then on. The same goes for a password login created before email was set up. The app stores no Google tokens. To turn Google
sign-in off, use **Turn off Google sign-in** in Settings for a client entered in the
app (it asks you to confirm first, and is refused while Google is your only way to
sign in), or remove both variables and restart; people then sign in another way.

## Tenancy and demo

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `TENANCY` | `single` | `single` serves the one gym created in setup. `multi` serves several gyms, each created with `gym-app gyms create` or the operator API and found by hostname; it requires S3 uploads, `SMTP_HOST` and `AUTH_PASSWORD_LOGIN=off`, and has no in-process backups. The value must be exactly `single` or `multi`, in lower case. |
| `GYM_INTEGRATIONS` | `operator` | Multi-gym only; a single-gym install ignores it. `operator` makes the email, SMS and payments parts of **Settings → Integrations** read-only for gym owners: gyms send through the install's `SMTP_*`, and the API refuses changes with a 403. `gym` lets owners set their own SMTP server, SMS provider and Stripe key. `payments` lets owners connect, replace and disconnect their own Stripe key and switch bank debits, while email and SMS stay the install's and read-only as under `operator`. A gym connects Stripe only under `gym` or `payments`, since there is no install-wide Stripe key. Any other value stops the app at start. Settings already stored stay in use under `operator`, and stored email and SMS settings under `payments`. |
| `OPERATOR_API_TOKEN` | unset | Multi-gym only; a single-gym install ignores it. Set, it turns on the operator API under `/api/operator/` ([operator-api.md](operator-api.md)), and every operator request sends it as its bearer token. It must be at least 32 characters of visible ASCII with no spaces, or the app stops at start; `openssl rand -hex 32` makes one. Unset or empty, no operator path exists (each answers 404). Keep it as secret as `APP_ENCRYPTION_KEY`: it authorizes every operator action on every gym of the install. |
| `DEMO_MODE` | `false` | `true` turns on sandbox gyms for visitors (multi-gym only). See `apps/server/src/demo/README.md`. |
| `DEMO_DOMAIN` | none | Demo mode: the domain sandboxes are created under. |
| `DEMO_MAX_SANDBOXES` | `50` | Demo mode: the most sandboxes that may exist at once. |
| `DEMO_POOL_SIZE` | `5` | Demo mode: preseeded gyms of the default flavour to keep ready (0 through `DEMO_MAX_SANDBOXES - 3` with one flavour). Startup leaves three slots for the showcase, its replacement and a private copy. Pool and showcase count toward the cap; one install job seeds at a time. |
| `DEMO_FLAVOURS` | `bjj` | Demo mode: the kinds of sample gym to run, comma-separated flavour ids (`apps/server/src/demo/seed/flavours/`), the default first. Each keeps its own pool and showcase: the default's at `showcase.<DEMO_DOMAIN>`, each other's at `showcase-<id>.<DEMO_DOMAIN>`. Empty means `bjj` alone. An unknown or repeated id stops the app at start, with the list of flavours. With several, the pools, two slots per flavour (its showcase and replacement) and one private copy must fit in `DEMO_MAX_SANDBOXES`, or the app stops at start and prints the numbers. |
| `DEMO_FLAVOUR_POOL_SIZE` | `2` | Demo mode: preseeded gyms to keep ready for each flavour after the first in `DEMO_FLAVOURS`. |
| `DEMO_IDLE_HOURS` | `2` | Demo mode: private copy idle lifetime, greater than 0 through 24 hours. Activity is persisted at most every five minutes, with a hard 24-hour limit after allocation. |
| `DEMO_STRIPE_TEST_KEY` | unset | Demo mode: a Stripe test-mode key shared by sandboxes. Live keys are refused. |
| `DEMO_STRIPE_WEBHOOK_SECRET` | unset | Demo mode: the signing secret (`whsec_…`) of that account's webhook endpoint. Required with `DEMO_STRIPE_TEST_KEY`. |

## Set by the image

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` in the image | `production` turns on `Strict-Transport-Security`, production sign-in behavior, and the server's own multi-gym check that it holds no maintenance credentials. The image's entrypoint makes that check in multi-gym mode whatever `NODE_ENV` is. |
| `APP_VERSION` | the embedded Git version | The version shown on the health page, in OpenAPI and by `/healthz`; build metadata marks a development build. |
| `APP_REVISION` | the embedded Git commit | Full commit returned by `/healthz`; the UI displays its short form. |
| `SCHEMA_ROLLBACK_FLOOR` | unset on a new install | Oldest compatible version, supplied by the updater's checked `schema-compatibility.yaml`. Keep that file with its database; see [rollback](update-by-hand.md#roll-back-to-the-previous-version). |
| `SCHEMA_RELEASE` | unset on a new install | Release that raised the recorded rollback floor, shown when older code is refused. |
| `SCHEMA_SNAPSHOT` | unset on a new install | Pre-upgrade snapshot from before the recorded compatibility boundary, shown with restore instructions. |
| `NODE_OPTIONS` | `--max-old-space-size=256` | Node's options; the default caps the JavaScript heap at 256 MiB. |
| `PLAINGYM_NODE_FLAGS` | `--max-semi-space-size=4` | Set by the image, not in `.env`: V8 flags its start scripts pass to `node`, whatever `NODE_OPTIONS` says (see below). |

The image also sets two defaults read internally by **glibc**, for every app process including backups:
`MALLOC_MMAP_THRESHOLD_=65536` keeps large freed buffers from being retained in the heap after glibc
would otherwise raise its mmap threshold, and maps each 64 KiB chunk a file download reads, so slow
downloads can't leave the heap fragmented and held; `MALLOC_ARENA_MAX=2` limits allocation arenas.
The image's start scripts pass `PLAINGYM_NODE_FLAGS` to `node` (the server, `gym-app`, and the startup and
migration steps), so installs with an older `compose.yaml` get it too. A smaller young generation is collected sooner, which keeps the waiver PDF renderer's
peak memory well under its 300 MiB test bound. Container and V8 old-space limits are unchanged. See the [memory check](../deploy/test/memory/README.md)
for the measured effect.

## Compose and Caddy

These are read by `deploy/compose.yaml`, not by the app.

The Caddy service also sets the namespaced Linux sysctls `net.ipv4.tcp_wmem` to
`4096 16384 524288` and `net.ipv4.tcp_rmem` to `4096 131072 524288`, bounding
autotuned TCP send and receive buffers to 512 KiB per connection. Both proxy legs
need a bound when a slow document reader backs up traffic from the app; the host's
networking settings are unchanged. The [deployment notes](../deploy/README.md)
explain the measurements and the manual Compose update for existing installs;
image updates preserve their local Compose configuration.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `APP_IMAGE` | none | The exact image to run: a version tag or a `sha256` digest, never `latest`. `update.sh` changes it. In the one-file Compose install, `compose.yaml` names the release's image unless `.env` beside it sets this; the updater sidecar writes it there on its first start (the release's image that `compose.yaml` names), and its updates change it, so every later start of the project keeps the installed version ([install on a NAS](install-nas.md#updates)). |
| `UPDATER_IMAGE` | the release's pin | One-file Compose install only: the updater sidecar's image, pinned by digest in each release's `compose.yaml` unless `.env` beside it sets this. `update.sh` sets it, with `APP_IMAGE`, to the image the signed manifest of each newer release it installs names, and the updater then moves to it ([deploy notes](../deploy/README.md#the-updater-sidecar)). |
| `POSTGRES_IMAGE` | `compose.yaml`'s pin | The PostgreSQL image to run, set by `update.sh` when a release moves it ([PostgreSQL and Caddy images](update-reference.md#postgresql-and-caddy-images)). Read through `infrastructure-images.yaml`. |
| `CADDY_IMAGE` | `compose.yaml`'s pin | The Caddy image to run, set by `update.sh` the same way. |
| `TUNNEL_IMAGE` | `compose.yaml`'s pin | One-file Compose install only: the `tunnel` service's `cloudflared` image, set by `update.sh` the same way whether or not the tunnel runs, so the tunnel route starts the current image. |
| `COMPOSE_FILE` | `compose.yaml` | The updater appends `schema-compatibility.yaml` so ordinary Compose commands preserve the startup rollback guard, and `infrastructure-images.yaml` once a release first moves PostgreSQL, Caddy or the tunnel, so they run the images `.env` names, and `update-channel.yaml` on the nightly channel when `compose.yaml` doesn't pass `UPDATE_CHANNEL` to the app ([nightly prereleases](update-reference.md#nightly-prereleases)). When the updater first writes the line, it lists the override file Compose loads by default after `compose.yaml`: the first that exists of `compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml` and `docker-compose.override.yaml`; once the line exists, Compose loads only the files it lists, so add your own files to it by hand, before `schema-compatibility.yaml`. The updater's own Compose commands load the same files of yours. |
| `ACME_EMAIL` | none | The email Caddy gives the certificate authority. |
| `COMPOSE_PROJECT_NAME` | `plaingym` | The Compose project name (container and volume prefix). |
| `HTTP_PORT` | `80` | The host port Caddy publishes for HTTP (certificate challenges and redirects). |
| `HTTPS_PORT` | `443` | The host port Caddy publishes for HTTPS. |
| `APP_MEMORY_LIMIT` | `512m` | The app container's memory limit. |
| `POSTGRES_MEMORY_LIMIT` | `384m` | The PostgreSQL container's memory limit. |
| `CADDY_MEMORY_LIMIT` | `128m` (`384m` in the one-file Compose install) | The Caddy container's memory limit. The one-file Compose install's Caddy runs without the TCP buffer sysctls above, so its limit is larger ([deploy notes](../deploy/README.md)). |
| `UPDATER_MEMORY_LIMIT` | `256m` | One-file Compose install only: the updater sidecar's memory limit. |
| `UPDATER_REQUEST_SECONDS` | `300` | One-file Compose install only: how often, in seconds, the updater sidecar asks the app whether an owner confirmed **Update now**. |
| `UPDATER_PATCH_SECONDS` | `3600` | One-file Compose install only: how often, in seconds, the updater sidecar runs the nightly patch check, which installs a patch only once a night, in the window set in Settings → Updates. |
| `CADDY_ACCESS_LOG` | `discard` | `stderr` turns on Caddy's access log (`deploy/README.md`, "Access log"). |
| `CLOUDFLARE_ORIGIN_SECRET` | unset (off) | Behind Cloudflare's proxy only, optional: Caddy answers 403 to every request whose `X-Origin-Secret` header doesn't match this value (or one of two, separated by a comma, while changing it), then removes the header before the app sees it; Caddy's logs never keep it. Unset or empty checks nothing. A mistake here or in Cloudflare locks every visitor out: read [Require a secret header](cloudflare.md#require-a-secret-header-optional) first. `install.sh --cloudflare-origin-secret` writes it. |

The one-file Compose install (`deploy/compose.nas.yaml`, [install on a NAS](install-nas.md))
reads these as well; its `x-https` and `x-tunnel-token` lines hold their usual values
([HTTPS routes](../deploy/README.md#https-routes)).

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `PROXY_PORT` | `8080` | With the NAS's proxy route: the port on the NAS's loopback where Caddy answers plain HTTP for the NAS's reverse proxy. |
| `TUNNEL_TOKEN` | empty | With the tunnel route: the Cloudflare Tunnel's token, which the `tunnel` container (`cloudflared`) runs with. Anyone who has it can run the tunnel. |
| `TUNNEL_MEMORY_LIMIT` | `128m` | The `tunnel` container's memory limit. |
| `SETUP_LINK_MEMORY_LIMIT` | `256m` | The `setup-link` container's memory limit. |

## Automatic patch updates

`update.sh --patch`, which the installer's nightly timer runs, reads these from `.env`, and Compose passes
`RELEASE_REPOSITORY` to the app too, so the "Update available" banner reads the releases the updater follows. Whether patch releases install on their own, and the start hour of their nightly window, are the owner's choices in **Settings → Updates**, stored in
the database ([self-hosting.md](self-hosting.md#updates)).

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `RELEASE_REPOSITORY` | `plaingym/plaingym` | The GitHub repository whose releases the updater checks, as `owner/name`. Unset or empty means the default; a value that is not `owner/name` (a segment made only of dots is not valid either) raises a warning and the banner, saying patches can't install (the updater skips its night). A fork that publishes its own releases sets it and replaces `release-signing.pem` in the install directory with its own public key; on the one-file Compose install its releases' own updater image brings the key ([the release signing key](update-reference.md#the-release-signing-key)). |
| `SERVER_RESTART` | `on` | Read by the updater only, not the app: whether the nightly run restarts the server when an Ubuntu security update needs it ([overnight restarts](updating.md#overnight-restarts)). Any value but `on` counts as `off`: the updater's log then says each night that a restart is waiting. The one-file Compose install doesn't read it. |

## Development only

`.env.example` at the repository root sets these for `pnpm dev` and the
development Compose file: `COMPOSE_PROJECT_NAME`, `POSTGRES_PORT`,
`MAILPIT_SMTP_PORT` and `MAILPIT_HTTP_PORT`, and `VITE_HOST` for the local HTTPS
proxy on native Linux. Tests read `TEST_DATABASE_URL`,
`TEST_MAINTENANCE_DATABASE_URL`, `TEST_DATABASE_ADMIN_URL` and `TEST_LOGS` ([development](development.md#checks-and-boundaries)).
