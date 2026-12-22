<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Automatic updates

The host's `update.sh --patch` installs patch releases each night (`deploy/README.md`, "Automatic patch updates").
The app never holds the Docker socket. This area reports update status and sends owners notices; installation stays on the host.

* **The switch and the window.** `areas/settings/auto-update.ts` keeps them in the gym's opaque `settings` as
  `automaticUpdates: { enabled, revision, windowStart }`; a gym without the key has updates on. `windowStart` is the
  hour the nightly window opens: the window is three hours from the start hour the owner picks in Settings → Updates
  (default 02:00–05:00), in the gym's timezone. Start hours run from 0 to 21, so the window never crosses midnight
  and the host's once-a-night rule can go by the gym's calendar date; a stored value outside that reads as 2. A save
  that omits `windowStart` keeps the stored hour. The switch has its own revision (each save moves it, whichever
  field changed), so saving it neither moves nor checks the gym revision the other settings sections share; a stale
  revision is a `RevisionConflictError` (409). Each change writes `settings.automatic_updates.updated` with
  `enabled` and `windowStart` before and after. It lives with the settings because only `areas/settings` may touch
  the `gyms` table.
* **First observation.** The state reader persists `automaticUpdatesFirstSeen` through the settings service on its
  first read, under a gym-row lock with a system audit event; later reads take no lock. It preserves other settings and both revisions.
  The health tiles share one state read per request; the next request reads again.
* **Routes.** `GET` and `PUT /api/health/auto-update` (`autoUpdateContracts`, owners only through
  `integrations.manage`) read and change the switch and the window's start hour. `available` is false on an install that serves several gyms,
  where no updater runs, and `PUT` answers 409 there.
* **The host's command.** `gym-app auto-update check` prints `restore=…` and, unless a restore holds the install,
  `setup=false` before the setup wizard has created the gym, or `setup=true`, `enabled=…`, `backups=…` and
  `timezone=…` (named as the host's zone files are: an old three-letter name such as `PST` appears as the zone it
  stands for, `America/Los_Angeles`, and any other name in its canonical case), then `window_start=…`; the host asks every hour. `gym-app auto-update record --at --result [--reason] [--from] [--to]
  [--failures] [--down-at] [--trigger request]` stores one attempt as an audit row (`health.auto_update.attempted`, target type
  `auto_update`), refused during a restore; an attempt that updated, rolled back or failed gets a second row
  under `health.auto_update.changed`, so the last change is found however many checks follow it. A replayed
  report (an instant already among the latest attempts) stores nothing new. Concurrent reports for one gym
  serialize on a per-gym transaction advisory lock (`gymAdvisoryLocks.autoUpdateRecords`), taken before the replay read; it locks
  no row, so the gym's other writes don't wait on it. Exit 2 means the input is invalid,
  which the host drops rather than retries. One exception: an app older than the reason (after a rollback)
  refuses `infrastructure_check_failed` and `infrastructure_failed`, so the host sends that result or notice
  once more with the reason it replaced (`image_check_failed`, `startup_failed`).
  `autoUpdateAttemptSchema` accepts each result only with the facts it can know: `up_to_date` the running
  version, `updated`, `rolled_back` and `failed` both versions and (for the last two) a reason, `skipped` a reason.
  `failures` (rolled back, failed, or a `repeated_failure` skip, which needs at least 2) is how many automatic
  attempts at the target release have failed; `downAt` belongs only to `rolled_back` with `rollback_failed`, the
  recovery from a failed rollback, and is when the update stopped the app.
  Single-gym installs only. It is registered in `cli/index.ts`.
