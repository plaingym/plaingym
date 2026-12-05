<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Update by hand

Use this page for a minor or major release (the "Update available" banner), for a patch
that didn't [install itself](updating.md), and to go back to the version you ran before.
It takes about 10 minutes, and the gym is unavailable for part of that time.

You run these commands on the server over SSH ([how to log in](install.md#3-log-in-to-the-server)).

## Before you update

1. **Check backups.** The updater takes a backup first and refuses to go on without one.
   The admin's **System health** page should show a recent successful backup; if not, set
   backups up in **Settings → Integrations**.
2. **Keep your backup private key and a copy of `/opt/plaingym/.env`** somewhere off the
   server. If an update goes wrong beyond repair, they are what a [restore](restoring.md)
   needs.
3. **Choose a quiet time.** The app is stopped while the backup runs and the new version
   starts.
4. **Note the version you run now.** The **System health** page shows it. Keep its image on
   the server until you are sure of the update: it is what a rollback goes back to.
5. **Check the release signing key (hand-made Compose installs).** `update.sh` verifies every
   release with the trusted public key at `/opt/plaingym/release-signing.pem` and changes
   nothing without it. If you installed with Docker Compose by hand and that file is missing,
   copy the trusted `release-signing.pem` from the deployment files for your release source to
   `/opt/plaingym/release-signing.pem`. Take it from the deployment files of the release you
   installed from, or check it against the key your release source publishes, not from the
   update you are about to apply. A fork installs its own key and sets `RELEASE_REPOSITORY`
   ([the release signing key](update-reference.md#the-release-signing-key)).
6. **Read the release's notes** on the [releases page](https://github.com/plaingym/plaingym/releases).
   A release whose "Upgrade notes" name manual steps needs them done as well.

## Update

On the server, with the version you are updating to in place of `vX.Y.Z`:

```sh
cd /opt/plaingym
sudo ./update.sh ghcr.io/plaingym/app:vX.Y.Z
```

The argument is an explicit version tag, or a `sha256` digest, for your server's CPU.
`latest` is refused. The script:

1. checks the release's signature and pulls the new image while the app keeps running;
   if the release's rollback floor is above your version, it says so first
   ([what that means](update-reference.md#updating-across-a-rollback-floor));
2. stops the app and takes a pre-upgrade backup, encrypted to your backup key;
3. starts the new image, which applies its database migrations before it reports healthy;
4. installs the release's updated host scripts ([details](update-reference.md#host-files));
5. records the new image in `.env` only once the new version is healthy.

If you ask for the image you already run, it prints "Already on the requested image." and
does nothing else. A `vX.Y.Z` tag must get an image labelled with that version (a registry
tag can be moved to another image), and a labelled image is always verified against its
signed release. An image with no release version label, such as a local build, has no
signature to check: it installs only with `sudo ./update.sh --unsigned IMAGE`, which never
skips the checks of a labelled image. A forked install sets `RELEASE_REPOSITORY` first
([install reference](install-reference.md#behind-a-proxy-or-a-fork)).

## After the update

* Open **System health** and check the running version, the last backup and that nothing is
  failing. When automatic updates are on and you installed a release, **Automatic updates**
  shows this update as the last one.
* Sign in as staff and as a member to confirm the admin and the portal load.
* Keep the previous image while you may need to roll back.

## If it stops

The updater says what happened. Most stops change nothing, and the old version keeps
running or is restarted; the exception is a failed update that already changed the
database (last row), which leaves the app stopped.

| What it says | What happened | What to do |
| :--- | :--- | :--- |
| "Backups are not set up: set them up in Settings → Integrations, then run the update again" | Nothing was changed; the current version was restarted. | Set up backups, run the command again. |
| "The pre-upgrade snapshot failed (reason above). Nothing was changed; the current version is restarting." | The backup failed (bucket unreachable, credentials changed). The line above says why. | Check the bucket and its keys under **Settings → Integrations**, and `sudo docker compose logs app`; run again. |
| "Update failed; restarting the previous image." | The new version didn't start or didn't pass its health check. | Unless the next line says the failed update changed the database (last row), the old version is back. Read `sudo docker compose logs app` for the reason before trying again. |
| "An update, key rotation or installer run is running." | An update, a key rotation or a re-run of `install.sh` is in progress (each takes the same lock). | Wait for it to finish, then run the command again. |
| "The image's version doesn't match the requested tag. Nothing was changed." | The image the tag now names carries another version, or none: the tag was moved. | Check the tag on the releases page and ask for the release by its tag or digest from there. Don't install it with `--unsigned`. |
| "This image has no release version label, so its signature can't be checked. …" | The image isn't a release (a local or development build). An updater too old for the release (v1.1.1 and earlier) says this about a nightly too. | If you built or trust it, run `sudo ./update.sh --unsigned IMAGE`; for a nightly or other release, see [below](#when-the-updater-is-too-old-for-the-release); otherwise update to a release. |
| "This updater doesn't understand vX.Y.Z, so it installed the update.sh and lib.sh of vX.Y.Z from its signed release, and runs them now." | The release is newer than your updater understood, so the updater updated itself from the signed release and goes on with the update. | Nothing; if the update then stops, the old updater is put back ([details](update-reference.md#how-the-updater-updates-itself)). |
| "This updater (from …) doesn't understand …" | The release's version label or manifest is newer than the updater, and it couldn't update itself from that release (the rest of the line says why). Nothing was changed. "From an image with no release version label" means the updater doesn't know its own release: its `lib.sh` came from a source checkout or a release from before releases recorded it there, and the running image has no release version label. | Check network access and the release, then retry. If its updater can't take it either, update to a release the updater understands first. When the updater doesn't know its own release, install the release's own updater [by hand](#when-the-updater-is-too-old-for-the-release). Don't use `--unsigned`. |
| "Could not write .env; the update was not applied." | The new pin couldn't be written (often a full disk). `.env` keeps the previous pin, and the previous image restarts unless the next row's message follows. | Free some disk space (`df -h`), then run the update again. |
| "Could not rewrite .env (is the disk full?), so … stays stopped." | A failed update couldn't take its schema guard down; `.env` is unchanged. | Free some disk space, then run `sudo ./update.sh` with the same image again: it finishes the failed update and starts the previous version. |
| "Could not write the schema recovery record (is the disk full?), so … stays stopped." | A failed update changed the database, and its record of how to recover couldn't be updated; the previous record is kept. | Free some disk space, then run `sudo ./update.sh` with the same image again: it records the failed update and prints the message in the last row. |
| "The app must be running before an update." | The app is stopped. | Read `sudo docker compose logs app`. If the current release will not start, `sudo ./update.sh --rollback` (below). |
| Anything about a rollback floor, "Update failed; the previous version stays stopped.", "The failed update changed the database", "Recovery requires …" or "The recovery image is missing or incompatible" | The update changed the database and then failed. | Follow [the rollback floor section](update-reference.md#updating-across-a-rollback-floor): retry the same release, or update to a newer compatible one, or [restore](restore-reference.md#when-rollback-is-refused) the backup the message names. |

## When the updater is too old for the release

The updater that runs is the one installed with your current release. From the release
that brought it onwards, it updates itself when a release is newer than it understands
([how](update-reference.md#how-the-updater-updates-itself)). One from before that
(v1.1.1 and earlier: `grep -c self_update /opt/plaingym/update.sh` prints `0`) can't, and
reads a nightly as an image with no release version label. Don't install it with
`--unsigned`: that skips the release's signature. Either update to the newest stable
release first (then switch to nightlies, if that is why), or install the release's own
updater by hand, checked against its signed manifest. For release `TAG` (such as
`v1.2.0-nightly.3`), on the server:

```sh
mkdir ~/updater && cd ~/updater
base=https://github.com/plaingym/plaingym/releases/download/TAG
curl -fL -O "$base/release-manifest.txt" -O "$base/release-manifest.txt.sig" -O "$base/plaingym-deploy-TAG.tar.gz"
# A nightly verifies with prerelease-signing.pem, a release with release-signing.pem: "Signature Verified Successfully".
openssl pkeyutl -verify -pubin -inkey /opt/plaingym/prerelease-signing.pem -rawin \
  -in release-manifest.txt -sigfile release-manifest.txt.sig
grep -E '^(deploy_archive_sha256|host\.update\.sh|host\.lib\.sh)=' release-manifest.txt
sha256sum plaingym-deploy-TAG.tar.gz
tar -xzf plaingym-deploy-TAG.tar.gz deploy/update.sh deploy/lib.sh
sha256sum deploy/update.sh deploy/lib.sh
```

Each `sha256sum` must print the digest the manifest gives for that file (after `sha256:`).
If one differs or the signature doesn't verify, stop. Otherwise keep a copy of the old pair
and install the new one, then run the update as usual:

```sh
sudo cp /opt/plaingym/update.sh /opt/plaingym/lib.sh ~/updater/
sudo install -m 700 deploy/update.sh /opt/plaingym/update.sh
sudo install -m 644 deploy/lib.sh /opt/plaingym/lib.sh
```

If that update fails, put the copies back yourself
(`sudo install -m 700 ~/updater/update.sh /opt/plaingym/update.sh` and the same with
`-m 644` for `lib.sh`), so the updater matches the release you run.

## Roll back to the previous version

If the new version runs badly, go back:

```sh
cd /opt/plaingym
sudo ./update.sh --rollback
```

The updater picks the previous successful version, takes another backup, and starts that
image. It also works when the app is stopped or restarting. Running it again goes back one
more version; after an update it can go back at most two versions, since older images are
removed. To go forward again, update to that release.

If the previous version is older than the release's **rollback floor** (it can't run on the
database any more), the command changes nothing and names the pre-upgrade backup to
[restore](restore-reference.md#when-rollback-is-refused). A restore is also what you need
when the data itself is damaged. [versioning.md](versioning.md) explains the compatibility
window.

After a rollback the nightly update skips the release you left; a newer patch installs by
itself.
