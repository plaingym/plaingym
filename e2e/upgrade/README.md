<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Historical database upgrades

Run from a full clone using the pinned Node version, Docker Compose and Chromium:

```sh
pnpm install --frozen-lockfile
pnpm --dir e2e install --frozen-lockfile
pnpm --dir e2e exec playwright install chromium
node --test e2e/upgrade/*.test.mjs
node scripts/release/build-image.mjs plaingym:upgrade-check
node e2e/upgrade/run.mjs plaingym:upgrade-check
docker image rm plaingym:upgrade-check
```

The Upgrade workflow runs on release tags, manually, and when this suite, database
code, the migrate command (`apps/server/src/cli/restore*`), container scripts, the
Dockerfile, Postgres role setup, production Compose configuration, secret reader, the
secret files' reader and init (`gym-app init`), the installer and host scripts, or
health providers change. Results, dump sizes, per-table counts and SHA-256 checksums,
timings, and phone/desktop screenshots are in `e2e/coverage/upgrade/`.

| Internal gate | Commit | Migrations |
| --- | --- | ---: |
| G3 / v0.1 | `f7e2b17e830497d5083d41dc40f2e4097e6cbf24` | 2 |
| G4 / v0.2 | `f197d5a421aab522aad7299ba632b9fee037ba4b` | 4 |
| G5 / v0.3 | `d9b4445d525a1efa9e7673afa13c9dff51f40bda` | 9 |
| G6 / v0.4 | `e13f8cee4cd33f6b2b36489f7ca48325628f8604` | 16 |

These milestones had no release tags. G3 is the foundation integration's final
commit, G4 includes the install QA at the members-and-mat gate, G5 includes the
billing demo's final waiver-upload fix, and G6 is the full-demo gate's checked commit.

Each run reads the migrations and Drizzle schema metadata from these exact commits,
checks that their SQL and journal entries remain unchanged, and inserts a connected
dataset covering every historical table with constraints enabled. It generates a
custom-format dump below 3 MiB; no binary dump or credentials are committed or kept
in artifacts. Every gate's source Postgres and volume are removed before restoring
into a fresh cluster. Current production migrations, catalog checks and RLS setup
run twice. Original columns and row counts must survive unchanged (except explicitly
reviewed contract removals and backfills described below), including
members, households, invoices, payments, signatures and audit events. The migration
command also intentionally rewrites `v1` secrets to `v2`: the QR,
SMTP and Stripe configurations' ciphertext is excluded from row checksums, and the production secret reader
must prove identical plaintext and the expected envelope version before and after
migration at every gate. SMTP and Stripe contain valid configuration objects with
random test credentials; the SMTP hostname is deliberately unreachable. Its health
tile reads configuration and test history without contacting the host, and must be
healthy. An existing `v2` envelope must remain byte-for-byte unchanged. A second
migration must preserve every envelope too. The report names each verified column
and checksum exclusion without retaining plaintext or ciphertext. The current image
then starts and an owner reads the dashboard, member, invoice, waiver signature and
health pages at 360 and 1280 px; `/healthz` must be green. Health tiles must be present
and none may report `error`; there is no fixed tile count. Optional, unconfigured
integrations can report their normal health-page setup notices.

The expand check reviews every migration since G3. Drops, renames, truncation,
deletion, and column type changes fail; constraint and index replacement and
additive backfills are allowed, including `ON CONFLICT DO NOTHING/UPDATE` and
triggers with `EXECUTE FUNCTION/PROCEDURE`. Procedural `DO` blocks and dynamic
`EXECUTE` remain rejected. Reviewed contract steps are listed by exact migration
tag in `contractExceptions` in `history.mjs`, with the full SQL file's SHA-256 and
a review reason explaining the compatibility window. Comments and ordinary and
`E''` escape strings are tokenized; dollar-quoted bodies remain visible to the
destructive checks without letting their apostrophes hide later statements.
A line comment ends at a newline or carriage return, as in PostgreSQL, and quoted
identifiers are kept with their non-word characters replaced, so a space or
semicolon in a name can't hide a statement from the checks.
Unbalanced quotes or block comments fail closed, including in listed exceptions.
The list starts empty:
no migration in this chain needs an exception. A changed file hash fails closed;
an exception for one tag cannot authorize another migration.
A contract entry can also declare `removedColumns: [{ table: 'members', column:
'retired_label' }]`. Only entries applied after the gate exclude those exact
table/column pairs from the upgrade and second-migration checksums. All gate
columns are still checksummed before migration and checked through dump/restore;
retained columns and every table's row count are checked before and after the
upgrade, and each listed column must be gone after the migration, so a wrong
entry can't silently hide a retained column. The report keeps the full `fingerprints`, the comparable
`upgradeFingerprints`, and `contractExclusions` with each migration tag and review
reason. A removed column not named here still fails the upgrade check; other
contract changes (such as dropping a table) need a separate fixture/check review.
A backfill that rewrites historical values is listed by exact migration tag in
`backfillExceptions`, with the SQL file's SHA-256, a review reason, and
`rewrittenColumns: [{ table, column, check }]`, where `check` is one SQL query
returning a boolean. It still passes the expand check. For gates before it, only
those table/column pairs are left out of the upgrade and second-migration
checksums (every row count stays checked), and each `check` must return true after
both migrations. `0054_operator_api` is listed: it sets `gym_domains.verified_at`
on every hostname without one. The report lists each as `backfillExclusions`. A
backfill not listed here fails the upgrade check when it changes a fixture row.
The runner appends a column-dropping migration to a temporary copy and proves the
same check rejects it. A disposable reviewed exception also exercises the real
fingerprint SQL against a temporary table at each gate: the named column is
checksummed before the step and reported until it is dropped, the drop passes, and
retained-column mutations and row removals remain detectable.
This guard supplements the real data checks; it does not
prove old application code accepts every new value or constraint. The release
workflow's previous-minor image smoke test covers that separate promise. Before the
first published release, that smoke test reports that there is no previous image.