* **Owner notices.** After recording a rolled-back or failed attempt, or a release skipped as `signature_invalid` or
  `manifest_invalid` (not `rollback_floor_above` or `release_key_copy_failed`), the command resolves the gym's SMTP
  configuration through `createSmtpResolver` and sends each owner a separate notice outside transactions,
  written in that owner's own language, else the gym's, with the gym country's formats.
  Durable per-attempt, per-recipient delivery keys prevent accepted or uncertain sends from repeating (a refusal's
  key names the refused version and reason instead of the attempt, so the host's nightly report of it emails once,
  and a later different refusal of that version emails again), and one
  owner's failed send doesn't stop the others; definite non-sends exit 3 and leave a separate host notice pending for retry. The host records with
  `--notice deferred`, drains results, then runs `gym-app auto-update notice` with the same attempt flags.
  Retrying a notice never writes an attempt or changes the tile. An unsent failed-rollback notice is
  superseded by the recovery notice for the same outage before any notice is sent. Other notice errors
  exit 3 for retry only when an SMTP, owner or settings lookup fails with a temporary database or connection
  error. Invalid local settings, corrupt gym settings, transport construction and rendering errors are logged
  without retrying; uncertain sends exit 0. Unreadable gym SMTP settings fall back to the install's SMTP, or
  skip sending if neither is available.
  The host attempts each queued notice once per run after recording results. These staff notices are exempt from
  `memberEmailsEnabled`, as classified in the go-live inventory. No SMTP means no email. Times in a notice,
  including a recovery's outage, use the gym's timezone.
* **The tile.** `createAutoUpdateHealthProvider` reads the switch, the latest attempt and the last change. Off, or no attempt yet:
  not set up. Up to date or updated: healthy; an update by hand to a release records `updated` once it finishes
  (as `--rollback` does), so the tile shows it at once. Rolled back: warning. Failed (the rollback failed too): error.
  A recovery from a failed rollback (warning) says the site was down from `downAt` until the attempt's time. A
  rolled-back or failed attempt with `failures` 1 says the next night tries the release again; from 2, that
  automatic updates wait for a newer patch (`--patch --now` retries it), and the later `repeated_failure` skips
  say the same. When the last change isn't the latest attempt, the message adds it: "Last update: v1.2.3 → v1.2.4
  on …", or the last attempt that was rolled back or failed. Attempts recorded before the latest `restore.completed`
  are ignored (they came from the server the backup was taken on), and the grace for a first check starts at the
  restore. The web tile labels the versions for the result (running, previous and updated, or tried version) and
  hides a version the attempt has none of.
  Skipped: a warning, or an error when the release itself was refused (bad signature, digest or manifest, or a
  patch that changes migrations); a night skipped while the switch was off reads as not set up once it is back on,
  and `waiting_for_stable` is healthy with its own text (the update banner still names it as what holds updates back).
  A nightly run that rolled back, was held back or failed a later check reports the newer versions it refused
  (or held for a database change) as later `skipped` results from the same running version, seconds apart. The
  tile reads them as one run (`recentAttempts`, each within five minutes of the one before): it leads with the
  run's own result, its retry or held note included, names the refused versions after it, and takes the most
  severe status. The tile's details (result, versions and time) describe that lead result too. The update banner
  still explains the latest, the newer refused version. Refusals after an update
  name the new version as the running one, so they stand alone beside the "Last update" line.
  After 50 hours without a check, a warning names the timer, or with `UPDATER=sidecar` says to check the updater
  container and its log; an existing error retains its status and cause
  with that stale note appended. The time uses the gym's timezone. An install with no attempts gets the
  same warning 50 hours after its first observation. The message carries the reason
  (`locales/en/health/auto-update.json`).
