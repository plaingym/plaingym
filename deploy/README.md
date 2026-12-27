<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Deploying PlainGym

The separate [demo deployment](demo/README.md) provides a read-only showcase and
private copies from a serialized seed pool. Its default pool size is five and
private copies expire after two idle hours, with a hard 24-hour lifetime.
The demo follows the signed nightly prereleases of `next` (`vX.Y.0-nightly.N`,
see [Prereleases](#prereleases)) and the stable releases of its running major
version each night, installing missed versions in order and never moving to a
lower version. Its `DEMO_RELEASE_CHANNEL=stable` option follows only the newest
stable patch or minor release. It uses its own timer, separate prerelease and stable trust keys,
and the same release verification helpers as self-hosted installs.
See [demo automatic updates](demo/README.md#automatic-release-updates).

This stack serves the application and setup wizard over HTTPS. The installer
prints a private first-boot setup link after the health check succeeds.

Use an amd64 or arm64 Ubuntu 24.04/26.04 LTS server with a public DNS name.
Point its A record at the server, with no AAAA record, and allow inbound
TCP 80/443 and your SSH port. The installer keeps the configured SSH port open.
The server pulls a prebuilt image; build on a development machine or CI.

**IPv4 and IPv6.** Docker publishes Caddy's ports on IPv4 and IPv6, but the `web`
network Caddy is on is IPv4 only. An IPv4 visitor reaches the app with their own
address; an IPv6 connection is carried over by Docker's proxy and arrives from the
network's gateway (such as `172.18.0.1`), so those visitors share one budget in each
per-address limit, and sessions and signed waivers record the gateway. With
`TRUST_CLOUDFLARE` on, Cloudflare connecting over IPv6 looks the same, and
`CF-Connecting-IP` is ignored. So a gym's name gets an A record only; an install that
has an AAAA record is fixed by deleting it. Behind Cloudflare's proxy, visitors can
still use IPv6 as far as Cloudflare.

The network stays this way because turning IPv6 on isn't safe for every install:

* With `enable_ipv6: true`, Docker refuses to create the network on a host whose kernel
  runs without IPv6 (`ipv6.disable=1`) and, before Docker 27, on any host without an
  IPv6 address pool of its own, so the install wouldn't start.
* Any change to the network's settings, even `enable_ipv6: false`, makes Compose
  recreate it. `update.sh` starts the app alone (`up --no-deps app`), and Docker can't
  remove a network Caddy still uses: the app is left stopped. With Compose 2.38, a later
  `docker compose up -d` didn't start it either, and left Caddy stopped too; `docker compose down`
  first is needed.

`release/nas-assets.test.mjs` checks that both Compose files leave the network without
settings, and the [VM check](../e2e/vm/README.md) which address the app sees each way.

The default limits are 512 MiB for the app, 384 MiB for PostgreSQL, and 128 MiB
for Caddy. Node has a 256 MiB old-space limit. The installer adds 1 GiB of swap
when no swap is active. A whole-stack acceptance run on a 1 GB server (961 MiB
usable RAM and 1 GiB swap) passed on 2026-10-29 under API reads, an encrypted
backup and twenty concurrent password sign-ins, with no OOM kills or restarts.
Use 2 GiB RAM for more headroom. The CI app budget is **300 MiB warm idle /
450 MiB peak PSS** (proportional set size), summed across the server and every
backup subprocess. Whole-stack process ceilings are **600 MiB warm idle /
750 MiB peak** (app PSS + Postgres PSS + Caddy RSS). These exclude reclaimable
page cache and kernel memory; container limits remain separate. CI on a larger
host catches regressions; it does not repeat that 1 GB acceptance. See the
[memory check](test/memory/README.md) for measurements and the workload.
Override `APP_MEMORY_LIMIT`,
`POSTGRES_MEMORY_LIMIT`, `CADDY_MEMORY_LIMIT`, or `NODE_OPTIONS` in `.env`. The
same file sets `AUTH_PASSWORD_LOGIN`, `RATE_LIMIT_PER_MINUTE`, `CREDENTIAL_PROOF_RETENTION`, `UPDATE_CHECK`, `RELEASE_REPOSITORY` and
`DATABASE_POOL_MAX` (each uses the app's default when unset or empty; see
`docs/configuration.md` for what the shipped Compose file passes and what it does
not). `HardeningTests` in `demo/test_compose.py` renders the Compose file with and
without each to check this, with the caller's interpolated variables removed.

Caddy's network namespace sets `net.ipv4.tcp_wmem` to `4096 16384 524288` and
`net.ipv4.tcp_rmem` to `4096 131072 524288` (minimum, initial and maximum TCP
send/receive-buffer bytes). Both maxima are 512 KiB. Forty paused document readers
previously charged about 127 MiB of socket memory to Caddy's 128 MiB container and
killed it, despite only about 57 MiB of process RSS. Limiting sends alone still
failed four of five capped measurements: a reverse proxy also receives from the
app while its downstream reader is paused. Forty connections on each proxy leg
at 512 KiB account for about 40 MiB, leaving room for the process and kernel
overhead. These are autotuning bounds, not a total socket-memory limit. They apply to Caddy in `compose.yaml` and the demo stack;
the host and other containers keep their own settings. Docker applies the
namespaced sysctl on the supported Ubuntu kernels without extra capabilities.
The [one-file Compose install](#the-one-file-compose-install) leaves both sysctls
out, because some NAS kernels refuse to set them in a container. Its Caddy gets a
384 MiB limit (`CADDY_MEMORY_LIMIT`) instead: with the kernel's own buffer sizes
the same forty readers took Caddy's cgroup to a peak of 306.8 MiB in CI, 279.2 MiB
of it socket memory, and 384 MiB leaves about 25% over that. The Memory workflow
runs its workload against both Compose files and holds each to its own limit
([memory check](test/memory/README.md#the-nas-compose)).
The send bound sustained 4.57 MB/s in a 32 MiB download over an emulated 100 ms
round-trip link; the Memory workflow checks at least 3 MB/s with both bounds.

**Existing installs:** image updates preserve local Compose configuration. Merge
the `caddy.sysctls` block above from the new release's `deploy/compose.yaml` in
the deployment archive, after verifying its SHA-256 against the signed release
manifest. The release's upgrade notes name changed host files. Then run
`docker compose up -d caddy` from the install directory to recreate the proxy.
Confirm with `docker compose exec -T caddy sysctl net.ipv4.tcp_wmem net.ipv4.tcp_rmem`.
Restarting Caddy interrupts active connections briefly. Pulling a new app image
alone does not install this host configuration change. A demo install gets both
Compose files and a recreated proxy from its deployment-file refresh instead
([demo/README.md](demo/README.md), **Refreshing deployment files**).

## Build and check

Run from the repository root with Docker running:

```sh
node scripts/release/build-image.mjs plaingym:reviewed
SOURCE_URL=https://github.com/plaingym/plaingym/tree/REVIEWED_COMMIT \
  node deploy/test/smoke.mjs plaingym:reviewed
```

Use the release tag's source URL for a release build, or your fork's exact
source URL for modifications. Docker's file-specific ignore list excludes
credentials, Git history, dependencies, and local build outputs.

To build an extracted source archive without Git history, use the pinned Node
and pnpm versions from `.nvmrc` and `package.json`, then run
`pnpm install --frozen-lockfile` in the extracted directory, then run
`pnpm build`.
Without explicit build identity variables this embeds `<package version>+unknown` and commit
`unknown`; it is a development build, not a release. Supply both
`APP_BUILD_VERSION` and a full 40-character `APP_BUILD_REVISION` to embed a known
identity; supplying only one is an error. Set `SOURCE_URL` to the exact public
source URL for the archive when you run the server: the Source code link uses
its `/source` redirect, which otherwise defaults to the project repository.
Docker builds from an archive are also supported: set `SOURCE_URL` to the archive's
exact public source URL and run `node scripts/release/build-image.mjs plaingym:archive`
in the extracted directory. The helper supplies the package's `+unknown` version
and `unknown` revision explicitly, including in the image labels and runtime
environment. Direct `docker build` calls must pass both `VERSION` and `REVISION`;
missing arguments fail before dependency installation with a message naming the helper.
The build fails unless `SOURCE_URL` is an `http://` or `https://` URL without a user name or password,
with no whitespace or control characters anywhere in the text. The
image retains the supplied `SOURCE_URL` for its Source code link, also as
`IMAGE_SOURCE_URL`, which the app uses when `SOURCE_URL` is unset, empty (as
`.env.example` leaves it) or only the project repository's root.
Matching archive identities do not trigger a browser reload; a
different version or commit does. Two archives with the same package version
and unknown commit cannot be distinguished by the navigation check.

The shared navigation check in admin, portal and kiosk runs at most once a
minute and waits at most one second for `/healthz`. A changed identity loads the
clicked destination, preserving its query and fragment. Link preloads and the
development server do not check; failed checks leave navigation alone. If stale
assets survive that load, the next check stops with an error instead of looping.

Runtime images contain the server bundle, adjacent fonts, SPA, Node notices,
dependency license texts, system copyright notices, and a package inventory at
`/usr/local/share/system-packages.tsv`. The runtime image runs `node` alone: the
base image's npm, npx, corepack and Yarn are removed.

The build (BuildKit, the default builder in current Docker) installs
dependencies from the lockfile and the workspace `package.json` files before it
copies the source, so a source-only rebuild reuses the installed `node_modules`
layer. A new workspace package needs its `package.json` added to that `COPY`
list in the Dockerfile. pnpm's store sits in a BuildKit cache mount
(`plaingym-pnpm-store`) rather than in an image layer, so a changed manifest or
lockfile only downloads the packages the store lacks. Each rebuild still leaves
the new build output and server bundle in Docker's build cache; `docker buildx du`
shows what it holds, and pruning it (`docker builder prune`) also clears the
pnpm store. The store itself only grows between lockfile changes and is never
pruned on its own. `docker buildx du --filter type=exec.cachemount` shows its
size, and `docker buildx prune --filter type=exec.cachemount` clears it alone,
so the next build downloads the packages again but keeps every layer.

CI builds on runners that start with an empty cache. Image checks and the
image scan use the GitHub Actions cache backend (`type=gha`) for the Dockerfile's
layers, through Docker's `setup-buildx-action` and `build-push-action`: the
backend needs a BuildKit container builder and the cache service's token, which
only an action receives. The scope is one per architecture (`image-amd64`,
`image-arm64`); the scan shares both. A branch reads its own cache and
the default branch's, and Image checks builds on `main` and `next` only when it
finds no passing run for the same commit (it normally reuses the integration
branch's result on `next`, and `next`'s on `main`), so the scan's weekly run on
`main` is what seeds both architectures' caches for new branches. The pnpm store
mount is a cache mount, not a layer, so the GitHub cache does not hold it; a
changed lockfile downloads its packages again, as on a fresh runner today. On
any ref but `main`, Image checks and the image scan export only runtime-stage
layers (`mode=min`), retaining the pinned apt installation without exporting
intermediate source and dependency layers on every push. On `main` both store
all stages (`mode=max`), for both architectures, so a fallback to that cache can
also reuse dependency installation with unchanged manifests and lockfile, and a
build by Image checks there does not replace the scan's full cache with a smaller
one. Intermediate build layers
are not retained by a branch's minimal cache. Entries share the repository's
10 GB Actions cache quota and are evicted least recently used first.
`gh cache list` shows them by scope.

The image workflow builds and tests on native amd64 and arm64 runners, exports
both tested images, and assembles their manifest in an ephemeral loopback
registry. The images and manifest are short-lived workflow artifacts. It does
not publish releases, external registry images, or Git tags.

## System packages

`deploy/apt-runtime-pins.txt` lists every Debian and PostgreSQL (PGDG) package
the runtime image installs or upgrades, each at an exact version, plus the
`snapshot.debian.org` timestamp they come from. `deploy/apt-runtime.sh install`
points apt at that snapshot of `bookworm`, `bookworm-updates` and
`bookworm-security`, and at the PGDG archive (`apt-archive.postgresql.org`,
suite `bookworm-pgdg-archive`), which keeps every version it has published. A
build therefore installs the pinned packages on any day and both architectures;
newer Debian or PGDG releases never break it, and none arrive unannounced.
`libpq5` follows PGDG's newest major for every client version, so the image
smoke test (`deploy/test/smoke.mjs`) dumps and restores a database with the
image's own `pg_dump` and `pg_restore` (restoring with the app's restore options
and connection variables), which exercises a refresh that moves it.

Security updates are an explicit base digest and pin change. First inspect the
current Node tag (keep its version aligned with `.nvmrc`):

```sh
docker buildx imagetools inspect node:24.24.0-bookworm-slim
```

Update `NODE_IMAGE` in `deploy/Dockerfile` to the top-level multi-architecture
index digest, keeping the tag. The helper containers that run Node
(`deploy/test/memory/run.mjs`, `deploy/test/memory/tcp-throughput.mjs`, the
fake Stripe service in `e2e/compose.yaml`, and the Synology script's signature
verifier, `verifier_image` in `deploy/synology-install.sh`) pin the same image,
and `.nvmrc`, `engines` in `package.json` and the workflows' `node-version`
carry its version. The release
tooling test (`scripts/release/release.test.mjs`) fails when any
`node:<version>-bookworm-slim@sha256:` reference in the repository differs from
`NODE_IMAGE`, so a base refresh cannot leave one behind. Then pick a newer
snapshot timestamp (UTC,
`YYYYMMDDTHHMMSSZ`; the snapshot nearest before it is used) and refresh the pins
from a Linux or macOS shell with Docker (Git Bash on Windows rewrites the
script's bind-mount paths):

```sh
sh deploy/apt-runtime.sh refresh 20261116T000000Z
git diff deploy/apt-runtime-pins.txt
```

The refresh starts the Node base image pinned in the Dockerfile, applies every
upgrade the snapshot offers, installs the runtime packages, and rewrites the
pins with every package that changed. PGDG has no snapshots: the refresh takes
the current stable `postgresql-client-18` release on the day it runs, checks that
the PGDG archive already serves every pinned version (it can lag a new release by
a day; refresh again later if not), and the pins then fix that version. Packages
the new base already provides drop out of the pins. Review the diff, since each
changed line is an update the image takes; don't edit the generated pins by hand.
Push the task branch, which runs **Image scan**, and start **Image checks** on it
(`gh workflow run "Image checks" --ref <branch>`; a pull request runs both) to
build both architectures and run `deploy/test/smoke.mjs`; both must pass before
landing. A CVE fix in a Debian package reaches the image only through
such a refresh.

## Image scan

The **Image scan** workflow builds the runtime image every Monday, on demand, and
for `task/**` pushes and pull requests that change the Dockerfile, the runtime
package script or pins, `compose.yaml`, `compose.nas.yaml`, either exceptions file, or the scan
workflow itself, and scans it with Trivy (run from its image, pinned by digest).
Its `scan` job builds and scans the image for `linux/amd64` and `linux/arm64`,
each on its own native runner and sharing Image checks' cache scope for that
architecture. The run lists every high and critical advisory, excepted ones too.
A high advisory with a fixed version fails it unless `deploy/trivy-ignore.yaml`
excepts it, and a critical one with a fixed version fails in a step of its own
whatever that file says. A pin refresh usually resolves a failure. Advisories
without a fix are listed for review but don't fail the run.

Its `infrastructure` job scans the `linux/amd64` and `linux/arm64` variants of
the PostgreSQL and Caddy images `compose.yaml` pins, and of the `cloudflared`
image the tunnel service of `compose.nas.yaml` pins, by reference, the same way;
it fails on a fixable advisory only on the weekly and manual runs (a task branch
or pull request only lists them). Moving the PostgreSQL, Caddy or tunnel pin to a
fixed image reaches installs with the next release: the release manifest names
each, and the updater moves installs to them
([PostgreSQL and Caddy images](../docs/update-reference.md#postgresql-and-caddy-images)).
An install whose updater predates the tunnel's move keeps the `cloudflared` image
its `compose.yaml` names through the update that installs the new updater, and the
next update to a newer release moves it
([install on a NAS](../docs/install-nas.md#updates)).

A failure of Trivy itself (a registry or database fault) fails a weekly or manual
run as a scan error, not an advisory; the `scan` job fails on one in any run.
Rerun once the fault has passed. In the `infrastructure` job, a task branch's or
pull request's listing warns about an image and platform it can't read and never
fails on it. The steps that fail on advisories run only after the listing
worked.

`deploy/trivy-ignore.yaml` holds the reviewed exceptions: each entry names the
advisory, the package or binary it covers, why it doesn't apply or can't be
fixed yet, and an `expired_at` date after which the scan fails on it again. A
binary's path isn't tied to a version, so the entry's `statement` names the
version it was reviewed for; when a pin in `compose.yaml` moves, check each such
entry against the new image and update or remove it. A critical advisory gets no
exception, with one reviewed exception in `deploy/trivy-ignore-critical.yaml`:
CVE-2025-68121 in the PostgreSQL image's `gosu`, which only drops privileges
when the container starts and opens no TLS connection; it ends on 2027-01-17,
when the scan fails on it again unless an official image has rebuilt `gosu` or
the exception is reviewed and renewed. The `gosu` project doesn't rebuild for Go
advisories its binary can't reach, so a newer PostgreSQL image may still list
its exceptions; `govulncheck -mode=binary` on the image's `gosu` shows whether
the binary contains the affected code.

JavaScript dependencies are checked separately by the **Dependency advisories**
workflow (`pnpm audit`).

## Install

A release installs with its own `bootstrap.sh` (`docs/install-reference.md`, "What the one-command install checks"):

```sh
curl -fsSL https://github.com/plaingym/plaingym/releases/latest/download/bootstrap.sh \
  | sudo sh -s -- --hostname gym.example.org --email owner@example.org
```

GitHub's `releases/latest` address serves the release marked latest, which
`pnpm release:sign` sets only on the newest stable version (`scripts/release/latest.mjs`);
prereleases are never marked latest and publish no `bootstrap.sh`. Use
`releases/download/vX.Y.Z/bootstrap.sh` to install a particular release.

The release workflow fills in the copy it publishes with the release's version,
repository and the public key of `release-signing.pem` (**Releases**, below). It
downloads `release-manifest.txt` and its signature from that release and verifies
them with that key, as `update.sh` does; downloads `plaingym-deploy-vX.Y.Z.tar.gz`
and checks it against the manifest's `deploy_archive_sha256`; runs the archive's
`manifest_check`; checks that the manifest has an image for the server's
architecture and that the archive's `release-signing.pem` is the same key; and then
runs the archive's `install.sh` with `--image IMAGE:vX.Y.Z@DIGEST` from the manifest
and its stamped `--repository`. Apart from the bundle mode's
options (`--bundle-url` or `--bundle-file` with `--sha256`, below), it takes no
options of its own: every other argument goes to `install.sh`, except
`--image`, `--image-archive`, `--local-image` and `--repository`, which it refuses. Every refusal comes before `install.sh` runs, and
the downloads live in a temporary directory that is removed either way. The script
runs from a function called on its last line, so a download cut short runs nothing.
The copy in this folder has no key filled in and refuses release mode.

From an unpacked deployment archive (or any reviewed copy of this folder), the
installer also runs directly:

```sh
sudo sh install.sh --hostname gym.example.org --email owner@example.org \
  --image ghcr.io/plaingym/app:vX.Y.Z
```

Substitute an existing image tag or digest. The image is never built on the
server; use the matching CPU architecture.

Before changing anything, the installer checks its inputs: the hostname must
resolve (A, and AAAA if present) only to this server or to Cloudflare's proxy
(the addresses in `cloudflare-ranges.txt`). If a check fails, nothing on the server
was changed.

A hostname proxied by Cloudflare needs no option: the installer writes
`TRUST_CLOUDFLARE=true` to `.env`, so the app takes the visitor from
`CF-Connecting-IP` on requests from Cloudflare's ranges only. Since the DNS check
can't see past the proxy, the installer then fetches this install's random
`PLAINGYM_ORIGIN_NONCE` through the hostname (Caddy serves it at
`/.well-known/plaingym-origin`) and prints the private setup link only if it comes
back. That check runs once the stack is up, so when it fails the server is
installed (update timer included) but the link is withheld. An install whose
`compose.yaml` and Caddyfile predate proxy support refuses a proxied re-run before
changing anything. The owner's steps (SSL/TLS mode, the rate-limiting rule, fixing a
withheld link, proxying after installing) are on
[../docs/cloudflare.md](../docs/cloudflare.md).

Behind the proxy, and only when asked, the installer turns on a secret header:
`install.sh --cloudflare-origin-secret` (refused for a DNS-only hostname) writes a
random `CLOUDFLARE_ORIGIN_SECRET` to `.env`, or keeps the one already there. With
it set, the site's `route` in the `Caddyfile` answers 403 to every request whose
`X-Origin-Secret` header isn't that value (or one of two, separated by a comma),
then removes the header before proxying to the app; both Caddy logs drop it. The
app container's health check calls the app directly, so it never meets the check;
certificate challenges and the plain-HTTP redirect don't either. The installer
prints the Cloudflare rule that adds the header (never the value) and, since its
public checks go through Cloudflare, stops with an explanation if they get 403.
Without the option it only mentions it for a proxied hostname. An install whose
`compose.yaml` and `Caddyfile` predate the setting refuses the option until both
are copied from the current deployment files; a re-run without it says that a value
set in `.env` is checked by nothing. The owner's steps, the risks and how
to turn it off are on
[../docs/cloudflare.md](../docs/cloudflare.md#require-a-secret-header-optional).
When the published ranges change, `node scripts/cloudflare-ranges.mjs` rewrites
the single canonical `cloudflare-ranges.txt`; the server build packages that same
file beside `server.mjs`, where the app reads it. Use deployment files and an image
from the same release so the installer checks the ranges that image trusts.

DNS refusals list every bad address. When `dig` or `resolvectl` is available, the
installer uses the hostname's DNS response code to distinguish missing records
from resolver failures. Otherwise it probes the dual-stack `api64.ipify.org` name;
that fallback cannot distinguish a failure confined to the gym's zone. Public
address responses must be canonical public unicast addresses (checked with
Ubuntu's Python standard library). A failed lookup identifies IPv4 or IPv6. For an IPv6
address every refusal says to remove the AAAA record, since a hostname needs only its A
record, and to add an A record first when the hostname has none. An AAAA record that points at this server passes with a warning to remove it
(**IPv4 and IPv6** above), so a re-run on an install that has one still works.

`install.sh --repository OWNER/REPO` saves the updater repository in `.env` and
refuses a re-run with another repository. A release bootstrap supplies its stamped
repository automatically. The bootstrap caps manifests at 4096 bytes and runs the
authenticated archive's full `manifest_check` before the installer changes the host.

### One command from a bundle

For a maintainer build, create a checksummed bundle (deployment files plus the
image) on your own computer:

```powershell
deploy/test/prepare-bundle.ps1 -Image YOUR_TESTED_IMAGE
```

Upload `deploy/dist/plaingym-ARCH.tar` and `deploy/bootstrap.sh` to private
HTTPS storage, for example an R2 bucket with presigned links (the commands are in
`demo/README.md`, **Host the bundle in the existing R2 bucket**). Then paste the
command it prints on the server:

```sh
curl --fail --silent --show-error --location --proto '=https' 'BOOTSTRAP_URL'   | sudo sh -s -- --bundle-url 'BUNDLE_URL' --sha256 SHA256   -- --hostname gym.example.org --email owner@example.org
```

This is `bootstrap.sh`'s bundle mode, chosen by `--bundle-url` or `--bundle-file`;
the same script's release mode is the owner's install (**Install**, above), and the
bundle mode needs no filled-in key. It verifies the SHA256 before extracting
anything, refuses a bundle for another CPU architecture, and runs
`install.sh --image-archive`. A bundle already on the server can be passed with
`--bundle-file PATH` instead.

The installer configures Docker, firewall rules, unattended OS security
updates, swap, and the automatic patch update timer (**Automatic patch
updates**, below), which also restarts the server overnight when a security update
needs it (**Overnight restarts**, below). It generates six independent secrets into `.env`, writes
them as files too (**Secret files**, below), then starts the stack in
`/opt/plaingym`. Its `.env` is mode 0600 in a mode-0700 directory;
public bootstrap/configuration files are readable by their containers.
Re-running the same command is safe: it keeps `.env` and its secrets, leaves
the installed files and the running image alone, starts anything that stopped,
and prints the setup link again (or the sign-in address once setup is done). A
re-run takes the updater's lock before it checks or changes anything, so it never runs
beside `update.sh`, `rotate-key.sh` or another re-run: it waits up to 60 seconds for a
running one, then stops with "An update, key rotation or installer run is running. Try
again in a few minutes. Nothing was changed."
A re-run with a different hostname, email, or image stops without changes; change
the image with `update.sh`.
Containers have rotating logs. Only Caddy publishes ports. The app runs as
`node` with a read-only root filesystem, dropped capabilities, no Docker
access, a small temporary filesystem, and disk-backed state/staging storage.
PostgreSQL 18 stores its data at `/var/lib/postgresql`.

The installer exits successfully only after a public certificate validates
and `https://gym.example.org/healthz` responds. If this fails, inspect DNS,
firewall rules, and `sudo docker compose logs caddy` in the install directory.
Do not delete database volumes to retry an installation.

Open the private `/setup#token=…` link printed by the installer. `SETUP_TOKEN`
in `.env` proves that the person creating the first owner or restoring a backup
controls the server. Public certificate issuance alone never grants setup access.
The browser removes the token from the address bar and keeps it for this tab;
setup actions close after initialization. To reprint the link on the server:

```sh
cd /opt/plaingym
sudo docker compose exec -T app gym-app setup-link
```

For manual Compose installs, generate `SETUP_TOKEN` independently with
`openssl rand -hex 32` before starting. Existing installs must add it to `.env`
when updating their Compose file. Backups can be configured in the wizard or
deferred with **Set up later**; the health page reports them as not configured
until the owner adds them in **Settings → Integrations**.

`cloud-init.yaml` runs the versioned release bootstrap, including signed manifest
and archive validation. Replace its version, hostname and email placeholders before
supplying it as provider user-data. `cloud-init-local.yaml` runs the one bundle command
above as user-data for unpublished builds.

For manual Compose use, copy `.env.example` to `.env`, set real independent
URL-safe values and an image pin, protect it with `chmod 600 .env`, and run
`docker compose up -d --wait` from this directory. Bootstrap asserts safe
runtime/maintenance roles on each app start; a healthy TCP database probe alone
does not establish correct role initialization.

### Secret files

The six bootstrap secrets, `POSTGRES_PASSWORD`, `APP_PASSWORD`,
`MAINTENANCE_PASSWORD`, `APP_ENCRYPTION_KEY`, `AUTH_SECRET` and `SETUP_TOKEN`,
can each be given as a file instead: `<NAME>_FILE` names the file, and its
content without trailing newlines is the value. One rule holds everywhere the
image reads them:

* The variable alone still works, as `compose.yaml` in this folder passes them
  from `.env`.
* A variable that is set, not empty, and differs from its file refuses the start:
  `APP_ENCRYPTION_KEY is set and differs from the file APP_ENCRYPTION_KEY_FILE
  names; remove one of the two. Refusing to start`. Equal values are accepted.
  A file that can't be read or is empty refuses too. Messages name the variable
  and the path, never a value.
* When `DATABASE_URL` is unset and `APP_PASSWORD_FILE` is set, the URL is built
  as `postgres://app:<password>@PGHOST:PGPORT/POSTGRES_DB` (defaults `postgres`,
  `5432`, `plaingym`); `MAINTENANCE_DATABASE_URL` likewise from
  `MAINTENANCE_PASSWORD_FILE`. Given URLs are kept. Passwords stay URL-safe, as
  the init and the installer make them.
* In multi-gym mode `MAINTENANCE_PASSWORD_FILE` is refused like
  `MAINTENANCE_PASSWORD` ([Which process holds the maintenance role](#which-process-holds-the-maintenance-role)).

The app image applies it in its entrypoint, in `/app/deploy/database.sh` and in
`gym-app` (all three source `/app/deploy/secret-files.sh`), and in
`/app/maintenance.mjs`, so `docker compose exec` and `docker compose run
--entrypoint node app /app/maintenance.mjs …` read the same files.
`postgres/01-roles.sh` reads `APP_PASSWORD_FILE` and `MAINTENANCE_PASSWORD_FILE`
by the same rule on PostgreSQL's first start. PostgreSQL's own image reads
`POSTGRES_PASSWORD_FILE` itself and refuses `POSTGRES_PASSWORD` beside it even
when the two are equal, so give the `postgres` service only one of them.

The files live in a volume mounted at `/run/secrets/plaingym`, read-only in the
`postgres` and `app` services. The init gets all six `<NAME>_FILE` variables;
`postgres` gets `POSTGRES_PASSWORD_FILE` and the two role passwords'; the `app`
service gets the other five and never `POSTGRES_PASSWORD_FILE`, since the app
doesn't use that password and its `node` user can't read the file, so a start
that names it refuses:

| Variable | Path | Owner, mode |
| :--- | :--- | :--- |
| `POSTGRES_PASSWORD_FILE` | `/run/secrets/plaingym/postgres_password` | `999:999` (`postgres`), `0600` |
| `APP_PASSWORD_FILE` | `/run/secrets/plaingym/app_password` | `1000:999` (`node`, group `postgres`), `0640` |
| `MAINTENANCE_PASSWORD_FILE` | `/run/secrets/plaingym/maintenance_password` | `1000:999`, `0640` |
| `APP_ENCRYPTION_KEY_FILE` | `/run/secrets/plaingym/app_encryption_key` | `1000:1000` (`node`), `0600` |
| `AUTH_SECRET_FILE` | `/run/secrets/plaingym/auth_secret` | `1000:1000`, `0600` |
| `SETUP_TOKEN_FILE` | `/run/secrets/plaingym/setup_token` | `1000:1000`, `0600` |

`999` is the `postgres` user of the Debian PostgreSQL image `compose.yaml` pins
(the Alpine images use `70`), and `1000` the app image's `node` user. The two role
passwords are read by both, so `postgres` reads them through the group.

**The init.** `gym-app init` is a one-shot command in the app image that makes the
files. The entrypoint passes it straight through, so a service can run it as
`command: [gym-app, init]` with the app's environment plus
`POSTGRES_PASSWORD_FILE`. For each secret whose
`<NAME>_FILE` is set, it keeps an existing file unchanged; a missing one is
seeded from the variable when that is set, otherwise made from 32 random bytes
as 64 hex characters (the installer's length). Once any of the other files
exists, the install already uses the value a missing file held, so the init
refuses to make a new one, naming the file, unless
`gym-app init --regenerate <NAME>` (repeated for each, or
`INIT_REGENERATE=<NAME>,<NAME>` in its environment) names that secret; the
flag only allows a new value for a missing file and never replaces one. With
`PLAINGYM_ORIGIN_NONCE_FILE` set (the one-file Compose install), it refuses the same
way when every file is gone but that file is there, saying to restore from a backup:
the init makes it only once all six secrets are in place, in a volume of its own, so
it is the sign that the secrets' volume was lost or emptied beside an install that
had them. It holds only the origin check's value, which is no secret, and any content
counts. A first start has none, nor has one that stopped before every secret was in
place. The init checks every secret before
writing the first file, and refuses, naming the variable but never its value: a
variable that differs from an existing file; a variable that would seed a file
its reader can't use (an `APP_PASSWORD` or `MAINTENANCE_PASSWORD` that isn't
URL-safe, an `APP_ENCRYPTION_KEY` that isn't 64 hex characters, an `AUTH_SECRET`
or `SETUP_TOKEN` under 32 characters, or any value ending in a newline, which its
file is read without), so correcting it and running the init again
works; two `<NAME>_FILE` variables naming one file; and a `--regenerate` name
that isn't a bootstrap secret. Every new file is written whole and synced
beside its target before the first is linked into place, so it never replaces one
and a stopped run never leaves part of a secret; a directory without hard links (some
SMB and CIFS mounts) is refused by name before any file is written. Before the
first link it lists the files it is putting in place (`.gym-app-init.pending`,
removed after the last), so when a first start stops among the links (a full
disk, a killed container) the next run makes the rest without `--regenerate`
and keeps the files already in place. It strikes each file out of the list once
that file is linked, so one that was in place and then went missing is refused
like any other. Two inits at
once take turns through a lock file in each directory (`.gym-app-init.lock`,
holding a random token, removed when each finishes), so both end with the one set
of files; a symlinked spelling of a directory shares its lock. An init never waits
while holding a lock, and removes one it has waited on unchanged for a minute of
its own time (left by an init that stopped), whatever the file's timestamp says,
along with what stopped inits left of their lock files. An init still running that
finds its lock taken over that way (a slow disk, say) stops before linking
another file and exits `1`; the init that took over makes the files.
The origin check's files ([HTTPS routes](#https-routes)) are made under their
directory's lock too. The init runs
as root (`user: "0"`) with Docker's default capabilities, or at least `CHOWN` and
`DAC_OVERRIDE`, so each new file gets the owner and mode above and it can read
every existing one; without root it refuses to create a file.

Its output, one line per secret in the order above, then the link:

```text
generated APP_ENCRYPTION_KEY_FILE /run/secrets/plaingym/app_encryption_key
seeded APP_PASSWORD_FILE /run/secrets/plaingym/app_password from APP_PASSWORD
kept AUTH_SECRET_FILE /run/secrets/plaingym/auth_secret
Setup link: https://gym.example.org/setup#token=…
```

The setup link is built from `PUBLIC_ORIGIN`, else `https://` plus
`GYM_HOSTNAME`, and the setup token's file, else `SETUP_TOKEN`; it is the only
line that holds a secret. Its exit status, with a message on stderr unless it is `0`:

* `0`: every file is in place and the link printed. Running it again changes nothing.
* `3`: it refuses, and you have to change something first. A file differs from its
  variable, is empty, or can't be read; a variable can't seed its file; two variables
  name one file; a file is missing while the others exist; every file is gone though an
  earlier start made them; a `--regenerate` name is
  unknown; no `<NAME>_FILE` is set; it has a file to make and doesn't run as root; the
  directory has no hard links; a secret file, its directory or the init's own files
  there can't be read or written (a permission error or a read-only mount, say); or the
  address or token for the link is missing.
* `1`: any other failure. Those that clear on their own are here, whichever step they
  stop: a full disk or quota (`ENOSPC`, `EDQUOT`), an I/O error (`EIO`), a host out of
  memory or open files (`ENOMEM`, `EMFILE`, `ENFILE`), a busy or interrupted call
  (`EBUSY`, `EAGAIN`, `EINTR`), a network volume that lost its server (`ESTALE`,
  `ETIMEDOUT`), a file that appeared while the init made it, and a lock another init
  took over. Run it again.

With `HTTPS_ROUTE` set it first checks the address against the route, and with
`PLAINGYM_ORIGIN_NONCE_FILE` set it keeps or makes the origin check's files and prints,
in place of the link, that `gym-app init --setup-link` will print it once the address
reaches the install ([HTTPS routes](#https-routes)).
Never delete a file the init made: a new one would hold a new value. The roles
keep the passwords they were created with, and a new `APP_ENCRYPTION_KEY` can't
read the stored secrets the old one encrypted (only a restore from a backup
recovers them). That is why the init refuses to make one while the other files
exist, or once an earlier start had made them all; `--regenerate` is for a value nothing
depends on yet, such as a file deleted before the install's setup ever opened, and for a lost
database password, which PostgreSQL can be given again (`docs/install-nas.md`,
Backups).

**Installs made by the installer.** `install.sh` writes the six secrets to `.env`
and as files, and `update.sh` writes the files for an install made before them.
`.env` keeps every value, so the previous release still starts and decrypts after
a rollback; only `rotate-key.sh` changes a secret, in `.env` and in its file.

* `compose.yaml` defines the init as its `init` service, under the `init` profile
  so `docker compose up` never starts it: the app image as root with no network,
  a read-only root filesystem and only `CHOWN` and `DAC_OVERRIDE`, the six values
  from `.env` with their `<NAME>_FILE` paths, and the `secrets` volume. It exits
  `3` and writes nothing when the image predates the files, exits `4` when
  `gym-app init` refuses (its exit `3`), so the host scripts tell a refusal from
  a container that couldn't start or failed another way (including `gym-app init`'s
  exit `1`), and leaves the setup link out of its output.
* The host scripts run it with `docker compose run --rm init`, which seeds each
  missing file from `.env` and keeps one that exists. Once every file equals
  `.env`, they write `secret-files.yaml` beside `compose.yaml`. It gives the app
  the five files it reads (all but `POSTGRES_PASSWORD_FILE`) and the volume,
  read-only, beside the `.env` values, and always overrides `init`'s `entrypoint`
  with this release's (so an install whose `compose.yaml` has an older `init`
  still reads refusals right); for a `compose.yaml` from before the init, it
  brings the whole init service and the volume too. PostgreSQL reads its passwords from
  `.env`, as before. No `COMPOSE_FILE` lists `secret-files.yaml`: the host scripts
  add it to each of their Compose calls, after `compose.yaml` and before the
  install's own files, so the previous release's scripts never load it, and an
  app a plain `docker compose up` recreates reads `.env` alone.
* `install.sh` runs the init before the stack first starts, and on each re-run.
  `update.sh` runs it under its lock at the start of every run while
  `secret-files.yaml` is missing, with the running image: an install an older
  updater moved to this release gets its files on the updater's next run (the
  hourly timer), and the app reads them from its next start. Each update and
  rollback runs it again with the target image before stopping the app.
* A file that differs from `.env` or can't be read or written (the init's
  refusal), an init container that can't start or fails another way, or app
  settings `docker compose config` can't read make the scripts delete
  `secret-files.yaml` and say so: the app then reads `.env` alone, as
  before the files, and the update, rollback or install goes on.
* After a refusal the scripts write `.secret-files.refused` beside `.env` (mode
  0600): a SHA-256, made by `sha256sum` on the host, of `.env`'s six secret
  lines and the image whose init refused. It holds no value. While it matches
  `.env` and the running image, `update.sh --patch` skips its start-of-run check,
  so the hourly timer neither starts the init again nor repeats the warning; a
  changed `.env` or image checks again, and a check that succeeds removes the
  file. Manual `./update.sh` runs (and `--rollback` and `--request`) ignore
  `.secret-files.refused` and check again, so after you fix the cause the init
  named without changing `.env` or the image, running `./update.sh` (or deleting
  `.secret-files.refused` before the next hourly run) adopts the files and
  removes the marker. An
  init that couldn't run, or failed without refusing (a full disk, say), leaves no
  such file, so the next run tries again. An earlier
  release's `rotate-key.sh`, run after a rollback, leaves the key's file behind
  this way, as it changes `.env` alone; run this release's `./rotate-key.sh`
  once, which writes the file again. Nothing changes when `.env` lacks one of
  the six values, when the image predates the files, or when the app runs
  `TENANCY=multi`, whose app reads `.env` alone.
* Never edit a file in the volume. Deleting `secret-files.yaml` has the app read
  `.env` alone; the next host script writes it again after checking the files.

### The one-file Compose install

A NAS, or any Docker host without the installer, runs PlainGym from one file: each
release's `compose.yaml` asset. The owner fills in two values and creates a Compose
project from it, with no `.env` of their own, no host scripts and no systemd; its
[updater sidecar](#the-updater-sidecar) keeps the installed version in an `.env` it writes
beside the file (an install that [follows nightly prereleases](#following-nightly-prereleases)
starts with one line there). The owner's guide is [../docs/install-nas.md](../docs/install-nas.md).

On a plain Docker host, run `docker compose up -d` in the file's folder, then
`docker compose logs -f setup-link`: it shows what the `setup-link` service waits for and,
once the gym's address reaches the install, the setup link. The service then exits, but the
command keeps following its log, so press **Ctrl+C** once the link shows.

**The source** is `compose.nas.yaml` in this folder. Its first lines are the two values,
as YAML anchors the services use:

```yaml
x-gym-hostname: &gym_hostname "${GYM_HOSTNAME:?Fill in your gym's address on the x-gym-hostname line of compose.yaml}"
x-acme-email: &acme_email "${ACME_EMAIL:?Fill in your email on the x-acme-email line of compose.yaml}"
```

The owner replaces each quoted value; until then Compose refuses to start with that
message, and either can still come from the environment. Below them, one of four
`x-https` lines picks the [HTTPS route](#https-routes), and `x-tunnel-token` holds a
Cloudflare Tunnel's token. Apart from these, the file differs from `compose.yaml` only
where an install without `.env` needs it:

* an `init` service runs `gym-app init` ([Secret files](#secret-files)) in the app's
  image before PostgreSQL and the app start, every time (`compose.yaml`'s own `init`
  runs only when the host scripts call it, from `.env`), as root with only `CHOWN` and
  `DAC_OVERRIDE`, no network, a read-only root filesystem and the secrets and `origin`
  volumes writable; it keeps every file it finds, checks the route against the gym's
  address, keeps or makes the origin check's value (and local test mode's certificate),
  and withholds the setup link;
* a `setup-link` service runs `gym-app init --setup-link` in the app's image, as its
  `node` user with a read-only root filesystem, no capabilities, and the secrets and
  `origin` volumes read-only, after the init and once Caddy has started: it prints the
  setup link once the origin check's value comes back through the gym's address
  ([HTTPS routes](#https-routes)), then exits. Its health check (`true`, not the app
  server's) only says it is up, so it is healthy while it waits; because it then exits,
  the file isn't for `docker compose up --wait`, which refuses a stopped container: start
  it with `docker compose up -d`, as the owner's guide does;
* the six secrets are files in the `secrets` volume, mounted read-only at
  `/run/secrets/plaingym` in `postgres` (`POSTGRES_PASSWORD_FILE` and the two role
  passwords') and `app` (the other five, never `POSTGRES_PASSWORD_FILE`); the app builds
  `DATABASE_URL` and `MAINTENANCE_DATABASE_URL` from them, and both wait for the init to
  finish successfully;
* `Caddyfile` and `postgres/01-roles.sh` come in through top-level `configs`, not bind
  mounts;
* Caddy has no `sysctls`: some NAS kernels refuse to set the TCP buffer bounds in a
  container (the Caddy memory note at the top of this page explains what they guard), so
  its memory limit is 384 MiB instead of 128 (`CADDY_MEMORY_LIMIT`), sized by the memory
  check so the socket buffers the bounds kept small still fit;
* the route's settings: Caddy's `HTTPS_ROUTE` and its ports, a command that reads the
  origin check's value from the `origin` volume (read-only) before it runs Caddy, its
  `tunnel` network, the app's `LOCAL_TEST_MODE`, and the `tunnel` service;
* the app gets `UPDATER=sidecar`, and an `updater` service, the
  [updater sidecar](#the-updater-sidecar), installs its updates.

Every other setting of the `postgres`, `app` and `caddy` services
(images, commands, limits, health checks, environment, ports, networks and the other
volumes) equals `compose.yaml`'s with Caddy's own certificate in use, as
`release/nas-assets.test.mjs` checks by rendering both with `docker compose config`; it
fails on any drift outside the list above. A second `up`, a restart, or `down` and `up`
keeps every secret: the init reports `kept` for each, and the setup-link service prints
the same link. Removing the `secrets` volume while `pgdata` stays loses them; the `origin`
volume holds nothing the init can't make again.

**Memory.** The long-running services' limits sum to 1536 MiB (app 512, PostgreSQL 384,
Caddy 384, updater 256), 1664 MiB with the tunnel route's `tunnel` (128), and the path adds
no swap. What the measured stack uses is less: the whole-stack process ceiling of 750 MiB
peak (app PSS + PostgreSQL PSS + Caddy RSS), plus Caddy's socket memory, which the missing
sysctls leave to the kernel's maxima: the uncapped NAS Memory run measured 279.2 MiB of it
(306.8 MiB cgroup peak) under forty paused readers
([memory check](test/memory/README.md#the-nas-compose)). The `setup-link` container (limit
256 MiB) adds a 64.3 MiB cgroup peak while it waits for the gym's address (Memory run
`48766189195`), and exits once the address reaches the install. The Memory run starts neither the
updater nor the tunnel, so their resident memory comes on top, unmeasured. The owner's guide
therefore asks for about 1.1 GB free, 1.5 GB with room to spare (the updater and tunnel
among it), where `install.md` asks for a 1 GB server with the installer's swap.
`synology-install.sh` keeps its own 900 MiB `MemAvailable` floor for a new install. Below the stack's need, the per-container limits still hold each service, but
the host can run short: it swaps if it has swap, or its out-of-memory killer stops a
process, which may be any of the NAS's, by its own score. Compose's
`restart: unless-stopped` starts a service again only when its container's main process
exits; a killed child (a PostgreSQL backend, a backup's `pg_dump`) doesn't restart the
container.

#### HTTPS routes

The shared `Caddyfile` serves the gym as a snippet, `(gym)`, with the same logs, origin
secret check and origin check answer in every route, and ends with
`import route-{$HTTPS_ROUTE:certificate}`: one site per route, picked by `HTTPS_ROUTE`.
The installer's `compose.yaml` never sets it, so an installer install keeps the first. The
app always takes the visitor's address from the last `X-Forwarded-For` entry Caddy sends
(`TRUST_PROXY=true`), and each route makes that entry one a visitor can't choose:

| Route (`x-https` line) | Caddy's site and ports | Visitor's address |
| :--- | :--- | :--- |
| `certificate` (the default) | `GYM_HOSTNAME`, its own certificate; `HTTP_PORT`/`HTTPS_PORT` (80 and 443) published for the router to forward | The connection's own; Caddy drops what a visitor sends. |
| `tunnel` | `http://:8081`, published nowhere, on the `tunnel` network that only Caddy and the `tunnel` service (`cloudflared`, pinned by digest, behind a Compose profile the other routes leave off, with `TUNNEL_TOKEN`) share | `CF-Connecting-IP`, which Cloudflare writes itself. |
| `proxy` | `http://:8080`, published on the NAS's loopback only (`127.0.0.1:${PROXY_PORT:-8080}`) for its reverse proxy, which holds the certificate | From a peer in a private range (the proxy), the last address the proxy added to `X-Forwarded-For`, one hop only; from any other peer, its own. |
| `local` | `GYM_HOSTNAME` (the NAS's private address and port 8443) with the init's certificate for it; `default_sni` is that address, for browsers that send no name to an IP address | The connection's own. The app runs with `LOCAL_TEST_MODE=true`. |

HSTS and secure cookies work as in every install: the app sends HSTS for its own hostname
and marks cookies secure in production, whichever route carries the request.

**HTTP/2.** Where Caddy holds the certificate (`certificate` and `local`), it already offers
visitors HTTP/2. In the `proxy` route the owner's proxy talks to the browser, so it should
offer HTTP/2 itself; [the NAS guide](../docs/install-nas.md#behind-the-nass-reverse-proxy)
has DSM's setting and the update to install before turning it on. The same goes for any
other proxy of your own in front of the app. Over HTTP/1.1, a browser may never show why
an upload of more than 1 MiB was ended as too slow, and may send the whole file again and
again ([security model](../docs/security-model.md), **Body limits**).

**The origin check.** The init writes a random value to `/run/plaingym-origin/nonce` in
the `origin` volume (`PLAINGYM_ORIGIN_NONCE_FILE`), and Caddy's command reads it into
`PLAINGYM_ORIGIN_NONCE`, which it serves at `/.well-known/plaingym-origin`, as the
installer's does. The init also refuses an address that doesn't suit the route: a public
route takes a name without a port, and local test mode only an address on a private
network (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`) with port 8443, the one its line
publishes, so it never has a public hostname. It checks the address Caddy serves,
`GYM_HOSTNAME`, and refuses a `PUBLIC_ORIGIN` other than `https://` plus that name. In
local test mode it keeps a self-signed certificate for that address beside the value (397
days; the key readable by root alone). Each start of the project makes it again when the
address changes, 30 days remain or the key doesn't match it; a restart of the containers
alone, as after the NAS restarts, doesn't run the init. The setup-link service then fetches the value through the
gym's address with full certificate checks (local test mode's certificate as the one
authority it trusts there), every ten seconds for two minutes and then each minute,
logging what to fix for the route (`Not yet: …`, the same advice at most once a minute).
Once the value comes back and the app answers `/api/setup`, it prints the link, or, with
setup finished, where to sign in.

**The release assets** come from one list, `release/nas-assets.txt`: one line per asset,
`NAME KIND SOURCE`, in manifest order. `release/nas-assets.mjs` builds them from the
release's commit:

* `compose.yaml` (kind `compose`): the source with every `image: ${NAME…}` line pinned by
  digest as `${NAME:-IMAGE:VERSION@DIGEST}`, the pushed index (`APP_IMAGE` for the app,
  the init and the setup-link service, `UPDATER_IMAGE` for the updater), so a `NAME=` line
  in `.env` beside the file wins, and each
  `configs` entry's `file:` written inline with `content: |`, each `$` doubled so Compose
  reads it as written. It refuses an image without a digest, a pin nothing uses, a config
  outside this folder, and a config file that isn't UTF-8 text with LF line ends, doesn't
  end with exactly one line end, or starts with white space.
  Inline configs need Docker Compose 2.23.1 or later.
* `compose-files.zip` (kind `zip`): the same `compose.yaml` with the configs left as
  `file:`, beside `Caddyfile` and `postgres/01-roles.sh`, for an older Compose. Stored
  without compression, with the commit's time and plain modes, so the same commit gives
  the same bytes.
* `synology-install.sh` (kind `file`, which publishes a file from this folder as it is): the
  [Synology install script](#the-synology-install-script).

`release/publish.sh` builds them once with stand-in digests before pushing anything,
then again with the pushed indexes' digests into `OUT/nas/`, and lists each one's SHA-256
in the manifest as `nas.NAME=sha256:…`. The Release workflow publishes them with the
other assets, on nightly prereleases too; `pnpm release:sign` rebuilds them from the tag
and refuses a draft whose copy differs, or lacks one. A name may not be another release
asset's (`release-manifest.txt`, its `.sig`, `bootstrap.sh`, `plaingym-deploy-*`). Read
from Git, a path the commit lacks is missing and a folder is refused; any other Git failure (a shallow clone, say)
stops with Git's message. An asset added to the list joins all of this with
no new release code; the tests that name the current assets (`test/release.sh`,
`release/nas-assets.test.mjs`, `test/synology-install.mjs`, `scripts/release/sign.test.mjs`)
change with it.

**Tests.** `node --test release/nas-assets.test.mjs` checks the two files' shared
settings, the drift cases, the init's hardening, the four `x-https` lines against the
Caddyfile's routes and what each publishes, the tunnel's pin, hardening and network, the
setup-link service, the updater's socket, folder and network, the list, the pinning, the
inlined content and the zip. `node test/nas-install.mjs IMAGE UPDATER_IMAGE` (Image checks,
and the **compose-install** job of Deploy tests on a task branch) pushes both images to a
registry on the runner, builds this commit's assets pinned to them, and on plain Docker
(no installer, `.env` or systemd) fills in only the two values: the one file and the zip
each start, the init withholds the link and the setup-link service prints it, the
containers run the pinned images and the configs byte for byte, the secret files have
their owners and modes, the updater pins the app's image in an `.env` this user owns (mode
600) and alone holds the Docker socket and the project folder, with no port, and the setup
page and its token answer through Caddy, which stands in for the certificate authority
with its internal one for a `.localhost` name. A second `up`, a restart, and `down` and
`up` keep every secret and the pin. With `app_password` and `maintenance_password` deleted,
the next start's init refuses, naming them; with the `INIT_REGENERATE` line
`docs/install-nas.md` gives under Backups it makes new ones and PostgreSQL refuses the roles
until the guide's next line (`ALTER ROLE` for each role, run in the `postgres` container)
sets their passwords to the files'; the project stopped, the line removed and started again,
setup answers again. With every secret file gone the init refuses too and makes none, and
with them put back setup answers again. `node test/nas-https.mjs IMAGE UPDATER_IMAGE` (the same
jobs, amd64) starts each route in turn, with a Caddy standing in for the NAS's proxy (on
the host's network, appending the visitor as DSM's does) and for `cloudflared` (in the
tunnel service's place, writing `CF-Connecting-IP`): the setup-link service logs what to
fix until the way in exists and then prints the link, setup answers, the access log keeps
its cuts, requests that forge `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` still
meet their own address's rate limit while another address gets through, and only local
test mode reports a test install. It also pulls the pinned `cloudflared` image and runs
it. The Release workflow's dry run runs `node test/nas-install.mjs --assets DIR` and
`node test/synology-install.mjs --assets DIR` on the assets it built. The updater's own updates have their test in
[The updater sidecar](#the-updater-sidecar).

### The updater sidecar

The one-file Compose install's `updater` service installs its updates: the nightly patch
release, and the version an owner confirms with **Update now** in Settings → Updates
([Update now](../docs/update-reference.md#update-now)). It is the only service that holds
the Docker socket. It mounts the project folder at `/install`, publishes no port, listens
on nothing, and is on its own `updater` network, which it shares with no other service.
It gets none of the bootstrap secrets: its only environment is its schedule
(`UPDATER_REQUEST_SECONDS` and `UPDATER_PATCH_SECONDS`, from the project's `.env`). It runs
as root with only `CHOWN`, `DAC_OVERRIDE` and `FOWNER`, under a 256 MiB limit
(`UPDATER_MEMORY_LIMIT`).

**The image** is `updater/Dockerfile`: Alpine 3.22, pinned by digest, its packages upgraded
to the release's security fixes at build time, with dash as `sh`,
mawk, GNU tools, curl, OpenSSL, flock and Alpine's Docker CLI and Compose plugin (which
still talk to older engines, such as a NAS's), holding this commit's `update.sh`, `lib.sh`
(stamped with the release's `updater_version`) and both public signing keys, and
`updater/updater.sh` as `plaingym-updater`. Releases build it on each native runner beside
the app's image and publish it as `OWNER/updater` with the same tags; the manifest names
it as `updater_image=NAME:TAG@sha256:…`, which `lib.sh`'s `manifest_check` checks when
present, and the release's `compose.yaml` pins it by that digest
(`${UPDATER_IMAGE:-NAME:TAG@sha256:…}`).

**It moves with each release.** An update to a newer signed release (nightly patch, Update
now or `./update.sh IMAGE`) also moves the updater to the image that release's manifest
names, where `compose.yaml`'s updater image line reads `${UPDATER_IMAGE:…` and the install's
own Compose files name no other image for it (`update.sh`, `updater_plan`):

* before anything stops, `update.sh` pulls that image and checks its digest against the
  manifest; an image it can't pull or check leaves the updater as it is and never stops the
  update (one it pulled that fails the check is removed again). Where the install has
  Compose files of its own, `docker compose config --images updater` must name the release's
  image; when Compose can't read those files at all, the run shows Compose's error and says
  so, apart from files that name another image;
* the pin's rename writes `UPDATER_IMAGE=` to `.env` with `APP_IMAGE=` (and the PostgreSQL
  and Caddy images), so an update that rolls back changes neither;
* as the run's last step, its exit handler starts a container of the updater's current
  image, `PROJECT-updater-replace` (no network, the same capabilities, the socket and the
  project folder at its path on the host, restart policy `unless-stopped`), and ends. That
  container waits up to two hours for the update lock, so the replacement starts only once
  that run and any other have released it, and none starts while it holds it; then it runs
  `updater_replace` of its image's `lib.sh`: `docker compose up -d --no-deps --pull never updater`, and
  a check that the new container still runs, never restarted, on the image `.env` names 20
  seconds later. When it doesn't, `UPDATER_IMAGE=` goes back to the image the updater ran
  before, which is on the host, and the updater starts on it again. A replacement already
  waiting takes the newest pin. A stopped updater, or a project that is down, is left
  alone: the project's next start runs the image `.env` names. The container removes itself
  once it has ended. Where that fails, it sets its restart policy to `no` and stays stopped;
  the next replacement removes it first, as it does one that runs but was started for an
  updater container that is gone;
* while it recreates the updater, `.updater-replacing` names both images. When Docker or the
  host restarts then, Docker starts the container again and it finishes the move first:
  the updater recreated on the new image, which stays only if it keeps running, else back
  on the previous one. No `update.sh` run starts while that file and its container exist
  (one stopped by hand is started again); without the container, or with one Docker can't
  start (which the run removes, or Docker marked dead when a removal failed halfway), the
  next run removes the file and says how to put the updater back. The run finds the
  container by the project's name (the updater container's label, else
  `COMPOSE_PROJECT_NAME`), else by the project folder it mounts, so also while there is no
  updater container; when Docker doesn't answer, or can neither start nor remove a
  container that isn't dead, the file stays and the run does nothing;
* when the replacement can't write `.updater-replacing` (a full disk, say), it changes
  nothing: the updater stays on its image, `.env` keeps naming the new one, which the
  project's next start runs, and the record below says so. Where that can't be written
  either, the same line goes straight to the updater's log;
* the next `update.sh` run prints how the move ended (`.updater-replaced`) to the updater's
  log, after the result of the run that started the move (whose own log went with the
  container the move replaced), and removes the image the updater no longer runs (never
  forced): the one it moved from, or the new one it didn't keep. A record no run has
  printed yet is never replaced by a later replacement's wait that ran out. An update that
  didn't finish removes the updater image it pulled;
* a move that didn't happen is tried again (`updater_retry`), at most once a night: after a
  nightly run's result that leaves the app on its release (up to date, or a newer release it
  skipped or refused, which one signed with a key only the missed updater has would be), an
  updater whose image has an older release's tag, or none, is moved from the running
  release's manifest, downloaded again and used only when its signature verifies. The same
  pull, digest and own-Compose-file checks apply, and it changes neither the night's result
  nor its exit status. A running release whose manifest format the updater doesn't
  understand has its own `update.sh` make the move, and only that: it reports nothing and
  ends with the night's exit status, so a night has one result
  ([Updating the updater](#updating-the-updater)). An install that left the nightly channel
  and waits for a stable release (`waiting_for_stable`) retries it too, from the running
  nightly's manifest. An image that didn't keep
  running is kept as `updater_kept` in `auto-update.state` and left until the next release,
  except by `patch --now`. With automatic updates off, nothing is tried;
* the updater names the release its image came with to the app at each check
  (`check --updater vX.Y.Z`; an app from before the flag is asked without it). Once it has
  been older than the app for an hour, the **Automatic updates** tile on the Health page
  warns, whatever held it back.

**What it runs** is the installer's own updater, so its lock, signed manifests, rollback
floor, snapshot, health check and rollback are the same as on an installer install. But it
runs its image's `update.sh` and `lib.sh` and trusts its image's signing keys, never a copy in
the project folder: `PLAINGYM_INSTALL_ROOT` tells `update.sh` which folder is the install,
and without it (an installer install) `update.sh` works on the folder it is in. With it,
`update.sh` installs no host files or systemd units: a release brings its scripts and keys
with its updater image. It still checks the release's signed deployment files, and drops
what an earlier release's updater left half done with them in the folder (`.host-update`,
`.host-self-update`). A release it doesn't understand
([How the updater updates itself](../docs/update-reference.md#how-the-updater-updates-itself))
has its checked `update.sh` and `lib.sh` run from `/run/plaingym-updater/self` inside the
container, with the image's keys. `plaingym-updater` (the container's command):

* finds its own Compose project and the project folder's path on the host from its own
  container (through the socket), and links that path to `/install` inside the
  container, so `update.sh` runs in the folder at the host's path and the paths Compose
  gives Docker (the zip's config files) are the host's;
* refuses to run while `compose.yaml`'s app image line doesn't read `${APP_IMAGE:…`, since
  an update couldn't keep its version;
* checks the modes of the folder, `compose.yaml`, `.env`, the Compose files `update.sh`
  keeps in the folder (`infrastructure-images.yaml`, say) and those of the install's own
  (`owner_compose_files`), which decide what runs on the host as root. While the group or
  others can write to one of them, its log names the first such one (once, and again after a
  change), and `update.sh` passes `--folder loose` to `gym-app auto-update check`
  (`--folder closed` otherwise), so the **Automatic updates** tile on the Health page warns
  too. It updates all the same. An app from before the flag refuses it and is asked
  again without it;
* on its first start writes `APP_IMAGE=` to `.env` with the image `compose.yaml` names when
  `.env` names none (the release's, by digest, which is what that start runs), keeping any
  other line, and from then on `update.sh` changes it. With a release's `compose.yaml` it
  never reads the pin from the app's container: after an update by hand (a newer release's
  `compose.yaml` and no `APP_IMAGE` line), the only app container can still be the old,
  stopped one while the new one waits for PostgreSQL. Only a `compose.yaml` that names no
  image of its own (the repository's `compose.nas.yaml`) is pinned from the running app.
  Every start of the project reads it, since the release's `compose.yaml` takes the app's
  image from it, so a restart or a rebuild in Container Manager keeps the installed version;
* gives `.env` and the files its `COMPOSE_FILE` names back to the owner of `compose.yaml`
  (keeping their modes) after writing them as root, so that owner can run `docker compose`
  in the folder without `sudo`;
* runs `update.sh --patch` at start and then every `UPDATER_PATCH_SECONDS` (3600), which
  acts once a night in the owner's window, and `update.sh --request` every
  `UPDATER_REQUEST_SECONDS` (300). A `--patch` run that finds the update lock taken (as the
  moved updater's first one does while the move checks it) exits with
  `UPDATE_BUSY_STATUS` (75, which the updater sets; 0 without it) and is tried again at the
  next check for Update now. `plaingym-updater patch [--now]` and
  `plaingym-updater request` run one of them at once (`docker compose exec updater …`). A
  stop signal reaches the running `update.sh`, whose exit handler puts the app back;
  `stop_grace_period` is three minutes.

**An install from before.** The updater of an earlier release put `update.sh`, `lib.sh` and
the signing keys in the project folder and ran them there. It installs the next release as it
did before, and its move to that release's updater image ends that; the files it left in the
folder have no effect any more.

**When it stops.** The app keeps when the updater last asked `gym-app auto-update check` (to
within half an hour). Once it hasn't asked for 24 hours, the **Automatic updates** tile on the
Health page warns, names that time and says to check that the container is running and read its
log, with automatic updates off too, since Update now waits for the same container. An app up
for less than ten minutes doesn't warn yet, so a server back from a long power cut gives the
container time to ask. After 50 hours without a reported nightly check, the tile says that
instead. An installer install's systemd timer gets only the 50-hour warning. An Update now
request it didn't install within 24 hours lapses: `check` no longer prints it, and the tile
and **Settings → Updates** say so until an owner dismisses it there or asks again.

**`update.sh --request`** reads `request=` from `gym-app auto-update check` as untrusted. It
installs the version only when it is a newer release of the install's channel (else
`not_offered`), backups are set up, the signed manifest lists it, the image's digest and
version label match, and the signed rollback floor covers the running version (else
`rollback_floor_above`); then it swaps the image as `./update.sh IMAGE` does (snapshot,
migrations, health check, rollback), and as the nightly run does it waits a minute after the
health check for the start to settle (rolling back a release that restarted or stopped being
healthy) and writes `.auto-update.inflight` while the app is down (steps 5 and 6 of
**Automatic patch updates**). Every outcome naming the version is queued with a
trailing `request` field, and a refusal (`skipped`) is recorded with `--trigger request`,
so it ends the owner's request as failed (as updated when the version is one the server
already runs or has passed); the app ends the request on any other result for that version
by itself, so those go without the flag. The nightly run's queue lines
keep their seven fields. With no request it changes nothing. A failed rollback that
leaves the update's attempt record behind is reported once: later runs settle it again
without reporting it, and the first that puts the previous version back reports the
recovery, with when the app went down. A rollback that fails after the attempt was settled
(the previous version doesn't start) keeps the in-flight marker, marked `rollback_failed`,
so each later run starts the pinned image again, as after a nightly run, and the recovery
is reported once. When the failed update changed the database (`.schema-recovery`), no
run starts the previous version again: the owner recovers by hand
([Forward recovery](../docs/update-reference.md#forward-recovery)). Update now's in-flight
marker has a second line, `request` (older updaters read only the first), so whichever run
finishes it (the nightly run, Update now's next check, a failed restore of PostgreSQL or
Caddy, or an update by hand or `--rollback` that settles its attempt record) reports the
outcome as Update now's: `Update now: …` on the journal and a queue line ending in
`request`, with when the app went down taken from the marker. A run that settles the
attempt also ends the marker with it, so no later run finishes it a second time. An
attempt record with no marker was left by an update by hand, so whichever run settles it
(Update now's check or the nightly run too) labels its journal line `Update by hand: …`.

**Not in the sidecar:** an installer install keeps its systemd timer and `update.sh` on the
host. The sidecar never takes a rollback or a key rotation from the app. Rolling this
install back by hand isn't supported (don't run `update.sh --rollback` in the updater's
container): an update that fails before it changed the database puts the previous version
back itself; otherwise (`.schema-recovery`, above) the way out is forward recovery or
[restoring a backup](../docs/restoring.md), the only way back.

**Tests.** `node test/updater-sidecar.mjs IMAGE UPDATER_IMAGE` (the **updater-sidecar** job
of Deploy tests) publishes releases v1.0.0 to v1.2.4 from the two images, relabelled, with
`release/publish.sh` to a registry on the runner and signs them with a throwaway key;
`test/github-stand-in.mjs` serves their release list and assets as `github.com` and
`api.github.com`, with a certificate from a throwaway authority the app and the updater
trust through lines the test adds to `compose.yaml`. The updater images hold the throwaway key,
and v1.0.0's is the updater of an earlier commit, which ran the folder's scripts. On v1.0.0's
`compose.yaml` asset it checks that the nightly run installs a patch and pins it and its
updater image, and the updater then runs on that image, that another `update.sh`, `lib.sh` and key put in the folder then have no
effect on any later update, that a folder others can write in gets the warning in the log and
on the Health page until it is closed, that a request from 25 hours ago isn't installed and
the Health page says it lapsed, that a patch whose health check fails rolls back and keeps both pins and the
updater, that Update now installs a newer minor and the updater moves with it (each moved
updater's log naming the result of the run before the move and how the move ended), that Update
now refuses and records a release whose rollback floor is above the running version, and
requests the app never offered (written straight into its database; one for an older
version the app ends as updated without naming it to the updater), that a patch whose
updater image exits as it starts leaves `.env` naming, and the updater running, the image it
had, that after an update by hand (v1.2.0's `compose.yaml` and no pins) the updater pins
v1.2.0 and runs v1.2.0's updater and a stop and start keeps it, that a patch whose manifest
names another Caddy moves Caddy with the app and names `infrastructure-images.yaml` in
`.env`'s `COMPOSE_FILE`, which a stop and start keeps, and that only the updater holds the
Docker socket and the folder. Three more patches name a different `cloudflared` image (an older
one, the pinned one, then the older one again), which the updater pulls from Docker Hub and checks as it does on
any install: on the default route, which leaves the tunnel off, the update moves `.env`'s
`TUNNEL_IMAGE` and starts nothing; on the tunnel route, where the tunnel's service runs a
Caddy copied into it in place of `cloudflared` (a token needs Cloudflare), the update
recreates the running tunnel on the new image and a stop and start keeps it. The third patch
comes once that stand-in exits as it starts: the update rolls back and the previous app starts
though the tunnel doesn't, and the same patch tried again finds the tunnel in a restart loop,
installs, and recreates it on the new image. It waits for
each of the updater's moves to have happened and reads what a run printed and what it left,
not `docker compose exec`'s exit status, which a move can change.
`test/patch.sh` covers `--request` with fixtures, including a failed
rollback that is reported once and Update now's marker finished by other runs, and the
move's own steps: the record and the run's result, the images it removes, a move cut short
(also with no updater container), a wait that keeps an unprinted record, a container that
can't remove itself, a folder it can't write in, and the checks before a move. It also runs
the sidecar's way (`PLAINGYM_INSTALL_ROOT`) with other scripts and keys in the folder: none
runs, is trusted or is changed, a release signed with the folder's key is refused, and a
self-update leaves both the folder's and the image's scripts as they were.

#### The Synology install script

`synology-install.sh` installs the one-file Compose install for an owner who runs it once,
as root, from DSM's Task Scheduler ([the owner's steps](../docs/install-nas.md#install-with-the-script)).
The owner fills in the values at its top (`GYM_HOSTNAME`, `ACME_EMAIL`, `HTTPS_ROUTE`,
`TUNNEL_TOKEN`, `PROJECT_FOLDER`, and `RELEASE` for a prerelease); everything runs from
`main`, called on its last line, so a file cut short runs nothing. In order:

1. **Checks, which change nothing:** first, before the values, whether the file holds a
   carriage return (an editor that saved it with Windows line endings); each line of that
   check ends in a comment, so it parses with CRLF and stops the script with a `Stopped:`
   line before anything else runs. Then root; `uname -m` amd64 or arm64; at least 900 MiB
   of `MemAvailable`, for a new install only (the stop names the guide's recommended 1.1 GB
   too); Docker 20.10 or later and Compose 2 or
   later (the `docker compose` plugin, else `docker-compose`), which picks the asset:
   `compose.yaml` from Compose 2.23.1 on, `compose-files.zip` below it; the values, each
   refused with what to fill in (local test mode takes the machine's own private IPv4
   address, from `ip route get` or `hostname -I`, when `GYM_HOSTNAME` is empty).
2. **The signature, as `bootstrap.sh` checks it:** `release-manifest.txt` and its 64-byte
   `.sig` from the release (the newest through `releases/latest`, read for its version,
   with the signature from that version's own download; or `RELEASE`), verified as Ed25519
   over the exact bytes with the one key for the version's kind, written between the
   script's `release-source-start` and `release-source-end` lines: `release_key` (the body
   of `release-signing.pem`) for a release, `prerelease_key` (`prerelease-signing.pem`)
   for a nightly, never both in turn. Then the manifest's form (key=value lines, no key
   twice, format 2, its version, `channel=prerelease` exactly for a nightly), its
   `digest.linux/ARCH`, and `nas.ASSET`; the asset is downloaded and must match that
   SHA-256. Each download has a size cap, given to curl's `--max-filesize`, and curl writes
   to `head -c` the cap plus one byte (before curl 8.4, `--max-filesize` doesn't stop a
   chunked response), so at most one byte over the cap reaches the temporary folder, even
   from a response that never ends; a download over the cap (or curl's status 63) stops
   the script with its own `Stopped: The download of … went past N bytes` line, and one
   `head` can't write (a full system partition) with `Stopped: Could not save the download
   of …`, never the advice for a failed download. With an OpenSSL whose `pkeyutl` lacks `-rawin` (before 3.0, as on many NAS
   systems), the same check runs in `node -e` in a container of the Dockerfile's
   `NODE_IMAGE`, pinned by digest in the script (`release.test.mjs` keeps every such pin
   equal to the Dockerfile's), with no network, no capabilities, a read-only root and the
   downloads mounted read-only; the image is removed again unless it was there before. A
   failure prints `Stopped: …` and leaves no folder, file, container or volume.
3. **The project:** the asset (or the zip's three files, unpacked with `unzip`, `7z` or
   `python3`) gets the values filled in on the lines an owner edits, the route's `x-https`
   line uncommented and the others commented, the token only with the tunnel, each line
   checked afterwards; then the folder is made, the files written to its `.install-staging`
   folder and, once all are written, moved into place with `compose.yaml` last
   (`compose.yaml`, which can hold the tunnel's token, and `.env` get mode 600 while still
   empty, before their content, so a shared folder's own permissions never open them; the
   `Caddyfile` and `01-roles.sh` stay readable for their containers), and
   `docker compose --project-directory . -p NAME up -d` run in `FOLDER` without `-f`
   (after clearing `COMPOSE_FILE`, `COMPOSE_PATH_SEPARATOR`, `COMPOSE_PROJECT_NAME`,
   `COMPOSE_PROFILES`, `COMPOSE_ENV_FILES` and the image variables from the caller's
   environment, so `.env`'s `COMPOSE_FILE` — such as `infrastructure-images.yaml` written by
   an update, and any file the owner listed — decides, as a plain `docker compose` in the
   folder does; when `.env` has none, `compose.yaml` and Compose's default override file,
   if there is one), the project named after the folder. For a nightly `RELEASE` those files include a `.env`
   holding only `UPDATE_CHANNEL=nightly`, so the install
   [follows nightly prereleases](#following-nightly-prereleases) from its first start; for a
   release the script writes no `.env`. A first run stopped partway leaves at most that
   staging folder (and, if stopped while moving, the files it had moved); the next first run
   takes the staging folder as the sign that those files are its own, removes it and writes
   them again, where a `Caddyfile` or `postgres` folder without it is refused as another
   install's, as is any `.env` but that one line beside the staging folder. A `secrets` or
   `pgdata` volume of that name already there is kept, and reported.
4. **The report:** it waits up to ten minutes (three after the first `Not yet:`) for the
   setup-link service's last useful line, and prints and writes `plaingym-setup.txt` in the
   folder: the setup link (or setup complete, or what to fix) with next steps, a paragraph
   on updates (nightly patches install themselves through the updater, and **Settings →
   Updates** offers newer releases, so the script never updates the gym), then what it
   found (release, asset, how the signature was checked, route, address, project, `uname -m`
   and `-r`, the Synology model and DSM version where `/proc/sys/kernel/syno_hw_version` and
   `/etc.defaults/VERSION` exist, free memory, Docker, Compose and OpenSSL versions, each
   container's state, whether Caddy started). It reads the setup-link service's log only
   from the time just before its own `up -d` (`docker logs --since`), so a container left by
   an earlier start never gives an old link. Before it writes a link, it asks the app
   inside its container (`GET /api/setup`, with no token) whether setup is complete, and
   then writes where to sign in instead, since that log keeps the link of its last start.
   The text file keeps the usual mode, so the owner can open it in File Station. It prints
   no secret but the setup link: no
   log line holding the tunnel token (the installed file's, or `TUNNEL_TOKEN` with the
   tunnel route only, so a placeholder left there with another route hides nothing) or
   another `token=`, and never the project's configuration.

**Run again** with a `compose.yaml` in the folder, it downloads nothing and writes nothing but
the report: it gives `compose.yaml` and `.env` mode 600 (an earlier version of the script left
them readable by everyone) and says so when that changed one, reads the installed file's
route and address, and the release the project runs (the updater's `APP_IMAGE` pin in `.env`, else the file's own), says where the values
at its top differ, runs `up -d` only when the `app` container isn't running, and writes the
report again; when that `up -d` fails it exits 1 after the report, as a first run does. A
`.install-staging` folder beside the installed `compose.yaml` (a first run stopped after
moving it into place) is removed with `rmdir` only when empty but for an empty `postgres`
folder, and left as it is otherwise. It never replaces an installed file, so it doesn't update; the line after the
one that finds the install says so and names the updater's two paths.

**Tests.** `release/nas-assets.test.mjs` checks the script's keys against the two `.pem`
files, its repository against `install.sh`'s, its empty defaults, and that each route and
value line it fills in is in `compose.nas.yaml`. `node test/synology-install.mjs IMAGE UPDATER_IMAGE`
(Image checks on amd64, and the **compose-install** job) builds the assets as
`nas-install.mjs` does and serves them over HTTPS from a stand-in for GitHub's release
downloads, with manifests signed by throwaway keys that a copy of the asset trusts in
place of the release keys (its `release-source` lines, its `release_site` and the owner's
values are all that change). Run as root in local test mode: a manifest signed by another
key, a `compose.yaml` that doesn't match the manifest, one over the size cap through a
curl wrapper that drops `--max-filesize`, a newest manifest that never ends (chunked) through
the same wrapper (stopped at its cap long before the stand-in sends 64 MiB, with the
too-large line), an `awk` wrapper that reports 512 MiB free (the stop names 900 MiB and
1.1 GB), and a copy saved with CRLF line endings (which prints only its `Stopped:` line)
each stop it with no folder, container, volume or network made, and a folder with another
install's `.env` beside a `.install-staging` folder is refused and left as it is; the newest release installs from the one file with a short `TUNNEL_TOKEN`
placeholder left at the top, the text file holds the link `gym-app setup-link` gives, and
neither it nor the output holds any secret file's value but the setup token, once; the
text file, and a second run's output and text file, say that nightly patches install
themselves and that Settings > Updates offers newer releases; a second run reports the
install and keeps the file, every container (same ID and start time) and every secret, and
removes an empty staging folder left beside it. With the project stopped, a run through a
docker wrapper that refuses `up` exits 1, keeps a staging folder with a file in it, and
reports no setup link (not the earlier start's), a run without `COMPOSE_FILE` restarts it
from `compose.yaml` and reports the link from the restarted setup-link container, and a
second run after an update lists `infrastructure-images.yaml` and an owner's own file in
`.env`'s `COMPOSE_FILE` starts PostgreSQL, Caddy and the tunnel on `.env`'s images and
loads the owner's file while ignoring `COMPOSE_FILE`, `COMPOSE_PATH_SEPARATOR`,
`COMPOSE_PROFILES` and image variables from the environment. `compose.yaml` and `.env` are
root's with mode 600 after a first run, in the staging folder of a stopped one, and after a
second run over copies made readable by everyone; the text file has mode 644, and once setup
is complete a run leaves the link, still in the setup-link container's log, out of it and out
of its output. With wrappers that report
Compose 2.20.1 and an OpenSSL without `-rawin`, a nightly signed with the release key is
refused; a run killed by a `cp` wrapper between the zip's files leaves only its staging
folder and starts nothing, and one killed by an `mv` wrapper before `compose.yaml` is moved
leaves its `.env` too; signed with the prerelease key, the rerun installs from
`compose-files.zip`, its signature checked in the pinned container, and its `.env` holds
`UPDATE_CHANNEL=nightly`, a line the release's install never gets. The Release workflow's
dry run runs it with `--assets DIR` on the assets it published to its own registry.

### Which process holds the maintenance role

The app connects as `app`, which row-level security confines to one gym at a
time. The `maintenance` role (`BYPASSRLS`) runs migrations, backups, restore and
key rotation. The post-migration catalog check refuses direct or indirect
membership of `app` in a role with `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`,
`REPLICATION` or `CREATEDB`. It also refuses membership in `maintenance`,
`pg_execute_server_program`, `pg_write_server_files`, `pg_read_server_files`,
`pg_maintain`, `pg_signal_backend`, `pg_signal_autovacuum_worker`,
`pg_create_subscription`, `pg_checkpoint`, `pg_read_all_data`, `pg_write_all_data`,
`pg_read_all_settings`, `pg_read_all_stats`, `pg_stat_scan_tables`, `pg_monitor` or
`pg_use_reserved_connections`. It counts membership with any options and names
each privileged role. The app repeats the membership check at every start in
both tenancy modes, and so does every `gym-app` command that opens the app
database (such as `auth reset-password` and `auto-update`); the restore CLI runs
it for `snapshot` and `snapshot-check`.

* **Single-gym installs** (`TENANCY=single`, this directory's `compose.yaml`):
  the app container holds `MAINTENANCE_PASSWORD` and `MAINTENANCE_DATABASE_URL`.
  Its entrypoint checks the roles, resumes an interrupted restore and migrates
  before the server starts, and the server takes backups in-process. After the
  migrations, the same step rewrites any stored secret still in a `v1` envelope
  as `v2` with `APP_ENCRYPTION_KEY`, as key rotation and restore do; the app
  still reads a `v1` value for compatibility (`docs/security-model.md`).
* **Multi-gym installs** (`TENANCY=multi`, such as the [demo](demo/README.md)):
  the app container never holds the role, so a compromised app process can't
  reach every gym. A one-shot `migrate` service from the same image runs
  `/app/deploy/database.sh prepare` (role check, then migrations) and exits;
  the app starts only after it succeeds (`service_completed_successfully`).
  On an app-only restart, the membership check still runs, so a privileged
  grant made after migrations blocks the next start.
  In production (`NODE_ENV=production`, as in the image) the app refuses to
  start when either variable, or `MAINTENANCE_PASSWORD_FILE`, is set, naming
  the variable. Without the role,
  multi-gym installs have no in-process backups or restore: their app ignores
  `BACKUP_STAGING_DIR` (the Compose files leave it unset), so the setup
  wizard's restore answers that it isn't configured and no restore gate
  pauses requests, and the daily upload sweep runs without the backup lock.
  After restoring such an install's database yourself, run `gym-app gyms restored`
  before the app starts, or it charges members again for payments the database has
  forgotten ([operator-api.md](../docs/operator-api.md#after-restoring-the-database)).
  The app and `gym-app` commands refuse to read a stored secret still in a `v1`
  envelope, and the `migrate` service, which holds `APP_ENCRYPTION_KEY`, doesn't
  rewrite one: after migrations it leaves each as it is, counts it as unreadable
  and logs `secrets.v1_refused` with its class, owning row ID and column, so one
  moved into another gym's row stays refused (`docs/security-model.md`). `prepare`
  runs as multi-gym mode itself; set `TENANCY=multi` on a migrate step that runs
  any other way. With `TENANCY` unset, such a step also leaves `v1` values when
  the install holds more than one gym, but rewrites them as a single-gym install
  does while it holds one. Key rotation and restore's re-key still turn `v1`
  values into `v2`, so replace the refused ones first
  ([Rotating the encryption key](#rotating-the-encryption-key)).
  v1.2.0 was the first release to refuse `v1` values in multi-gym mode, so
  upgrade a multi-gym install older than it to a v1.2 release first and let that
  release's `migrate` service run, which rewrites them. Skipping it leaves any
  remaining `v1` value refused.

### Monitoring extensions

The post-migration catalog check inspects every view, materialized view and foreign table in `public` and
`drizzle` that `app` owns or holds any privilege on, including column grants and
grants through `PUBLIC`. The check also fails if `app` is a member of an object's
owner role with any options (inherit, `SET ROLE` or `ADMIN OPTION`), directly or
through another role. Inaccessible objects owned by a role outside `app`'s reach
pass. A monitoring extension such as `pg_stat_statements` installed in `public` grants
`SELECT` on its views to `PUBLIC`, so it can stop startup even though those views
only expose statistics. There is no exception for named extensions.

Install monitoring extensions as a database administrator in a separate schema
that neither `app` nor `maintenance` can use (including through `PUBLIC`), and
grant access only to the monitoring role. For an existing `pg_stat_statements`
installation in `public`, an administrator can instead remove the view grants:

```sql
REVOKE SELECT ON public.pg_stat_statements, public.pg_stat_statements_info FROM PUBLIC, app;
```

Remove any other direct or column grants to `app` too. Recheck these grants after
updating an extension. Do not grant `app` ownership or change its database role
to work around a catalog failure. See [the security model](../docs/security-model.md).

## Logs

The app writes one JSON object per line to its container's standard error
(`sudo docker compose logs app`): a `time`, a `level`, an `event` name and
identifiers such as the gym ID. Error lines carry the error's name, code and
stack frames, never its message, because messages can quote submitted values,
credentials, file paths or database URLs. Docker rotates the logs.

### Access log

Caddy's access log is **off by default**: a gym's visitors aren't tracked
unless the owner chooses it. To turn it on, add this line to `.env` and run
`sudo docker compose up -d`:

```sh
CADDY_ACCESS_LOG=stderr
```

Each request then adds one JSON line to `sudo docker compose logs caddy`, in
the same rotating container log: time, client address, method, host, path,
status, response size, duration and the request headers (such as the user
agent). It records no query string and no request body, Caddy masks the
`Cookie` and `Authorization` headers as `REDACTED`, the setup token header and
the origin secret header (`X-Origin-Secret`, see "Install") are removed, and
these are cut from the path: a signed link's token (`/l/<token>`),
the gym's display link token (`/display/<token>`), a round timer's key
(`/timer/<key>`, and `/display/<token>/timers/<key>` under the display link), a
leaderboard photo's reference (`/display/<token>/leaderboard/photos/<reference>`),
the token of the cancel link emailed for a private lesson booking
(`/privates/cancel/<token>`) and, in demo mode, the ticket a visitor waiting for
a private copy polls with (`/api/demo/creations/<ticket>`).
The cuts apply to a request line in absolute form too
(`GET https://<host>/timer/<key>`, with any scheme in any case, with or without
the host), and a path with a `%` anywhere (`/%74imer/<key>`,
`/privates/%63ancel/<token>`) or a `.` or `..` segment (`/a/../timer/<key>`,
`/l/./<token>`) is logged as `/` alone, since the cut can't tell what the app
will decode or resolve it to. The query string of the `Referer` header is cut
as well; its path is kept as the client sent it (the pages that carry a token
send no referrer, or only their origin).
The redirect from plain HTTP to HTTPS is logged too; the address in its
`Location` response header is cut the same way. Client addresses are personal
data in many places; keep the log only as long as you need it. Remove the line
(or set `CADDY_ACCESS_LOG=discard`) and run the same command to turn it off
again.

Caddy writes its errors and warnings to that log whether or not the access log
is on. When the app doesn't answer, as while it restarts, Caddy answers 502 and
logs an error line with the request: client address, method, host, path and
request headers. A warning about a response that broke off carries the request
too. The `log default` block in the `Caddyfile` cuts the address in those lines
as in the access log (no query string, no signed link token, display link token,
round timer key, leaderboard photo reference, private lesson cancel link token or
demo creation ticket, in an absolute-form request line and a path holding a `%`
or a `.` or `..` segment too, and no `Referer` query string) and removes the
setup token and origin secret headers; Caddy masks `Cookie` and `Authorization`
there too.

**Existing installs:** updates don't replace an install's `Caddyfile`. Merge the
`log default` block and the site's `log` block from the new release's
`deploy/Caddyfile` in the deployment archive, after verifying its SHA-256 against
the signed release manifest, then run
`sudo docker compose up -d --no-deps --force-recreate caddy` from the install
directory. Restarting Caddy interrupts active connections briefly. A demo
install gets its `Caddyfile` from its deployment-file refresh instead
([demo deployment](demo/README.md)).

## Updates and recovery

Updates need backups configured, in the setup wizard or in **Settings →
Integrations**: the updater takes a pre-upgrade backup through them. Then
run:

```sh
cd /opt/plaingym
sudo ./update.sh ghcr.io/plaingym/app:vX.Y.Z
```

The updater takes an explicit semver tag or `sha256` digest, locks out
concurrent updates, and ordinarily requires the app to be running. A requested
`--rollback` also accepts a stopped or restarting app, with the same floor check.
After a recorded update migrated across a floor and failed, a manual update to
that same release or a newer compatible signed release also accepts a stopped or
restarting app. It pulls the target image and compares it with the running one: the
same image, by any tag or digest, prints "Already on the requested image." and changes
nothing. A request with a `vX.Y.Z` tag (or, on the nightly channel, a `vX.Y.0-nightly.N`
one; [Following nightly prereleases](#following-nightly-prereleases)) must get an image whose
`org.opencontainers.image.version` label is that version, since a registry tag can be
moved to another image; otherwise it stops with "The image's version doesn't match the
requested tag. Nothing was changed." An image labelled with a release version is always
verified against its signed manifest and digest. An image with no release version label
(a local or development build) has no signature to check, so it installs only with
`sudo ./update.sh --unsigned IMAGE`; `--unsigned` never skips the checks of a labelled
image, and a recovery update still needs a signed release. A release version label the
updater doesn't understand (`vX.Y.Z` with a suffix it doesn't know, such as
`v1.4.0-beta.2`) is never read as a missing one: without `--unsigned` the updater updates
itself from that release first, or stops naming the label and its own version (**Updating
the updater**, below); with `--unsigned` the image installs unchecked, as before. A label
without that shape names no release: a local build's `development`, say, or a development
build's `1.2.3+5.gabc1234`, whose `+` suffix no release carries. Once verified, it stops any
running app and runs
`node /app/maintenance.mjs snapshot pre-upgrade` in a one-off app container: a
coordinated, encrypted install snapshot to the gym's backup destination, ordinarily kept
under the backup retention's pre-upgrade rule. Updates, requested rollbacks and forward
recovery share a shell command that waits for the database, checks its roles and resumes
verified restore state before taking the snapshot. It bypasses the image's normal
entrypoint and never runs migrations, so a crash in that entrypoint cannot prevent a safe
rollback. A failed role check or restore resumption still blocks the snapshot.
Forward-recovery retries use `snapshot manual`
and its hourly/daily/weekly retention tiers, so they cannot displace the original snapshot
from the two pre-upgrade slots. The snapshot named by the active schema guard is
kept while complete for as long as the guard names it, beyond the normal two-snapshot, 30-day limit.
A damaged guard snapshot follows normal pre-upgrade retention, and Last backup warns
about it. Once the named snapshot is gone from the backup destination (a damaged one
pruned, or any one removed outside the app), Last backup warns that it is missing
while the active guard still names it.
A later update that replaces or clears the named restore point releases the old one
to normal retention. Its objects and referenced uploads remain protected, and it
counts toward the retention budget; a full budget stops new snapshots. Keep the guard
with the database to preserve this protection
(`apps/server/src/areas/health/backups.protocol.md`). Nothing is written between
the snapshot and the start of the target image. Without configured backups the
snapshot exits with "Backups are not set up: set them up in Settings →
Integrations, then run the update again", and the updater says nothing was changed and restarts
the current image. Any other snapshot failure prints a generic line (its cause goes
to the log without its message), with the same outcome. It then starts the target image, which applies its migrations before
reporting healthy, runs the health check, and changes the persisted image pin
in `.env` only on success. Every release path pins the same form, `IMAGE:vX.Y.Z@DIGEST`: a
release update the signed manifest's name, tag and digest, and `--rollback` the name and
digest the previous image was pulled with, so a removed image can be pulled back (a
locally built image with no registry digest keeps its image ID). A manual `--unsigned` update to an
image without a release version label has no signed manifest, so it pins the reference
as given. A release update also moves PostgreSQL and Caddy (and the one-file Compose
install's tunnel) to the images its signed manifest names, as the nightly patch does:
`--rollback` and recovery updates leave them
([PostgreSQL and Caddy images](../docs/update-reference.md#postgresql-and-caddy-images)).
A failed image start or check restarts the exact
previous local image (by image ID) when the schema allows it, so keep those images available. If an update
migrated across a floor, retry its release or update to a newer compatible signed
release; the failure message names that option beside the snapshot to restore.
Forward recovery snapshots with the failed release's compatible image, running
its maintenance command directly so its entrypoint cannot migrate before the
backup. Its recovery record and schema guard keep the snapshot from before the first
failed migration, even if another attempt raises the floor. Failure and rollback-refusal
messages name that original restore point. Keep that image locally. Restore a
pre-upgrade snapshot like any other, from the setup wizard on a fresh install or
with `gym-app restore`.

A refusal from `--rollback` checks the named snapshot's authenticated reference list and object sizes at
the configured destination using the current image's `snapshot-check` maintenance
command. It says when the snapshot is missing or incomplete, or the check could not
finish (including an older image without that command). A history fallback not named
by the active guard is labelled as unprotected and may have been pruned. The check
reads only the one snapshot and exits within 30 seconds, including database startup
and cleanup. The 40-second host timeout and five-second kill grace apply directly
to the Compose client. After a timeout, the updater tries to remove the uniquely
named one-off container. It checks for a late creation immediately and again
after one second if the first check did not find it. If it finds the container,
it retries removal. When Docker reports that removal is already in progress, the
updater checks for absence up to five times, one second apart. Each Docker cleanup
command has a ten-second timeout plus a five-second kill grace. Cleanup stops at
the first Docker command that times out. If cleanup remains uncertain, the
updater names the container for manual removal.
The check does not migrate
the database, take a snapshot, or change the running services. Startup checks schema
compatibility before opening the database and points to this availability check.

`restore.sh SNAPSHOT_ID CONFIG_JSON KEY_FILE` takes host file paths, streams them
to the maintenance CLI, and removes its app-owned 0600 copies after the restore
(in a 0700 directory on the data volume). The installer copies the helper for new
installs, and each release's update refreshes it with the other host files. The
maintenance CLI runs in the app container, so a restore, like a backup, reads the
install's key and passwords from the secret files once the app reads them
([Secret files](#secret-files)).
See [the restore guide](../docs/restoring.md#restore-from-the-command-line).
Restore leaves billing, member emails and member texts off. Backups continue with retention
pruning held until an owner confirms in Settings or Health that the old server is gone.

Backups use the key pair created in the setup wizard; an old
`BACKUP_RECIPIENT` line in `.env` is ignored.

### Automatic patch updates

The installer writes `plaingym-update.service` and `plaingym-update.timer`
(`systemd/`, with the install directory filled in) to `/etc/systemd/system` and
enables the timer. It fires every hour at a random minute and runs
`update.sh --patch`, which acts once a night: on the first run in the three
hours from the start hour the owner picks in Settings → Updates (default
02:00–05:00), in the gym's timezone (which the app reports; UTC until it has).
Start hours run from 00:00 to 21:00, so the window never crosses midnight. Every
run asks the app for the timezone and start hour first (`window_start=`; an app
too old to report one means 02:00), so a changed timezone counts from the new
zone's next night; while the app can't answer, the zone and hour it last gave
decide. The
other runs stop there. A change of zone or of the start hour just after a
night's run doesn't start a second run within six hours. `update.sh --patch --now` runs the check at any time.

The app never holds the Docker socket. The updater asks the app, through
`docker compose exec -T app gym-app auto-update check`, whether a restore is in
progress, whether automatic updates are on (the owner's switch in **Settings →
Updates**, on by default), whether backups are set up, and the gym's timezone;
until the setup wizard has created the gym, it stops there without a result. It
reports each night's result (and that of a finished update by hand or rollback to a release)
back through `gym-app auto-update record --notice deferred`, which
the **Automatic updates** tile on the Health page shows. Results the app can't
take yet (it is down or restoring) wait in `auto-update.result`, one line each in
order, and are sent first on the next run; a later result never replaces an
unsent one, and a result the app refuses as invalid is dropped with a line in the
journal. An older app (after a rollback) refuses `infrastructure_check_failed` and
`infrastructure_failed`, so those are sent once more as `image_check_failed` and
`startup_failed` (`waiting_for_stable` as `version_unknown`, and `rollback_floor_above` and
`release_key_copy_failed` as `manifest_invalid`, which still sends no notice). Only a single-gym app
keeps results: before sending, `update.sh` asks the running app for its own `TENANCY`
(which `compose.yaml` sets, not `.env`), and on a multi-gym app it drops every queued
result and says so in the journal. `auto-update.state` holds the timezone and start hour,
the night of the last check (its date, zone, start hour and time), the failed attempts per
release, and the updater image that didn't keep running.
Concurrent reports are serialized per gym before checking for a recent replay,
so a replay of one of the gym's five latest attempts records nothing new.

**Update now.** With `UPDATER=sidecar` in the app's environment (the updater
container installs updates, not `update.sh` under the systemd timer), **Settings
→ Updates** offers owners the newer release the app's update check found, with
its release notes, and stores an owner's confirmed request. `check` then prints
a last line `request=1.2.3` (the version without its `v`) until a `record` of an
attempt at that version (`updated`, `rolled_back` or `failed`) or the owner's
cancel clears it, it lapses 24 hours after the owner asked, or the app already runs that version or a newer one, which ends
the request as updated. The app never acts on it: the updater must treat the line as
untrusted and check the version against the signed release manifest itself.
`update.sh` ignores the line, and with `UPDATER` unset or any other value the
admin keeps telling owners to run `update.sh` by hand.

When SMTP is configured, `gym-app auto-update notice` sends each owner one notice for a rolled-back
or failed attempt, and one per release refused as `signature_invalid` or `manifest_invalid` (the host
queues the refusal each night it is reported; the app sends it once per version and reason), through the gym's SMTP
settings (or the install fallback).
While the app is down no email can go out, so an update whose rollback also
failed is reported only once the app runs again. The host records both results, then replaces an unsent
failure notice with the recovery notice, which says when the site went down and when it came back.
Durable delivery reservations prevent a repeated report from resending an
accepted or uncertain email. A definite SMTP refusal leaves only the notice in `auto-update.notices`;
each run retries each notice once after recording the queued results, so later results and notices still
go through. `record` without deferral, and `notice`, exit 3 for a definite non-send or a temporary
database, owner, or settings lookup failure; result storage errors exit 1 and invalid input exits 2.
Invalid local settings, corrupt gym settings, transport construction and rendering errors are logged without retrying the notice.
Unreadable gym SMTP settings fall back to the install's SMTP, or skip sending if neither is available;
accepted or uncertain sends also exit 0. The health tile keeps stale errors visible and formats the last check in
the gym's timezone. A never-run install becomes stale 50 hours after its first
health read; transient skips raise the update banner after two consecutive
attempts. An invalid `RELEASE_REPOSITORY` raises a warning that patches cannot
install; use `owner/name`, with neither segment consisting only of dots.

If `release-signing.pem` is missing, re-run `install.sh` from the current
deployment files with `--image` set to the running image, or copy
`release-signing.pem` into the install directory. The installer refuses a
different image on an existing installation.

Each night, in order, the updater:

1. skips when the switch is off, a restore is in progress, backups aren't set up,
   there is no `release-signing.pem` in the install directory, or the running
   image's `org.opencontainers.image.version` label isn't a release version;
2. reads the tag names of the repository's GitHub releases (`RELEASE_REPOSITORY`,
   default `plaingym/plaingym`), up to 10 pages of 100 (a page that can't be read
   skips the night as `release_list_unavailable`), and picks the newest `vX.Y.Z` with the running
   X.Y and a higher Z; none means up to date, and a release the owner rolled back
   from, or an older patch than that, is skipped and reported. So is a release
   whose automatic attempts failed twice (rolled back, failed, or interrupted):
   it waits for a newer patch, and `--now` tries it again;
3. downloads that release's `release-manifest.txt` and its signature, checks the
   signature with `release-signing.pem` and the manifest's fields (**Releases**,
   below);
4. pulls `IMAGE:vX.Y.Z@DIGEST` from the manifest while the app runs, and checks
   that the pulled image has that digest and version label, and that its
   migrations (`/app/migrations`) are byte for byte those of the running image; when
   the manifest names newer PostgreSQL or Caddy images, or a newer tunnel image where
   `compose.yaml` has the `tunnel` service (the one-file Compose install), it pulls and
   checks those too
   ([PostgreSQL and Caddy images](../docs/update-reference.md#postgresql-and-caddy-images));
5. writes `.auto-update.inflight` (the versions and the time the app stops), stops the app, takes the pre-upgrade snapshot
   (a failure, or a stop during it, restarts the running image and skips),
   recreates PostgreSQL on its new image if there is one, starts the new image,
   runs the health check, waits a minute, and checks again that the same container
   is healthy and never restarted, then recreates Caddy on its new image if there is one,
   and then the tunnel's container on its new image if there is one and the container runs
   (one in a restart loop is recreated too, without checking that it then keeps running; a
   loop is seen between two restarts as well, since a tunnel that has restarted before is
   first watched for ten seconds, before anything stops);
6. pins the new image in `.env`, with any new `POSTGRES_IMAGE`, `CADDY_IMAGE` and
   `TUNNEL_IMAGE` in the same rename, or on any failure starts PostgreSQL and Caddy, then a
   tunnel it was moving, on the images `.env` names, then the previous image by image ID,
   and reports the rollback, counting the failed attempt. A tunnel that doesn't start then
   gets a line in the log and holds nothing back, and the next run tries it again;
7. after success, keeps the current image and the two before it on the rollback
   stack. Older stack entries have their images removed, the installer's too
   once it falls off, and then get a `trimmed` row in `version-history.tsv`, so
   `--rollback` no longer offers them; so are images in `auto-update-images.tsv`
   (each pulled image listed once) that are no longer on the stack, such as a
   release that was rolled back. Removal is by image ID and never forced: Docker
   keeps an image a container uses or that other names refer to, and an entry
   whose image stays (or whose removal times out) stays on the stack until a later
   update removes it. The PostgreSQL, Caddy and tunnel images the update replaced are
   removed the same way, and so are those an earlier update pulled and never ran
   (listed in `infrastructure-pulled.txt`) unless `.env` or `compose.yaml` names
   them. No global image prune runs, and images the updater didn't record are
   untouched.

The journal line for each result names what happened: "updated from v1.2.3 to
v1.2.4", "up to date (v1.2.4; no newer patch)" (on the nightly channel, "the newest
release of its major version on the nightly channel"), "failed, rollback_failed (from
v1.2.3 to v1.2.4)", or the result and reason with the running and newest versions for a skip or a rollback.

A run that is stopped (the unit's 90-minute limit, a shutdown) restarts the
previous image before it exits. One killed outright leaves `.auto-update.inflight`,
and the next run starts the pinned image first and reports the interruption. A
rollback that fails keeps the marker too, marked `rollback_failed`, so each hourly
run tries to start the pinned image again until it runs. The failure is reported
once; once the pinned image runs, the recovery is reported with the time the app
stopped. A run killed while PostgreSQL, Caddy or the tunnel may run another image
than `.env` names leaves `.infrastructure-update`, and the next run of any kind first
starts PostgreSQL and Caddy on the images `.env` names, and the tunnel when that run
was moving it and its container is there (its failure is only logged, and the file stays,
so each later run tries the tunnel again until it starts or an update succeeds, also after an
update that moved PostgreSQL or Caddy and failed); if PostgreSQL or
Caddy doesn't start after an automatic update was killed, that is reported once as
`failed rollback_failed` and each hourly run tries again. Once `.env` names a
PostgreSQL, Caddy or tunnel image, an edited image line in `compose.yaml` does nothing,
and the update says so. Its log is in the journal: `journalctl -u plaingym-update`.

### Overnight restarts

Ubuntu installs its security updates by itself (`unattended-upgrades`, which `host.sh`
turns on), but a new kernel, and some libraries, take effect only after a restart of the
server. Ubuntu then leaves the file `/var/run/reboot-required`, with the packages that ask
for the restart in `/var/run/reboot-required.pkgs`. The nightly run looks for that file and
restarts the server at its end, whatever it did about the app: updated it, rolled it back,
found nothing newer or skipped, also when the owner has turned automatic patch updates off.

**When.** Only in the same three hours as the patch update, from the start hour in Settings →
Updates (default 02:00–05:00) in the gym's timezone, and at most once a night. Never from
`update.sh --patch --now`, an update by hand or **Update now**. The night is recorded in
`server-restart.state` before the restart, so a marker that stays is tried again the next
night and never makes the server restart twice in one. Until the setup wizard has
created the gym, the server doesn't restart by itself.

**How long.** The gym's site, portal and kiosk are offline while the server restarts, usually
one to three minutes. Docker starts with the server and starts PostgreSQL, the app and Caddy
again; nobody has to sign in. The update timer starts again too.

**What makes it wait.** The run holds the update lock, so no update, key rotation or
installer run is under way. It also doesn't restart while a snapshot, a restore or a migration runs,
while an earlier update or key rotation is unfinished, while a package install runs or was left
half done, while the app or the database can't answer, or when a running container
wouldn't start again by itself (its restart policy isn't `unless-stopped` or `always`, or
Docker doesn't start with the server). Each hourly run in the window looks again; after the
window, the next night does. The journal says what it waited for.

**Turning it off.** Add `SERVER_RESTART=off` to `.env` in the install directory. It is on when the line is
absent; any value but `on` counts as off. Nothing needs restarting for the change. Each
night a restart is waiting, the updater then writes one line to the journal, and you restart the server
yourself with `sudo reboot`, at a time that suits the gym. Ubuntu's own
`Unattended-Upgrade::Automatic-Reboot` setting is left as you set it, and works beside this.

**Checking.** The journal names the packages before each restart, and says when one is waiting:

```sh
sudo journalctl -u plaingym-update | grep -i restart
cat /var/run/reboot-required.pkgs     # exists only while a restart is needed
```

To see whether the server runs its newest installed kernel, compare the two; they are the
same after a restart:

```sh
uname -r                                          # the running kernel
ls /boot/vmlinuz-* | sort -V | tail -n 1          # the newest installed one
```

On a server with Canonical's Livepatch, Ubuntu doesn't ask for a restart after a kernel
update, so there is none for it. An existing install gets overnight restarts, turned on, with the release
that brings them: the update installs that release's host files. The updater container of
the one-file Compose install (a NAS) never restarts the machine it runs on.

### Following nightly prereleases

An install can follow the nightly prereleases of `next` (**Prereleases**, below) as well
as the stable releases. Nightlies are for trying what comes next, not for a gym's live
data. `UPDATE_CHANNEL` in `.env` picks the channel: absent, empty or `stable` (the
default) follows stable releases only; `nightly` also takes nightlies. The value is read
as Compose reads it: a trailing CR, an inline comment after an unquoted value (a space,
then `#` and the rest of the line; a tab before `#` doesn't start one), surrounding spaces and tabs, and one pair of
surrounding quotes are left out. Any other value
makes every update and nightly run refuse with `invalid_update_channel` and change
nothing (`--rollback` and the recovery of an interrupted run still work).

* **Opting in.** `install.sh --channel nightly` (or a release's `bootstrap.sh` with
  `--channel nightly`, which passes it on) writes `UPDATE_CHANNEL=nightly` and installs
  `prerelease-signing.pem` beside `release-signing.pem`; without the flag neither is
  written. A nightly's tag needs the flag (`--image ghcr.io/plaingym/app:vX.Y.0-nightly.N
  --channel nightly`). Install it from a checkout of its tag or a release's deployment
  files: a nightly's own deploy archive carries no release key, so the installer refuses
  it on a new install. A re-run keeps the channel and refuses another one. An existing
  install switches by setting `UPDATE_CHANNEL=nightly` in `.env` and copying
  `prerelease-signing.pem` from its deployment files beside `update.sh`; the Compose
  file passes `UPDATE_CHANNEL` (default `stable`) to the app for its update check. An
  update never writes `compose.yaml`, so on the nightly channel one whose `compose.yaml`
  predates that line gets `update-channel.yaml` from its next update, which passes the
  `.env` value to the app and is listed in `COMPOSE_FILE` (`update_channel_plan`).
* **The one-file Compose install** ([above](#the-one-file-compose-install)) has no
  installer flag and needs no key copied: its updater reads `UPDATE_CHANNEL` from the `.env`
  beside `compose.yaml` and, on `nightly`, writes `prerelease-signing.pem` there from its own
  image. To start on a nightly, take that prerelease's `compose.yaml` and save a `.env`
  holding the line `UPDATE_CHANNEL=nightly` beside it before the first start
  (`synology-install.sh` writes that line itself when its `RELEASE` is a nightly). Without
  it the install stays on the stable channel and takes no newer nightly. One already running
  switches by adding the line to the `.env` the updater keeps and running
  `docker compose up -d`, which gives the app the value. The updater keeps that `.env`
  readable only by the owner of `compose.yaml` (root after `synology-install.sh`), so edit it
  as that user or as root on the host.
* **Keys.** A nightly's manifest (`channel=prerelease`) verifies only with
  `prerelease-signing.pem` and a release's (no channel) only with `release-signing.pem`;
  the keys are never tried in turn. A stable install refuses a nightly by its tag or its
  version label before reading its manifest ("Nightly prereleases need
  UPDATE_CHANNEL=nightly."), and a release manifest that names a channel. An update never
  replaces either installed key: a nightly's deploy archive carries the prerelease key in
  `release-signing.pem`'s place, which must be the key that verified the manifest, and
  the installed release key stays.
* **Each night** (`update.sh --patch`), the candidates are the newer releases of the
  running major in GitHub's list that aren't drafts: nightlies marked prerelease and
  stable releases not marked so. It takes the newest whose signed `migrations` digest is
  the running image's, so it takes `vX.(Y+1).0` when that ships and never moves to a
  lower version or an older stable line; a newer one that changes the database is
  skipped as `migrations_changed` and waits for `update.sh IMAGE`, as a new minor
  release does. One whose manifest can't be downloaded or fails a check, or whose signed
  rollback floor is above the running version, is passed over for an older one, and
  reported (`signature_invalid`, say) when none installs. When an older one installs, the
  newest refused for `signature_invalid` or `manifest_invalid` is reported a second after
  the update, as its own skipped result, so the Health page's tile names it; the newest
  one that changes the database (`migrations_changed`) is reported a second after that
  (after the update, on a night that refused none), so the tile names the newest version that waits for
  you (one whose manifest couldn't be downloaded isn't: a later night tries it again). A night whose chosen version is held back
  (`rolled_back_version` or `repeated_failure`), fails a later check (`pull_failed`, `digest_mismatch`,
  `migration_in_patch`, `snapshot_failed`, `manifest_invalid` for its host files, say) or rolls back reports them
  after its own result the same way, every result stamped before the first is sent. A floor above the running
  version (`rollback_floor_above`) is no refusal and sends no notice, and a later night tries it again; neither
  does a nightly whose deployment files couldn't be given back the release key (`release_key_copy_failed`).
  A missing `prerelease-signing.pem` skips the night as
  `no_prerelease_key`. The other checks, the rollback and the rollback stack are a patch
  update's.
* **By hand**, `update.sh ghcr.io/plaingym/app:vX.Y.0-nightly.N` checks the nightly as
  any release, with its manifest's rollback floor and the schema guard, whose floor may
  then be a nightly. Once finished it records `updated` for **Automatic updates**, as an
  update by hand to a release does.
* **The last 14 nightlies are kept** (**Prereleases**, below): a nightly older than that
  can no longer be pulled by its tag.
* **Leaving the channel.** Set `UPDATE_CHANNEL=stable` (or remove the line), and keep or
  remove `prerelease-signing.pem`. The schema may be newer than any stable release, so
  the install waits for the next stable minor release: install it with `update.sh
  IMAGE` when it ships; until then the nightly run records `waiting_for_stable` and exits
  0 (an app older than that reason gets `version_unknown` in its place).
* **Installs whose updater can't update itself.** The updater that runs is always the
  installed one. One from before it could update itself (v1.1.1 and earlier: its
  `update.sh` has no `self_update`) doesn't understand nightly labels, reads a nightly as an
  image with no release version label and suggests `--unsigned`: don't use it. Update such
  an install to the newest stable release first, then switch to the nightly channel, or
  install the nightly's own `update.sh` and `lib.sh` by hand after checking them
  ([docs/update-by-hand.md](../docs/update-by-hand.md#when-the-updater-is-too-old-for-the-release)).

### Updating the updater

Before it takes a signed release whose version label, manifest `format` or `host_format` is
newer than it understands, `update.sh` updates itself from that release, in a run by hand
and in the nightly run alike (`self_update`; `lib.sh`, `self_update_prepare` and
`self_update_install`):

1. It downloads the release's manifest and signature and verifies them with the installed key
   the manifest's channel names (`prerelease-signing.pem` for `channel=prerelease`, which also
   needs the nightly channel; `release-signing.pem` otherwise), refusing as for any release
   when that key is missing or the signature fails.
2. It reads only the lines every manifest keeps for older updaters (`version`,
   `deploy_archive`, `deploy_archive_sha256`, `host.update.sh`, `host.lib.sh`), downloads the
   deploy archive, checks its SHA-256, and checks the archive's `update.sh` and `lib.sh`
   against their `host.*` digests. A mismatch changes no file.
3. It copies the install's host files, the app pin in `.env` and the release's tag to
   `.host-self-update`, installs the new `lib.sh` and `update.sh` by atomic rename, and runs
   the new `update.sh` once with the same arguments. It keeps the update lock on its file
   descriptor across that `exec`, and passes the tag in `PLAINGYM_SELF_UPDATE`; only a run
   with that tag and the matching journal owns the journal.

The new updater does the update with all its checks, skipping only the nightly window (it is
the same night's run). Its host file update keeps the copies from `.host-self-update` as the
generation it replaced, so `--rollback` restores the old pair with the previous image. When
it exits, `.host-self-update` is settled: unless the update changed the app pin in `.env`
(a failure, a refusal, nothing to install), the old `update.sh` and `lib.sh` go back, so the
updater always matches the installed release. A run killed in between leaves the journal,
and the next `update.sh` run settles it first, before loading `lib.sh`, then restarts from
the restored script; `rotate-key.sh` refuses to run until then.

A nightly run that has reported its result, and retries only the updater container's own move
([The updater sidecar](#the-updater-sidecar)), also passes its exit status and result line, in
`PLAINGYM_NIGHT_STATUS` and `PLAINGYM_NIGHT_RESULT`. The new `update.sh` then makes that move
and nothing else: it checks for no release, records no result and exits with that status. The
line goes to the moved updater's log.

It updates itself at most once per run (a run with `PLAINGYM_SELF_UPDATE` never does), and
only to a release whose version sorts above the one the running updater came with (by
`X.Y.Z`, then by `version_order` where it understands both; `loosely_newer`). The updater
knows that version from `lib.sh`: a release's deploy archive stamps its own version there
(`updater_version`), so the comparison holds even when the running image has no release
version label (installed with `--unsigned`) or was pruned. An updater without the stamp (a
checkout's `lib.sh`, or one from before releases stamped it) uses, while a schema recovery
is pending, the version the failed update started from (the second field of
`.schema-recovery`), and otherwise the running image's label; with neither, it can't order a
release and refuses (`updater_own_version` in `update.sh`). When it doesn't update itself,
it stops with the label or manifest, its own version and the reason, and never suggests
`--unsigned`; the nightly run passes such a release over as `manifest_invalid`
(`manifest_unavailable` when its archive can't be downloaded).

The manifest's signature format (Ed25519 over the exact bytes, 64 raw bytes in
`release-manifest.txt.sig`), its `key=value` lines without repeats, the lines step 2 reads,
the `channel` line, release tags `vX.Y.Z` with an optional `-` suffix, and the
`.host-self-update`, `PLAINGYM_SELF_UPDATE`, `PLAINGYM_NIGHT_STATUS` and
`PLAINGYM_NIGHT_RESULT` protocol stay stable from here on: they are
what an older updater relies on to reach a newer one
([docs/update-reference.md](../docs/update-reference.md#the-contract-older-updaters-rely-on)).

### Rotating the encryption key

`rotate-key.sh` replaces `APP_ENCRYPTION_KEY` and re-encrypts every stored
secret with the new key ([docs/self-hosting.md](../docs/self-hosting.md#rotating-the-encryption-key)
says when):

```sh
cd /opt/plaingym
sudo ./rotate-key.sh
```

`rotate-key.sh` is for single-gym installs. It runs the rotation in the `app`
service, which doesn't hold the `maintenance` role on a multi-gym install. So it
first reads that service's settings in a one-off container, and refuses when they
have `TENANCY=multi` or neither `MAINTENANCE_DATABASE_URL` nor
`MAINTENANCE_PASSWORD_FILE`: it doesn't stop the app, and writes nothing. On a multi-gym install, run the commands below instead; on a
single-gym one, give the `app` service its `MAINTENANCE_DATABASE_URL` back (as in
`compose.yaml`) and run the script again. Earlier versions of the script didn't
refuse a multi-gym install; they failed, left the app stopped and left a
`.rotate-key.inflight` file. If there is one, the app stays stopped until you finish
the commands below with the file's `old` and `new` keys. Delete the file once the
app runs with the new key.

On a multi-gym install, first replace each stored value `secrets.v1_refused`
names. Rotation opens `v1` values and binds each to the row holding it then, so
one moved into another gym's row would start to work there. Each warning names
the secret class, the row ID (a gym, or a sign-in account for the `oauth_*`
classes) and the column, and running the `migrate` step again lists what is left.

* **Stripe, email and text message settings:** the gym's owner saves them again,
  which stores them as `v2`. `GYM_INTEGRATIONS` must open them to owners (`gym`,
  or `payments` for Stripe alone); where it doesn't, remove the value from the
  database.
* **Backup credentials and keys, a Google client, sign-in tokens (`oauth_*`):**
  remove the value from the database. A multi-gym install uses none of them.
* **The QR check-in key (`qr_key`):** leave it in place only if you know it is
  that gym's own. Otherwise replace it with a new key, stored as `v2`, with
  `gym-app gyms qr-key <gym-id> --confirm`
  ([operator-api.md](../docs/operator-api.md#replace-a-gyms-qr-check-in-key)),
  before or after the rotation; a gym whose key you removed gets one the same way.
  Without a key the gym's check-in codes and PINs don't work, as they don't while
  it is refused. The new key changes every member's check-in code (the portal shows
  the new one) and clears every household PIN; running app processes use it
  without a restart.

Then stop every app process and run `node /app/maintenance.mjs rotate-key` in a
one-off container of the `migrate` service, with `node` as its entrypoint, the
current key in `APP_ENCRYPTION_KEY` and the new one in `NEW_APP_ENCRYPTION_KEY`.
Keep both keys until it succeeds, and after a failure run it again with the same
two. Once it succeeds, put the new key in the install's configuration, run
`node /app/maintenance.mjs restore-connect` the same way, and start the app. The
exit codes below say when the app may start with the current key instead, which
also needs `restore-connect` first.

`rotate-key.sh` takes the updater's lock, so it never runs beside `update.sh`; a
new rotation requires the app to be running. After the check for a single-gym
install, it:

1. generates a new key and writes the current and new keys to
   `.rotate-key.inflight` (mode 0600), before anything is encrypted with the new
   one;
2. waits up to 30 seconds for `pg_isready` in the `postgres` service, and
   otherwise stops with nothing changed: the one-off below skips the
   entrypoint's database wait, and a database still starting would otherwise
   count as an uncertain failure. Then it checks the secret files against `.env`
   with the init (**Secret files**, above), so the containers below read the key
   from `.env` alone unless its file equals it;
3. stops the app and runs `node /app/maintenance.mjs rotate-key` in a one-off
   app container, with the current key from `.env` and the new one in the
   container's environment (`NEW_APP_ENCRYPTION_KEY`, never on a command line).
   It bypasses the image entrypoint, whose app-role check cannot connect under
   a fence retained by an interrupted rotation. This image already ran on the
   install; the rotation checks the restore gate itself without startup migrations.
   As the `maintenance` role and under the backup lock, the command refuses while
   a restore is unfinished. It revokes database CONNECT from `app` and `PUBLIC`,
   and refuses if `app` can still connect (a grant from another role, or through
   a role `app` is a member of). It waits up to 30 seconds for existing app
   sessions to close, and refuses with their remaining count if any persist. It
   never terminates sessions. It checks that every value in the encrypted-field
   registry opens with one of the two keys (if one doesn't, it lists where, by
   secret class and gym or sign-in account ID, changes nothing, and says whether
   any value already opens with the new key), then re-encrypts them as `v2`
   envelopes, a page of sign-in accounts and then one gym per short transaction.
   Pending backup credentials in settings are included (ones neither key opens
   are left as they are; confirming them asks for a new backup key). Before
   reporting success it verifies every value opens as `v2` with the new key and
   checks for app sessions again, still under the backup lock; a failed check
   requires a rerun with the same keys;
4. writes the new key into `.env`; then, on an install with secret files, into
   the key's file: written whole beside it in a one-off of the `init` service
   (the key in its environment, never on a command line), given the init's owner
   and mode, renamed into place and read back, and the files checked once more.
   When the check in step 2 found the files equal or the init refused them, this
   write must succeed (below). When the init couldn't run at all (its container
   didn't start or failed other than by refusing), the file is left as it was:
   `secret-files.yaml` stays removed, a warning says why, and the app starts with
   the new key from `.env` alone; once that cause is fixed, a later
   `./rotate-key.sh` run writes the file. It restores CONNECT to `app` with `node /app/maintenance.mjs restore-connect`
   in another one-off app container (`PUBLIC` stays revoked), recreates the app
   from them, runs the health check, and removes `.rotate-key.inflight`.

A definite preflight refusal (maintenance exit code 3) restores CONNECT and
restarts the app with the current key if no earlier attempt may have committed
pages. Repeated clean refusals restart it each time, allowing settings to be fixed
in the admin. Before each attempt the marker durably records that pages may
commit; only a definite refusal with no earlier uncertainty clears that state.
Exit code 4 clears it too, after any earlier attempt: some value opens with
neither key and none opens with the new key yet, so no attempt committed a page,
and the app restarts with the current key so that setting can be fixed in the
admin. Older markers without this state are treated as possibly committed.
A partial rewrite (maintenance exit code 2, which a refusal also returns when
some values already open with the new key), any other uncertain failure (including
exit 1), an exit-3 refusal after either, or a run that can't write `.env` after
step 3 succeeded leaves the app stopped, since stored secrets may already open
only with the new key. A failed CONNECT grant also leaves it stopped. In each case
`.rotate-key.inflight` stays, and running `rotate-key.sh` again finishes the same
rotation: values that already open with the new key are done. Keep the file
until a run finishes, because it holds the only copy of the new key until then.
If the app doesn't start after step 4, `.env` already holds the new key; the
next run restores CONNECT again before starting the app. This also recovers a
crash between switching `.env` and granting CONNECT. The key's file follows
`.env` inside the same recovery: a run stopped after `.env` names the new key but
before its file does leaves the app stopped and `.rotate-key.inflight` in place,
and the next run, finding the file still on the old key, has the app read `.env`
alone until it writes the file. So after a stop at any step, `.env` names a key
the stored secrets open with (or `.rotate-key.inflight` holds both), the file names
that key or the old one beside it in `.rotate-key.inflight`, and the app never
starts on a file that differs from `.env`.

The app also derives the signatures of local download links and the cookies of
a join or Checkout return in progress from `APP_ENCRYPTION_KEY`, so those stop
working when it restarts with the new key; starting them again works. Signed
links (`/l/*`), sessions, PINs and check-in codes don't depend on it.

### Tests

The host updater test drives `update.sh` with a Docker command fixture and
checks the order (pull, stop, snapshot, start) and that a failure at each stage
(pull, snapshot, startup, health) keeps the previous image pinned and, once the
app has stopped, restarts it, and that a repeated request for the running image,
by its pin or its digest, changes nothing. The patch update test adds curl and clock fixtures
and real Ed25519 signatures: patch selection, a changed manifest, another key's
signature, a wrong digest or version label, a patch that changes migrations, the
switch off, no backups, a failed snapshot, rollback after a failed start, health
check or second check, a failed rollback with retries while the app is still down
and once it runs (the failure and one recovery recorded, in order), the nightly
window and a change of timezone, a release held after two failures, five updates
that leave only the kept images, results kept in order until the app can record
them, and an interrupted run. With a stubbed restart command and marker file it checks the
overnight restart: once a night and only in the window, never from `--now`, and never beside an
unfinished update, a backup, a restore or a package install. It also compares the host snapshot's safety steps
with the single-gym entrypoint's steps before migrations. The floor test adds a fixture that
refuses the previous image under a guard above it, as the app does: a failed update
across a floor before and after migrating, an earlier guard put back, a skipped
minor, a killed run, unchanged attempts within the floor, and same-release or newer-release
recovery with the app stopped or restarting. Numbered snapshots check that repeated
recovery attempts retain and name the original restore point; a stalled availability
check must leave no one-off container. The rollback test swaps real
local images, walks back two versions from stopped and restarting apps, and checks
that neither state permits a rollback below the floor; with images from a throwaway
local registry, it checks that `--rollback` pins `IMAGE:vX.Y.Z@DIGEST` and that the
app starts again after that image is removed. The key rotation test drives
`rotate-key.sh` with the same kind of fixture: the order (stop, rotate, `.env`,
CONNECT grant, start, health check), `.env` changing only after the rotation,
a restart with the current key after repeated clean preflight refusals, the exact
entrypoint bypass, durable marker state before each attempt, staying stopped
after a partial rewrite, generic or abnormal exit, refused partial retry,
failed CONNECT grant or `.env` write, an exit-4 refusal that restarts the app after
an uncertain or older marker, waiting for a database that is still starting and
changing nothing when it never answers,
finishing with the same new key and restoring CONNECT on the next run,
the refusals (a multi-gym install's among them, with the app left running), and
that no key reaches a command line or the output. On an install with secret
files, its fixture runs the init and the key file's own write on a test volume
and refuses an app start on a file that differs from `.env`: the key's file
follows `.env` through a stop at each step (the first check, the rotation, the
file's write cut short or failing, the second check, the start), the next run
leaves `.env`, the file and the stored secrets on the same key, a file an older
script left behind is written again, an image from before the files gets
none, and an init that can't run leaves the rotation finished with the app on
`.env`. The updater test checks that `compose.yaml`'s init is the one `lib.sh`
adds for an older `compose.yaml`, the expand step with the running image and the
target's check before the app stops, and that a file differing from `.env`, an
init that can't run, an image from before the files, an install without the
secrets in `.env` and a multi-gym app leave the app on `.env`; that a refusal's
marker keeps the next run from starting the init or repeating the warning, and
that a changed `.env` or a check that succeeded has it check again. The installer test checks that a new
install has the six values in `.env` and runs the init before the stack starts.
The separate
image smoke test uses actual PostgreSQL, app, and Caddy containers:

```sh
sudo sh deploy/test/update.sh
sudo sh deploy/test/patch.sh
sudo sh deploy/test/floor.sh
sudo sh deploy/test/rollback.sh
sudo sh deploy/test/rotate-key.sh
node deploy/test/smoke.mjs IMAGE
node deploy/test/secret-files.mjs IMAGE
node deploy/test/nas-install.mjs IMAGE UPDATER_IMAGE
node deploy/test/nas-https.mjs IMAGE UPDATER_IMAGE
node deploy/test/synology-install.mjs IMAGE UPDATER_IMAGE
node deploy/test/updater-sidecar.mjs IMAGE UPDATER_IMAGE
```

`secret-files.mjs` starts PostgreSQL and the app with only `<NAME>_FILE` set
([Secret files](#secret-files)): `gym-app init` generates the files with their
owners and modes, keeps them unchanged when run again and refuses a differing
variable; the roles, migrations and app start from the files; `gym-app`,
`database.sh` and `maintenance.mjs` read them through `docker compose exec` and
`run --entrypoint node`; and a differing `APP_ENCRYPTION_KEY` refuses each of
them without printing either value. Image checks runs it after the smoke test,
then `nas-install.mjs` ([The one-file Compose install](#the-one-file-compose-install)).

The Upgrade workflow's installer check (`e2e/upgrade/installer.mjs`) installs the
previous release with its own `install.sh`, with real Docker and only the host
commands stubbed, sets up the gym with backups, moves it to the new image with
that release's `update.sh`, and then runs this release's: the files equal `.env`
with their owners and modes, the app reads them, the newest backup opens with the
settings it decrypts, `rotate-key.sh` rotates the key in both, `--rollback` starts
the previous release, and the update runs again ([e2e/upgrade/README.md](../e2e/upgrade/README.md)).

Image checks runs the shell tests in `deploy/test/` on both CPU architectures
(the release and rollback tests on amd64 only) where it builds the image. A push
to a `task/**` branch that changes a file under `deploy/`,
`scripts/release/*.mjs`, `.github/workflows/ci.yml` or
`.github/workflows/deploy-tests.yml` runs the shell tests, ShellCheck, the demo's
Python tests and the `deploy/release` node tests once, on amd64 and with no image
build, in the **Deploy tests** workflow. Its second job, **compose-install**, builds
the commit's amd64 image from Image checks' build cache (writing none) and its updater
image, and runs `nas-install.mjs`, `nas-https.mjs` and `synology-install.mjs` on them
([The Synology install script](#the-synology-install-script)); its third,
**updater-sidecar**, builds both the same way and runs `updater-sidecar.mjs`. A later
push whose commits change none of those paths starts no run.

## Releases

Use `pnpm release` (or `pnpm release 1.0.0` for the first public release) to prepare
the version bump, reviewed changelog section, and signed annotated tag. It checks
the branch, origin, CI and signing configuration first and never pushes. Minors are
made on `next`; patches come from `release/X.Y`, and their changelog section is also
committed on `next` without bumping its version. A minor's tag is pushed after `next`
is promoted to `main`. The Release workflow then builds the release from the tag and
leaves it as a draft, which `pnpm release:sign vX.Y.Z` signs and publishes on the
maintainer's machine ([Signing a release](#signing-a-release)). See
[the versioning guide](../docs/versioning.md).

The installer starts `version-history.tsv`; the updater appends tab-separated UTC
time, version, immutable local image digest, outcome, rollback floor and snapshot
identifier. `starting` and `failed` attempts matter because migrations may already
have run; `abandoned` closes an attempt that left the database as it was, so its floor
doesn't count. `update.sh --rollback` checks all recorded floors before changing
anything, and reads the rows as a stack, so each run goes one version further back;
`trimmed` takes an older entry off that stack once a successful manual or patch update removed its image
(**Automatic patch updates**, above), so `--rollback` goes back at most two versions
from an update. `auto-update-images.tsv` also saves registry pins for manual updates and their previous
image, so `--rollback` can pull a removed image and verify its ID and version. Local builds without
registry digests still need their image on disk. Pruning removes inventory rows whose reference no longer
resolves to the recorded image, except for images still on the rollback stack, whose pins stay so a removed
image can be pulled again. A rollback request or manual update first settles an interrupted nightly
patch, then exits so the owner runs it again; a failed snapshot preserves an app that was already stopped.
`schema-compatibility.yaml` passes the checked floor, schema release and snapshot to
the app. Keep it with the database. It goes up before a new image starts. Before
each manual release update, `.schema-attempt` keeps the database's migration state
and `schema-compatibility.yaml.before` the guard it replaced, so a failed update or a
later run can take it down if nothing migrated. If a migrated attempt leaves the
pinned image below the floor, `.schema-recovery` keeps its identity until forward
recovery succeeds; a retry that changes nothing preserves that record and floor
(`docs/update-reference.md`). Releases carry the host files in the deployment archive, with
individual digests in the signed manifest. `update.sh` verifies the archive and
each file before stopping the app. After health checks, it replaces `update.sh`,
`lib.sh`, `rotate-key.sh`, `restore.sh`,
`release-signing.pem` (only the same trusted key), and both systemd unit templates;
it renders the installed units for this directory and reloads systemd. Each file
uses a temporary sibling and atomic rename, so the updater's running shell keeps
reading its original inode. `.env`, Compose, Caddy and PostgreSQL configuration
are preserved. A release changing those files names its manual configuration
steps in the upgrade notes; the updater never replaces local configuration.

`.host-update` journals the old files and rendered units before the first rename.
Until `.env` pins the target image, a failure or next invocation after an
interruption restores those files. After the pin it keeps the new files.
Both `update.sh` and `rotate-key.sh` recover under the update lock before loading `lib.sh`,
then re-execute their restored script. A failed systemd reload leaves restored files and the
journal in place for the next run. Failure during cleanup still rolls the image back and
writes the result and version history. A signal after the pin counts as success and removes
the schema attempt's recovery files.
`.host-history/<image-id>/` retains previous generations for `--rollback`; older
images without a saved generation retain their current host files on rollback.
After a successful update, history for images no longer on the host is removed beside
image cleanup, except for images whose saved pin `--rollback` can still pull. Recovery also sweeps abandoned prepare and retired journal directories.
Back up these directories with the install and keep them through recovery. The
signing key is never rolled back, and a different key in an archive is refused:
key rotation requires verifying and installing a new trusted public key explicitly
through the maintainer's release instructions, before updating. `rotate-key.sh`
rotates the app's encryption key, not this release trust key.

Manifests without `host_format` retain their image-only behavior.

The **Release** workflow (`.github/workflows/release.yml`) runs on a pushed
`vX.Y.Z` tag. It accepts only an annotated tag that GitHub verified as signed,
on `main` for `vX.Y.0` and on `release/X.Y` for a patch. `release/check-tag.sh`
requires the tag to match the root package version and refuses a patch whose `packages/db/src/migrations` (journal
included) differs from the latest earlier `vX.Y` tag: installs apply patches on
their own and roll one back by starting the previous image. CI also runs this
migration comparison on pushes to `release/**`, against the latest tag for that
branch's minor version, so a new migration fails before tagging. The workflow then
builds the image natively on amd64 and arm64 without the build cache, labelled
with the version and commit, runs the smoke test on each, and `release/publish.sh`
pushes `ghcr.io/OWNER/app:vX.Y.Z-amd64` and `-arm64`, then the multi-arch
`ghcr.io/OWNER/app:vX.Y.Z` over exactly those two. The same jobs build the
[updater sidecar](#the-updater-sidecar)'s image, also without the cache, labelled the same,
with `lib.sh` stamped with the version, and `publish.sh --updater-archive` pushes it as
`ghcr.io/OWNER/updater` the same way. The release signing key never
reaches CI: the workflow holds no key and uses no environment, and it creates a
**draft** GitHub release with the unsigned `release-manifest.txt` (`publish.sh
--unsigned`), `plaingym-deploy-vX.Y.Z.tar.gz`, `bootstrap.sh`, and the one-file
Compose install's `compose.yaml`, `compose-files.zip` and `synology-install.sh`
([The one-file Compose install](#the-one-file-compose-install)). It refuses a tag
that already has a release or a draft. The maintainer then signs the manifest on
their own machine and publishes the draft with `pnpm release:sign vX.Y.Z`
([Signing a release](#signing-a-release), below), which adds the last asset,
`release-manifest.txt.sig`. Installs never see a draft. Before any push,
`release/deploy-assets.sh` builds the archive and `bootstrap.sh` from the tagged commit: the archive
is its `deploy/` folder, read from Git with sorted names, the commit's time, root
ownership and plain modes, so rebuilding it from the tag gives the same bytes, with
the version filled in as the updater's own in `lib.sh` (the empty `updater_version=`
line, which the commit must hold exactly once; see [Updating the updater](#updating-the-updater)),
and `bootstrap.sh` is its `bootstrap.sh` with the version, repository and public key
filled in. The manifest lists the archive's SHA-256. The public key is
`deploy/release-signing.pem`, and the installer copies it into the install
directory. The first stable release is `v1.0.0`.

`release/publish.sh` requires an explicit `--rollback-floor`; the workflow supplies
the value recorded by `pnpm release` in `release/rollback-floor.txt`. The historical
fallback for legacy format-1 manifests is retained only for reading old releases;
publication no longer uses it to guess a previous minor.

Apart from these and the nightly prereleases (**Prereleases**, below), every run (a push that
changes the workflow, `release/` or `bootstrap.sh`, or a manual run) is a dry run with a Git build-metadata version, also on a commit that
already carries its tag (`version-cli.mjs --dry-run`): the images go to a registry
on the runner, and a throwaway key signs the manifest and goes into the archive. It
publishes nothing; it then installs its own `compose.yaml` and `compose-files.zip` on
the runner (`deploy/test/nas-install.mjs --assets`) and runs the Synology install script on them
(`deploy/test/synology-install.mjs --assets`). `deploy/test/release.sh` tests both scripts, with a scratch Git
repository and dry releases of two small images to a local registry, and checks the
archive and the Compose install's assets (every image by digest, built again to the
same bytes) against the manifest and the unsigned draft against `pnpm release:sign`'s
draft check; `deploy/test/install.sh` installs from a local
release with a release `bootstrap.sh`, and checks that it refuses a tampered
archive, a tampered manifest and another key:

```sh
sh deploy/test/release.sh
```

`release-manifest.txt` has one `key=value` line per field, no spaces, each key
once; `release-manifest.txt.sig` is the 64-byte Ed25519 signature of its exact
bytes (`openssl pkeyutl -verify -pubin -inkey release-signing.pem -rawin -in
release-manifest.txt -sigfile release-manifest.txt.sig`):

```text
format=plaingym-release-manifest/2
version=v1.2.3
rollback_floor=v1.1.0
image=ghcr.io/plaingym/app
digest=sha256:<64 hex digits>
digest.linux/amd64=sha256:<64 hex digits>
digest.linux/arm64=sha256:<64 hex digits>
deploy_archive=plaingym-deploy-v1.2.3.tar.gz
deploy_archive_sha256=sha256:<64 hex digits>
host_format=1
host.update.sh=sha256:<64 hex digits>
host.lib.sh=sha256:<64 hex digits>
host.rotate-key.sh=sha256:<64 hex digits>
host.restore.sh=sha256:<64 hex digits>
host.release-signing.pem=sha256:<64 hex digits>
host.systemd/plaingym-update.service=sha256:<64 hex digits>
host.systemd/plaingym-update.timer=sha256:<64 hex digits>
postgres_image=postgres:18@sha256:<64 hex digits>
caddy_image=caddy:2.11.9-alpine@sha256:<64 hex digits>
tunnel_image=cloudflare/cloudflared:2026.12.0@sha256:<64 hex digits>
updater_image=ghcr.io/plaingym/updater:v1.2.3@sha256:<64 hex digits>
nas.compose.yaml=sha256:<64 hex digits>
nas.compose-files.zip=sha256:<64 hex digits>
nas.synology-install.sh=sha256:<64 hex digits>
revision=<40 hex digits>
migrations=sha256:<64 hex digits>
released=2026-11-03T12:00:00Z
```

* `digest` is the multi-arch index; installs pull `IMAGE:VERSION@DIGEST`. The
  `digest.linux/*` lines are its per-architecture images.
* `postgres_image` and `caddy_image` are the images the tagged commit's
  `compose.yaml` pins, which `deploy-assets.sh` reads (it refuses any other than
  `postgres:18` or `postgres:18.N`, and `caddy:2.N.N-alpine`, by digest). The updater
  moves installs to them ([PostgreSQL and Caddy images](../docs/update-reference.md#postgresql-and-caddy-images));
  both or neither must be present, and older updaters ignore them.
* `tunnel_image` is the Cloudflare Tunnel image the tagged commit's `compose.nas.yaml`
  pins for its `tunnel` service ([The one-file Compose install](#the-one-file-compose-install)),
  which `deploy-assets.sh` reads (it refuses any other than
  `cloudflare/cloudflared:YYYY.M.N`, by digest). `manifest_check` refuses a malformed
  one and accepts a manifest without it, as every release before it was listed has;
  it isn't part of the PostgreSQL and Caddy images' both-or-neither rule. The updater
  moves an install whose `compose.yaml` has the `tunnel` service to it, as it moves
  PostgreSQL and Caddy, and a manifest without it leaves the tunnel's image as it is.
* `updater_image` is the updater sidecar's multi-arch index, tagged with the version
  (`+` as `_`), which the release's `compose.yaml` pins. `manifest_check` refuses one that
  isn't `NAME:TAG@sha256:…` with this version's tag; releases before the sidecar have
  none, and older updaters ignore it.
* `deploy_archive` names the release's deployment files and `deploy_archive_sha256`
  is their SHA-256, checked by the release `bootstrap.sh` and the updater.
  `host_format=1` requires all seven `host.*` digests and the archive fields.
  The updater extracts only the fixed list above and checks every digest; it never
  executes or sources scripts from the downloaded archive during the current run.
* `nas.NAME` is the SHA-256 of each one-file Compose install asset, one line per entry
  of `release/nas-assets.txt` in its order
  ([The one-file Compose install](#the-one-file-compose-install)). Installs and the
  updater ignore these lines; a release made before the list existed has none.
* `revision` is the tagged commit.
* `migrations` is the digest of the migrations directory, computed as
  `update.sh` does (`find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum`
  in it).
  Patch updates compare the new image with both this signed value and the running
  image; an incorrect signed value is refused as `manifest_invalid`.
* `rollback_floor` is the oldest compatible release. A patch preserves its minor's
  floor; an incompatible major sets the floor to itself. The release workflow smoke-tests
  the previous minor on the new database before publishing a compatible `vX.Y.0`, and
  Image checks runs the same test on any commit that changes the migrations. That smoke
  test also runs the jobs in `newerReleaseJobs` (`release/previous-smoke.mjs`), queued as
  this release writes them with fields the older release doesn't know; a change to the
  payload of a job a bare install runs adds it there. Both compatibility runs, on the
  previous release's deployment files and on this release's, use each Compose file
  and the smoke settings as shipped. Older code
  accepts a newer release's table only with the security shape every table has
  ([versioning guide](../docs/versioning.md#compatibility-from-10)).
* The current reader also accepts format 1 and manifests without host digests.
  The first tagged release uses format 2 including the `host.*` keys. From that first
  tag, adding a key that existing readers reject requires a new manifest format.
* A deployment archive that can't be downloaded is skipped as `manifest_unavailable`,
  like the manifest itself.
* `channel=prerelease` marks a nightly prerelease (**Prereleases**, below); a release has no
  `channel` line.
* GitHub release notes come from the matching `CHANGELOG.md` section.

### Signing a release

The release signing key (the private half of `release-signing.pem`) stays with the
maintainer, never in CI. Once the Release run for a pushed `vX.Y.Z` tag has finished and
left its draft, sign and publish it from a clone of the repository, with `git`, an
authenticated `gh` (2.48 or later) and Node.js:

```sh
pnpm release:sign vX.Y.Z
```

`scripts/release/sign.mjs` runs entirely on this machine. Before it asks for the key, it:

* takes origin's `vX.Y.Z` tag, which must be the clone's own tag (it fetches the tag when
  the clone has none), annotated, verified as signed by GitHub, on `main` for `vX.Y.0` or
  `release/X.Y` for a patch, and at the root `package.json` version;
* finds the one draft release for the tag with exactly its assets: the manifest, the
  deploy archive, `bootstrap.sh` and each asset the tag's `release/nas-assets.txt` lists
  (none for a tag without it); a signature an interrupted earlier run left is replaced. It
  refuses a tag that is already published;
* recomputes from the tagged commit what the draft must hold, and refuses on any
  difference: the deploy archive's files, modes, owners and times (the tag's `deploy/`
  folder with the committed public key and the `updater_version` stamp, as
  `release/deploy-assets.sh` builds it), `bootstrap.sh`'s exact bytes, the Compose
  install's assets byte for byte (built as `release/nas-assets.mjs` builds them, pinned
  to the draft manifest's image digest), and every manifest
  line except those only the build knows: the version, image name, rollback floor
  (`release/rollback-floor.txt`), archive name and SHA-256, host-file digests, PostgreSQL
  and Caddy images, Compose install asset digests, revision and migrations digest;
* prints the image digests, which it can't rebuild, with the Release run that pushed them,
  and asks for `yes`.

Then it asks for the key at a hidden prompt: paste its PEM (`-----BEGIN ...`) or the one
base64 line inside it; nothing is shown. It reads the key only from the terminal, never
from a file, an argument or the environment, and keeps it in the process: no file, log or
command line ever holds it. It refuses a key whose public half isn't the tag's
`release-signing.pem`, signs the manifest's exact bytes with Ed25519, checks the
signature as installs do, and uploads `release-manifest.txt.sig`. It downloads every
asset again and compares them with what it checked, then publishes the draft, marked as
GitHub's latest release unless a newer stable release exists (`scripts/release/latest.mjs`),
and checks the published assets once more.

Anything refused or abandoned (an answer other than `yes`, or Ctrl+C at the key prompt)
leaves the draft as it was, and the command can run again. If publishing fails after the
upload, it removes the signature from the draft again. When the draft check fails, the
draft doesn't match its tag: don't sign it. Delete the draft in the repository's Releases,
then re-run all jobs of the tag's Release run, which builds and pushes the images again
from the same tag and creates a new draft.

### Prereleases

The **Prerelease** workflow (`.github/workflows/prerelease.yml`) publishes the head of
`next` as a nightly prerelease at 05:30 UTC, and on a manual run on `main`. The run, its
workflow files and the `prerelease-main` environment stay on `main`; it calls the Release
workflow with `prerelease: true`, which plans `next`'s head. The build on both
architectures and the smoke tests run on that commit, and the publish step runs `main`'s
scripts on it, taking from `next`'s commit only its deploy files, migrations and commit
list, beside the images and rollback floor the build made; `publish.sh` and the GitHub
release are the same steps a release runs. Prereleases exist for trying out the latest
changes, not for a gym's live data.

* **When it publishes.** Only from the run on `main`, only when `next` moved since the
  newest nightly merged into it, and only when **CI** and **Repo compliance** passed on
  `next`'s head (a Markdown-only commit, which **CI** skips, counts from the nearest
  earlier commit it ran on, as for `pnpm release`). It also builds nothing when there is
  no `next` branch, or when the minor release the nightly would come before
  (`vX.(Y+1).0`) is out but not yet merged into `next`: merge `main` into `next` first.
  Each skip says why. A manual run on any other branch is a dry run of that branch's own
  commit, with build metadata (`X.Y.0-nightly.N+0.g<commit>`): it builds, smoke-tests and
  signs with a throwaway key, and publishes nothing.
* **Versions.** `vX.(Y+1).0-nightly.N`, a semantic-version prerelease of the next minor,
  where `vX.Y.Z` is the newest stable release (at or above `v1.0.0`) merged into `next`.
  A patch on `release/X.Y` isn't merged into `next` and doesn't change `X.Y`. `N` is one
  above the highest existing `vX.(Y+1).0-nightly.N` tag, starting at 1 for each minor, or
  higher when a stopped night already used that number (below). A nightly sorts above every
  `vX.Y.*` release and below `vX.(Y+1).0`, and the nightlies of one minor by `N` as a
  number: `v1.0.9`, `v1.1.0-nightly.1`, `v1.1.0-nightly.10`, `v1.1.0`,
  `v1.1.1`, `v1.2.0-nightly.1`. `scripts/release/prerelease.mjs` takes the version from the
  existing tags and pushed images and commits nothing. `release/check-tag.sh --prerelease`
  accepts only that form, on a commit on `next` as origin has it; a release tag is always
  `vX.Y.Z`, without a suffix. The `v0.Y.Z` prereleases from before `v1.0.0` stay as they
  are.
* **Its own key.** `release/publish.sh --prerelease` accepts only a nightly version and
  signs the manifest with the `PRERELEASE_SIGNING_KEY` secret of the `prerelease-main`
  environment, which only `main` can use, after checking it against
  `deploy/prerelease-signing.pem`. It refuses the release key for a prerelease and the
  prerelease key for a release, and writes `channel=prerelease` into the signed manifest;
  the installs' manifest check accepts a nightly version or rollback floor only with that
  channel. The release key isn't in CI at all: the maintainer signs each stable release
  on their own machine ([Signing a release](#signing-a-release)). A stable install trusts only `release-signing.pem` and refuses every
  nightly; an install on the nightly channel
  ([Following nightly prereleases](#following-nightly-prereleases)) also has
  `prerelease-signing.pem` and checks a nightly's manifest only with it. The prerelease's
  deploy archive carries the prerelease public key as its `release-signing.pem`; an update
  checks that it is the key that verified the manifest and keeps the installed release
  key, and the installer installs no release key from it. The job that holds the key runs
  only `main`'s publishing scripts, the promoted code, on `next`'s commit.
* **Rollback floor.** The build runs the previous nightly's image (the newest nightly
  merged into `next`), with its own smoke test, on the database the new image migrated
  (`release/previous-minor.mjs --prerelease`). When it passes, the previous nightly is the
  floor; otherwise the nightly itself. The first nightly has no previous one, so the build
  runs the base release's image instead (the newest release merged into `next`, which the
  nightly's version follows): when it passes, that release is the floor, so an install on
  it can follow the nightly; otherwise the nightly itself.
* **What is published.** `ghcr.io/OWNER/app:vX.Y.0-nightly.N` and
  `ghcr.io/OWNER/updater:vX.Y.0-nightly.N` (each with its `-amd64` and `-arm64` images), and
  a GitHub release marked as a prerelease, never as latest, with
  `release-manifest.txt`, its signature, `plaingym-deploy-vX.Y.0-nightly.N.tar.gz` and the
  one-file Compose install's assets (`compose.yaml` and `compose-files.zip`, pinned to the
  nightly's image, and `synology-install.sh`, each listed in its signed manifest), but no
  `bootstrap.sh`. Creating the
  release creates the `vX.Y.0-nightly.N` tag on `next`'s
  head; nothing is committed or pushed to a branch, and a version that is already tagged
  or released is never pushed again. Its notes say what it is, its migrations and
  rollback floor, and list the commits since the previous nightly. A tag created this way
  doesn't start the Release workflow's tag run.
* **The release contract.** Before it writes the signing key, the publish step reads
  `deploy/lib.sh` from `next`'s commit as text (never running it) and compares its host
  file list (`host_files`), host and manifest formats and image patterns with `main`'s,
  which its publishing scripts use. If `next` changes any of them, it fails with "next
  changes the release contract" and publishes nothing until that change is promoted to
  `main`. It does the same for the one-file Compose install: when `next`'s
  `compose.nas.yaml` reads another set of `${…_IMAGE}` variables than `main`'s (which
  `main`'s `publish.sh` pins), or its `release/nas-assets.txt` another set of asset kinds,
  it fails with "next changes the Compose install's images or asset kinds".
* **The last 14 kept.** After each run on `main`, whether or not it published, the
  workflow's `prune` job (`scripts/release/prune-nightlies.mjs`) keeps the 14 highest
  nightlies (published releases GitHub marks as prereleases, with a
  `vX.Y.0-nightly.N` tag). For the older ones it deletes each `ghcr.io/OWNER/app` and
  `ghcr.io/OWNER/updater` package version whose tags all belong to those nightlies (`TAG`,
  `TAG-amd64`, `TAG-arm64`) first, then each one's GitHub release, only once all its images
  are deleted, so a failed image delete keeps the release and the next night tries both
  again. It keeps
  each older nightly's tag, so an install still on one keeps its source-code link, and
  from those tags (below the 14 kept, with no release left) it also finds and deletes
  images an earlier run left behind. The images of a night that stopped before its release,
  which has no Git tag, are found the same way from their image tags. It never deletes a
  tag, a stable release or image (nor a version that also carries a stable tag), a draft,
  or a `v0.Y.Z` prerelease. A failed delete doesn't stop the others; the job then fails. Deleting needs the `app` and
  `updater` packages to give this repository's Actions the Admin role. Until a nightly has
  pushed an updater image there is no `updater` package; GitHub gives the same answer when
  the package doesn't give the repository access, so the job warns, naming both, and prunes
  `app` alone.
* **A night that stops after pushing images.** `publish.sh` tries each push three times,
  since a registry sometimes refuses one. If a run still pushes some of
  `vX.Y.0-nightly.N`'s images (`app` or `updater`) and fails before creating the release,
  nothing needs cleaning up. While `next` hasn't moved, the next run publishes the same
  version again; once it has, the run passes over that number, since a pushed image tag is
  never overwritten with another commit's image, and publishes the next free one. A run
  stopped while uploading its release files can also leave a draft release. A run that
  plans the same version refuses it until the draft is deleted; one that passes over the
  number doesn't, but delete the draft anyway, since the prune never does.