Every gate gets a unique Compose project, ports 80 and 443 on `E2E_LOOPBACK` (default
`127.0.0.1`), and bounded commands and cleanup. Keep an assigned loopback address;
use a different loopback address for concurrent runs. Port 443 keeps the browser's
Origin equal to the production single-gym origin.
The visitor request budget is raised to the End-to-end stack's value for repeated
page walks; every page API request must still succeed.
Chromium fails every request in flight with `ERR_NETWORK_CHANGED` whenever the
host's network addresses change. Starting a gate's stack adds a bridge and veth
interfaces whose IPv6 link-local addresses finish duplicate address detection
after `compose up --wait` returns, so the runner starts each gate's browser only
once no host address is tentative and no link or address changed for three
seconds, and closes it before the stack goes down. Tentative addresses whose
duplicate address detection failed (`dadfailed`), and those on an interface
without carrier (an idle bridge), never finish, so the wait leaves them out.
When the tentative address check itself fails, the wait still holds for the
quiet period and the report says `tentative: 'unknown'`. The wait lasts at most 30
seconds; after that, or without the network monitor (off Linux, or when `ip`
is missing or stops), the walk starts anyway and the gate's report says why
(`settled: false` and a `reason`). The monitor runs under `timeout`, so a runner
killed by a signal leaves it running at most two hours. On Linux it logs
the host's link and address changes beside its own steps in
`network-events.log`, and each gate's report gives the wait and the changes seen
during its walk. Should one still happen, explicit fixture
GETs (including the initial `/healthz` navigation), sign-in and page loads share
one helper and retry `ERR_NETWORK_CHANGED` once; the report lists each retried
request. The initial `/healthz`
navigation, and no other request, also retries `ERR_CONNECTION_CLOSED`, at most
twice. The helper
checks both rejection text and request events, including events delivered just
after a fetch rejects.
Sign-in is the only POST allowed to retry; page reloads are allowed only when
every new failure is an eligible transport error. All page assertions wait up to
15 seconds, including the one for the loaded page's API requests to end. When a new
document replaces the page, the walk stops waiting for the old one's requests, which
may never report an end; their reported failures still count. Each failed URL and
method must subsequently succeed, and the report records recovered requests.
An HTTP error, timeout, another transport error, or an unrecovered request fails.
The runner removes its containers, volumes and networks on success or failure and
reports anything left. At startup, before its first gate, it also sweeps any leftover
`plaingym-upgrade-*` Compose projects and temporary folders older than two hours. The
caller owns the image passed to it; the workflow removes
the image it builds. Never point this harness at an existing installation.

## Installer installs

`installer.mjs IMAGE` checks that an install made by the previous release's own
installer moves to the new image and back
([Secret files](../../deploy/README.md#secret-files)). The previous release is the
newest `vX.Y.Z` tag merged into HEAD other than one HEAD carries (`PREVIOUS_RELEASE`
names another); its image is `ghcr.io/plaingym/app:vX.Y.Z`. The Upgrade workflow runs
it as its own job, on Ubuntu 24.04 with passwordless sudo:

```sh
node scripts/release/build-image.mjs plaingym:installer-check
node e2e/upgrade/installer.mjs plaingym:installer-check
docker image rm plaingym:installer-check
```

It runs that release's `install.sh` from `git archive`, as root, with real Docker.
Stubs on `PATH` stand in for only what would change the machine or needs public DNS:
`apt-get`, `ufw`, `systemctl`, the swap commands, `getent` for `gym.localhost`
(answered with `E2E_LOOPBACK`, where Caddy publishes ports 80 and 443) and `curl`,
which trusts Caddy's local CA for the installer's public checks. Host setup still
writes `/etc/apt/apt.conf.d/20auto-upgrades`, so run it only on a disposable
machine. An S3 stand-in (versitygw) runs beside the install on its `database`
network, as `s3`. It isn't an own Compose file: the previous release's updater
refuses to update an install that has one. Then it:

1. completes setup through the API, with backups to the stand-in, and takes a backup;
2. moves the install to IMAGE with that release's `update.sh --unsigned`, and
   installs this checkout's host files, as a signed release's update does. The
   updater pulls the image it is given by a semver tag, so IMAGE is pushed to a
   throwaway registry on the daemon's loopback as `v0.0.0-installer-ID`;
3. runs this release's `update.sh`, whose expand step writes the secret files from
   `.env`, and restarts the app: each file equals its `.env` value with the init's
   owner and mode, the app gets the five files read-only and never PostgreSQL's,
   and the newest backup passes `snapshot-check`, which opens the backup settings
   with the key the app reads (only the newest: retention keeps one snapshot an
   hour, so each new one prunes the one before);
4. rotates the key with `rotate-key.sh`, checks the files and the backup taken
   before it again, and takes a backup under the new key;
5. rolls back with `update.sh --rollback`: the previous release starts and opens
   that backup;
6. updates to IMAGE again and checks the files and the newest backup once more.

It removes the stand-in, the registry, its Compose project's containers, volumes and
networks, its files, the tag, and the previous image unless it was already there.