* **Check-in.** Each `check` keeps when the updater asked as `automaticUpdatesCheckedInAt` in the gym's settings
  (`recordCheckIn`, after the answer is printed; a failure to keep it changes neither the answer nor the exit, and a
  statement that waits two seconds for a lock is given up, since the updater waits for the command to exit). The
  updater container asks every few minutes, so a stored time under half an hour old stays and nothing is written; as a
  sign of life, like a kiosk device's last-seen time, it writes no audit row and moves no revision. With
  `UPDATER=sidecar`, the tile adds a warning once the container hasn't asked for 24 hours (`checkInAfterHours`), also with
  the switch off, since Update now waits for the same container; an error stays an error, and the 50-hour stale text,
  which already names the container, stands alone. The day counts from the latest of the kept check-in (before the first,
  the install's first observation), the latest reported attempt and a restore. An app up for less than ten minutes
  (`checkInGraceMs`, the process's uptime) doesn't warn yet: after the whole server was off for a day, the container's
  first checks can find no app, and it asks again a few minutes later. A server with its own timer gets no such
  warning.
* **Project folder.** The updater container adds `--folder loose` or `--folder closed` to `check`: whether the group or
  others can write in the project folder, whose `compose.yaml` and `.env` decide what the server runs. `recordCheckIn`
  keeps it beside the check-in as `automaticUpdatesFolderWritable`, a change at once, also without an audit row. While it
  is true, the tile on a server with `UPDATER=sidecar` adds a warning (`tile.folderWritable`), with the switch off too; an
  error stays an error, and no update waits for it. A `check` without the flag leaves what is stored.
* **Updater behind.** The updater container also adds `--updater vX.Y.Z`, the release its own image came with. While that
  is older than the running app, `recordCheckIn` keeps it as `automaticUpdatesUpdaterBehind` (the version, and since when),
  a change at once and without an audit row; a check from a current one clears it. After an hour
  (`updaterBehindAfterHours`: the container's own move follows an update within minutes) the tile on a server with
  `UPDATER=sidecar` adds a warning (`tile.updaterBehind`), whatever held the move back, one of the install's own Compose
  files included, and with the switch off too. A version that isn't a release or a nightly can't be compared and says
  nothing.
* **Server steps.** The messages listed in `sidecarKeys` (`auto-update.ts`) name a step on the server, and each has
  a second text for `UPDATER=sidecar` (`*.sidecar.*`), which names Update now, the updater container's command
  (`docker compose exec updater plaingym-updater patch --now`) or the NAS guide's step instead. The tile, the
  update banner's hold reason and the owner notices all choose it. That includes `reason.rollback_failed`
  (the host's `sudo docker compose ps`), the release key copy's refusals (the host's "install directory") and
  `hold.badRepository`. The banner's stale-check text on a server with its own timer (`hold.stale`) leaves the timer
  command to the updating guide the banner links; the tile keeps the command.
* **Channel and pending request.** The messages in `nightlyKeys` speak of patch releases, so on the nightly channel
  (`UPDATE_CHANNEL=nightly`, which installs any newer release of its major that doesn't change the database) each has
  a `<section>.nightly.*` text (`held.sidecar.nightly.*` where both apply); the up-to-date tile there says the version
  is the newest release of its major version there (the updater never looks past it). `hold.badRepository` has both
  (`hold.sidecar.nightly.*`). While an Update now request is pending, `pull_failed`, `release_key_copy_failed`,
  `snapshot_failed` and `manifest_unavailable` use a `<section>.pending.*` text with no promise of a nightly retry, since the updater's
  next check ends the request and the nightly run never installs a minor or major release. `stepMessage` picks the
  text for the install: the variants that exist for the key (sidecar, nightly, pending, in that order), falling back
  to the one without the last variant when no combined text exists.
* **Update now.** Where the updater container installs updates (`UPDATER=sidecar`, read once when the routes are
  created; `auto-update.ts`, `updaterMode`), `POST /api/health/auto-update/request` (owners, `integrations.manage`) stores an
  owner's confirmed request for the version the update check offers (`offeredUpdate`: on the stable channel the latest
  release, on the nightly channel a newer major's release over the running major's newest; never one that isn't newer,
  and nothing while the check is off or hasn't answered). Any other version, a host updater or a multi-gym install
  answers 409. `POST /api/health/auto-update/request/cancel` withdraws it. `areas/settings/auto-update.ts` keeps it
  in the gym's `settings` as `automaticUpdateRequest: { revision, pending, last }` with its own revision (a stale one
  is a 409), never in audit rows; each request and cancel writes an audit event (`settings.automatic_updates.update_requested`,
  `…update_request_cancelled`), and nothing reads them back. `GET /api/health/auto-update` adds `updater`, `offer`
  (only for the updater container), `request`, `lapsedRequest`, `lastRequest` and `requestRevision`. While a pending request's version is
  one the running version already reached, both `request` and `lastRequest` are null there. `request` and `lastRequest`
  (and in the tile) carry `requestedByName`: who asked, read from the gym's current staff after the request
  (`namedRequest`, through the staff directory's `names`: profile name, else the sign-in name on a one-gym install,
  else the email), or null for a user with no staff role in the gym ("a removed staff member"); nothing new is stored,
  and `request()`, which `check` and the updater path use, reads no names. `check` prints `request=<version>`
  last while one is pending and the app's own version (`APP_VERSION`) is older; once the app runs that version or a
  newer one, however it got there (an update by hand, a restore that brought an old request along, a newer nightly
  patch), `check` leaves the line out and ends the request as `updated` (`settleRequest`). A `record` made after the
  request whose attempt leaves the server at the version or past it (an update to it or a newer one, or a check, skip or
  rollback whose running version is at or past it) ends it as `updated` too; one of `rolled_back` or `failed` for that
  version ends it so. Each keeps the result as `last` (`settings.automatic_updates.update_request_finished`). So does a
  `skipped` record of it with `--trigger request` (only `record` takes the flag, once, and only as `request`): the
  updater sidecar's `update.sh --request` refused the version (`not_offered`, a version that isn't a newer release of
  the channel, `rollback_floor_above`, `manifest_unavailable` and the like), and the request ends as `failed` instead
  of being asked for again at every check. A `not_offered` refusal of a version the server already runs or has passed
  (a nightly run got there after Update now read the request) ends it as `updated` instead, and the tile reads it as
  healthy. For Update now's refusals the `pull_failed`, `rollback_floor_above`, `release_key_copy_failed`,
  `snapshot_failed` and `manifest_unavailable` texts say to ask again from Settings → Updates (`reason.updateNow.*`), since no nightly run retries them; the nightly run's
  keep their own, and so does any reason while a new request is pending. A nightly run's skip of the version, which carries no trigger, leaves it. The app never acts on a
  request: the updater checks it against the signed release manifest itself. A pending request lapses 24 hours after it
  was made (`requestLapsed`, worked out on each read; nothing is written): `check` leaves it out, `GET` answers
  `request` and `lastRequest` null, so Settings → Updates offers Update now again, and with `UPDATER=sidecar` both
  that page (`lapsedRequest` in the same answer) and the tile (`tile.requestLapsed`) say it lapsed, until an owner
  dismisses it on that page (the same cancel route), a new request replaces it or the server reaches its version. The tile appends the pending request
  (not one the running version already reached), or names the finished one, each with who asked and when, while the attempt that finished it is the
  one it shows.
* **Update banner.** A transient skipped attempt holds the patch banner only after two consecutive distinct
  transient skips. A good check resets that sequence. The banner uses an attempt's target when it is newer
  than the cached release, and warns when `RELEASE_REPOSITORY` is invalid, including dot-only path segments. With
  `UPDATER=sidecar` the banner and the update tile name the version Update now offers (the cached release, never a
  newer attempt target) and point a minor or major release, and a held patch, to Update now in Settings → Updates
  instead of the updater on the server. A held patch keeps the by-hand step while the updater has gone quiet (Update
  now waits for that updater too) and on the nightly channel while a newer major is out (Update now offers the major).
  A skip for a database change holds the banner for any newer version while the server still runs the version that
  attempt started from; other attempts hold only the release they were about.
* **The update channel.** `UPDATE_CHANNEL` (Compose passes it from `.env`, default `stable`; `updates.ts`,
  `updateChannel`) is what the install follows; `nightly` also takes the nightly prereleases `vX.Y.0-nightly.N`
  (`deploy/README.md`, "Following nightly prereleases"), and a value the app doesn't know reads as `stable` (the
  host's updater refuses it and reports `invalid_update_channel`). Nightlies are not for a gym's live data. On
  `stable` the check reads the latest release (`releases/latest`), as before, and never offers a nightly. On
  `nightly` it reads `GET /repos/OWNER/REPO/releases?per_page=100` instead and offers the newest release or nightly
  of the running major that isn't a draft: a nightly only when GitHub marks it prerelease, a release only when it
  doesn't. Versions order as the host's updater orders them (`compareVersions`: `v1.0.9 < v1.1.0-nightly.1 <
  v1.1.0-nightly.10 < v1.1.0`). There the updater takes every newer version of the major by itself unless it
  changes the database, so the banner shows only one it held back, such as a `migrations_changed` skip, which
  waits for `update.sh IMAGE` as a new minor release does; `no_prerelease_key` is a nightly install without
  `prerelease-signing.pem`. The update details and `GET /api/health/auto-update` carry `channel`; the Health
  page's tile, the banner and Settings → Updates name it ("Nightly prereleases" or "Stable releases", and a
  response without it as stable). Leaving the channel (`UPDATE_CHANNEL=stable`) waits for the next stable minor
  release, since the schema may be newer: while the install still runs a nightly, each night records
  `waiting_for_stable`, which the tile shows as healthy.
