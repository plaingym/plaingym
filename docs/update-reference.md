<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Updating reference

The operator detail behind [What happens each night](updating.md) and
[Update by hand](update-by-hand.md): how the updater treats the host's files and the
PostgreSQL and Caddy images, the signing key, key rotation, rollback floors and forward
recovery, and which images it keeps. The
updater's own mechanics (its lock, state files and exit codes) are in
[`deploy/README.md`](../deploy/README.md#updates-and-recovery); the version rules are in
[versioning.md](versioning.md).

## Banner rules

A transient download, pull, backup or app-check failure raises the "Patch release not
installed" banner only after two consecutive skipped attempts. A new install gets 50 hours
from its first health check before a missing nightly timer (or, with `UPDATER=sidecar`, a
quiet updater container) raises the banner, including on a
hand-installed Compose deployment. An invalid `RELEASE_REPOSITORY` raises a warning headed
"Updates can't install": patches cannot install until it is a valid `owner/name` and the app
is restarted. Neither path segment may consist only of dots. A failed check for an older
patch raises nothing once a newer one is out, because the next nightly check tries the
newest. A nightly skip for a database change is the exception: every later version changes
the database too, so the banner stays while the server runs the version that check started
from. A held patch's banner, and the invalid-repository one, use the warning colour; a
minor or major release's banner is neutral. Every one links to the
[updating guide](updating.md).

## Update now

Where the updater container installs updates (`UPDATER=sidecar` in the app's
environment), **Settings → Updates** shows owners the newer release the app's daily
update check found, with a link to its release notes, and an **Update now** button.
The confirmation says the app restarts. On the stable channel that is the latest
release; on the nightly channel a newer major's release when there is one, else the
newest release or nightly of the running major. With nothing newer, the check turned
off (`UPDATE_CHECK=off`) or not answered yet, there is nothing to ask for.

* **What the app does.** It stores the confirmed request (the version, when, and which
  owner) in the gym's settings beside the automatic-update switch, with its own
  revision, and never installs anything itself. A version the check doesn't offer at
  that moment, a stale page (another owner asked or cancelled first) or an install that
  serves several gyms answers 409. One request is pending at a time; an owner can cancel
  it until the updater acts.
* **It lapses after 24 hours.** A request the updater didn't install by then (its container
  was stopped, say) is no longer named to it, so a version asked for days ago never installs
  by surprise. Settings → Updates says which request lapsed and offers **Update now** again,
  and the **Automatic updates** tile on the Health page names it too, until an owner
  chooses **Dismiss** in Settings → Updates or asks again, or the server reaches that version.
* **What the updater reads.** `gym-app auto-update check` prints `request=1.2.3` as its
  last line while a request is pending. The updater sidecar adds `--folder loose` or
  `--folder closed` to that check: whether the group or others can write in the project
  folder, which the Health page then warns about, and `--updater vX.Y.Z`, the release its
  own image came with, which Health warns about once it stays older than the app for an
  hour. The [updater sidecar](../deploy/README.md#the-updater-sidecar)
  runs `update.sh --request` every few minutes, which reads it as untrusted: it installs the
  version only when it is a newer release of the install's channel, its signed release
  manifest names it with the image's digest, and its signed rollback floor covers the running
  version, so a failed start can roll back. Then it updates as an update by hand does:
  snapshot, migrations, health check, and rollback on a failed start. Since no one
  watches it, it also keeps the nightly run's two safety nets: after the health check it
  waits a minute and checks that the same container is still healthy and never
  restarted (so it reports about a minute later, and a release that crashes after
  starting is rolled back), and while the app is down for the swap it leaves the
  in-flight marker, so a run killed outright or a rollback that fails is picked up by a
  later run, which starts the pinned version again and reports the recovery once. When
  the failed update changed the database (`.schema-recovery`), no run starts the previous
  version again: recover by hand ([Forward recovery](#forward-recovery)). The marker says
  it was Update now's, so the run that finishes it, of whatever kind, reports the outcome
  as Update now's (`Update now: …` on the journal), and an update by hand that settles the
  interrupted attempt ends the marker too. The nightly `update.sh --patch` ignores the line.
* **How it ends.** The updater records its attempt with `gym-app auto-update record`, as
  for a nightly run. A result of `updated`, `rolled_back` or `failed` for the requested
  version, made after the request, clears it and keeps how it ended, which Settings →
  Updates shows. Once the server runs the requested version or a newer one, however it got
  there (the nightly run installed a newer patch, an update by hand, a restore that brought
  an old request along), the request ends as `updated` with no failure shown: at the next
  `check`, or the next recorded attempt that names that running version. So does Update
  now's own run refusing it (recorded with `--trigger request`), which ends the request as
  `failed` with the reason on the Health page: a version that isn't a newer release of the
  channel (`not_offered`), one with no signed release (`manifest_unavailable`), a rollback
  floor above the running version (`rollback_floor_above`: update by hand to a release
  between them first), or no backups set up (`backups_not_configured`), among others. A
  refusal of a version the server already passed ends it as `updated` instead. After a
  refusal, ask again from Settings → Updates: no nightly run retries a request. A nightly
  run's skip of the version (one that changes the database, say) leaves the request for
  Update now. Settings → Updates names a pending request, and the **Automatic
  updates** tile on the Health page names a pending request and the finished one beside
  the attempt it led to, each with the staff member who asked and when. The name is read
  from the gym's current staff when the page loads, as the staff list shows it (the staff
  profile's name, else the sign-in name on a one-gym install, else the email); someone no
  longer on the staff reads as "a removed staff member". The request stores only the
  user's ID.
* **Where it runs.** The one-file Compose install ([install on a NAS](install-nas.md#updates))
  has the updater sidecar and sets `UPDATER=sidecar`. An installer install keeps the
  systemd timer and `update.sh` on the host.
* **Without the updater container.** With `UPDATER` unset (or any other value) the
  screens are as before: newer minor and major releases are installed by hand with
  `update.sh` ([Update by hand](update-by-hand.md)), and a request answers 409. A request
  still pending from when the server used the updater container stays on **Settings →
  Updates**, so an owner can cancel it, until it lapses; nothing installs it, and neither
  page mentions it after that.

## Notices

With SMTP configured, each owner receives one notice per rolled-back or failed attempt;
replaying a report doesn't send the same notice again. A release refused for its manifest
(`signature_invalid` or `manifest_invalid`) gets one notice per refused version and reason, however
many nights refuse it, so a version refused again for the other reason is a new notice. On the
nightly channel, a release passed over because its signed rollback floor is above the running version
(`rollback_floor_above`), or a nightly whose deployment files couldn't keep the release key
(`release_key_copy_failed`), sends no notice; the Health page names it. A stable patch whose signed
floor is above the running version breaks the patch rule, so it is refused as `manifest_invalid`. While the app is down no email can go
out: if an update and its rollback both fail, you hear about it once the app runs again, in
a notice that says when the site went down and when the hourly check started the previous
version again. An SMTP refusal doesn't delay later results on the health tile. The host keeps
refused notices separately and retries each on its next run, with the same per-owner
delivery key. An unsent failed-rollback notice is replaced by the recovery notice for that
outage. Accepted or uncertain sends are never repeated. Other notice errors from database,
connection, owner or settings lookups stay queued for the next run. Unreadable SMTP settings
and rendering errors are logged in the updater journal without retrying the notice. The
timer asks the app for the gym's timezone every hour, so after you change it the next night
in the new timezone counts.

## Images kept for rollback

After a successful automatic or manual update, the updater keeps the current image and the
two before it, so `--rollback` can go back up to two versions. It removes the images of older
versions (the installer's included, once it is three updates back) and the images it pulled
for releases that were rolled back. It never forces a removal or runs a global image prune;
images pulled by other tools are left alone. Local builds have no registry pin to pull again,
so keep them while you need `--rollback`; a registry image with a saved pin is pulled again
automatically if it was removed.

## Internal v0.x builds

The v0.1 through v0.4 milestones were internal commits, without release tags. A database from
one of those builds migrates forward when the current image starts; it doesn't need each
intermediate image. Preserve the installation's encryption key and uploads alongside its
database backup. Development versions are not offered automatic updates, so choose an explicit
image and follow the manual update steps. Returning to an internal build requires restoring its
complete pre-upgrade backup; the release rollback promise doesn't cover those builds. The
[historical upgrade suite](../e2e/upgrade/README.md) records the four gate commits and checks
their data, encrypted settings and application pages after a restore and migration to the
current schema.

## Host files

The updater refreshes `update.sh`, `lib.sh`, `rotate-key.sh`, `restore.sh` and both systemd
units with the release. It checks the signed manifest, the deployment archive and every
host-file digest before stopping the app. Once the app is healthy, it replaces each file by an
atomic rename and reloads systemd. The running updater finishes from the file it opened; the
next run uses the new one. The updater never rewrites `compose.yaml`, the `Caddyfile` or
`postgres/01-roles.sh`, and changes `.env` only for the image pins and `COMPOSE_FILE`; the
first `COMPOSE_FILE` line it writes lists the override file Compose would load by default
(the first that exists of `compose.override.yml`, `compose.override.yaml`,
`docker-compose.override.yml` and `docker-compose.override.yaml`). Beside them it writes
`secret-files.yaml`, which points the app at the bootstrap secrets' files once they equal
`.env`, and which no `COMPOSE_FILE` lists; `.env` keeps every secret, so a rollback to the
previous release starts on it, and after the init refused the files, `.secret-files.refused`,
which keeps the hourly `--patch` run from checking them again until `.env` or the image changes
or a manual `./update.sh` run checks again ([Secret files](../deploy/README.md#secret-files)). A
release changing those configuration files still names the required manual steps in its
upgrade notes. The PostgreSQL and Caddy images themselves do move with releases; see
[PostgreSQL and Caddy images](#postgresql-and-caddy-images). Signed releases without
host-file digests update only the image.

Previous copies stay in `.host-history/`, associated with the image they ran with. A failed
replacement restores them before restarting the previous image. After a power loss, the next
invocation recovers `.host-update` before doing another update. Both the updater and
`rotate-key.sh` take the update lock and recover before loading the shared library, then
restart from their restored script. If systemd can't reload, the restored files and journal
stay for another try; a failed update still rolls the image back and records its result. A
manual update also settles any interrupted nightly patch first; run the manual update again
afterwards. `--rollback` restores the previous host files and units when a saved copy exists.
Successful updates remove saved host generations once their image is gone from the host and
has no saved registry pin that `--rollback` could pull again. Don't remove these directories
while an update or recovery is unfinished.

## How the updater updates itself

The updater that runs is always the one installed with your current release, and it can
check a release only as far as it understands it. When a signed release has a version
label, a manifest `format` or a `host_format` newer than it understands, the updater first
updates itself from that release, in an update by hand and in the nightly run alike:

1. It downloads the release's manifest and signature and verifies them with the installed
   key the manifest's channel names: `prerelease-signing.pem` for a nightly (which also needs
   the [nightly channel](#nightly-prereleases)), `release-signing.pem` otherwise. A missing
   key or a bad signature stops it as for any release.
2. It downloads the deployment archive the manifest lists and checks it, and the archive's
   `update.sh` and `lib.sh`, against the manifest's SHA-256 digests. A mismatch changes no
   file.
3. It keeps the current host files in `.host-self-update`, installs the new `update.sh` and
   `lib.sh`, and runs the new `update.sh` once with the same arguments, holding the update
   lock throughout. It says so: "This updater doesn't understand vX.Y.Z, so it installed the
   update.sh and lib.sh of vX.Y.Z from its signed release, and runs them now."

The new updater then does the update with all its usual checks. If the update fails, is
refused or finds nothing to install, the old `update.sh` and `lib.sh` go back, so the
updater always matches the installed release; the next attempt updates the updater again.
After a power loss or a killed run, the next `update.sh` run puts them back before anything
else (`rotate-key.sh` refuses to run until it has). A successful update keeps the old pair
with the previous image, so `--rollback` restores it.

The [updater sidecar](../deploy/README.md#the-updater-sidecar) of the one-file Compose
install does the same with the scripts and the key of its own image instead of the installed
ones: it runs the release's checked `update.sh` and `lib.sh` from a folder inside its
container, keeps no `.host-self-update`, and has nothing to put back, since each run starts
from its image's scripts. A successful update then moves it to the release's updater image.

The updater updates itself at most once per run, and only from a release newer than the
one it came with. A release's `lib.sh` records which release that is, so this works even
when the running image has no release version label (one installed with `--unsigned`) or
was removed. An updater from a source checkout, or from before releases recorded it, goes
by the release a pending schema recovery started from, and otherwise by the running image's
label. When it can't update itself, the update stops and changes nothing, naming the label or
manifest and the updater's version, for example "This updater (from v1.2.3) doesn't
understand the image's version label v1.4.0-beta.2, and it couldn't download the signed
release manifest of v1.4.0-beta.2 …". A release version label (`vX.Y.Z`, with any `-` suffix)
is never called missing, and these messages never suggest `--unsigned`; with `--unsigned`,
an image whose label the updater doesn't understand installs unchecked, as an image with no
release version label (a local build's) does. The nightly
run passes such a release over as `manifest_invalid` (`manifest_unavailable` when its
deployment files can't be downloaded).

### The contract older updaters rely on

Every release keeps these the same, whatever else changes in its manifest:

* the signature: Ed25519 over the manifest's exact bytes, 64 raw bytes in
  `release-manifest.txt.sig`, beside `release-manifest.txt` in the GitHub release of the tag;
* the manifest's lines: `key=value`, no key twice, `version=` the tag, `channel=prerelease`
  for a nightly and no `channel` line for a release, `deploy_archive=plaingym-deploy-TAG.tar.gz`
  with `deploy_archive_sha256=sha256:…`, and `host.update.sh` and `host.lib.sh`, each the
  `sha256:` digest of that file under `deploy/` in the archive;
* release tags `vX.Y.Z`, with an optional `-` suffix after it (an older updater orders
  releases by `X.Y.Z`); a `+` suffix marks a development build, never a release;
* a new `update.sh` keeps the update lock it is given and settles `.host-self-update` as
  described above;
* a new `update.sh` that gets a night's exit status with it (`PLAINGYM_NIGHT_STATUS`) only moves
  the updater container to its release's image, reports nothing and exits with that status.

### Installs whose updater can't update itself

An updater from before this (v1.1.1 and earlier, or any `update.sh` in which
`grep -c self_update /opt/plaingym/update.sh` finds nothing) can't update itself. It
doesn't understand nightly labels, so it reads a nightly as an image with no release version
label and suggests `--unsigned`: don't use it, as that skips the nightly's signature. Update
such an install to the newest stable release first, then switch to the nightly channel; or
check and install the release's own updater by hand
([update by hand](update-by-hand.md#when-the-updater-is-too-old-for-the-release)).

## PostgreSQL and Caddy images

Each signed release names the PostgreSQL and Caddy images its `deploy/compose.yaml` pins
(`postgres_image` and `caddy_image` in the manifest), and the Cloudflare Tunnel image its
`deploy/compose.nas.yaml` pins for the `tunnel` service (`tunnel_image`). An update to a newer
release, the nightly patch or `./update.sh IMAGE`, moves the install to them when they differ
from what it runs. `--rollback`, a recovery update and an update to an older release leave every
image as it is. PostgreSQL only moves within major 18 on the default image (`postgres:18` or
`postgres:18.N`), Caddy within `caddy:2.N.N-alpine`, and the tunnel within
`cloudflare/cloudflared:YYYY.M.N`, each by digest; a manifest naming anything else is invalid. A
release that needs another major names the manual steps in its upgrade notes.

The tunnel takes part only on an install whose `compose.yaml` has a `tunnel` service, the
one-file Compose install ([its tunnel route](install-nas.md#through-a-cloudflare-tunnel)); any other
install pulls no tunnel image and its updates never name one. Its image moves whether or not
the tunnel runs, so the tunnel route starts the current image when you switch to it, but only
a tunnel container that runs is started on the new image: naming the service starts it, even in
a route that leaves it off.

Before anything stops, the updater pulls the new images and checks them: PostgreSQL must
report version 18, Caddy version 2 and `cloudflared` its version, each run with no network. A
failed pull or check skips the update (`pull_failed`
or `infrastructure_check_failed`, which also covers a failed write of
`infrastructure-images.yaml` or its `COMPOSE_FILE` entry) and changes nothing. PostgreSQL is
recreated on its new image after the pre-upgrade snapshot, while the app is stopped; the
updater then checks that the server is major 18 and that the database's recorded collation
version matches the new image's. Caddy is recreated once the new app is healthy, then a running
tunnel, and each must keep running for ten seconds without a restart. A tunnel that was already
in a restart loop is recreated on the new image without that check; to tell, the updater first
watches a running tunnel that has restarted before for ten seconds. Any failure, of these or
of the app, puts PostgreSQL, Caddy and a tunnel it was moving back on their previous images,
then starts the previous app, which waits for PostgreSQL and Caddy but never for the tunnel. A
PostgreSQL, Caddy or tunnel failure after the snapshot reports `infrastructure_failed`, and counts toward the release's
two failed attempts as an app failure does. After a successful update the image each service ran
before is removed, never forced. Each image an update pulls is listed in
`infrastructure-pulled.txt` in the install directory, so one that never ran (its update failed,
and a later release names others) is removed the same way after the next successful update,
unless `.env` or `compose.yaml` names it. An image the server had before the pull isn't listed,
but one an update started to pull without having it is named in `infrastructure-pulling.txt`
first, so it is listed even when that update was cut off before recording it. Every run of
`update.sh` that gets past its startup checks settles that file first: it lists each named
image the server has and drops one it doesn't (a pull cut off before the image arrived), so
the same image pulled by hand after that run is never listed. Docker records no pull time, so
an image pulled by hand between an update cut off during its pull and the next run of
`update.sh` that settles the file is listed, and a later successful update removes it unless
`.env` or `compose.yaml` names it, a container uses it or another name refers to it; Docker
pulls it again when it is needed. While Docker doesn't answer, the file stays for a later run.

The images an install runs are in `.env`, as `POSTGRES_IMAGE`, `CADDY_IMAGE` and
`TUNNEL_IMAGE`, written in the same rename as `APP_IMAGE`: the app and the images change
together or not at all. `compose.yaml` is never edited. The updater owns a small Compose file
beside it, `infrastructure-images.yaml`, which sets each service's image to the `.env` value or,
without one, to the pin `compose.yaml` had when the file was written, and lists it in
`COMPOSE_FILE` so ordinary `docker compose` commands use it too. It names the `tunnel` service
only where `compose.yaml` has it. A fresh install has neither until an update
first tries to move an image: both are written once the new images pass their checks, before
anything stops, and stay if that update then fails. Once they exist, change an image by editing `.env`, not the image lines
of `compose.yaml`; an update says so when a service's image line in `compose.yaml` changed since
`infrastructure-images.yaml` was written and differs from the image `.env` names for it. If an
update is cut off while PostgreSQL, Caddy or the tunnel may run another
image than `.env` names (`.infrastructure-update` in the install directory), the next run starts
PostgreSQL and Caddy on the images `.env` names before anything else, and the tunnel too when
that update was moving it and its container is still there. If PostgreSQL or Caddy doesn't start
while an automatic update's marker is there, that failure is reported once, as
`failed rollback_failed`, and each hourly run tries again. A tunnel that doesn't start, then or
after a rollback, is only logged, and each later run tries it again until it starts or an update
succeeds; an update that fails in between doesn't end that.

Two kinds of install keep their images, and each update says so in its output. One with
Compose files of its own (an override file in the install directory, or a
`COMPOSE_FILE` entry other than `compose.yaml`, `schema-compatibility.yaml` and
`infrastructure-images.yaml`) keeps them all, because the updater's image file is loaded after
those files and would replace an image they name. The updater's Compose commands load your
own files: the `COMPOSE_FILE` entries in order or, without that line, the override file
Compose loads by default, the first that exists of `compose.override.yml`,
`compose.override.yaml`, `docker-compose.override.yml` and `docker-compose.override.yaml`.
Unlike `docker compose`, which refuses a listed file that is gone,
the updater leaves it out. Your files come after `compose.yaml` and before the two files the
updater manages, so an update or a rollback keeps their settings, such as a custom packs
mount. If the previous version won't start with them during a rollback, the updater starts it
without them and says so; fix them, then run `sudo docker compose up -d`. An own file that
names an image for the app would replace every release, so the updater refuses to install
while one does (Automatic updates shows the reason); `APP_IMAGE` in `.env` names the app's
image. One whose `compose.yaml`
names its own image for a service (anything but the official pin) keeps that service, and the
others still move.

An updater from before it moved the tunnel leaves the `cloudflared` image `compose.yaml` names
for the update it runs. That update also moves the updater to the release's own, so the next
update to a newer release moves the tunnel; [the NAS guide](install-nas.md#updates) says how to take a newer
image by hand before then.

On the one-file Compose install the updater sidecar's own image moves with releases too: the
manifest's `updater_image`, pinned in `.env` as `UPDATER_IMAGE` in the same rename as
`APP_IMAGE`, where `compose.yaml` takes the updater's image from it and your own Compose files
name no other. The updater replaces itself once the update's run has ended, and goes back to
its previous image when the new one doesn't keep running
([The updater sidecar](../deploy/README.md#the-updater-sidecar)). A move that didn't happen (a
failed pull, a digest that doesn't match, an own Compose file that has since let go of the
image) is tried again by the next nightly check that leaves the app on its release, from that
release's signed manifest and only while automatic updates are on, also while an install that
left the nightly channel waits for a stable release; an image that didn't keep
running waits for the next release. The retry adds no result of its own to the night's. While
the updater stays older than the app, the **Automatic updates** tile on the Health page says so.

## The release signing key

The signing key must remain the currently trusted key. A release can't rotate it
automatically, and rolling back never restores an older signing key. If a signing key must
change, verify the replacement through the maintainer's trusted release instructions and
install it explicitly before updating. This is separate from rotating the installation's
encryption key with `rotate-key.sh`.

On an installer install the trusted keys are the files beside `update.sh`. On the one-file
Compose install they are in the updater's image, and a key in the project folder has no
effect: the install trusts the keys of the updater image its `compose.yaml` and `.env` name,
so a changed key arrives with a release's `compose.yaml`
([update by hand](install-nas.md#how-updates-are-kept)).

An image with a release version label requires its signed release manifest and signature,
even when it came from a mirror or a local build, and `--unsigned` doesn't change that. A
request with a `vX.Y.Z` tag (or a nightly's `vX.Y.0-nightly.N`, [below](#nightly-prereleases))
must get an image labelled with that version: a registry tag can
be moved to another image, so a mismatch stops with "The image's version doesn't match the
requested tag. Nothing was changed." Only an image with no release version label (a local or
development build) installs without a signature, and only with `./update.sh --unsigned IMAGE`;
a recovery update still requires a signed release. For a
fork, set `RELEASE_REPOSITORY=owner/repository` in the install's `.env` to the GitHub
repository publishing its signed releases, and install its release signing public key (on the
one-file Compose install, start from the fork's own `compose.yaml`: its updater image is built
with the fork's `deploy/release-signing.pem`). A network outage, missing release assets, an invalid signature or a digest mismatch stops the
update while the current app keeps running: check the reported repository and release,
restore network access or publish the correct signed assets, then retry.

## Nightly prereleases

The project also publishes a nightly prerelease of what is coming next, `vX.Y.0-nightly.N`,
signed with its own key (`prerelease-signing.pem`) and kept for the last 14 nights. Nightlies
are for trying what comes next, not for a gym's live data. An install follows them only when
its `.env` says `UPDATE_CHANNEL=nightly`; without it (or with `UPDATE_CHANNEL=stable`) it
follows stable releases, and any other value makes every update refuse with
`invalid_update_channel` and change nothing. The value is read as Docker Compose passes it to
the app: surrounding spaces, one pair of surrounding quotes, a Windows line ending and, after an
unquoted value, an inline comment (a space, then `#` and the rest of the line; a tab before `#`
doesn't start one) are left
out, so `UPDATE_CHANNEL="nightly"` and `UPDATE_CHANNEL=nightly # trying` are the nightly channel
too. A quoted value ends at its closing quote, and a comment after that (`#` and the rest of
the line) is left out too, so `UPDATE_CHANNEL="nightly" # trying` is the nightly channel; a `#`
before the closing quote is part of the value. A stable install refuses a nightly with
"Nightly prereleases need UPDATE_CHANNEL=nightly." and never trusts the prerelease key.

To opt in on a new server, install with `--channel nightly`
([install reference](install-reference.md#nightly-prereleases)). An existing install whose
updater can't update itself (v1.1.1 and earlier) first updates to the newest stable release,
or installs the nightly's updater by hand
([details](#installs-whose-updater-cant-update-itself)). An existing install opts in
in two steps, in `/opt/plaingym`:

1. add the line `UPDATE_CHANNEL=nightly` to `.env`;
2. copy `prerelease-signing.pem` from its deployment files (the `deploy/` folder of a release's
   `plaingym-deploy-vX.Y.Z.tar.gz`) beside `update.sh`, readable by all (`chmod 644`).

On the one-file Compose install only the first step is needed, in the project folder's
`.env`: the updater's image holds both keys.

Then restart the app (`sudo docker compose up -d`) so its update check reads the channel; the
Health page, the update banner and Settings → Updates name it ("Nightly prereleases" or
"Stable releases"). The app reads the channel from what `compose.yaml` passes it, and an
update never writes `compose.yaml`. On an install whose `compose.yaml` predates that line, the next
update (a night's or one by hand) writes `update-channel.yaml`, which passes the `.env` value
to the app, and lists it in `COMPOSE_FILE`; until that update the app names the stable
channel, though the updater already follows the nightly one. The file stays if you leave the
channel, and then passes `stable`.

On the nightly channel a nightly's manifest is checked only with `prerelease-signing.pem` and
a release's only with `release-signing.pem`; neither key is ever replaced by an update. Each
night the server installs the newest newer release or nightly of the version it runs whose
database migrations are the running image's, so it also takes the next stable minor release
when that ships, and never goes back to a lower version. One that changes the database waits
for you: the Health page says so, and `sudo ./update.sh ghcr.io/plaingym/app:vX.Y.0-nightly.N`
installs it with the usual checks and rollback floor.

A newer one whose manifest is refused (`signature_invalid` or `manifest_invalid`) never
installs: the night passes over it for the newest older one that can install, and after that
update the Health page's automatic updates tile names the refused version and why; when a
newer one changes the database and waits for you, the tile names that one last, also on a
night that refused none. A night whose chosen version is held back (you rolled back from it, or it failed twice),
fails a later check (its image couldn't be downloaded, say) or rolls back names those versions after its own
result the same way: the tile leads with that result, a rollback's retry note included, and names the refused
versions after it. The night stamps all its results before it hands any to the app, so a slow
app never splits them. One whose
signed rollback floor is above the running version is passed over too (`rollback_floor_above`,
which sends no notice), and a later night tries it again from the version it installed. A new major release isn't installed by
the nightly run: the Health page and the update banner offer it as an update to run by hand,
as on the stable channel, once nothing holds back the running major's own update.

To leave the channel, set `UPDATE_CHANNEL=stable` (or remove the line) and restart the app.
The database may already be newer than any stable release, so the server waits for the next
stable minor release and you install that one by hand with `update.sh` when it ships. Until
then each night's run records `waiting_for_stable`, which the Health page's automatic updates
tile shows as healthy ("Waiting for the next stable minor release: this server left the nightly
channel while running …"); the run itself succeeds, since waiting is expected.

## Key rotation and updates

While `/opt/plaingym/.rotate-key.inflight` exists, a manual update fails and the nightly
update skips, both saying that key rotation is unfinished. Run `sudo ./rotate-key.sh` again to
finish the rotation before updating; keep the marker and both keys until it succeeds.
On a multi-gym install the script refuses to run: finish with the commands in
[`deploy/README.md`](../deploy/README.md#rotating-the-encryption-key), which says when to
delete the marker.

* Rotation temporarily revokes the app's database CONNECT privilege and waits up to 30
  seconds for existing sessions to close, refusing if any remain. It never terminates
  sessions.
* A partial rewrite (maintenance exit code 2) or any uncertain failure keeps the app stopped;
  rerun with the same keys in the marker. Rerunning also restores CONNECT after a crash,
  including one after `.env` was already switched.
* Only a definite preflight refusal (exit 3), with no earlier attempt that may have committed
  pages, restores CONNECT and restarts the app with its old key. Repeated clean refusals
  restart it each time so settings can be corrected in the admin; an exit-3 refusal after a
  partial or uncertain attempt keeps the fence and app stopped.
* A refusal that finds a value neither key opens and none under the new key (exit 4) proves
  no attempt committed anything, so it restarts the app too.
* On an install with secret files, the key's file follows `.env` inside the same recovery: a
  run stopped between the two keeps the app stopped and the marker, and the next run writes
  the file before starting the app ([Rotating the encryption key](../deploy/README.md#rotating-the-encryption-key)).

The marker records this distinction durably before each attempt. The one-off command bypasses
the image's normal entrypoint so a retained fence can't block the maintenance connection
needed to finish the rotation. When to rotate, and the full steps, are in
[self-hosting.md](self-hosting.md#rotating-the-encryption-key) and
[`deploy/README.md`](../deploy/README.md#rotating-the-encryption-key).

## Rollback details

`--rollback` selects the previous successful version from `version-history.tsv`, checks it
against every rollback floor recorded since installation, takes another snapshot, and starts
the previous image by its immutable digest. It pins that image in `.env` as
`IMAGE:vX.Y.Z@DIGEST`, the name and digest it was pulled with, so the next start can pull it
again if the image was removed. Its snapshot runs in a separate container, so it works with
the app stopped or restarting, and the same floor check applies before anything changes. The
history records the attempt and outcome; the health page records a successful rollback as a
version change with its source and destination versions.

If an interrupted nightly patch left its marker, `--rollback` first starts the pinned image
and reports that patch's recovery; run `--rollback` again to request a separate rollback. A
failed snapshot leaves an app that was already stopped or restarting stopped. If the previous
image was removed, the updater pulls its saved registry pin and verifies the image ID and
version before stopping the app. An image with no saved registry pin must be pulled by the
owner first. Running it again never goes forward to the version you just left.

The signed release manifest declares the oldest compatible code (the **rollback floor**). If
the previous version is below it, the command changes no app, image pin or history and names
the pre-upgrade snapshot to [restore](restore-reference.md#when-rollback-is-refused).

Keep `schema-compatibility.yaml` with this installation's database. The updater passes its
checked floor to both startup and migration; code below that floor refuses to start. Don't
remove it to bypass a rollback refusal.

Startup also checks the database catalog for unsafe objects. An extension's view
that `app` neither owns nor holds a privilege on is allowed. A view that grants `app` any privilege
(including through `PUBLIC` or on a column) must be owned by `maintenance` and use
`security_invoker`, with no unexpected privileges. See the
[security model](security-model.md#gym-isolation) for the full checks and
[versioning rules](versioning.md#compatibility-from-10) for schema compatibility.

## Updating across a rollback floor

A release's floor can be above your version: a major that breaks compatibility, or a skipped
minor such as 1.2 to 1.4. The update prints that first. Once that release has migrated the
database, your version can't run on it, so `--rollback` refuses and the way back is the
pre-upgrade snapshot.

If such an update fails, the updater stops the new version and checks the database:

* **Nothing was migrated.** The previous version starts again and the attempt leaves no trace
  in the floor. Fix the cause and update again. On a retry after a migrated failure the
  previous version stays stopped, because the earlier attempt already changed the database.
* **The database changed.** The previous version stays stopped. Retry the failed release with
  `sudo ./update.sh IMAGE`, or choose a newer compatible signed release; both work with the app
  stopped or restarting. The updater still verifies the signature, digest and floor. To go
  back, [restore](restore-reference.md#when-rollback-is-refused) the pre-upgrade snapshot
  named beside that option. The floor stays recorded, even though startup failed, and older
  releases stay refused.
* **The database can't be read.** The previous version stays stopped. Start PostgreSQL and run
  `update.sh` again, which also finishes an update that was killed part way.

A newer compatible signed release is one newer than the failed release whose rollback floor is
at or below the failed release, such as a patch of it or the next minor.

### The messages

| What it says | What to do |
| :--- | :--- |
| "Update failed; the previous version stays stopped." | A retry after a migrated update failed. The previous version can't run on the database, so nothing restarts. Read `sudo docker compose logs app`, then follow the next message: retry, or update to a newer compatible signed release. |
| "The failed update changed the database, and … can't run on it." | An update across a floor migrated the database, then failed. Retry the same release with `sudo ./update.sh IMAGE`, or update to a newer compatible signed release, even while the app is stopped or restarting. To go back, [restore](restore-reference.md#when-rollback-is-refused) the snapshot the message names. |
| "Recovery requires … or a newer compatible signed release." or "Recovery requires a release whose rollback floor covers …" | The requested release can't recover this install. Nothing was changed. Use the failed release again or a newer compatible signed release, or restore the snapshot. |
| "The recovery image is missing or incompatible." | The failed release's image is no longer on the server, so forward recovery can't take its snapshot. The app stays stopped. Pull that release's image again and retry, or restore the pre-upgrade snapshot. |
| "The app must be running before an update." and a migrated update is recorded | Retry its release or a newer compatible signed release, as above. |

### Forward recovery

Keep the failed release's image locally. Forward recovery takes its next snapshot with that
compatible image's maintenance command, without starting its server or running migrations
before the backup. These retry snapshots use manual-backup retention, so repeated retries
can't displace the original snapshot from the two pre-upgrade slots. `.schema-recovery`
records the failed release and the snapshot from before the first migration until an update
succeeds. A later failed migration updates the recovery release while keeping that original
snapshot. Failure messages, rollback refusals and the schema guard keep naming that restore
point, including after recovery succeeds and clears the record. While the record exists, a
rollback refusal also names the retry, which keeps the data written since that snapshot. A
retry that changes nothing preserves that record and the existing floor, so it can be tried
again. Don't remove the record or `schema-compatibility.yaml` to force an older image to
start. It doesn't need the obsolete pinned image that can no longer run on the migrated
database.

Every manual release update records the migrations before starting the target, including
updates within the compatibility window. If a failed attempt changed nothing, it closes as
`abandoned` and contributes no rollback floor.
