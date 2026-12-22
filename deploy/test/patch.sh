#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises `update.sh --patch` with Docker, curl and date fixtures and real Ed25519 signatures: patch selection,
# signature and digest checks, the owner's setting, a skipped snapshot, rollback, the nightly window, and results
# kept until the app can record them. Needs root, OpenSSL 3, flock and tzdata (a disposable Ubuntu 24.04 is fine).
set -eu
umask 077
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# Recovery must work before lib.sh is safe to source; keep both self-contained copies and inventories aligned.
# shellcheck disable=SC2016
python3 -c '
import fnmatch, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
scripts = [(root / name).read_text() for name in ("update.sh", "rotate-key.sh")]
blocks = [re.search(r"(?ms)^bootstrap_recover\(\) \{.*?(?=^# shellcheck source=deploy/lib.sh)", text).group() for text in scripts]
assert blocks[0].replace("$ROOT/update.sh", "$ROOT/SCRIPT") == blocks[1].replace("$ROOT/rotate-key.sh", "$ROOT/SCRIPT"), "Bootstrap recovery copies differ"
lib = (root / "lib.sh").read_text()
files = re.search(r"(?m)^host_files=\x27([^\x27]+)\x27", lib).group(1).split()
units = re.search(r"(?m)^host_units=\x27([^\x27]+)\x27", lib).group(1).split()
block = blocks[0]
assert re.search(r"for bootstrap_file in (.*?); do", block).group(1).split() == [f for f in files if f != "release-signing.pem"], "Bootstrap host files differ"
assert re.search(r"for bootstrap_unit in (.*?); do", block).group(1).split() == units, "Bootstrap units differ"
def modes(text):
    return re.findall(r"([^\s;)]+)\) (?:echo |bootstrap_mode=)(0[0-7]{3})", text)
def mode(entries, name):
    return next(value for patterns, value in entries if any(fnmatch.fnmatchcase(name, p) for p in patterns.split("|")))
canonical = modes(re.search(r"(?m)^host_mode\(\).*", lib).group())
bootstrap = modes(re.search(r"case \"\$bootstrap_file\".*?esac", block).group())
for name in files:
    if name != "release-signing.pem":
        assert mode(canonical, name) == mode(bootstrap, name), "Bootstrap mode differs: " + name
unit_mode = re.search(r"install -m (0[0-7]{3}) .*?/before/units/", block).group(1)
assert all(mode(canonical, "systemd/" + name) == unit_mode for name in units), "Bootstrap unit modes differ"

# The host snapshot bypasses the entrypoint and must repeat every single-gym pre-migration safety step.
entrypoint = (root / "container/entrypoint.sh").read_text()
single = re.search(r"(?ms)^if \[ \"\$\{TENANCY:-single\}\" = multi \]; then\n.*?^fi\n(.*?)(?=^/app/deploy/database.sh migrate$)", entrypoint).group(1)
snapshot = re.search(r"(?ms)^maintenance_snapshot\(\) \{.*?app -ec \x27\n(.*?)(?=^    shift$)", scripts[0]).group(1)
def steps(text):
    return [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]
assert steps(single) == steps(snapshot), "Snapshot pre-migration steps differ from the single-gym entrypoint"

# The locks that hold back an overnight restart are the ones the app takes.
locks = (root.parent / "packages/db/src/locks.ts").read_text()
namespace = re.search(r"advisoryLockNamespace = (\d+);", locks).group(1)
keys = tuple(re.search(r"(?m)^  " + name + r": (\d+),", locks).group(1) for name in ("migrations", "backups"))
assert "classid::bigint = %s and objid::bigint in (%s, %s)" % ((namespace,) + keys) in scripts[0], "Restart lock query differs from the app"
' "$source_dir"
[ "$(id -u)" -eq 0 ] || { echo 'Run this test as root in a disposable environment.' >&2; exit 1; }
[ -f /usr/share/zoneinfo/America/Denver ] || { echo 'Install tzdata first.' >&2; exit 1; }
temporary=$(mktemp -d)
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$temporary/output" ]; then echo '--- last update.sh output:' >&2; cat "$temporary/output" >&2; fi
  rm -rf -- "$temporary"
}
trap cleanup EXIT
mkdir "$temporary/bin" "$temporary/release"
export PATH="$temporary/bin:$PATH" CALLS="$temporary/calls" RECORDS="$temporary/records" NOTIFIED="$temporary/notified" FIXTURES="$temporary/release"
export UPDATE_SETTLE_SECONDS=0 UPDATE_INFRA_SETTLE_SECONDS=0
# Ubuntu's restart marker and package locks come from here, never from the machine that runs this test, and the
# systemctl fixture below only writes down a restart.
export RESTART_FILES_ROOT="$temporary/host"
mkdir -p "$RESTART_FILES_ROOT/var/run" "$RESTART_FILES_ROOT/var/lib/dpkg/updates" "$RESTART_FILES_ROOT/var/cache/apt/archives"
: > "$RESTART_FILES_ROOT/var/lib/dpkg/status"
digest=sha256:$(printf 'd%.0s' $(seq 64))
# PostgreSQL, Caddy and tunnel images: P0, C0 and T0 are the install's compose.yaml pins (T0 only where a case adds the
# tunnel's service), P1, P2, C1 and T1 newer releases' images.
infra_digest() { printf 'sha256:%s' "$(printf '%064d' 0 | tr 0 "$1")"; }
P0="postgres:18@$(infra_digest 3)" P1="postgres:18.2@$(infra_digest 4)" P2="postgres:18.3@$(infra_digest 5)"
C0="caddy:2.11.7-alpine@$(infra_digest 6)" C1="caddy:2.11.8-alpine@$(infra_digest 7)"
T0="cloudflare/cloudflared:2026.12.0@$(infra_digest 8)" T1="cloudflare/cloudflared:2026.12.1@$(infra_digest 9)"
# The newer releases' images reach the host only by a pull (the file `pulled`), unless a case says otherwise.
export INFRA_ABSENT="$P1 $P2 $C1 $T1"
export DIGEST="$digest"
PREVIOUS_ID="sha256:$(printf 'a%.0s' $(seq 64))"
export PREVIOUS_ID

# Docker: logs each call with the images it targets, and fails where FAIL_AT says. A start that fails leaves the app
# down (the file `down`) until a start succeeds. DISTINCT_IDS gives each release's image its own ID and label. A
# PostgreSQL, Caddy or tunnel image's ID is its digest; PG_CHECK is what the database check on a new PostgreSQL answers.
# TUNNEL_STATE is the tunnel's container until an update recreates it: running (the default), restarting, stopped, or
# none; looping: a restart loop between two restarts, with one more each time it is read; ending: the same, but at its
# second reading it waits to be restarted; recovered: it restarted once, long ago; restarted_by_hand and stopped_by_hand:
# the same, until someone does that before its second reading. TUNNEL_EXITS=1: it exits at every start.
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s IMAGE=%s POSTGRES_IMAGE=%s CADDY_IMAGE=%s TUNNEL_IMAGE=%s\n' "$*" "${APP_IMAGE:-configured}" "${POSTGRES_IMAGE:-unset}" \
  "${CADDY_IMAGE:-unset}" "${TUNNEL_IMAGE:-unset}" >> "$CALLS"
version_in() { tag=${1#*:v}; printf 'v%s\n' "${tag%%@*}"; }
id_in() { tag=${1##*.}; printf 'sha256:%064d\n' "${tag%%@*}"; }
case "$*" in
  *' ps --status running --services') [ "${FAIL_AT:-}" = app_down ] || [ -e "$FIXTURES/down" ] || echo app ;;
  # The containers that run now, one of them not the install's own, and whether Docker starts them again; BACKUP_LOCKS:
  # backups that hold their lock (down: PostgreSQL doesn't answer).
  'ps -q') printf 'container-1\nother-1\n' ;;
  'inspect --format {{.HostConfig.RestartPolicy.Name}} container-1') echo "${RESTART_POLICY:-unless-stopped}" ;;
  'inspect --format {{.HostConfig.RestartPolicy.Name}} other-1') echo "${OTHER_POLICY:-always}" ;;
  *' exec -T postgres '*pg_locks*) [ "${BACKUP_LOCKS:-0}" != down ] || exit 1; echo "${BACKUP_LOCKS:-0}" ;;
  *' ps -q app') echo container-1 ;;
  'inspect container-1 '*) if [ "${FAIL_AT:-}" = settle ]; then echo 'healthy 1'; else echo 'healthy 0'; fi ;;
  *' ps -q caddy') echo caddy-1 ;;
  *' ps -q tunnel') case "${TUNNEL_STATE:-running}" in none|stopped|restarting) ;; *) echo tunnel-1 ;; esac ;;
  *' ps -a -q tunnel') [ "${TUNNEL_STATE:-running}" = none ] || echo tunnel-1 ;;
  'inspect tunnel-1 '*) readings=$(grep -c '^inspect tunnel-1 ' "$CALLS")
    if grep -q ' up -d .* tunnel IMAGE=' "$CALLS"; then
      if [ "${FAIL_AT:-}" = tunnel_settle ]; then echo 'running 1'; else echo 'running 0'; fi
    else
      case "${TUNNEL_STATE:-running}:$readings" in
        restarting:*|ending:2) echo 'restarting 4' ;;
        stopped:*) echo 'exited 0' ;;
        looping:*) echo "running $((readings + 3))" ;;
        ending:*) echo 'running 4' ;;
        stopped_by_hand:2) echo 'exited 1' ;;
        recovered:*|restarted_by_hand:1|stopped_by_hand:*) echo 'running 1' ;;
        *) echo 'running 0' ;;
      esac
    fi ;;
  # The updater sidecar's container (UPDATER=none: there is none), which runs the image UPDATER_RUNNING, and the one that
  # moves it to another image (REPLACER=1: it exists).
  *' ps -a -q updater'|*' ps -q updater') [ "${UPDATER:-}" = none ] || echo updater-1 ;;
  'inspect --format {{index .Config.Labels "com.docker.compose.project"}} updater-1') echo plaingym ;;
  'inspect --format {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} updater-1') echo "$PREVIOUS_ID plaingym" ;;
  'inspect --format {{.State.Running}} {{.Config.Image}} {{.Image}} updater-1') echo "true ${UPDATER_RUNNING:-none} $PREVIOUS_ID" ;;
  # An updater container that was replaced since.
  'inspect '*' updater-0') exit 1 ;;
  'container inspect plaingym-updater-replace') [ -n "${REPLACER:-}" ] ;;
  # REPLACER=waiting: it runs, started for this updater; gone: it runs, started for updater-0; stopped: it doesn't run.
  'container inspect --format {{.State.Running}} {{index .Config.Cmd 4}} plaingym-updater-replace')
    case "${REPLACER:-}" in waiting) echo 'true updater-1' ;; gone) echo 'true updater-0' ;; stopped) echo 'false updater-0' ;; *) exit 1 ;; esac ;;
  # REPLACER=dead: it exists, but Docker can't start it.
  'start plaingym-updater-replace') [ "${REPLACER:-}" != dead ] ;;
  # REPLACER_RM=fails: Docker can't remove it; halfway: nor then, and the failed removal leaves it dead.
  'rm -f plaingym-updater-replace') case "${REPLACER_RM:-}" in fails|halfway) exit 1 ;; esac ;;
  'container inspect --format {{.State.Dead}} plaingym-updater-replace') if [ "${REPLACER_RM:-}" = halfway ]; then echo true; else echo false; fi ;;
  # The move's container by the folder it mounts: FOLDER_REPLACER names it; unknown: Docker doesn't answer.
  'ps -a --filter volume='*) [ "${FOLDER_REPLACER:-}" != unknown ] || exit 1; [ -z "${FOLDER_REPLACER:-}" ] || echo "$FOLDER_REPLACER" ;;
  # UPDATER_CONFIG=broken: Compose can't read the install's own files; own: they name an image for the updater; else the
  # updater's is the image UPDATER_IMAGE gives.
  *' config --images updater') if [ "${UPDATER_CONFIG:-}" = broken ]; then echo 'required variable GYM_DOMAIN is missing a value' >&2; exit 1; fi
    if [ "${UPDATER_CONFIG:-}" = own ]; then echo example/updater:mine; else printf '%s\n' "${UPDATER_IMAGE:-}"; fi ;;
  *' pull updater') [ "${FAIL_AT:-}" != updater_pull ] ;;
  'inspect caddy-1 '*) if [ "${FAIL_AT:-}" = caddy_settle ]; then echo 'running 1'; else echo 'running 0'; fi ;;
  'pull '*) [ "${FAIL_AT:-}" != infra_pull ] || exit 1
    case "${FAIL_AT:-}:$2" in tunnel_pull:cloudflare/*) exit 1 ;; esac
    printf '%s\n' "$2" >> "$FIXTURES/pulled" ;;
  *' --entrypoint postgres '*) if [ "${FAIL_AT:-}" = postgres_check ]; then echo 'postgres (PostgreSQL) 19.0'; else echo 'postgres (PostgreSQL) 18.2'; fi ;;
  *' --entrypoint caddy '*) echo 'v2.11.8 h1:fixture' ;;
  *' --entrypoint cloudflared '*)
    if [ "${FAIL_AT:-}" = tunnel_check ]; then echo 'Incorrect Usage: flag provided but not defined'; else echo 'cloudflared version 2026.12.1 (built 2026-12-10-1200 UTC)'; fi ;;
  # The restore after a failure, PostgreSQL alone on its new image, Caddy alone, and the tunnel alone, on its new image
  # or the one the restore puts back (tunnel_up: one that exits at once on either).
  *' up -d '*' postgres caddy') [ "${FAIL_AT:-}" != infra_restore ] ;;
  *' up -d '*' postgres') case "${FAIL_AT:-}" in postgres_up|infra_restore) exit 1 ;; esac ;;
  *' up -d '*' caddy') [ "${FAIL_AT:-}" != caddy_up ] ;;
  *' up -d '*' tunnel') [ "${FAIL_AT:-}" != tunnel_up ] && [ -z "${TUNNEL_EXITS:-}" ] ;;
  *' exec -T postgres '*server_version_num*) echo "${PG_CHECK:-18|t}" ;;
  *' exec -T app gym-app auto-update check') cat "$FIXTURES/check" ;;
  # NO_FOLDER: an app from before --folder refuses it.
  *' exec -T app gym-app auto-update check --folder '*)
    if [ -n "${NO_FOLDER:-}" ]; then echo 'Usage: gym-app auto-update check' >&2; exit 2; fi
    # NO_UPDATER_FLAG: one from before --updater refuses that.
    case "${NO_UPDATER_FLAG:-}:$*" in 1:*' --updater '*) echo 'Usage: gym-app auto-update check' >&2; exit 2 ;; esac
    cat "$FIXTURES/check" ;;
  # APP_TENANCY: the app's own TENANCY, which compose.yaml sets (not .env).
  *' exec -T app sh -c '*TENANCY*) echo "${APP_TENANCY:-single}" ;;
  # database_down: PostgreSQL can't be read (FAIL_AT=health_database leaves it so).
  *' exec -T postgres '*) [ ! -e "$FIXTURES/database_down" ] || exit 1; echo '20|1000' ;;
  *' exec -T app gym-app auto-update record '*)
    [ "${FAIL_AT:-}" != record ] || exit 1
    case "$*" in *' --reason refused'*) exit 2 ;; esac
    # NO_TRIGGER: an app from before --trigger refuses it.
    case "${NO_TRIGGER:-}:$*" in 1:*' --trigger '*) exit 2 ;; esac
    # OLD_APP: an app older than the PostgreSQL and Caddy reasons refuses them.
    case "${OLD_APP:-}:$*" in 1:*' --reason infrastructure_failed '*|1:*' --reason infrastructure_check_failed '*) exit 2 ;; esac
    case "${OLD_APP:-}:$*" in 1:*' --reason waiting_for_stable '*|1:*' --reason rollback_floor_above '*|1:*' --reason release_key_copy_failed '*) exit 2 ;; esac
    # SLOW_APP: seconds the app takes to record each result, which the fake clock moves on by.
    [ -z "${SLOW_APP:-}" ] || echo "$(($(cat "$FIXTURES/clock-offset" 2>/dev/null || echo 0) + SLOW_APP))" > "$FIXTURES/clock-offset"
    case "$*" in *' --notice deferred') ;; *) echo 'Host must defer notices until results are stored' >&2; exit 1 ;; esac
    printf '%s\n' "$*" | sed 's/.* auto-update record //; s/ --notice deferred$//' >> "$RECORDS" ;;
  *' exec -T app gym-app auto-update notice '*)
    [ "${FAIL_AT:-}" != notice ] || exit 3
    case "${FAIL_AT:-}:$*" in notice_one:*' --to v1.2.4 '*) exit 3 ;; esac
    case "${OLD_APP:-}:$*" in 1:*' --reason infrastructure_failed '*) exit 2 ;; esac
    printf '%s\n' "$*" | sed 's/.* auto-update notice //' >> "$NOTIFIED" ;;
  "image inspect "*" --format {{.Id}}") [ "${FAIL_AT:-}" != previous ] || exit 1
    # GONE_REF: a reference removed outside the updater (docker image prune -a, say).
    [ "$3" != "${GONE_REF:-}" ] || exit 1
    case "$3" in
      sha256:*) echo "$3" ;;
      # INFRA_ABSENT: images that aren't on the host until a pull brings them.
      postgres:*|caddy:*|cloudflare/cloudflared:*)
        case " ${INFRA_ABSENT:-} " in *" $3 "*) [ -f "$FIXTURES/pulled" ] && grep -qxF "$3" "$FIXTURES/pulled" || exit 1 ;; esac
        echo "sha256:${3##*@sha256:}" ;;
      *:v1.2.1@*) echo "sha256:$(printf 'b%.0s' $(seq 64))" ;;
      *:v1.2.2@*) echo "sha256:$(printf 'e%.0s' $(seq 64))" ;;
      # An updater image's ID is its digest.
      */updater:*@sha256:*) echo "sha256:${3##*@sha256:}" ;;
      *@sha256:*) if [ -n "${DISTINCT_IDS:-}" ]; then id_in "$3"; else echo "$DIGEST"; fi ;;
      *) echo "$PREVIOUS_ID" ;;
    esac ;;
  'image inspect '*'org.opencontainers.image.version'*)
    case "$3" in
      "$PREVIOUS_ID") echo v1.2.3 ;;
      *@sha256:*) if [ -n "${DISTINCT_IDS:-}" ]; then version_in "$3"; else echo "${TARGET_LABEL:-v1.2.5}"; fi ;;
      # CURRENT_LABEL=none: the running image has no version label (installed with --unsigned, say).
      *) if [ "${CURRENT_LABEL:-}" = none ]; then echo; else echo "${CURRENT_LABEL:-v1.2.3}"; fi ;;
    esac ;;
  # An updater image's digest in its repository matches the signed one only where a case gives it.
  'image inspect '*/updater:*RepoDigests*) echo "${UPDATER_REPO_DIGEST:-none}" ;;
  'image inspect '*RepoDigests*) echo "${REPO_DIGEST:-ghcr.io/example/app@$DIGEST}"; echo 'ghcr.io/example/app@sha256:0000000000000000000000000000000000000000000000000000000000000000' ;;
  # An image is there until it is removed.
  'image inspect '*) [ ! -e "$FIXTURES/removed" ] || ! grep -qxF "$3" "$FIXTURES/removed" ;;
  'image ls --quiet --no-trunc')
    [ "${FAIL_AT:-}" != image_list ] || exit 1
    for image_id in "$PREVIOUS_ID" "$DIGEST" "${HISTORY_IMAGE:-}"; do
      [ -n "$image_id" ] || continue
      if [ ! -f "$FIXTURES/removed" ] || ! grep -qxF "$image_id" "$FIXTURES/removed"; then echo "$image_id"; fi
    done ;;
  'image rm '*) printf '%s\n' "$3" >> "$FIXTURES/removed" ;;
  'run --rm --network none '*)
    case "$*" in *@sha256:*' -c '*) [ "${FAIL_AT:-}" != migration ] || { echo "$(printf 'f%.0s' $(seq 64))  -"; exit 0; } ;; esac
    echo "$(printf 'c%.0s' $(seq 64))  -" ;;
  *' pull app') [ "${FAIL_AT:-}" != pull ] ;;
  *' snapshot pre-upgrade')
    # snapshot_signal: the unit is stopped during the snapshot (systemd signals update.sh and its commands).
    [ "${FAIL_AT:-}" != snapshot_signal ] || { kill -TERM "$PPID"; exit 143; }
    # snapshot_killed: update.sh is killed outright, so its exit handler never runs.
    [ "${FAIL_AT:-}" != snapshot_killed ] || { kill -KILL "$PPID"; exit 137; }
    # window_closes: the update takes until after the nightly window.
    [ "${FAIL_AT:-}" != window_closes ] || echo 05 > "$FIXTURES/hour"
    [ "${FAIL_AT:-}" != snapshot ] || { echo 'S3 refused the upload' >&2; exit 1; } ;;
  # The app's image as the loaded files give it: OWN_APP_IMAGE stands for an own Compose file naming one. Compose lists
  # the image of each service the app depends on too.
  *' config --images app') printf '%s\n' postgres:18 "${OWN_APP_IMAGE:-${APP_IMAGE:-}}" ;;
  *'up -d '*)
    # own_files: an own Compose file that broke, so any start that loads it fails.
    case "${FAIL_AT:-}:$*" in own_files:*compose.override.yaml*) : > "$FIXTURES/down"; exit 1 ;; esac
    started=true
    if [ "${APP_IMAGE:-}" = "$PREVIOUS_ID" ]; then [ "${FAIL_AT:-}" != rollback ] || started=false
    elif [ -n "${APP_IMAGE:-}" ]; then
      [ "${FAIL_AT:-}" != startup ] || started=false
      # startup_killed: update.sh is killed outright as the new version starts, after its attempt record.
      [ "${FAIL_AT:-}" != startup_killed ] || { : > "$FIXTURES/down"; kill -KILL "$PPID"; exit 137; }
    else [ "${FAIL_AT:-}" != pinned ] || started=false; fi
    if [ "$started" = true ]; then rm -f "$FIXTURES/down"; else : > "$FIXTURES/down"; exit 1; fi ;;
  *' node /app/deploy/healthcheck.mjs') case "${FAIL_AT:-}" in health|rollback) exit 1 ;; health_database) : > "$FIXTURES/database_down"; exit 1 ;; esac ;;
esac
MOCK
# curl: the release list, manifest and signature come from the fixture directory.
cat > "$temporary/bin/curl" <<'MOCK'
#!/bin/sh
url= output=
while [ "$#" -gt 0 ]; do case "$1" in -o) output=$2; shift 2 ;; https://*) url=$1; shift ;; *) shift ;; esac; done
printf 'curl %s\n' "$url" >> "$CALLS"
case "$url" in
  https://api.github.com/repos/example/app/releases?per_page=100) [ "${FAIL_AT:-}" != releases ] || exit 22; cp "$FIXTURES/releases.json" "$output" ;;
  # Later pages come from releases-N.json; FAIL_AT=releases_page_N fails page N.
  'https://api.github.com/repos/example/app/releases?per_page=100&page='*)
    page=${url##*=}
    [ "${FAIL_AT:-}" != "releases_page_$page" ] || exit 22
    cp "$FIXTURES/releases-$page.json" "$output" ;;
  # A version with its own manifest (TAG.manifest, as tag_manifest writes) gets it; any other gets the shared one.
  # FAIL_MANIFEST_TAG fails only that version's download.
  https://github.com/example/app/releases/download/*/release-manifest.txt) [ "${FAIL_AT:-}" != manifest ] || exit 22
    tag=${url#https://github.com/example/app/releases/download/}; tag=${tag%%/*}
    [ "${FAIL_MANIFEST_TAG:-}" != "$tag" ] || exit 22
    if [ -f "$FIXTURES/$tag.manifest" ]; then cp "$FIXTURES/$tag.manifest" "$output"; else cp "$FIXTURES/manifest" "$output"; fi ;;
  https://github.com/example/app/releases/download/*/release-manifest.txt.sig)
    tag=${url#https://github.com/example/app/releases/download/}; tag=${tag%%/*}
    if [ -f "$FIXTURES/$tag.manifest" ]; then cp "$FIXTURES/$tag.manifest.sig" "$output"; else cp "$FIXTURES/manifest.sig" "$output"; fi ;;
  https://github.com/example/app/releases/download/*/plaingym-deploy-*.tar.gz) [ "${FAIL_AT:-}" != archive ] || exit 22; cp "$FIXTURES/host.tar.gz" "$output" ;;
  *) exit 22 ;;
esac
MOCK
# date: FAKE_HOUR and FAKE_DAY stand in for the gym's local hour and date.
cat > "$temporary/bin/date" <<'MOCK'
#!/bin/sh
case "$*" in
  '+%H') if [ -f "$FIXTURES/hour" ]; then cat "$FIXTURES/hour"; else echo "${FAKE_HOUR:-03}"; fi ;;
  '+%F') echo "${FAKE_DAY:-2026-11-03}" ;;
  # clock-offset: seconds the clock has moved on past the real one (a slow app's record call adds to it).
  '-u +'*) [ -s "$FIXTURES/clock-offset" ] || exec /bin/date "$@"
    exec /bin/date -u -d "@$(($(/bin/date +%s) + $(cat "$FIXTURES/clock-offset")))" "$2" ;;
  *) exec /bin/date "$@" ;;
esac
MOCK
REAL_OPENSSL=$(command -v openssl)
REAL_MV=$(command -v mv)
REAL_CP=$(command -v cp)
REAL_MKDIR=$(command -v mkdir)
REAL_TAR=$(command -v tar)
export REAL_OPENSSL REAL_MV REAL_CP REAL_MKDIR REAL_TAR
cat > "$temporary/bin/cp" <<'MOCK'
#!/bin/sh
case "$*" in *'.host-history/'*'.next') [ "${FAIL_AT:-}" != host_history_copy ] || exit 1 ;; esac
case "$*" in *'/host/deploy/release-signing.pem') [ "${FAIL_AT:-}" != key_copy ] || exit 1 ;; esac
exec "$REAL_CP" "$@"
MOCK
cat > "$temporary/bin/mkdir" <<'MOCK'
#!/bin/sh
case "$*" in *'/.host-history') [ "${FAIL_AT:-}" != host_history_mkdir ] || exit 1 ;; esac
exec "$REAL_MKDIR" "$@"
MOCK
cat > "$temporary/bin/tar" <<'MOCK'
#!/bin/sh
printf 'tar %s\n' "$*" >> "$CALLS"
exec "$REAL_TAR" "$@"
MOCK
cat > "$temporary/bin/openssl" <<'MOCK'
#!/bin/sh
printf 'openssl %s\n' "$*" >> "$CALLS"
exec "$REAL_OPENSSL" "$@"
MOCK
cat > "$temporary/bin/systemctl" <<'MOCK'
#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$CALLS"
# A restart: the night must be recorded by now, and the update lock still held.
if [ "$*" = reboot ]; then
  sed 's/^/at restart: /' "${SYSTEMD_UNIT_DIR%/units}/server-restart.state" >> "$CALLS"
  if flock -n "${SYSTEMD_UNIT_DIR%/units}/.update.lock" true; then echo 'at restart: unlocked' >> "$CALLS"; fi
  [ "${FAIL_AT:-}" != reboot ] || exit 1
fi
# BOOT_DISABLED: Docker doesn't start with the server.
case "$*" in 'is-enabled '*) [ -z "${BOOT_DISABLED:-}" ] || exit 1 ;; esac
[ "${FAIL_AT:-}" != host_reload_always ] || exit 1
if [ "${FAIL_AT:-}" = host_reload ] && [ ! -f "$FIXTURES/reload_failed" ]; then
  touch "$FIXTURES/reload_failed"; exit 1
fi
MOCK
cat > "$temporary/bin/mv" <<'MOCK'
#!/bin/sh
case "$*" in
  *'.env.next '*)
    if [ "${FAIL_AT:-}" = host_pin_signal ]; then "$REAL_MV" "$@"; kill -TERM "$PPID"; exit 0; fi ;;
  *'.host-retired.'*)
    if [ "${FAIL_AT:-}" = host_cleanup_killed ]; then "$REAL_MV" "$@"; kill -KILL "$PPID"; exit 1; fi ;;
  *lib.sh.host-next*)
    if [ ! -f "$FIXTURES/mv_failed" ]; then
      case "${FAIL_AT:-}" in
        host_midway) touch "$FIXTURES/mv_failed"; exit 1 ;;
        host_killed) touch "$FIXTURES/mv_failed"; kill -KILL "$PPID"; exit 1 ;;
      esac
    fi ;;
esac
exec "$REAL_MV" "$@"
MOCK
chmod 0700 "$temporary/bin/docker" "$temporary/bin/curl" "$temporary/bin/date" "$temporary/bin/openssl" "$temporary/bin/systemctl" "$temporary/bin/mv"
chmod 0700 "$temporary/bin/cp" "$temporary/bin/mkdir" "$temporary/bin/tar"

openssl genpkey -algorithm ed25519 -out "$temporary/release/key.pem" 2>/dev/null
openssl pkey -in "$temporary/release/key.pem" -pubout -out "$temporary/release/public.pem"
openssl genpkey -algorithm ed25519 -out "$temporary/release/other.pem" 2>/dev/null
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}, {"tag_name": "v1.2.10-rc.1"}]\n' > "$FIXTURES/releases.json"
# write_manifest VERSION [KEY]: a signed manifest for VERSION.
write_manifest() {
  printf 'format=plaingym-release-manifest/1\nversion=%s\nimage=ghcr.io/example/app\ndigest=%s\ndigest.linux/amd64=sha256:%s\ndigest.linux/arm64=sha256:%s\nrevision=%s\nmigrations=sha256:%s\nreleased=2026-11-03T00:00:00Z\n' \
    "$1" "$digest" "$(printf 'a%.0s' $(seq 64))" "$(printf 'b%.0s' $(seq 64))" "$(printf '1%.0s' $(seq 40))" "$(printf 'c%.0s' $(seq 64))" > "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "${2:-$temporary/release/key.pem}" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
with_images() { # POSTGRES CADDY: the fixture's signed manifest also names these images
  printf 'postgres_image=%s\ncaddy_image=%s\n' "$1" "$2" >> "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
# compose.yaml as it is laid out, with only the lines the updater reads.
printf 'name: plaingym\nservices:\n  postgres:\n    image: %s\n    restart: unless-stopped\n  app:\n    image: app\n  caddy:\n    image: %s\nvolumes:\n  pgdata:\n' \
  "$P0" "$C0" > "$FIXTURES/compose.yaml"
# checks [RESTORE] [ENABLED] [BACKUPS] [WINDOW_START]: what `gym-app auto-update check` answers. Without WINDOW_START
# it answers as an app older than the window setting, with no window_start line.
checks() {
  printf 'restore=%s\nsetup=true\nenabled=%s\nbackups=%s\ntimezone=America/Denver\n' "${1:-false}" "${2:-true}" "${3:-true}" > "$FIXTURES/check"
  [ -z "${4:-}" ] || printf 'window_start=%s\n' "$4" >> "$FIXTURES/check"
}
make_install() {
  printf 'Case: %s\n' "$1"
  case_dir="$temporary/$1"
  mkdir "$case_dir"
  cp "$source_dir/update.sh" "$source_dir/lib.sh" "$case_dir/"
  chmod 0644 "$case_dir/lib.sh"
  cp "$temporary/release/public.pem" "$case_dir/release-signing.pem"
  cp "$FIXTURES/compose.yaml" "$case_dir/compose.yaml"
  printf 'APP_IMAGE=ghcr.io/example/app:v1.2.3\nRELEASE_REPOSITORY=example/app\nFAKE_SECRET=private-test-value\n' > "$case_dir/.env"
  : > "$CALLS"; : > "$RECORDS"; : > "$NOTIFIED"
  rm -f "$FIXTURES/down" "$FIXTURES/removed" "$FIXTURES/pulled" "$FIXTURES/database_down"
  rm -f "$FIXTURES/mv_failed" "$FIXTURES/reload_failed" "$FIXTURES/generations"
  SYSTEMD_UNIT_DIR="$case_dir/units"
  export SYSTEMD_UNIT_DIR
  mkdir "$SYSTEMD_UNIT_DIR"
  write_manifest v1.2.5
  checks
  : > "$CALLS" # Fixture signing is setup, not an updater call (including the lock-refusal case).
}
# expect_status STATUS [NAME=VALUE...] ARGS...: run update.sh with the fixture settings given, expecting STATUS.
expect_status() {
  expected=$1; shift
  assignments=
  while [ "$#" -gt 0 ]; do case "$1" in [A-Z]*=*) assignments="$assignments $1"; shift ;; *) break ;; esac; done
  status=0
  # Fixture values hold no spaces.
  # shellcheck disable=SC2086
  env $assignments sh "$case_dir/update.sh" "$@" > "$temporary/output" 2>&1 || status=$?
  [ "$status" -eq "$expected" ] || { echo "Expected exit $expected, got $status:$assignments $*" >&2; exit 1; }
}
pinned() { grep -qx "APP_IMAGE=$1" "$case_dir/.env"; }
recorded() { tail -n 1 "$RECORDS" | grep -Eq "^--at [0-9T:Z-]+ $1\$" || { echo "Expected the record: $1" >&2; cat "$RECORDS" >&2; exit 1; }; }
records_are() { # RECORD...: every result the run gave the app, in order, each at its own instant
  sed 's/^--at [0-9T:Z-]* //' "$RECORDS" > "$temporary/records.seen"
  if ! printf '%s\n' "$@" | cmp -s - "$temporary/records.seen" || [ "$(cut -d ' ' -f 2 "$RECORDS" | sort -u | wc -l)" -ne "$#" ]; then
    echo "Expected the records: $*" >&2; cat "$RECORDS" >&2; exit 1
  fi
}
called() { grep -q -- "$1" "$CALLS"; }
line_of() { grep -n -- "$1" "$CALLS" | head -n 1 | cut -d: -f1; }
never() { if grep -q -- "$1" "$CALLS"; then echo "Unexpected call: $1" >&2; cat "$CALLS" >&2; exit 1; fi; }
no_secret() { if grep -q private-test-value "$temporary/output"; then echo 'A secret reached the output.' >&2; exit 1; fi; }
target="ghcr.io/example/app:v1.2.5@$digest"

# Manual release failures point directly at the signing-key reference, including the fork instructions.
make_install manual-missing-key
rm "$case_dir/release-signing.pem"
expect_status 1 "$target"
grep -qF 'docs/update-reference.md#the-release-signing-key' "$temporary/output"
never ' stop app'
make_install manual-manifest-unavailable
expect_status 1 FAIL_AT=manifest "$target"
grep -qF 'docs/update-reference.md#the-release-signing-key' "$temporary/output"
never ' stop app'

# The newest patch of the running minor, never a newer minor or major, verified, then applied with a snapshot.
make_install success
expect_status 0 --patch --now
pinned "$target"
recorded "--result updated --from v1.2.3 --to v1.2.5"
called 'curl https://github.com/example/app/releases/download/v1.2.5/release-manifest.txt'
[ "$(line_of ' pull app')" -lt "$(line_of ' stop app')" ]
[ "$(line_of 'run --rm --network none')" -lt "$(line_of ' stop app')" ]
[ "$(line_of ' stop app')" -lt "$(line_of ' snapshot pre-upgrade')" ]
[ "$(line_of ' snapshot pre-upgrade')" -lt "$(line_of ' up -d ')" ]
grep -q " up -d .* IMAGE=$target" "$CALLS"
never "IMAGE=$PREVIOUS_ID"
[ "$(wc -l < "$case_dir/version-history.tsv")" -eq 3 ]
awk -F '\t' 'NR == 1 { if ($2 != "v1.2.3" || $4 != "install") exit 1 } NR == 3 { if ($2 != "v1.2.5" || $4 != "update") exit 1 }' "$case_dir/version-history.tsv"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/auto-update.result" ]
# A stable install's app reads no channel and defaults to stable, so it gets no update-channel.yaml.
[ ! -e "$case_dir/update-channel.yaml" ]
grep -qx timezone=America/Denver "$case_dir/auto-update.state"
grep -qx night=2026-11-03 "$case_dir/auto-update.state"
no_secret

# Only images this install's updater pulled, or that the rollback stack held, may be pruned; the stack's top three stay.
make_install pruning
old_id="sha256:$(printf 'b%.0s' $(seq 64))"
retained_id="sha256:$(printf 'e%.0s' $(seq 64))"
printf 'ghcr.io/example/app:v1.2.1@%s\t%s\tv1.2.1\n' "$old_id" "$old_id" > "$case_dir/auto-update-images.tsv"
printf 'ghcr.io/example/app:v1.2.2@%s\t%s\tv1.2.2\n' "$retained_id" "$retained_id" >> "$case_dir/auto-update-images.tsv"
printf '2026-11-01T00:00:00Z\tv1.2.2\t%s\tinstall\tv1.2.0\t-\n' "$retained_id" > "$case_dir/version-history.tsv"
printf '2026-11-02T00:00:00Z\tv1.2.3\t%s\tupdate\tv1.2.0\t-\n' "$PREVIOUS_ID" >> "$case_dir/version-history.tsv"
mkdir -p "$case_dir/.host-history/${old_id#sha256:}" "$case_dir/.host-history/${retained_id#sha256:}"
expect_status 0 --patch --now
# Neither image is local now; only the kept one's saved pin lets --rollback pull it, with its host generation.
[ ! -d "$case_dir/.host-history/${old_id#sha256:}" ]
[ -d "$case_dir/.host-history/${retained_id#sha256:}" ]
called "image rm $old_id"
[ "$(grep -c 'image rm ' "$CALLS")" -eq 1 ]
never "image rm $retained_id"
never 'image prune'
never 'image rm other/'
# Each pulled image is listed once, and a removed one leaves the list.
[ "$(cut -f3 "$case_dir/auto-update-images.tsv" | tr '\n' ' ')" = 'v1.2.2 v1.2.5 ' ]
grep -q "ghcr.io/example/app:v1.2.5@$digest" "$case_dir/auto-update-images.tsv"

# Five patch updates leave the current image and the two before it, and nothing older: the installer's image goes
# too once it falls off. --rollback then walks back only through the kept images.
make_install five
image_id() { printf 'sha256:%064d' "$1"; }
for patch_number in 4 5 6 7 8; do
  printf '[{"tag_name": "v1.2.%s"}, {"tag_name": "v1.3.0"}]\n' "$patch_number" > "$FIXTURES/releases.json"
  write_manifest "v1.2.$patch_number"
  expect_status 0 DISTINCT_IDS=true --patch --now
  recorded "--result updated --from v1.2.$((patch_number - 1)) --to v1.2.$patch_number"
done
pinned "ghcr.io/example/app:v1.2.8@$digest"
for removed in "$PREVIOUS_ID" "$(image_id 4)" "$(image_id 5)"; do called "image rm $removed"; done
for retained in 6 7 8; do never "image rm $(image_id "$retained")"; done
[ "$(grep -c 'image rm ' "$CALLS")" -eq 3 ]
[ "$(cut -f3 "$case_dir/auto-update-images.tsv" | tr '\n' ' ')" = 'v1.2.6 v1.2.7 v1.2.8 ' ]
[ "$(grep -c "$(printf '\ttrimmed\t')" "$case_dir/version-history.tsv")" -eq 3 ]
(
  ROOT=$case_dir
  # shellcheck source=deploy/lib.sh
  . "$case_dir/lib.sh"
  [ "$(previous_version "$(image_id 8)" | cut -f2)" = v1.2.7 ]
  history_record v1.2.7 "$(image_id 7)" rollback v1.2.0 -
  [ "$(previous_version "$(image_id 7)" | cut -f2)" = v1.2.6 ]
  history_record v1.2.6 "$(image_id 6)" rollback v1.2.0 -
  [ -z "$(previous_version "$(image_id 6)")" ]
  # The trimmed rows change no rollback floor: the installer's v1.2.3 stays the highest.
  [ "$(schema_floor)" = v1.2.3 ]
)
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"

make_install dot-repository
printf 'APP_IMAGE=ghcr.io/example/app:v1.2.3\nRELEASE_REPOSITORY=../..\n' > "$case_dir/.env"
expect_status 1 --patch --now
recorded '--result skipped --reason release_list_unavailable --from v1.2.3'
never 'curl '

# Nothing newer in this minor: up to date, nothing pulled.
make_install current
printf '[{"tag_name": "v1.3.0"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"
expect_status 0 --patch --now
recorded "--result up_to_date --from v1.2.3"
never ' pull app'
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"

# The owner turned automatic updates off: nothing is downloaded or changed, and the skip is recorded.
make_install disabled
checks false false true
expect_status 0 --patch --now
recorded "--result skipped --reason disabled --from v1.2.3"
never 'curl '; never ' pull app'; never ' stop app'
pinned ghcr.io/example/app:v1.2.3

# No snapshot can be taken without backups: skipped before anything stops.
make_install no-backups
checks false true false
expect_status 0 --patch --now
recorded "--result skipped --reason backups_not_configured --from v1.2.3"
never ' pull app'; never ' stop app'

# A release the owner rolled back from stays out, without a pull or a download; only a newer patch comes in.
make_install declined
printf '2026-11-01T00:00:00Z\tv1.2.3\t%s\tinstall\tv1.2.3\t-\n2026-11-02T00:00:00Z\tv1.2.5\t%s\tupdate\tv1.2.0\t-\n2026-11-03T00:00:00Z\tv1.2.3\t%s\trollback\tv1.2.0\t-\n' \
  "$PREVIOUS_ID" "$digest" "$PREVIOUS_ID" > "$case_dir/version-history.tsv"
expect_status 0 --patch --now
recorded "--result skipped --reason rolled_back_version --from v1.2.3 --to v1.2.5"
pinned ghcr.io/example/app:v1.2.3
never ' pull app'; never 'release-manifest.txt'
cp "$FIXTURES/releases.json" "$temporary/releases.json"
printf '[{"tag_name": "v1.2.6"}, {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"
write_manifest v1.2.6
expect_status 0 TARGET_LABEL=v1.2.6 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.6"
cp "$temporary/releases.json" "$FIXTURES/releases.json"

# A manifest changed after signing, or signed by another key, is refused before any pull.
make_install tampered
sed -i "s/^digest=.*/digest=sha256:$(printf 'e%.0s' $(seq 64))/" "$FIXTURES/manifest"
expect_status 1 --patch --now
recorded "--result skipped --reason signature_invalid --from v1.2.3 --to v1.2.5"
never ' pull app'
make_install other-key
write_manifest v1.2.5 "$temporary/release/other.pem"
expect_status 1 --patch --now
recorded "--result skipped --reason signature_invalid --from v1.2.3 --to v1.2.5"
never ' pull app'
make_install truncated-signature
head -c 63 "$FIXTURES/manifest.sig" > "$FIXTURES/short.sig" && mv "$FIXTURES/short.sig" "$FIXTURES/manifest.sig"
expect_status 1 --patch --now
recorded "--result skipped --reason signature_invalid --from v1.2.3 --to v1.2.5"
# A validly signed manifest for another version is refused too.
make_install wrong-version
write_manifest v1.2.4
expect_status 1 --patch --now
recorded "--result skipped --reason manifest_invalid --from v1.2.3 --to v1.2.5"
never ' pull app'
# A stable patch keeps its minor's rollback floor, so a signed floor above the running version is a broken manifest:
# refused before any pull, and its owners are told.
make_install stable-floor
printf 'rollback_floor=v1.2.4\n' >> "$FIXTURES/manifest"
openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
expect_status 1 --patch --now
recorded "--result skipped --reason manifest_invalid --from v1.2.3 --to v1.2.5"
never ' pull app'
[ "$(wc -l < "$NOTIFIED")" -eq 1 ] && grep -q -- '--result skipped --reason manifest_invalid ' "$NOTIFIED"

# The pulled image must carry the signed digest and version; otherwise nothing stops.
make_install digest
expect_status 1 "REPO_DIGEST=ghcr.io/example/app@sha256:$(printf 'e%.0s' $(seq 64))" --patch --now
recorded "--result skipped --reason digest_mismatch --from v1.2.3 --to v1.2.5"
never ' stop app'
make_install label
expect_status 1 TARGET_LABEL=v1.2.4 --patch --now
recorded "--result skipped --reason digest_mismatch --from v1.2.3 --to v1.2.5"
never ' stop app'
# A patch whose image would change the database is never installed automatically.
make_install migration
expect_status 1 FAIL_AT=migration --patch --now
recorded "--result skipped --reason migration_in_patch --from v1.2.3 --to v1.2.5"
never ' stop app'
make_install pull
expect_status 1 FAIL_AT=pull --patch --now
recorded "--result skipped --reason pull_failed --from v1.2.3 --to v1.2.5"
never ' stop app'

# The image-to-image check is not a substitute for the digest promised by the signed manifest.
make_install signed-migrations
sed -i "s/^migrations=.*/migrations=sha256:$(printf 'e%.0s' $(seq 64))/" "$FIXTURES/manifest"
openssl pkeyutl -sign -inkey "$FIXTURES/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
expect_status 1 --patch --now
recorded "--result skipped --reason manifest_invalid --from v1.2.3 --to v1.2.5"
never ' stop app'

# A snapshot that can't be taken skips the update and restarts the running version.
make_install snapshot
expect_status 1 FAIL_AT=snapshot --patch --now
recorded "--result skipped --reason snapshot_failed --from v1.2.3 --to v1.2.5"
pinned ghcr.io/example/app:v1.2.3
grep 'up -d ' "$CALLS" | tail -n 1 | grep -q "IMAGE=$PREVIOUS_ID"
never "up -d .* IMAGE=$target"
[ ! -e "$case_dir/.auto-update.inflight" ]

# A damaged marker cannot report an updated result without a valid source version.
make_install interrupted-damaged
printf '%s\n' '- v1.2.5' > "$case_dir/.auto-update.inflight"
expect_status 1 CURRENT_LABEL=v1.2.5 --patch
[ ! -s "$RECORDS" ]
never 'auto-update record'
# Stopped during the snapshot: the new version never ran, so it reads as skipped, not rolled back.
make_install snapshot-signal
expect_status 130 FAIL_AT=snapshot_signal --patch --now
recorded "--result skipped --reason snapshot_failed --from v1.2.3 --to v1.2.5"
pinned ghcr.io/example/app:v1.2.3
grep 'up -d ' "$CALLS" | tail -n 1 | grep -q "IMAGE=$PREVIOUS_ID"
never "up -d .* IMAGE=$target"
[ ! -e "$case_dir/.auto-update.inflight" ]
# The swap can't start (the running image can't be read): nothing stopped, and no marker for the next run.
make_install previous
expect_status 1 FAIL_AT=previous --patch --now
never ' stop app'
[ ! -e "$case_dir/.auto-update.inflight" ]

# A failed start or health check goes back to the previous image, by image ID.
for stage in startup health settle; do
  make_install "$stage"
  expect_status 1 FAIL_AT=$stage --patch --now
  reason=health_check_failed; [ "$stage" != startup ] || reason=startup_failed
  recorded "--result rolled_back --reason $reason --from v1.2.3 --to v1.2.5 --failures 1"
  grep -q "^Automatic patch update: rolled_back, $reason (running v1.2.3, newest v1.2.5).$" "$temporary/output"
  pinned ghcr.io/example/app:v1.2.3
  grep 'up -d ' "$CALLS" | tail -n 1 | grep -q "IMAGE=$PREVIOUS_ID"
  [ ! -e "$case_dir/.auto-update.inflight" ]
  no_secret
done
# The update and its rollback both fail: the site is down, so the result waits. A retry with the app still down
# reports nothing new; once the pinned image runs, the failure and then the recovery are recorded, in order.
make_install rollback
expect_status 1 FAIL_AT=rollback --patch --now
grep -q '^Automatic patch update: failed, rollback_failed (from v1.2.3 to v1.2.5).$' "$temporary/output"
[ ! -s "$RECORDS" ]
pinned ghcr.io/example/app:v1.2.3
# The previous image may not be running: the marker stays, and every later run starts the pinned image until it runs.
grep -Eq '^v1\.2\.3 v1\.2\.5 [0-9T:Z-]+ rollback_failed$' "$case_dir/.auto-update.inflight"
: > "$CALLS"
expect_status 1 FAIL_AT=pinned FAKE_HOUR=14 --patch
grep -q 'still does not start' "$temporary/output"
grep -q ' up -d --no-deps --wait --wait-timeout 90 app IMAGE=configured' "$CALLS"
never 'auto-update check'
[ ! -s "$RECORDS" ]
[ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
[ -e "$case_dir/.auto-update.inflight" ]
expect_status 1 FAKE_HOUR=14 --patch
[ "$(wc -l < "$RECORDS")" -eq 2 ]
head -n 1 "$RECORDS" | grep -Eq '^--at [0-9T:Z-]+ --result failed --reason rollback_failed --from v1\.2\.3 --to v1\.2\.5 --failures 1$'
recorded '--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at [0-9T:Z-]+'
grep -q '^Automatic patch update: rolled_back, rollback_failed (running v1.2.3, newest v1.2.5).$' "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/auto-update.result" ]
# The site went down when the update stopped the app, before the recovery's own report.
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--result rolled_back --reason rollback_failed' "$NOTIFIED"
down_at=$(tail -n 1 "$RECORDS" | sed 's/.* --down-at //')
[ "$(/bin/date -u -d "$down_at" +%s)" -le "$(/bin/date -u -d "$(tail -n 1 "$RECORDS" | cut -d' ' -f2)" +%s)" ]
grep -qx 'failures.v1.2.5=1' "$case_dir/auto-update.state"

# A patch that failed is tried once more the next night. After a second failure it waits for a newer patch, or for the
# owner's run with --now; a success clears the count. Each pulled image is listed once, however often it is tried.
make_install retries
expect_status 1 FAIL_AT=health --patch --now
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
expect_status 1 FAIL_AT=health FAKE_DAY=2026-11-04 --patch
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 2'
: > "$CALLS"
expect_status 0 FAKE_DAY=2026-11-05 --patch
recorded '--result skipped --reason repeated_failure --from v1.2.3 --to v1.2.5 --failures 2'
never ' pull app'; never ' stop app'
[ "$(wc -l < "$case_dir/auto-update-images.tsv")" -eq 1 ]
expect_status 0 --patch --now
recorded '--result updated --from v1.2.3 --to v1.2.5'
if grep -q '^failures\.' "$case_dir/auto-update.state"; then echo 'Kept a failure count after a successful update.' >&2; exit 1; fi
# A newer patch than the held one is tried at once.
make_install held-newer
printf 'failures.v1.2.5=2\n' > "$case_dir/auto-update.state"
printf '[{"tag_name": "v1.2.6"}, {"tag_name": "v1.2.5"}]\n' > "$FIXTURES/releases.json"
write_manifest v1.2.6
expect_status 0 TARGET_LABEL=v1.2.6 FAKE_HOUR=02 --patch
recorded '--result updated --from v1.2.3 --to v1.2.6'
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"

# Situations that change nothing.
make_install not-set-up
printf 'restore=false\nsetup=false\n' > "$FIXTURES/check"
expect_status 0 --patch --now
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ]
never 'curl '; never ' pull app'
make_install no-key
rm "$case_dir/release-signing.pem"
expect_status 0 --patch --now
recorded "--result skipped --reason no_signing_key --from v1.2.3"
never 'curl '
make_install unknown-version
expect_status 1 CURRENT_LABEL=0.0.0-dev --patch --now
recorded "--result skipped --reason version_unknown"
# An install back on stable releases (the line set to stable, or removed) that still runs a nightly waits, as expected,
# for the next stable minor release; an app older than that reason gets version_unknown in its place.
for channel_line in 'UPDATE_CHANNEL=stable' ''; do
  make_install "left-nightly${channel_line:+-stable}"
  [ -z "$channel_line" ] || printf '%s\n' "$channel_line" >> "$case_dir/.env"
  expect_status 0 CURRENT_LABEL=1.2.0-nightly.3 --patch --now
  recorded "--result skipped --reason waiting_for_stable --from v1.2.0-nightly.3"
  grep -qxF 'Automatic patch update: skipped, waiting_for_stable (running v1.2.0-nightly.3, newest -).' "$temporary/output"
  never 'curl '
done
expect_status 0 CURRENT_LABEL=1.2.0-nightly.3 OLD_APP=1 --patch --now
recorded "--result skipped --reason version_unknown --from v1.2.0-nightly.3"
# A nightly label with build metadata records only the checked version.
make_install left-nightly-metadata
expect_status 0 CURRENT_LABEL=v1.2.0-nightly.3+local.1 --patch --now
recorded "--result skipped --reason waiting_for_stable --from v1.2.0-nightly.3"
make_install development-metadata
expect_status 1 CURRENT_LABEL=1.2.0+14.gabc1234 --patch --now
recorded "--result skipped --reason version_unknown"
never 'curl '
make_install development-zero
expect_status 1 CURRENT_LABEL=0.0.0 --patch --now
recorded "--result skipped --reason version_unknown --from v0.0.0"
never 'curl '
make_install releases
expect_status 1 FAIL_AT=releases --patch --now
recorded "--result skipped --reason release_list_unavailable --from v1.2.3"

# The release list is read in pages of 100, until a page that isn't full, and at most 10 pages.
release_list_requests() { grep '^curl https://api.github.com/' "$CALLS" | sed 's/^curl //'; }
full_page() { # FILE MAJOR: 100 releases, none of them of the running minor
  seq 0 99 | awk -v major="$2" 'BEGIN { printf "[" } { printf "%s{\"tag_name\": \"v%s.%s.0\"}", (NR > 1 ? ", " : ""), major, $1 } END { print "]" }' > "$1"
}
cp "$FIXTURES/releases.json" "$temporary/releases.json"
make_install one-page
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ "$(release_list_requests)" = 'https://api.github.com/repos/example/app/releases?per_page=100' ]
make_install second-page
full_page "$FIXTURES/releases.json" 3
printf '[{"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}]\n' > "$FIXTURES/releases-2.json"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ "$(release_list_requests | tr '\n' ' ')" = 'https://api.github.com/repos/example/app/releases?per_page=100 https://api.github.com/repos/example/app/releases?per_page=100&page=2 ' ]
# A page that can't be read ends the run: never a choice from part of the list.
make_install second-page-unavailable
expect_status 1 FAIL_AT=releases_page_2 --patch --now
recorded "--result skipped --reason release_list_unavailable --from v1.2.3"
never ' pull app'
never ' stop app'
make_install ten-pages
for page in 2 3 4 5 6 7 8 9 10; do full_page "$FIXTURES/releases-$page.json" "$((page + 2))"; done
printf '[{"tag_name": "v1.2.5"}]\n' > "$FIXTURES/releases-11.json"
expect_status 0 --patch --now
recorded "--result up_to_date --from v1.2.3"
[ "$(release_list_requests | wc -l)" -eq 10 ]
never 'page=11'
cp "$temporary/releases.json" "$FIXTURES/releases.json"
rm -f "$FIXTURES"/releases-*.json
make_install manifest
expect_status 1 FAIL_AT=manifest --patch --now
recorded "--result skipped --reason manifest_unavailable --from v1.2.3 --to v1.2.5"
make_install app-down
expect_status 1 FAIL_AT=app_down --patch --now
never 'auto-update check'
grep -Eq '^[0-9T:Z-]+ skipped check_failed - - - -$' "$case_dir/auto-update.result"
# A multi-gym app (its own TENANCY, from compose.yaml) records no results. One queued while it was down stays until it
# runs; then every queued one is dropped with a journal line, after an update or a rollback too, and none is sent.
make_install multi-gym
expect_status 1 APP_TENANCY=multi FAIL_AT=app_down --patch --now
[ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
for arguments in '--patch --now' 'CURRENT_LABEL=v1.2.5 --rollback'; do
  # shellcheck disable=SC2086 # Words without spaces.
  expect_status 0 APP_TENANCY=multi $arguments
  [ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ] && [ ! -e "$case_dir/auto-update.notices" ]
  grep -qxF 'Automatic update results are kept only on a single-gym install (TENANCY=single); the queued results were dropped.' "$temporary/output"
  if grep -qF 'The app could not record this result yet' "$temporary/output"; then exit 1; fi
done
grep -q '^Rollback: ' "$temporary/output"
# .env's TENANCY never reaches the app (compose.yaml sets it), so a stray line there changes nothing.
make_install env-tenancy-multi
printf 'TENANCY=multi\n' >> "$case_dir/.env"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
if grep -qF 'kept only on a single-gym install' "$temporary/output"; then exit 1; fi

# A result the app can't take yet (restoring, or down) waits and is recorded first on the next run.
make_install notice-retry
printf '2026-11-03T08:00:00Z rolled_back health_check_failed v1.2.3 v1.2.4 1 -\n' > "$case_dir/auto-update.result"
expect_status 0 FAIL_AT=notice --patch --now
[ "$(grep -c 'auto-update notice ' "$CALLS")" -eq 1 ] # One send attempt per run, including reports.
[ ! -e "$case_dir/auto-update.result" ]
[ "$(wc -l < "$RECORDS")" -eq 2 ]
recorded '--result updated --from v1.2.3 --to v1.2.5'
[ "$(wc -l < "$case_dir/auto-update.notices")" -eq 1 ]
grep -q 'An owner notice could not be sent yet' "$temporary/output"
expect_status 0 FAKE_HOUR=14 --patch
[ ! -e "$case_dir/auto-update.notices" ]
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
# One refused notice cannot hold back the next notice.
make_install notice-fairness
printf '2026-11-03T08:00:00Z rolled_back health_check_failed v1.2.3 v1.2.4 1 -\n2026-11-03T09:00:00Z rolled_back health_check_failed v1.2.3 v1.2.5 1 -\n' > "$case_dir/auto-update.result"
expect_status 0 FAIL_AT=notice_one FAKE_HOUR=14 --patch
[ "$(grep -c 'auto-update notice ' "$CALLS")" -eq 2 ]
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--to v1.2.5' "$NOTIFIED"
[ "$(wc -l < "$case_dir/auto-update.notices")" -eq 1 ]
grep -q 'v1.2.4' "$case_dir/auto-update.notices"
expect_status 0 FAKE_HOUR=14 --patch
[ "$(wc -l < "$NOTIFIED")" -eq 2 ]
[ ! -e "$case_dir/auto-update.notices" ]
# A notice queue write failure keeps the result pending for a safe replay.
make_install notice-storage-error
mkdir "$case_dir/auto-update.notices"
printf '2026-11-03T08:00:00Z rolled_back health_check_failed v1.2.3 v1.2.4 1 -\n' > "$case_dir/auto-update.result"
expect_status 0 FAKE_HOUR=14 --patch
[ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
rmdir "$case_dir/auto-update.notices"
expect_status 0 FAKE_HOUR=14 --patch
[ ! -e "$case_dir/auto-update.result" ]
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]

# Manual-only installs enforce the same three-image retention policy and discard stale inventory references.
make_install manual-pruning
stale_id="sha256:$(printf 'f%.0s' $(seq 64))"
printf 'ghcr.io/example/app:v1.2.99@%s\t%s\tv1.2.99\n' "$digest" "$stale_id" > "$case_dir/auto-update-images.tsv"
for patch_number in 4 5 6 7 8; do
  write_manifest "v1.2.$patch_number"
  expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL="v1.2.$((patch_number - 1))" "ghcr.io/example/app:v1.2.$patch_number@$digest"
done
[ "$(cut -f3 "$case_dir/auto-update-images.tsv" | tr '\n' ' ')" = 'v1.2.6 v1.2.7 v1.2.8 ' ]
never 'image prune'
grep -q -- 'trimmed' "$case_dir/version-history.tsv"
# An image still on the rollback stack keeps its saved pin after something outside the updater removed it.
gone_ref=$(awk -F '\t' '$3 == "v1.2.7" { print $1 }' "$case_dir/auto-update-images.tsv")
[ -n "$gone_ref" ]
write_manifest v1.2.9
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.8 "GONE_REF=$gone_ref" "ghcr.io/example/app:v1.2.9@$digest"
[ "$(cut -f3 "$case_dir/auto-update-images.tsv" | tr '\n' ' ')" = 'v1.2.7 v1.2.8 v1.2.9 ' ]
write_manifest v1.2.5
# One refusal does not stop later notices, and unsent outage failures are superseded by their recovery.
make_install notice-recovery
printf '2026-11-03T09:05:00Z failed rollback_failed v1.2.3 v1.2.5 1 -\n2026-11-03T10:05:00Z rolled_back rollback_failed v1.2.3 v1.2.5 1 2026-11-03T09:02:00Z\n' > "$case_dir/auto-update.result"
expect_status 0 FAKE_HOUR=14 --patch
[ "$(wc -l < "$RECORDS")" -eq 2 ]
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--result rolled_back --reason rollback_failed' "$NOTIFIED"
[ ! -e "$case_dir/auto-update.result" ] && [ ! -e "$case_dir/auto-update.notices" ]

make_install restore
checks true
expect_status 0 FAIL_AT=record --patch --now
[ ! -s "$RECORDS" ]
grep -Eq '^[0-9T:Z-]+ skipped restore_in_progress - - - -$' "$case_dir/auto-update.result"
never ' pull app'
checks
expect_status 0 --patch --now
head -n 1 "$RECORDS" | grep -Eq '^--at [0-9T:Z-]+ --result skipped --reason restore_in_progress$'
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ ! -e "$case_dir/auto-update.result" ]

# A run killed between stopping the app and pinning an image: the next run starts the pinned image first.
make_install interrupted
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 --patch
recorded "--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1"
grep -q ' up -d --no-deps --wait --wait-timeout 90 app IMAGE=configured' "$CALLS"
never 'auto-update check'
[ ! -e "$case_dir/.auto-update.inflight" ]
# A rollback request settles the killed patch first, leaving the healthy pin and history alone.
make_install interrupted-rollback
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 --rollback
recorded '--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1'
pinned ghcr.io/example/app:v1.2.3
[ ! -e "$case_dir/.auto-update.inflight" ]
never 'snapshot pre-upgrade'
# A marker from before it held more than the versions reads the same way.
make_install interrupted-older
printf 'v1.2.3 v1.2.5\n' > "$case_dir/.auto-update.inflight"
expect_status 1 --patch
recorded "--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1"
# Killed outright, and the pinned image doesn't start either: that is reported once as a failed rollback, and the
# recovery names when the app stopped.
make_install interrupted-down
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 FAIL_AT=pinned --patch
[ ! -s "$RECORDS" ] && [ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
expect_status 1 FAIL_AT=pinned --patch
[ ! -s "$RECORDS" ] && [ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
expect_status 1 --patch
head -n 1 "$RECORDS" | grep -Eq '^--at [0-9T:Z-]+ --result failed --reason rollback_failed --from v1\.2\.3 --to v1\.2\.5 --failures 1$'
recorded "--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at 2026-11-03T09:02:00Z"
[ "$(wc -l < "$RECORDS")" -eq 2 ]

# Results wait in order, and one the app refuses as invalid is dropped instead of holding back the rest.
make_install pending-order
printf '2026-11-02T09:00:00Z skipped refused v1.2.3 - - -\n2026-11-02T10:00:00Z skipped pull_failed v1.2.3 v1.2.5 - -\n' > "$case_dir/auto-update.result"
expect_status 0 --patch --now
grep -q 'refused the recorded result "skipped refused"' "$temporary/output"
[ "$(wc -l < "$RECORDS")" -eq 2 ]
head -n 1 "$RECORDS" | grep -qx -- '--at 2026-11-02T10:00:00Z --result skipped --reason pull_failed --from v1.2.3 --to v1.2.5'
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ ! -e "$case_dir/auto-update.result" ]

# The timer fires hourly: each run asks the app for the gym's timezone, and only the first run inside 02:00-05:00 of
# the gym's night acts.
make_install window
expect_status 0 FAKE_HOUR=14 --patch
called 'auto-update check'
[ ! -s "$RECORDS" ]; never 'curl '
grep -qx timezone=America/Denver "$case_dir/auto-update.state"
: > "$CALLS"
expect_status 0 FAKE_HOUR=15 --patch
called 'auto-update check'
[ ! -s "$RECORDS" ]; never 'curl '
expect_status 0 FAKE_HOUR=02 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -q '^Automatic patch update: updated from v1.2.3 to v1.2.5.$' "$temporary/output"
: > "$CALLS"
expect_status 0 FAKE_HOUR=03 --patch
never 'curl '; [ "$(wc -l < "$RECORDS")" -eq 1 ]
expect_status 0 FAKE_HOUR=02 FAKE_DAY=2026-11-04 --patch
recorded "--result up_to_date --from v1.2.5"
grep -q '^Automatic patch update: up to date (v1.2.5; no newer patch).$' "$temporary/output"

# A changed timezone counts from the new zone's next night, even when the old zone's night is already done.
make_install timezone-change
printf 'timezone=America/Denver\nnight=2026-11-03\nnight_zone=America/Denver\nnight_at=1\n' > "$case_dir/auto-update.state"
sed -i 's|^timezone=.*|timezone=Asia/Riyadh|' "$FIXTURES/check"
expect_status 0 FAKE_HOUR=02 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qx timezone=Asia/Riyadh "$case_dir/auto-update.state"
grep -qx night_zone=Asia/Riyadh "$case_dir/auto-update.state"
# Still once a night: a change of zone just after a night's run waits for the next night.
make_install timezone-same-night
printf 'timezone=America/Denver\nnight=2026-11-03\nnight_zone=America/Denver\nnight_at=%s\n' "$(/bin/date -u +%s)" > "$case_dir/auto-update.state"
sed -i 's|^timezone=.*|timezone=Asia/Riyadh|' "$FIXTURES/check"
expect_status 0 FAKE_HOUR=02 --patch
[ ! -s "$RECORDS" ]; never 'curl '
grep -qx timezone=Asia/Riyadh "$case_dir/auto-update.state"
# The app can't answer: the zone it last gave decides, and outside that zone's night nothing is reported.
make_install timezone-fallback
printf 'timezone=America/Denver\n' > "$case_dir/auto-update.state"
expect_status 0 FAIL_AT=app_down FAKE_HOUR=14 --patch
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ]
never 'auto-update check'
expect_status 1 FAIL_AT=app_down FAKE_HOUR=02 --patch
grep -Eq '^[0-9T:Z-]+ skipped check_failed - - - -$' "$case_dir/auto-update.result"

# The owner's start hour moves the three-hour window; it never crosses midnight, so the night is the gym's date.
make_install window-start
checks false true true 21
expect_status 0 FAKE_HOUR=21 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qx night=2026-11-03 "$case_dir/auto-update.state"
grep -qx window_start=21 "$case_dir/auto-update.state"
: > "$CALLS"
expect_status 0 FAKE_HOUR=22 --patch
never 'curl '; [ "$(wc -l < "$RECORDS")" -eq 1 ]
expect_status 0 FAKE_HOUR=02 FAKE_DAY=2026-11-04 --patch
never 'curl '; [ "$(wc -l < "$RECORDS")" -eq 1 ]
expect_status 0 FAKE_HOUR=00 FAKE_DAY=2026-11-04 --patch
never 'curl '; [ "$(wc -l < "$RECORDS")" -eq 1 ]
# Anything but an hour from 0 to 21 reads as 02:00.
make_install window-start-invalid
checks false true true 22
expect_status 0 FAKE_HOUR=22 --patch
[ ! -s "$RECORDS" ]; never 'curl '
grep -qx window_start=2 "$case_dir/auto-update.state"
expect_status 0 FAKE_HOUR=02 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
# An app that names no start hour keeps 02:00-05:00.
make_install window-start-older-app
expect_status 0 FAKE_HOUR=21 --patch
[ ! -s "$RECORDS" ]; never 'curl '
expect_status 0 FAKE_HOUR=02 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
# The app can't answer: the start hour it last gave decides, so 02:30 is outside a 21:00 window and reports nothing.
make_install window-start-fallback
printf 'timezone=America/Denver\nwindow_start=21\n' > "$case_dir/auto-update.state"
expect_status 0 FAIL_AT=app_down FAKE_HOUR=02 --patch
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ]
never 'auto-update check'
expect_status 1 FAIL_AT=app_down FAKE_HOUR=21 --patch
grep -Eq '^[0-9T:Z-]+ skipped check_failed - - - -$' "$case_dir/auto-update.result"
# Moving the start hour just after a night's run waits six hours, so a window moved from 21:00 to 00:00 doesn't
# update again three hours later on the next date.
# night_state NIGHT START SECONDS_AGO: the state after a run on NIGHT in UTC with START, SECONDS_AGO seconds ago.
night_state() {
  sed -i 's|^timezone=.*|timezone=UTC|' "$FIXTURES/check"
  printf 'timezone=UTC\nwindow_start=%s\nnight=%s\nnight_zone=UTC\nnight_start=%s\nnight_at=%s\n' \
    "$2" "$1" "$2" "$(($(/bin/date -u +%s) - $3))" > "$case_dir/auto-update.state"
}
make_install window-start-earlier
checks false true true 0
night_state 2026-11-03 21 10800
expect_status 0 FAKE_HOUR=00 FAKE_DAY=2026-11-04 --patch
called 'auto-update check'
[ ! -s "$RECORDS" ]; never 'curl '
grep -qx night=2026-11-03 "$case_dir/auto-update.state"
# The night after, the new start hour updates and is stored with the night.
make_install window-start-earlier-next-night
checks false true true 0
night_state 2026-11-03 21 97200
expect_status 0 FAKE_HOUR=00 FAKE_DAY=2026-11-05 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qx night=2026-11-05 "$case_dir/auto-update.state"
grep -qx night_start=0 "$case_dir/auto-update.state"
# Moving the start hour later the same date still counts tonight's date as done.
make_install window-start-later
checks false true true 21
night_state 2026-11-04 0 75600
expect_status 0 FAKE_HOUR=21 FAKE_DAY=2026-11-04 --patch
[ ! -s "$RECORDS" ]; never 'curl '
grep -qx night_start=0 "$case_dir/auto-update.state"
# A state from before the start hour was stored means 02:00: with the window unchanged, tonight's date decides.
make_install window-start-unstored
checks false true true 2
printf 'timezone=America/Denver\nnight=2026-11-03\nnight_zone=America/Denver\nnight_at=%s\n' "$(/bin/date -u +%s)" > "$case_dir/auto-update.state"
expect_status 0 FAKE_HOUR=02 --patch
[ ! -s "$RECORDS" ]; never 'curl '
printf 'timezone=America/Denver\nnight=2026-11-02\nnight_zone=America/Denver\nnight_at=%s\n' "$(/bin/date -u +%s)" > "$case_dir/auto-update.state"
expect_status 0 FAKE_HOUR=02 --patch
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qx night_start=2 "$case_dir/auto-update.state"

# Another update holds the lock: this run does nothing.
make_install locked
if ! flock "$case_dir/.update.lock" sh "$case_dir/update.sh" --patch --now > "$temporary/output" 2>&1; then exit 1; fi
grep -qxF 'Another update is running; this run does nothing.' "$temporary/output"
[ ! -s "$CALLS" ]
# The updater sidecar asks for a status of its own, so it tries its nightly run again soon.
status=0
UPDATE_BUSY_STATUS=75 flock "$case_dir/.update.lock" sh "$case_dir/update.sh" --patch > "$temporary/output" 2>&1 || status=$?
[ "$status" -eq 75 ] && grep -qxF 'Another update is running; this run does nothing.' "$temporary/output"
[ ! -s "$CALLS" ]
# Any other run refuses, naming every command that takes the lock.
if flock "$case_dir/.update.lock" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then exit 1; fi
grep -qxF 'An update, key rotation or installer run is running.' "$temporary/output"
[ ! -s "$CALLS" ]
for arguments in '--patch extra' '--now' '--patch --later'; do
  # shellcheck disable=SC2086
  if sh "$case_dir/update.sh" $arguments > /dev/null 2>&1; then echo "Accepted: $arguments" >&2; exit 1; fi
done
# Host updates use a real archive and signatures, with distinguishable old and new scripts and units.
host_release() {
  mkdir -p "$case_dir/systemd" "$case_dir/postgres"
  cp "$source_dir/rotate-key.sh" "$source_dir/restore.sh" "$case_dir/"
  cp "$source_dir/Caddyfile" "$case_dir/"
  cp "$source_dir/postgres/01-roles.sh" "$case_dir/postgres/"
  cp "$source_dir/systemd/"* "$case_dir/systemd/"
  for unit in plaingym-update.service plaingym-update.timer; do printf 'old unit %s\n' "$unit" > "$SYSTEMD_UNIT_DIR/$unit"; done
  mkdir -p "$FIXTURES/host/deploy"
  cp -R "$case_dir/systemd" "$case_dir/postgres" "$FIXTURES/host/deploy/"
  for file in update.sh lib.sh rotate-key.sh restore.sh compose.yaml Caddyfile release-signing.pem; do cp "$case_dir/$file" "$FIXTURES/host/deploy/"; done
  # This generation cannot run with the old library, even just after sourcing it.
  awk '{ print; if ($0 == ". \"$SCRIPTS/lib.sh\"") print "new_library_only" }' "$case_dir/update.sh" > "$FIXTURES/host/deploy/update.sh"
  awk '{ print; if ($0 == ". \"$ROOT/lib.sh\"") print "new_library_only" }' "$case_dir/rotate-key.sh" > "$FIXTURES/host/deploy/rotate-key.sh"
  # The generated function reads FIXTURES when the new library is loaded.
  # shellcheck disable=SC2016
  printf '\nnew_library_only() { echo new-updater >> "$FIXTURES/generations"; }\n' >> "$FIXTURES/host/deploy/lib.sh"
  printf '\n# New unit generation\n' >> "$FIXTURES/host/deploy/systemd/plaingym-update.service"
  write_manifest v1.2.5
  sed -i 's#manifest/1#manifest/2#' "$FIXTURES/manifest"
  printf 'rollback_floor=v1.2.0\n' >> "$FIXTURES/manifest"
  host_sign
}
host_sign() {
  tar -czf "$FIXTURES/host.tar.gz" -C "$FIXTURES/host" deploy
  # Replace only the host extension when signing again.
  sed '/^host[._]/d; /^deploy_archive/d' "$FIXTURES/manifest" > "$FIXTURES/manifest.next"
  mv "$FIXTURES/manifest.next" "$FIXTURES/manifest"
  printf 'host_format=1\ndeploy_archive=plaingym-deploy-v1.2.5.tar.gz\ndeploy_archive_sha256=sha256:%s\n' \
    "$(sha256sum "$FIXTURES/host.tar.gz" | cut -d' ' -f1)" >> "$FIXTURES/manifest"
  for file in update.sh lib.sh rotate-key.sh restore.sh release-signing.pem systemd/plaingym-update.service systemd/plaingym-update.timer; do
    printf 'host.%s=sha256:%s\n' "$(printf '%s' "$file" | tr '[:upper:]' '[:lower:]')" \
      "$(sha256sum "$FIXTURES/host/deploy/$file" | cut -d' ' -f1)" >> "$FIXTURES/manifest"
  done
  openssl pkeyutl -sign -inkey "$FIXTURES/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
old_hosts() {
  cmp -s "$source_dir/update.sh" "$case_dir/update.sh"
  cmp -s "$source_dir/lib.sh" "$case_dir/lib.sh"
  [ "$(stat -c %a "$case_dir/lib.sh")" = 644 ]
  grep -qx 'old unit plaingym-update.service' "$SYSTEMD_UNIT_DIR/plaingym-update.service"
  pinned "${1:-ghcr.io/example/app:v1.2.3}"
  [ ! -d "$case_dir/.host-update" ]
}
make_install host-success
host_release
expect_status 0 --patch --now
pinned "$target"
for file in update.sh lib.sh systemd/plaingym-update.service; do cmp -s "$case_dir/$file" "$FIXTURES/host/deploy/$file"; done
grep -q 'New unit generation' "$SYSTEMD_UNIT_DIR/plaingym-update.service"
grep -qx "ExecStart=/bin/sh $case_dir/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
called 'systemctl daemon-reload'
[ "$(grep -c '^tar -xzf ' "$CALLS")" -eq 1 ]
[ "$(line_of 'openssl pkeyutl -verify')" -lt "$(line_of 'curl .*plaingym-deploy-')" ]
[ ! -e "$FIXTURES/generations" ] # The running shell finishes the inode it opened before replacement.
expect_status 0 CURRENT_LABEL=v1.2.5 --patch --now
grep -qx new-updater "$FIXTURES/generations" # The next invocation uses the new updater.
# Rollback restores the scripts and rendered units kept with the previous image.
# An explicitly replaced trust key must survive that rollback, even though the snapshot held the old one.
openssl pkey -in "$FIXTURES/other.pem" -pubout -out "$case_dir/release-signing.pem"
cp "$case_dir/release-signing.pem" "$temporary/rotated-public.pem"
expect_status 0 CURRENT_LABEL=v1.2.5 --rollback
old_hosts "$PREVIOUS_ID"
cmp -s "$temporary/rotated-public.pem" "$case_dir/release-signing.pem"

make_install host-manual
host_release
expect_status 0 "$target"
pinned "$target"
# An update by hand reports at once: only the unattended runs wait for the start to settle.
never 'inspect container-1'
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
expect_status 0 --rollback
old_hosts "$PREVIOUS_ID"

# --- Overnight restarts: Ubuntu's marker says a security update needs one, and the night's run does it at its end. ---
restart_install() { # NAME: an install whose server needs a restart
  make_install "$1"
  : > "$RESTART_FILES_ROOT/var/run/reboot-required"
  printf 'linux-image-6.8.0-99-generic\nlinux-base\nlinux-base\n' > "$RESTART_FILES_ROOT/var/run/reboot-required.pkgs"
}
restarts_are() { # COUNT: the restarts since the calls were last cleared
  [ "$(grep -c '^systemctl reboot$' "$CALLS")" -eq "$1" ] || { echo "Expected $1 restarts." >&2; cat "$CALLS" >&2; exit 1; }
}
waits() { grep -qF "The server needs a restart for a security update (linux-base linux-image-6.8.0-99-generic), but $1" "$temporary/output"; }
next_night() { echo $(($(cat "$FIXTURES/clock-offset" 2>/dev/null || echo 0) + 86400)) > "$FIXTURES/clock-offset"; }

# No marker: nothing is asked, recorded or restarted.
make_install restart-not-needed
expect_status 0 FAKE_HOUR=02 --patch
restarts_are 0; never 'pg_locks'; never 'systemctl is-enabled'
[ ! -e "$case_dir/server-restart.state" ]
# After the night's update, once: the night is recorded first, under the update lock, and the journal names the packages.
restart_install restart
expect_status 0 FAKE_HOUR=02 --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
restarts_are 1
[ "$(line_of 'auto-update record')" -lt "$(line_of '^systemctl reboot')" ]
called '^at restart: restarted=2026-11-03 [0-9]*$'; never 'at restart: unlocked'
grep -qxF 'Restarting the server for a security update (linux-base linux-image-6.8.0-99-generic). The app starts again by itself.' "$temporary/output"
[ -z "$(find "$case_dir" -maxdepth 1 -name '*.next' -print)" ]
# The marker stays: not again that night, once the next night, and not again after a change of timezone.
expect_status 0 FAKE_HOUR=03 --patch
expect_status 0 FAKE_HOUR=04 --patch
restarts_are 1
next_night
expect_status 0 FAKE_HOUR=02 FAKE_DAY=2026-11-04 --patch
restarts_are 2
sed -i 's|^timezone=.*|timezone=Asia/Riyadh|' "$FIXTURES/check"
expect_status 0 FAKE_HOUR=02 FAKE_DAY=2026-11-05 --patch
restarts_are 2
rm "$FIXTURES/clock-offset"
# A clock that was years ahead doesn't hold restarts back.
restart_install restart-clock
printf 'restarted=2031-01-01 1924992000\n' > "$case_dir/server-restart.state"
expect_status 0 FAKE_HOUR=02 --patch
restarts_are 1
# A restart that fails is tried the next night, not the next hour.
restart_install restart-fails
expect_status 0 FAIL_AT=reboot FAKE_HOUR=02 --patch
grep -qxF 'The server did not restart; the next night tries again.' "$temporary/output"
expect_status 0 FAKE_HOUR=03 --patch
restarts_are 1

# Only the nightly run in its window: not outside it, not with --now, not in an update, rollback or Update now by hand.
restart_install restart-other-runs
expect_status 0 FAKE_HOUR=01 --patch
expect_status 0 FAKE_HOUR=05 --patch
expect_status 0 FAKE_HOUR=03 --patch --now
expect_status 0 FAKE_HOUR=03 --request
expect_status 0 FAKE_HOUR=03 CURRENT_LABEL=v1.2.5 --rollback
expect_status 0 FAKE_HOUR=03 "$target"
restarts_are 0
[ ! -e "$case_dir/server-restart.state" ]
# An update that ends after the window leaves the restart for the next night.
restart_install restart-window-closed
expect_status 0 FAIL_AT=window_closes FAKE_HOUR=04 --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
restarts_are 0
rm "$FIXTURES/hour"
# The owner's own window decides.
restart_install restart-own-window
checks false true true 21
expect_status 0 FAKE_HOUR=02 --patch
restarts_are 0
expect_status 0 FAKE_HOUR=23 --patch
restarts_are 1

# Whatever the run did about the app: updates off, no backups, or an update that rolled back.
restart_install restart-updates-off
checks false false true
expect_status 0 FAKE_HOUR=02 --patch
recorded '--result skipped --reason disabled --from v1.2.3'
restarts_are 1
restart_install restart-rolled-back
expect_status 1 FAIL_AT=health FAKE_HOUR=02 --patch
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
[ "$(line_of "up -d .* IMAGE=$PREVIOUS_ID")" -lt "$(line_of '^systemctl reboot')" ]
restarts_are 1
# Not while an update is unfinished: its rollback failed, or a signal stopped the run. The run that repairs it leaves the
# restart to the one after.
restart_install restart-rollback-failed
expect_status 1 FAIL_AT=rollback FAKE_HOUR=02 --patch
waits 'an update or key rotation is unfinished'
expect_status 1 FAKE_HOUR=03 --patch
restarts_are 0
expect_status 0 FAKE_HOUR=04 --patch
restarts_are 1
restart_install restart-interrupted
expect_status 130 FAIL_AT=snapshot_signal FAKE_HOUR=02 --patch
restarts_are 0
restart_install restart-rotation
touch "$case_dir/.rotate-key.inflight"
expect_status 0 FAKE_HOUR=02 --patch
restarts_are 0
# Another update, a key rotation or the installer holds the lock.
restart_install restart-locked
FAKE_HOUR=02 flock "$case_dir/.update.lock" sh "$case_dir/update.sh" --patch > "$temporary/output" 2>&1
restarts_are 0

# Turned off: a line each night, and no restart. A value that is neither on nor off counts as off.
restart_install restart-off
printf 'SERVER_RESTART=off\n' >> "$case_dir/.env"
off_line='A restart of the server is waiting: a security update needs it (linux-base linux-image-6.8.0-99-generic), and SERVER_RESTART'
expect_status 0 FAKE_HOUR=02 --patch
grep -qxF "$off_line is off in .env. Restart the server yourself (sudo reboot)." "$temporary/output"
expect_status 0 FAKE_HOUR=03 --patch
if grep -q 'restart' "$temporary/output"; then echo 'Said twice in a night that a restart waits.' >&2; exit 1; fi
next_night
expect_status 0 FAKE_HOUR=02 FAKE_DAY=2026-11-04 --patch
grep -qF "$off_line is off in .env." "$temporary/output"
rm "$FIXTURES/clock-offset"
restarts_are 0
# On again the same night: the line about waiting doesn't count as the restart.
sed -i 's/^SERVER_RESTART=.*/SERVER_RESTART=on/' "$case_dir/.env"
expect_status 0 FAKE_HOUR=03 FAKE_DAY=2026-11-04 --patch
restarts_are 1
restart_install restart-setting-typo
printf 'SERVER_RESTART=no\n' >> "$case_dir/.env"
expect_status 0 FAKE_HOUR=02 --patch
grep -qF "$off_line in .env is neither on nor off." "$temporary/output"
restarts_are 0

# A package install that runs (apt and dpkg hold fcntl locks) or was left half done: a later run that night restarts.
hold_lock() { # FILE COMMAND...: run COMMAND while another process holds FILE's fcntl lock
  python3 -c '
import fcntl, subprocess, sys
with open(sys.argv[1], "w") as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX)
    sys.exit(subprocess.run(sys.argv[2:]).returncode)' "$@"
}
for lock in lib/dpkg/lock-frontend lib/dpkg/lock cache/apt/archives/lock run/unattended-upgrades.lock; do
  restart_install "restart-$(printf '%s' "$lock" | tr '/' '-')"
  FAKE_HOUR=02 hold_lock "$RESTART_FILES_ROOT/var/$lock" sh "$case_dir/update.sh" --patch > "$temporary/output" 2>&1
  waits 'a package install is running or unfinished'
  restarts_are 0
  # The file stays; only its lock counts.
  expect_status 0 FAKE_HOUR=03 --patch
  restarts_are 1
done
restart_install restart-dpkg-unfinished
printf 'Package: linux-image\nStatus: install ok half-configured\nVersion: 1\nArchitecture: amd64\nMaintainer: a\nDescription: a\n' > "$RESTART_FILES_ROOT/var/lib/dpkg/status"
expect_status 0 FAKE_HOUR=02 --patch
waits 'a package install is running or unfinished'
sed -i 's/half-configured/installed/' "$RESTART_FILES_ROOT/var/lib/dpkg/status"
: > "$RESTART_FILES_ROOT/var/lib/dpkg/updates/0001"
expect_status 0 FAKE_HOUR=03 --patch
waits 'a package install is running or unfinished'
restarts_are 0
rm "$RESTART_FILES_ROOT/var/lib/dpkg/updates/0001"
expect_status 0 FAKE_HOUR=04 --patch
restarts_are 1
: > "$RESTART_FILES_ROOT/var/lib/dpkg/status"

# A restore, a backup, or an app or database that can't say: it waits for a later run.
restart_install restart-restoring
printf 'timezone=America/Denver\n' > "$case_dir/auto-update.state"
checks true
expect_status 0 FAKE_HOUR=02 --patch
waits 'a restore is in progress'
expect_status 1 FAIL_AT=app_down FAKE_HOUR=02 --patch
waits "the app doesn't answer"
checks
expect_status 0 BACKUP_LOCKS=1 FAKE_HOUR=02 --patch
waits 'a backup or restore is running'
expect_status 0 BACKUP_LOCKS=down FAKE_HOUR=03 --patch
waits "the database doesn't answer"
# Nor when something that runs now wouldn't come back, or the night can't be recorded.
expect_status 0 RESTART_POLICY=no FAKE_HOUR=03 --patch
waits 'not everything that runs now would start again by itself'
expect_status 0 OTHER_POLICY=no FAKE_HOUR=03 --patch
waits 'not everything that runs now would start again by itself'
expect_status 0 BOOT_DISABLED=1 FAKE_HOUR=03 --patch
waits 'not everything that runs now would start again by itself'
mkdir "$case_dir/server-restart.state.next"
expect_status 0 FAKE_HOUR=03 --patch
grep -qF "the night couldn't be recorded" "$temporary/output"
restarts_are 0
rmdir "$case_dir/server-restart.state.next"
expect_status 0 FAKE_HOUR=04 --patch
restarts_are 1

# An install from before this gets it with the release's signed host files, and needs no line in .env: the old updater
# installs them, and the next hourly run restarts the server.
restart_install restart-refreshed
host_release
grep -v 'server_restart_due; then restarting' "$source_dir/update.sh" > "$case_dir/update.sh"
expect_status 0 FAKE_HOUR=02 --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
restarts_are 0
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
expect_status 0 CURRENT_LABEL=v1.2.5 FAKE_HOUR=03 --patch
restarts_are 1
rm "$RESTART_FILES_ROOT/var/run/reboot-required" "$RESTART_FILES_ROOT/var/run/reboot-required.pkgs"

for failure in host_midway host_reload host_history_mkdir host_history_copy; do
  make_install "$failure"
  host_release
  expect_status 1 "FAIL_AT=$failure" --patch --now
  old_hosts
  [ -z "$(find "$case_dir" -maxdepth 1 -name '.host-prepare.*' -print)" ]
  [ -z "$(find "$case_dir/.host-history" -name '*.next' -print 2>/dev/null)" ]
done
# Even a persistent systemd failure must not skip image rollback or leave its history starting.
make_install host-reload-always
host_release
expect_status 1 FAIL_AT=host_reload_always --patch --now
cmp -s "$source_dir/update.sh" "$case_dir/update.sh"
cmp -s "$source_dir/lib.sh" "$case_dir/lib.sh"
[ -d "$case_dir/.host-update" ]
called "up -d .* IMAGE=$PREVIOUS_ID"
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
tail -n 2 "$case_dir/version-history.tsv" | cut -f4 | tr '\n' ' ' | grep -qx 'failed rollback '
[ ! -e "$case_dir/.auto-update.inflight" ]
expect_status 1 FAIL_AT=host_reload_always --patch --now # The next run preserves the restored generation and journal.
cmp -s "$source_dir/lib.sh" "$case_dir/lib.sh"
expect_status 0 --patch --now
[ ! -d "$case_dir/.host-update" ]

make_install host-rollback-reload-always
host_release
expect_status 0 --patch --now
expect_status 1 FAIL_AT=host_reload_always CURRENT_LABEL=v1.2.5 --rollback
pinned "$target"
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
[ -d "$case_dir/.host-update" ]
called "up -d .* IMAGE=$DIGEST" # A failed rollback restarts the image it began on.
recorded '--result rolled_back --reason health_check_failed --from v1.2.5 --to v1.2.3'
tail -n 2 "$case_dir/version-history.tsv" | cut -f4 | tr '\n' ' ' | grep -qx 'failed rollback '

# A process killed between renames leaves a durable journal; the next invocation restores before acting.
make_install host-killed
host_release
expect_status 137 FAIL_AT=host_killed --patch --now
[ -d "$case_dir/.host-update" ]
cmp -s "$source_dir/lib.sh" "$case_dir/lib.sh" # New updater, old library at the interruption.
checks false false
expect_status 1 --patch --now # Reports recovery of the interrupted automatic attempt.
old_hosts
[ ! -e "$FIXTURES/generations" ] # Recovery re-execs the old updater; new top-level code never runs.

make_install host-killed-rotation
host_release
expect_status 137 FAIL_AT=host_killed --patch --now
rotation_old=$(printf 'a%.0s' $(seq 64))
printf 'APP_ENCRYPTION_KEY=%s\n' "$rotation_old" >> "$case_dir/.env"
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
old_hosts
[ "$(awk -F= '$1 == "APP_ENCRYPTION_KEY" { print $2 }' "$case_dir/.env")" != "$rotation_old" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
called ' /app/maintenance.mjs rotate-key'
[ "$(line_of 'systemctl daemon-reload')" -lt "$(line_of ' /app/maintenance.mjs rotate-key')" ]
[ ! -e "$FIXTURES/generations" ]

make_install host-killed-rotation-marker
host_release
expect_status 137 FAIL_AT=host_killed --patch --now
touch "$case_dir/.rotate-key.inflight"
expect_status 0 --patch --now
old_hosts # Host recovery happens before the early rotation check, too.
[ ! -e "$FIXTURES/generations" ]

make_install host-cleanup-killed
host_release
expect_status 137 FAIL_AT=host_cleanup_killed --patch --now
pinned "$target"
[ ! -d "$case_dir/.host-update" ]
expect_status 0 CURRENT_LABEL=v1.2.5 --patch --now
pinned "$target"
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
[ -z "$(find "$case_dir" -maxdepth 1 -name '.host-retired.*' -print)" ]

make_install host-pin-signal
host_release
expect_status 0 FAIL_AT=host_pin_signal --patch --now
pinned "$target"
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
recorded "--result updated --from v1.2.3 --to v1.2.5"
never "up -d .* IMAGE=$PREVIOUS_ID"
[ ! -e "$case_dir/.schema-attempt" ] && [ ! -e "$case_dir/.schema-recovery" ] && [ ! -e "$case_dir/schema-compatibility.yaml.before" ]

make_install host-pin-signal-manual
host_release
expect_status 0 FAIL_AT=host_pin_signal "$target"
pinned "$target"
[ ! -e "$case_dir/.schema-attempt" ] && [ ! -e "$case_dir/.schema-recovery" ] && [ ! -e "$case_dir/schema-compatibility.yaml.before" ]

# A manual update first settles a killed nightly patch, even after the owner hand-started the app.
make_install manual-after-killed-patch
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 ghcr.io/example/app:v1.3.0
[ ! -e "$case_dir/.auto-update.inflight" ]
recorded '--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1'
never 'IMAGE=ghcr.io/example/app:v1.3.0'
pinned ghcr.io/example/app:v1.2.3

# Saved host generations follow the local image inventory and saved pins (see the pruning case above).
for inventory in available unavailable; do
  make_install "host-history-$inventory"
  orphan=$(printf 'f%.0s' $(seq 64))
  mkdir -p "$case_dir/.host-history/$orphan" "$case_dir/.host-history/${PREVIOUS_ID#sha256:}"
  if [ "$inventory" = available ]; then
    expect_status 0 --patch --now
    [ ! -d "$case_dir/.host-history/$orphan" ]
  else
    expect_status 0 FAIL_AT=image_list --patch --now
    [ -d "$case_dir/.host-history/$orphan" ]
  fi
  [ -d "$case_dir/.host-history/${PREVIOUS_ID#sha256:}" ]
done

for corruption in archive file signature key; do
  make_install "host-$corruption"
  host_release
  case "$corruption" in
    archive) printf 'tampered' >> "$FIXTURES/host.tar.gz" ;;
    file)
      printf '# tampered\n' >> "$FIXTURES/host/deploy/lib.sh"
      tar -czf "$FIXTURES/host.tar.gz" -C "$FIXTURES/host" deploy
      # Even a correctly signed archive digest cannot override the signed digest of an individual file.
      sed -i "s/^deploy_archive_sha256=.*/deploy_archive_sha256=sha256:$(sha256sum "$FIXTURES/host.tar.gz" | cut -d' ' -f1)/" "$FIXTURES/manifest"
      openssl pkeyutl -sign -inkey "$FIXTURES/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig" ;;
    signature) printf 'released=changed\n' >> "$FIXTURES/manifest" ;;
    key) openssl pkey -in "$FIXTURES/other.pem" -pubout -out "$FIXTURES/host/deploy/release-signing.pem"; host_sign ;;
  esac
  expect_status 1 --patch --now
  old_hosts
  never ' stop app'
done
# An archive that can't be downloaded is a transient skip, not a refused release.
make_install host-download
host_release
expect_status 1 FAIL_AT=archive --patch --now
recorded "--result skipped --reason manifest_unavailable --from v1.2.3 --to v1.2.5"
old_hosts
never ' stop app'
make_install host-download-manual
host_release
expect_status 1 FAIL_AT=archive "$target"
grep -q 'Could not download the deployment files of v1.2.5' "$temporary/output"
old_hosts
never ' stop app'

# --- PostgreSQL and Caddy images ---------------------------------------------------------------------------------
override_text() { # SERVICES...: infrastructure-images.yaml as update.sh writes it for these services
  header='PostgreSQL and Caddy run the images .env names (POSTGRES_IMAGE, CADDY_IMAGE).'
  case " $* " in
    *' tunnel '*) header='PostgreSQL, Caddy and the tunnel run the images .env names (POSTGRES_IMAGE, CADDY_IMAGE, TUNNEL_IMAGE).' ;;
  esac
  printf '%s\n' "# Written by update.sh; don't edit. $header" 'services:'
  for service do
    case "$service" in
      postgres) printf '%s\n' '  postgres:' "    image: '\${POSTGRES_IMAGE:-$P0}'" ;;
      caddy) printf '%s\n' '  caddy:' "    image: '\${CADDY_IMAGE:-$C0}'" ;;
      tunnel) printf '%s\n' '  tunnel:' "    image: '\${TUNNEL_IMAGE:-$T0}'" ;;
    esac
  done
}
restored='120 postgres caddy IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset'
no_line() { if grep -Eq "^($1)=" "$case_dir/.env"; then echo "Unexpected .env line: $1" >&2; exit 1; fi; }

# A manifest names both images or neither: PostgreSQL 18 on its default variant and Caddy 2 on Alpine, by digest.
make_install infra-manifest
(
  ROOT=$case_dir
  # shellcheck source=deploy/lib.sh
  . "$case_dir/lib.sh"
  images_accepted() { # POSTGRES CADDY: manifest_check on the fixture's manifest with these keys added (- for none)
    cp "$FIXTURES/manifest" "$temporary/images-manifest"
    [ "$1" = - ] || printf 'postgres_image=%s\n' "$1" >> "$temporary/images-manifest"
    [ "$2" = - ] || printf 'caddy_image=%s\n' "$2" >> "$temporary/images-manifest"
    manifest_check "$temporary/images-manifest" v1.2.5
  }
  images_accepted "$P1" "$C1"
  images_accepted - -
  for refused in "$P1 -" "- $C1" "postgres:19@$(infra_digest 4) $C1" "postgres:18-alpine@$(infra_digest 4) $C1" \
    "postgres:18 $C1" "$P1 caddy:3.0.0-alpine@$(infra_digest 7)" "$P1 caddy:2.11.8@$(infra_digest 7)"; do
    # shellcheck disable=SC2086 # Two words without spaces.
    if images_accepted $refused; then echo "manifest_check accepted: $refused" >&2; exit 1; fi
  done
  # The Cloudflare Tunnel image stands apart from that rule: with both, or neither, and only by its date tag and digest.
  tunnel_accepted() { # TUNNEL POSTGRES CADDY
    images_accepted "$2" "$3" && cp "$temporary/images-manifest" "$temporary/tunnel-manifest" \
      && printf 'tunnel_image=%s\n' "$1" >> "$temporary/tunnel-manifest" && manifest_check "$temporary/tunnel-manifest" v1.2.5
  }
  tunnel_accepted "$T1" "$P1" "$C1"
  tunnel_accepted "$T1" - -
  for refused in "cloudflare/cloudflared:latest@$(infra_digest 8)" cloudflare/cloudflared:2026.12.0 \
    "example/cloudflared:2026.12.0@$(infra_digest 8)" "cloudflare/cloudflared:26.12.0@$(infra_digest 8)" "cloudflared:2026.12.0@$(infra_digest 8)"; do
    if tunnel_accepted "$refused" "$P1" "$C1"; then echo "manifest_check accepted tunnel_image=$refused" >&2; exit 1; fi
  done
)

# Newer images: both are pulled and checked while the app runs, PostgreSQL moves after the snapshot while the app is
# stopped, Caddy once the app is healthy, and one rename of .env commits the app and both images.
make_install infra-success
with_images "$P1" "$C1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
pinned "$target"
[ "$(grep -c '^POSTGRES_IMAGE=' "$case_dir/.env")" -eq 1 ] && grep -qx "POSTGRES_IMAGE=$P1" "$case_dir/.env"
[ "$(grep -c '^CADDY_IMAGE=' "$case_dir/.env")" -eq 1 ] && grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
# The schema guard of the swap is listed after the override.
grep -qx 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml:schema-compatibility.yaml' "$case_dir/.env"
override_text postgres caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
cmp -s "$FIXTURES/compose.yaml" "$case_dir/compose.yaml"
[ ! -e "$case_dir/.infrastructure-update" ] && [ ! -e "$case_dir/infrastructure-images.yaml.next" ]
for check in "pull $P1" "pull $C1" ' --entrypoint postgres ' ' --entrypoint caddy '; do
  [ "$(line_of "$check")" -lt "$(line_of ' stop app')" ]
done
[ "$(line_of ' snapshot pre-upgrade')" -lt "$(line_of "120 postgres IMAGE=configured POSTGRES_IMAGE=$P1 CADDY_IMAGE=unset")" ]
[ "$(line_of '120 postgres IMAGE')" -lt "$(line_of 'server_version_num')" ]
[ "$(line_of 'server_version_num')" -lt "$(line_of " 90 app IMAGE=$target")" ]
[ "$(line_of ' node /app/deploy/healthcheck.mjs')" -lt "$(line_of "60 caddy IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=$C1")" ]
[ "$(line_of "image rm $(infra_digest 3)")" -gt "$(line_of '60 caddy IMAGE')" ]
grep '^image rm ' "$CALLS" | tail -n 1 | grep -q "^image rm $(infra_digest 6) "
# After it only the pulled-image list's checks run.
awk -v rm="image rm $(infra_digest 6) " 'index($0, rm) == 1 { after = 1; next }
  after && index($0, "image inspect ") != 1 { bad = 1 } END { exit bad }' "$CALLS"
# Both pulled images run now, so the record keeps them.
printf '%s\n' "$(infra_digest 4)" "$(infra_digest 7)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
never "$restored"
# Before the swap writes the schema guard, a Compose call loads compose.yaml and then the override.
grep ' stop app' "$CALLS" | grep -q -- "-f $case_dir/compose.yaml -f $case_dir/infrastructure-images.yaml stop app"

# A release naming the images the install runs, or none: no Docker call for them, no file and no .env line.
for images in same none; do
  make_install "infra-$images"
  [ "$images" = none ] || with_images "$P0" "$C0"
  expect_status 0 --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  never 'pull postgres'; never 'pull caddy'; never ' --entrypoint postgres '; never "image inspect $P0"
  never '120 postgres'; never '60 caddy'
  [ ! -e "$case_dir/infrastructure-images.yaml" ]
  no_line 'POSTGRES_IMAGE|CADDY_IMAGE'
  if grep -q infrastructure-images "$case_dir/.env"; then echo 'COMPOSE_FILE lists the override.' >&2; exit 1; fi
done

# Only Caddy's image differs: PostgreSQL is never recreated or queried.
make_install infra-caddy
with_images "$P0" "$C1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never '120 postgres'; never 'server_version_num'; never 'pull postgres'
grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
no_line POSTGRES_IMAGE
override_text postgres caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
called "image rm $(infra_digest 6)"
never "image rm $(infra_digest 3)"

# An image that can't be pulled, or fails its check, skips the update before anything stops.
make_install infra-pull
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=infra_pull --patch --now
recorded "--result skipped --reason pull_failed --from v1.2.3 --to v1.2.5"
never ' stop app'
[ ! -e "$case_dir/infrastructure-images.yaml" ]
make_install infra-check
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=postgres_check --patch --now
recorded "--result skipped --reason infrastructure_check_failed --from v1.2.3 --to v1.2.5"
never ' stop app'
[ ! -e "$case_dir/infrastructure-images.yaml" ]

# PostgreSQL doesn't start on its new image, or answers with another major or collation version: both services go back
# to the images .env names, then the previous app starts; .env keeps the previous pin.
attempt=0
for failure in FAIL_AT=postgres_up 'PG_CHECK=18|f' 'PG_CHECK=17|t'; do
  attempt=$((attempt + 1))
  make_install "infra-startup-$attempt"
  with_images "$P1" "$C1"
  expect_status 1 "$failure" --patch --now
  recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
  [ "$(line_of '120 postgres IMAGE')" -lt "$(line_of "$restored")" ]
  [ "$(line_of "$restored")" -lt "$(line_of " 90 app IMAGE=$PREVIOUS_ID")" ]
  never " 90 app IMAGE=$target"
  pinned ghcr.io/example/app:v1.2.3
  no_line POSTGRES_IMAGE
  [ ! -e "$case_dir/.infrastructure-update" ]
done

# The app's health check fails after PostgreSQL moved: both services go back before the previous app starts.
make_install infra-health
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=health --patch --now
recorded "--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1"
[ "$(line_of ' node /app/deploy/healthcheck.mjs')" -lt "$(line_of "$restored")" ]
[ "$(line_of "$restored")" -lt "$(line_of " 90 app IMAGE=$PREVIOUS_ID")" ]
never '60 caddy'
no_line 'POSTGRES_IMAGE|CADDY_IMAGE'
[ ! -e "$case_dir/.infrastructure-update" ]

# Caddy doesn't start on its new image, or doesn't keep running: the same restore, and only COMPOSE_FILE changed.
for failure in caddy_up caddy_settle; do
  make_install "infra-$failure"
  with_images "$P1" "$C1"
  cp "$case_dir/.env" "$temporary/env-before"
  expect_status 1 FAIL_AT=$failure --patch --now
  recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
  [ "$(line_of '60 caddy IMAGE')" -lt "$(line_of "$restored")" ]
  [ "$(line_of "$restored")" -lt "$(line_of " 90 app IMAGE=$PREVIOUS_ID")" ]
  grep -v '^COMPOSE_FILE=' "$case_dir/.env" | cmp -s - "$temporary/env-before"
  [ ! -e "$case_dir/.infrastructure-update" ]
done

# A release whose PostgreSQL or Caddy failed twice waits, as one whose app failed twice does.
make_install infra-retries
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=postgres_up --patch --now
recorded '--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1'
expect_status 1 FAIL_AT=caddy_up FAKE_DAY=2026-11-04 --patch
recorded '--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 2'
: > "$CALLS"
expect_status 0 FAKE_DAY=2026-11-05 --patch
recorded '--result skipped --reason repeated_failure --from v1.2.3 --to v1.2.5 --failures 2'
never ' stop app'

# An app older than these reasons refuses them: each is sent once more with the reason it replaced, the owner's
# notice too, and nothing stays queued.
make_install infra-old-app-startup
with_images "$P1" "$C1"
expect_status 1 OLD_APP=1 FAIL_AT=postgres_up --patch --now
recorded '--result rolled_back --reason startup_failed --from v1.2.3 --to v1.2.5 --failures 1'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qF 'The app doesn'\''t know the reason "infrastructure_failed"; sent it as "startup_failed".' "$temporary/output"
[ "$(wc -l < "$NOTIFIED")" -eq 1 ] && grep -q -- '--result rolled_back --reason startup_failed ' "$NOTIFIED"
[ ! -e "$case_dir/auto-update.result" ] && [ ! -e "$case_dir/auto-update.notices" ]
make_install infra-old-app-check
with_images "$P1" "$C1"
expect_status 1 OLD_APP=1 FAIL_AT=postgres_check --patch --now
recorded '--result skipped --reason image_check_failed --from v1.2.3 --to v1.2.5'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qF 'The app doesn'\''t know the reason "infrastructure_check_failed"; sent it as "image_check_failed".' "$temporary/output"
[ ! -e "$case_dir/auto-update.result" ]
# A reason with no older one is still dropped.
make_install old-app-refused
printf '2026-11-02T09:00:00Z skipped refused v1.2.3 - - -\n' > "$case_dir/auto-update.result"
expect_status 0 OLD_APP=1 --patch --now
grep -q 'refused the recorded result "skipped refused"' "$temporary/output"
if grep -q "doesn't know the reason" "$temporary/output"; then echo 'Sent a refused reason again.' >&2; exit 1; fi
[ "$(wc -l < "$RECORDS")" -eq 1 ]
recorded "--result updated --from v1.2.3 --to v1.2.5"

# An update by hand to a release shows on System health at once; one that fails records nothing.
make_install manual-report
expect_status 0 "$target"
pinned "$target"
recorded '--result updated --from v1.2.3 --to v1.2.5'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qx 'Update by hand: updated from v1.2.3 to v1.2.5.' "$temporary/output"
[ ! -e "$case_dir/auto-update.result" ]
make_install manual-report-failed
expect_status 1 FAIL_AT=health "$target"
pinned ghcr.io/example/app:v1.2.3
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ]

# The restore itself fails: the rollback failed, and the marker stays. The next run starts with the same restore
# before anything else, and the marker goes once it works.
make_install infra-restore
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=infra_restore --patch --now
grep -q 'Could not start PostgreSQL and Caddy on their previous images.' "$temporary/output"
recorded "--result failed --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1"
[ -e "$case_dir/.infrastructure-update" ]
: > "$CALLS"
expect_status 1 FAKE_HOUR=14 --patch
head -n 1 "$CALLS" | grep -q -- "$restored"
[ ! -e "$case_dir/.infrastructure-update" ]
recorded '--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at [0-9T:Z-]+'

# A marker left by a run killed outright: the next run's first Compose call is the restore.
make_install infra-marker
: > "$case_dir/.infrastructure-update"
expect_status 0 --patch --now
head -n 1 "$CALLS" | grep -q -- "$restored"
grep -q 'An earlier update stopped while changing PostgreSQL or Caddy' "$temporary/output"
[ ! -e "$case_dir/.infrastructure-update" ]
recorded "--result updated --from v1.2.3 --to v1.2.5"

# An install with its own Compose files updates the app and says why PostgreSQL and Caddy stay as they are. Every
# Compose call, the rollback's too, loads its files right after compose.yaml, as `docker compose` in the directory does.
# owns: each Compose call loads FILE right after compose.yaml.
owns() {
  grep -F -- "-f $case_dir/compose.yaml " "$CALLS" > "$temporary/compose-calls"
  [ -s "$temporary/compose-calls" ]
  if grep -vF -- "-f $case_dir/compose.yaml -f $case_dir/$1 " "$temporary/compose-calls"; then
    echo "A Compose call without $1." >&2; exit 1
  fi
}
for own in override docker list rollback; do
  make_install "infra-own-$own"
  with_images "$P1" "$C1"
  case "$own" in
    list) owner_file=mine.yaml; printf 'COMPOSE_FILE=compose.yaml:mine.yaml\n' >> "$case_dir/.env" ;;
    # Compose's older default name counts too.
    docker) owner_file=docker-compose.override.yaml ;;
    *) owner_file=compose.override.yaml ;;
  esac
  : > "$case_dir/$owner_file"
  if [ "$own" = rollback ]; then
    expect_status 1 FAIL_AT=health --patch --now
    recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
    called " 90 app IMAGE=$PREVIOUS_ID"
  else
    expect_status 0 --patch --now
    recorded "--result updated --from v1.2.3 --to v1.2.5"
  fi
  owns "$owner_file"
  grep -qF 'This install has its own Compose files, so its PostgreSQL and Caddy images stay as they are. See docs/update-reference.md.' "$temporary/output"
  never 'pull postgres'; never 'pull caddy'; never '120 postgres'; never '60 caddy'
  [ ! -e "$case_dir/infrastructure-images.yaml" ]
done
# A COMPOSE_FILE entry whose file is gone is left out, so the update still starts the app, and it isn't an own file.
make_install infra-own-gone
with_images "$P1" "$C1"
printf 'COMPOSE_FILE=./compose.yaml:gone.yaml\n' >> "$case_dir/.env"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never "$case_dir/gone.yaml"
if grep -qF 'This install has its own Compose files' "$temporary/output"; then echo 'A gone file counted as an own file.' >&2; exit 1; fi
# An own file that names the app's image would replace the release: nothing is pulled, stopped or started.
make_install own-app-image
: > "$case_dir/compose.override.yaml"
expect_status 1 OWN_APP_IMAGE=registry.example/custom:1 --patch --now
recorded '--result skipped --reason own_app_image --from v1.2.3 --to v1.2.5'
never ' pull app'; never ' stop app'; never ' 90 app'
grep -qF "This install's own Compose files name an image for the app" "$temporary/output"
# An own file that broke stops the update and the first rollback start; the previous version then starts without it.
make_install own-files-broken
: > "$case_dir/compose.override.yaml"
expect_status 1 FAIL_AT=own_files --patch --now
recorded '--result rolled_back --reason startup_failed --from v1.2.3 --to v1.2.5 --failures 1'
grep " 90 app IMAGE=$PREVIOUS_ID" "$CALLS" | tail -n 1 | grep -qvF -- "compose.override.yaml"
grep -qF "The previous version didn't start with this install's own Compose files" "$temporary/output"
# A compose.yaml naming its own PostgreSQL image keeps it; Caddy still moves, and the override covers only Caddy.
make_install infra-own-image
with_images "$P1" "$C1"
sed -i "s#^    image: $P0\$#    image: example/postgres:18@$(infra_digest 8)#" "$case_dir/compose.yaml"
expect_status 0 --patch --now
grep -qF 'compose.yaml names its own image for postgres, so it stays as it is.' "$temporary/output"
never 'pull postgres'; never '120 postgres'
called "60 caddy IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=$C1"
override_text caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
no_line POSTGRES_IMAGE

# A second update moves PostgreSQL again: one .env line, the override listed once, and the image it replaced removed.
# Every Compose call loads compose.yaml, the schema guard, then the override.
make_install infra-again
with_images "$P1" "$C1"
expect_status 0 DISTINCT_IDS=true --patch --now
printf '[{"tag_name": "v1.2.6"}, {"tag_name": "v1.2.5"}]\n' > "$FIXTURES/releases.json"
write_manifest v1.2.6
with_images "$P2" "$C1"
: > "$CALLS"
expect_status 0 DISTINCT_IDS=true --patch --now
recorded "--result updated --from v1.2.5 --to v1.2.6"
[ "$(grep -c '^POSTGRES_IMAGE=' "$case_dir/.env")" -eq 1 ] && grep -qx "POSTGRES_IMAGE=$P2" "$case_dir/.env"
[ "$(grep -c '^CADDY_IMAGE=' "$case_dir/.env")" -eq 1 ] && grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
[ "$(grep '^COMPOSE_FILE=' "$case_dir/.env" | tr ':' '\n' | grep -cx infrastructure-images.yaml)" -eq 1 ]
called "image rm $(infra_digest 4)"
never "pull $C1"; never '60 caddy'
grep " 90 app IMAGE=" "$CALLS" | grep -q -- "-f $case_dir/compose.yaml -f $case_dir/schema-compatibility.yaml -f $case_dir/infrastructure-images.yaml up "
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"

# An update that fails after pulling its images lists them, and removes none. The next successful update, to other
# images, removes the one that never ran and keeps those .env or compose.yaml names.
make_install infra-pulled
with_images "$P1" "$C1"
expect_status 1 FAIL_AT=health --patch --now
recorded "--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1"
printf '%s\n' "$(infra_digest 4)" "$(infra_digest 7)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
never "image rm $(infra_digest 4)"; never "image rm $(infra_digest 7)"
write_manifest v1.2.5
with_images "$P2" "$C1"
: > "$CALLS"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qx "POSTGRES_IMAGE=$P2" "$case_dir/.env" && grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
[ "$(grep -c "^image rm $(infra_digest 4) " "$CALLS")" -eq 1 ]
never "image rm $(infra_digest 5)"; never "image rm $(infra_digest 7)"
# Exactly the listed images still on disk.
printf '%s\n' "$(infra_digest 7)" "$(infra_digest 5)" | cmp -s - "$case_dir/infrastructure-pulled.txt"

# A listed image compose.yaml names stays; an invalid line and a repeated ID leave the list without another removal.
make_install infra-pulled-kept
printf '%s\n' "$(infra_digest 3)" not-an-id "$(infra_digest 4)" "$(infra_digest 3)" "$(infra_digest 4)" > "$case_dir/infrastructure-pulled.txt"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never "image rm $(infra_digest 3)"; never 'image rm not-an-id'
[ "$(grep -c "^image rm $(infra_digest 4) " "$CALLS")" -eq 1 ]
printf '%s\n' "$(infra_digest 3)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
# A --rollback run removes nothing and leaves the list as it was.
printf '%s\n' "$(infra_digest 5)" >> "$case_dir/infrastructure-pulled.txt"
cp "$case_dir/infrastructure-pulled.txt" "$temporary/pulled-before"
: > "$CALLS"
expect_status 0 CURRENT_LABEL=v1.2.5 --rollback
never 'image rm '
cmp -s "$temporary/pulled-before" "$case_dir/infrastructure-pulled.txt"

# A list that can't be written never fails the update.
make_install infra-pulled-unwritable
with_images "$P1" "$C1"
mkdir "$case_dir/infrastructure-pulled.txt"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
# Said once, though the run could list neither image, nor list them again after the update.
[ "$(grep -cxF 'Could not record the pulled PostgreSQL or Caddy image for later cleanup.' "$temporary/output")" -eq 1 ]
[ -d "$case_dir/infrastructure-pulled.txt" ]

# An image the host already had before the pull (pulled by hand, or kept for something else) is never listed, so a
# later successful update never removes it; one an earlier failed update listed stays listed when pulled again.
make_install infra-present-before
with_images "$P1" "$C1"
expect_status 1 INFRA_ABSENT="$C1" FAIL_AT=health --patch --now
recorded "--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1"
called "pull $P1"
printf '%s\n' "$(infra_digest 7)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
write_manifest v1.2.5
with_images "$P2" "$C1"
: > "$CALLS"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
called "pull $C1"
never "image rm $(infra_digest 4)"
printf '%s\n' "$(infra_digest 7)" "$(infra_digest 5)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]

# An update cut off between its pull and the record leaves the pull named in infrastructure-pulling.txt: the next run
# lists that image though it is on the host before any pull, and removes it once its own update succeeds. C1, on the
# host before any pull, is never listed.
make_install infra-pull-started
printf '%s\n' "$P1" > "$case_dir/infrastructure-pulling.txt"
printf '%s\n' "$P1" "$C1" >> "$FIXTURES/pulled"
with_images "$P2" "$C1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
called "pull $C1"; never "pull $P1"
[ "$(grep -c "^image rm $(infra_digest 4) " "$CALLS")" -eq 1 ]
never "image rm $(infra_digest 7)"
printf '%s\n' "$(infra_digest 5)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]
# The same pull, cut off while the image list couldn't be written, is listed by the next run that can write it.
make_install infra-pull-started-unwritable
with_images "$P1" "$C1"
mkdir "$case_dir/infrastructure-pulled.txt"
expect_status 1 FAIL_AT=health --patch --now
[ "$(grep -cxF 'Could not record the pulled PostgreSQL or Caddy image for later cleanup.' "$temporary/output")" -eq 1 ]
printf '%s\n' "$P1" "$C1" | cmp -s - "$case_dir/infrastructure-pulling.txt"
rmdir "$case_dir/infrastructure-pulled.txt"
write_manifest v1.2.5
with_images "$P2" "$C1"
: > "$CALLS"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ "$(grep -c "^image rm $(infra_digest 4) " "$CALLS")" -eq 1 ]
never "image rm $(infra_digest 7)"
printf '%s\n' "$(infra_digest 7)" "$(infra_digest 5)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]

# A pull cut off before its image reached the host leaves that image pending. The next run settles it though it
# changes neither image (here it is up to date) and drops it, since the host doesn't have it, so the same image pulled
# by hand afterwards is never listed; another pending one that is on the host is listed, and one an invalid line
# names is dropped.
make_install infra-pull-absent
cp "$FIXTURES/releases.json" "$temporary/releases.before"
printf '[{"tag_name": "v1.3.0"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"
printf '%s\n' "$P1" not-an-image "$C1" > "$case_dir/infrastructure-pulling.txt"
printf '%s\n' "$C1" >> "$FIXTURES/pulled"
expect_status 0 --patch --now
recorded "--result up_to_date --from v1.2.3"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]
printf '%s\n' "$(infra_digest 7)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
printf '%s\n' "$P1" >> "$FIXTURES/pulled"
cp "$temporary/releases.before" "$FIXTURES/releases.json"
with_images "$P1" "$C1"
: > "$CALLS"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never "image rm $(infra_digest 4)"
grep -qx "POSTGRES_IMAGE=$P1" "$case_dir/.env"
printf '%s\n' "$(infra_digest 7)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]

# While Docker can't list the host's images, a pending pull isn't settled at all: neither dropped nor listed.
make_install infra-pull-daemon
cp "$FIXTURES/releases.json" "$temporary/releases.before"
printf '[{"tag_name": "v1.3.0"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"
printf '%s\n' "$P1" "$C1" > "$case_dir/infrastructure-pulling.txt"
printf '%s\n' "$C1" >> "$FIXTURES/pulled"
expect_status 0 FAIL_AT=image_list --patch --now
recorded "--result up_to_date --from v1.2.3"
cp "$temporary/releases.before" "$FIXTURES/releases.json"
printf '%s\n' "$P1" "$C1" | cmp -s - "$case_dir/infrastructure-pulling.txt"
[ ! -e "$case_dir/infrastructure-pulled.txt" ]

# An automatic update killed outright while changing PostgreSQL or Caddy, whose restore then fails: its rollback failed,
# reported once, and both markers stay. A later run whose restore works reports the recovery.
make_install infra-marker-inflight
: > "$case_dir/.infrastructure-update"
printf 'v1.2.3 v1.2.5 2026-11-20T03:00:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 FAIL_AT=infra_restore --patch
recorded '--result failed --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qxF 'PostgreSQL or Caddy did not start on the images .env names. Fix the error above and run update.sh again.' "$temporary/output"
[ "$(awk '{ print $4 }' "$case_dir/.auto-update.inflight")" = rollback_failed ]
[ -e "$case_dir/.infrastructure-update" ]
never ' 90 app'
expect_status 1 FAIL_AT=infra_restore --patch
[ "$(wc -l < "$RECORDS")" -eq 1 ]
[ -e "$case_dir/.infrastructure-update" ] && [ -e "$case_dir/.auto-update.inflight" ]
never ' 90 app'
: > "$CALLS"
expect_status 1 --patch
head -n 1 "$CALLS" | grep -q -- "$restored"
[ ! -e "$case_dir/.infrastructure-update" ] && [ ! -e "$case_dir/.auto-update.inflight" ]
recorded '--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at 2026-11-20T03:00:00Z'
# Without an automatic update's marker the failed restore only says so.
make_install infra-marker-restore
: > "$case_dir/.infrastructure-update"
expect_status 1 FAIL_AT=infra_restore --patch
grep -qxF 'PostgreSQL or Caddy did not start on the images .env names. Fix the error above and run update.sh again.' "$temporary/output"
[ ! -s "$RECORDS" ]
[ -e "$case_dir/.infrastructure-update" ]

# compose.yaml's image line edited once .env names the image: the update says .env decides, once, and changes no file.
notice="compose.yaml names $P2 for postgres, but POSTGRES_IMAGE in .env decides its image ($P1). To change it, edit POSTGRES_IMAGE in .env."
for notice_case in edited unedited pinned unpinned; do
  make_install "infra-notice-$notice_case"
  override_text postgres caddy > "$case_dir/infrastructure-images.yaml"
  printf 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml\n' >> "$case_dir/.env"
  [ "$notice_case" = unpinned ] || printf 'POSTGRES_IMAGE=%s\n' "$P1" >> "$case_dir/.env"
  case "$notice_case" in unedited) edited=$P0 ;; pinned) edited=$P1 ;; *) edited=$P2 ;; esac
  sed -i "s#^    image: $P0\$#    image: $edited#" "$case_dir/compose.yaml"
  cp "$case_dir/compose.yaml" "$temporary/compose-before"
  expect_status 0 --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  if [ "$notice_case" = edited ]; then
    [ "$(grep -cxF "$notice" "$temporary/output")" -eq 1 ]
  elif grep -qF 'decides its image' "$temporary/output"; then
    echo "A notice without an edited image line: $notice_case" >&2; exit 1
  fi
  cmp -s "$temporary/compose-before" "$case_dir/compose.yaml"
  override_text postgres caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
done
# A line naming an image of the install's own keeps that service out of the rewritten override, so compose.yaml
# decides it from then on: no notice says .env does.
make_install infra-notice-own-image
override_text postgres caddy > "$case_dir/infrastructure-images.yaml"
printf 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml\nPOSTGRES_IMAGE=%s\n' "$P1" >> "$case_dir/.env"
sed -i "s#^    image: $P0\$#    image: postgres:18-local#" "$case_dir/compose.yaml"
with_images "$P1" "$C1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qxF 'compose.yaml names its own image for postgres, so it stays as it is.' "$temporary/output"
if grep -qF 'decides its image' "$temporary/output"; then echo 'A notice for an image of the install'\''s own' >&2; exit 1; fi
override_text caddy | cmp -s - "$case_dir/infrastructure-images.yaml"

# --- The tunnel's image (the one-file Compose install's tunnel service) ------------------------------------------
# with_tunnel [IMAGE]: compose.yaml also has the tunnel's service, behind the profile the other routes leave off, on T0
# (or IMAGE).
with_tunnel() { sed -i "s#^volumes:\$#  tunnel:\n    image: ${1:-$T0}\n    profiles: [tunnel]\nvolumes:#" "$case_dir/compose.yaml"; }
with_tunnel_image() { # TUNNEL: the fixture's signed manifest also names this image
  printf 'tunnel_image=%s\n' "$1" >> "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
restored_tunnel='30 tunnel IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset TUNNEL_IMAGE=unset'
tunnel_started="60 tunnel IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset TUNNEL_IMAGE=$T1"
# Naming the tunnel in a start would start it even where its profile leaves it off.
no_tunnel_start() { if grep -Eq ' up -d .* tunnel IMAGE=' "$CALLS"; then echo 'A Compose start named the tunnel.' >&2; cat "$CALLS" >&2; exit 1; fi; }

# A running tunnel moves with the release: its image is pulled and checked before anything stops, its container is
# recreated after Caddy and must keep running, and the rename of .env commits its image with the others.
make_install tunnel-success
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
pinned "$target"
[ "$(grep -c '^TUNNEL_IMAGE=' "$case_dir/.env")" -eq 1 ]
grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
grep -qx "POSTGRES_IMAGE=$P1" "$case_dir/.env"
grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env"
override_text postgres caddy tunnel | cmp -s - "$case_dir/infrastructure-images.yaml"
for check in "pull $T1" "run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pull never --entrypoint cloudflared $T1 --version"; do
  [ "$(line_of "$check")" -lt "$(line_of ' stop app')" ]
done
called "up -d --no-deps --pull never --wait --wait-timeout $tunnel_started"
[ "$(line_of '60 caddy IMAGE')" -lt "$(line_of "$tunnel_started")" ]
[ "$(line_of "$tunnel_started")" -lt "$(grep -n '^inspect tunnel-1 ' "$CALLS" | tail -n 1 | cut -d: -f1)" ]
# The image it ran before goes, and the pulled one is listed.
called "image rm $(infra_digest 8)"
printf '%s\n' "$(infra_digest 4)" "$(infra_digest 7)" "$(infra_digest 9)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
never "$restored"; never "$restored_tunnel"
[ ! -e "$case_dir/.infrastructure-update" ]

# Only the tunnel's image differs: PostgreSQL and Caddy are never recreated, and the override still lists all three.
make_install tunnel-only
with_tunnel
with_images "$P0" "$C0"
with_tunnel_image "$T1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never '120 postgres'; never '60 caddy'; never 'pull postgres'; never 'pull caddy'
[ "$(line_of ' node /app/deploy/healthcheck.mjs')" -lt "$(line_of "$tunnel_started")" ]
grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
no_line 'POSTGRES_IMAGE|CADDY_IMAGE'
override_text postgres caddy tunnel | cmp -s - "$case_dir/infrastructure-images.yaml"

# A release whose manifest doesn't name the tunnel's image leaves it; the override lists it on compose.yaml's pin.
make_install tunnel-unnamed
with_tunnel
with_images "$P1" "$C1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never 'pull cloudflare'; never ' --entrypoint cloudflared '; never ' tunnel IMAGE='
no_tunnel_start
no_line TUNNEL_IMAGE
override_text postgres caddy tunnel | cmp -s - "$case_dir/infrastructure-images.yaml"

# An install without the tunnel's service pulls, checks and starts no tunnel though the release names one, and its
# override has none; neither does the restore after a failure.
for tunnel_case in updated failed; do
  make_install "no-tunnel-$tunnel_case"
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  if [ "$tunnel_case" = failed ]; then
    expect_status 1 FAIL_AT=caddy_up --patch --now
    recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
    called "$restored"
  else
    expect_status 0 --patch --now
    recorded "--result updated --from v1.2.3 --to v1.2.5"
  fi
  # No Docker call names the tunnel.
  never cloudflare; never ' tunnel IMAGE='
  no_tunnel_start
  no_line TUNNEL_IMAGE
  override_text postgres caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
done

# A tunnel that doesn't run (stopped, or without a container in a route its profile leaves off) is pulled, checked
# and pinned, so the tunnel route starts the new image, but nothing starts it.
for tunnel_state in stopped none; do
  make_install "tunnel-$tunnel_state"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  expect_status 0 TUNNEL_STATE=$tunnel_state --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  called "pull $T1"; called ' --entrypoint cloudflared '
  grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
  override_text postgres caddy tunnel | cmp -s - "$case_dir/infrastructure-images.yaml"
  no_tunnel_start
  grep -qxF "The tunnel isn't running, so it isn't started; it runs $T1 once the tunnel route starts it." "$temporary/output"
done
# Nor does the restore after a failure.
make_install tunnel-stopped-failed
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
cp "$case_dir/.env" "$temporary/env-before"
expect_status 1 TUNNEL_STATE=stopped FAIL_AT=caddy_up --patch --now
recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
called "$restored"
no_tunnel_start
grep -v '^COMPOSE_FILE=' "$case_dir/.env" | cmp -s - "$temporary/env-before"

# A tunnel in a restart loop is recreated on the new image and not checked there, so a tunnel that didn't run before the
# update can't fail it: neither one that starts nor one that doesn't start there either.
for failure in none tunnel_up; do
  make_install "tunnel-restarting-$failure"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  expect_status 0 TUNNEL_STATE=restarting FAIL_AT=$failure --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  called "up -d --no-deps --pull never tunnel IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset TUNNEL_IMAGE=$T1"
  never "$tunnel_started"; never "$restored"; never "$restored_tunnel"
  grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
  grep -qxF "The tunnel keeps restarting, so it is started on $T1 without checking that it keeps running there." "$temporary/output"
  if [ "$failure" = tunnel_up ]; then grep -qF "did not start on $T1 either; the update goes on." "$temporary/output"; fi
  [ ! -e "$case_dir/.infrastructure-update" ]
done
# So is one whose loop is between two restarts when the update looks: it runs, but it restarted before, and doesn't keep
# running while the update watches it.
for tunnel_state in looping ending; do
  make_install "tunnel-$tunnel_state"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  expect_status 0 TUNNEL_STATE=$tunnel_state FAIL_AT=tunnel_settle --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  called "up -d --no-deps --pull never tunnel IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset TUNNEL_IMAGE=$T1"
  never "$tunnel_started"; never "$restored"
  grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
  grep -qxF "The tunnel keeps restarting, so it is started on $T1 without checking that it keeps running there." "$temporary/output"
done
# One that restarted long ago and has run since is no loop, nor is one its owner restarts while the update watches it: its
# new image is checked, and fails the update.
for tunnel_state in recovered restarted_by_hand; do
  make_install "tunnel-$tunnel_state"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  expect_status 1 TUNNEL_STATE=$tunnel_state FAIL_AT=tunnel_settle --patch --now
  recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
  called "$tunnel_started"; called "$restored_tunnel"
  no_line TUNNEL_IMAGE
done
# One its owner stops while the update watches it stays stopped, and starts on the new image later.
make_install tunnel-stopped-by-hand
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
expect_status 0 TUNNEL_STATE=stopped_by_hand --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
no_tunnel_start
grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"

# The tunnel doesn't start on its new image, or doesn't keep running: PostgreSQL and Caddy, then the tunnel, go back to
# the images .env names before the previous app starts, and .env keeps every image it named. A tunnel that exits at once
# on its previous image too (tunnel_up) is reported, and the previous app starts all the same; each later run tries the
# tunnel again until it starts, with the app left as it is.
for failure in tunnel_up tunnel_settle; do
  make_install "infra-$failure"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  cp "$case_dir/.env" "$temporary/env-before"
  expect_status 1 FAIL_AT=$failure --patch --now
  recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
  [ "$(line_of '60 caddy IMAGE')" -lt "$(line_of "$tunnel_started")" ]
  [ "$(line_of "$tunnel_started")" -lt "$(line_of "$restored")" ]
  [ "$(line_of "$restored")" -lt "$(line_of "$restored_tunnel")" ]
  [ "$(line_of "$restored_tunnel")" -lt "$(line_of " 90 app IMAGE=$PREVIOUS_ID")" ]
  [ ! -e "$FIXTURES/down" ]
  if [ "$failure" = tunnel_up ]; then grep -qF 'The tunnel did not start on the image .env names;' "$temporary/output"
  elif grep -q 'The tunnel did not start' "$temporary/output"; then echo 'Reported a tunnel that started.' >&2; exit 1; fi
  grep -v '^COMPOSE_FILE=' "$case_dir/.env" | cmp -s - "$temporary/env-before"
  never 'image rm '
  if [ "$failure" = tunnel_up ]; then
    for tunnel_failure in tunnel_up none; do
      grep -qx tunnel "$case_dir/.infrastructure-update"
      : > "$CALLS"
      expect_status 0 FAIL_AT=$tunnel_failure --patch
      called "$restored_tunnel"; never ' stop app'; never ' 90 app IMAGE='
    done
  fi
  [ ! -e "$case_dir/.infrastructure-update" ]
done

# A failed restore names PostgreSQL and Caddy, which it waits for. PostgreSQL failed first here, so the tunnel never moved
# and the restore leaves it out.
make_install tunnel-restore
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
expect_status 1 FAIL_AT=infra_restore --patch --now
grep -qxF 'Could not start PostgreSQL and Caddy on their previous images.' "$temporary/output"
recorded "--result failed --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1"
called "$restored"
no_tunnel_start

# A tunnel image that can't be pulled, or fails its check, skips the update before anything stops.
for failure in tunnel_pull tunnel_check; do
  make_install "infra-$failure"
  with_tunnel
  with_images "$P1" "$C1"
  with_tunnel_image "$T1"
  expect_status 1 FAIL_AT=$failure --patch --now
  if [ "$failure" = tunnel_pull ]; then recorded "--result skipped --reason pull_failed --from v1.2.3 --to v1.2.5"
  else recorded "--result skipped --reason infrastructure_check_failed --from v1.2.3 --to v1.2.5"; fi
  never ' stop app'
  [ ! -e "$case_dir/infrastructure-images.yaml" ]
  no_line TUNNEL_IMAGE
done
# An update by hand says so with the tunnel named.
make_install tunnel-check-manual
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
expect_status 1 FAIL_AT=tunnel_check "$target"
grep -qF 'The PostgreSQL, Caddy or tunnel image of v1.2.5 failed its check. Nothing was changed.' "$temporary/output"
never ' stop app'

# A run killed while moving the tunnel left the marker saying so: the next run's restore names the tunnel while its
# container exists, and only then. A marker from a run that never moved it leaves the tunnel out. A tunnel that doesn't
# start then (exits) stops neither the restore nor the run.
for marker_case in moved exits gone unmoved; do
  make_install "tunnel-marker-$marker_case"
  with_tunnel
  if [ "$marker_case" = unmoved ]; then : > "$case_dir/.infrastructure-update"; else printf 'tunnel\n' > "$case_dir/.infrastructure-update"; fi
  tunnel_state=running
  [ "$marker_case" != gone ] || tunnel_state=none
  tunnel_failure=none
  [ "$marker_case" != exits ] || tunnel_failure=tunnel_up
  expect_status 0 TUNNEL_STATE=$tunnel_state FAIL_AT=$tunnel_failure --patch --now
  recorded "--result updated --from v1.2.3 --to v1.2.5"
  grep -qxF 'An earlier update stopped while changing PostgreSQL, Caddy or the tunnel; starting the images .env names.' "$temporary/output"
  [ ! -e "$case_dir/.infrastructure-update" ]
  case "$marker_case" in
    moved|exits) [ "$(line_of "$restored")" -eq 1 ]; [ "$(line_of 'ps -a -q tunnel')" -eq 2 ]; [ "$(line_of "$restored_tunnel")" -eq 3 ] ;;
    gone) [ "$(line_of "$restored")" -eq 1 ]; [ "$(line_of 'ps -a -q tunnel')" -eq 2 ]; no_tunnel_start ;;
    *) never 'ps -a -q tunnel'; head -n 1 "$CALLS" | grep -q -- "$restored"; no_tunnel_start ;;
  esac
done
# PostgreSQL and Caddy don't start: the tunnel waits for a later run, and the marker keeps naming it.
make_install tunnel-marker-restore
with_tunnel
printf 'tunnel\n' > "$case_dir/.infrastructure-update"
expect_status 1 FAIL_AT=infra_restore --patch
grep -qxF 'PostgreSQL or Caddy did not start on the images .env names. Fix the error above and run update.sh again.' "$temporary/output"
called "$restored"; no_tunnel_start
grep -qx tunnel "$case_dir/.infrastructure-update"
# A tunnel still to be tried again when an update that moves PostgreSQL or Caddy fails: that update's own marker and
# restore keep naming the tunnel, so a later run still starts it.
for failure in postgres_up caddy_up; do
  make_install "tunnel-marker-$failure"
  with_tunnel
  with_images "$P1" "$C1"
  printf 'tunnel\n' > "$case_dir/.infrastructure-update"
  expect_status 1 TUNNEL_EXITS=1 FAIL_AT=$failure --patch --now
  recorded "--result rolled_back --reason infrastructure_failed --from v1.2.3 --to v1.2.5 --failures 1"
  [ "$(grep -c "$restored_tunnel" "$CALLS")" -eq 2 ]
  called " 90 app IMAGE=$PREVIOUS_ID"
  grep -qx tunnel "$case_dir/.infrastructure-update"
  : > "$CALLS"
  expect_status 0 --patch
  called "$restored_tunnel"
  [ ! -e "$case_dir/.infrastructure-update" ]
done

# A compose.yaml naming its own tunnel image keeps it; PostgreSQL and Caddy still move, and the override has no tunnel.
make_install tunnel-own-image
with_tunnel "example/cloudflared:1@$(infra_digest 8)"
with_images "$P1" "$C1"
with_tunnel_image "$T1"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qxF 'compose.yaml names its own image for tunnel, so it stays as it is.' "$temporary/output"
never 'pull cloudflare'; never ' tunnel IMAGE='
no_tunnel_start
no_line TUNNEL_IMAGE
override_text postgres caddy | cmp -s - "$case_dir/infrastructure-images.yaml"
# Compose files of the install's own keep all three, and say so.
make_install tunnel-own-files
with_tunnel
with_images "$P1" "$C1"
with_tunnel_image "$T1"
: > "$case_dir/compose.override.yaml"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
grep -qxF 'This install has its own Compose files, so its PostgreSQL, Caddy and tunnel images stay as they are. See docs/update-reference.md.' "$temporary/output"
never 'pull cloudflare'
no_tunnel_start
[ ! -e "$case_dir/infrastructure-images.yaml" ]
no_line TUNNEL_IMAGE

# A tunnel image an update started to pull is listed by the next run; after a successful update the images .env and
# compose.yaml name for the tunnel stay, and another listed image goes.
make_install tunnel-pulled-kept
with_tunnel
printf 'TUNNEL_IMAGE=%s\n' "$T1" >> "$case_dir/.env"
printf '%s\n' "$T1" > "$case_dir/infrastructure-pulling.txt"
printf '%s\n' "$T1" >> "$FIXTURES/pulled"
printf '%s\n' "$(infra_digest 8)" "$(infra_digest 4)" > "$case_dir/infrastructure-pulled.txt"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
never "image rm $(infra_digest 8)"; never "image rm $(infra_digest 9)"
[ "$(grep -c "^image rm $(infra_digest 4) " "$CALLS")" -eq 1 ]
printf '%s\n' "$(infra_digest 8)" "$(infra_digest 9)" | cmp -s - "$case_dir/infrastructure-pulled.txt"
[ ! -e "$case_dir/infrastructure-pulling.txt" ]

# compose.yaml's tunnel line edited once .env names the tunnel's image: the update says .env decides.
make_install tunnel-notice
with_tunnel "$T1"
override_text postgres caddy tunnel > "$case_dir/infrastructure-images.yaml"
printf 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml\nTUNNEL_IMAGE=%s\n' "$T0" >> "$case_dir/.env"
expect_status 0 --patch --now
recorded "--result updated --from v1.2.3 --to v1.2.5"
[ "$(grep -cxF "compose.yaml names $T1 for tunnel, but TUNNEL_IMAGE in .env decides its image ($T0). To change it, edit TUNNEL_IMAGE in .env." "$temporary/output")" -eq 1 ]

# --- The nightly channel (UPDATE_CHANNEL=nightly) ---------------------------------------------------------------
# Each version gets its own manifest: a nightly signed with the prerelease key and channel=prerelease, a release with
# the release key. MIGRATIONS is the digest's repeated character: c is every fixture image's.
openssl genpkey -algorithm ed25519 -out "$temporary/release/prerelease.pem" 2>/dev/null
openssl pkey -in "$temporary/release/prerelease.pem" -pubout -out "$temporary/release/prerelease-public.pem"
tag_manifest() { # TAG MIGRATIONS [ROLLBACK_FLOOR]
  case "$1" in
    *-nightly.*) tag_key="$temporary/release/prerelease.pem"; tag_floor=v1.2.0-nightly.1; tag_channel='channel=prerelease\n' ;;
    *) tag_key="$temporary/release/key.pem"; tag_floor=v1.1.0; tag_channel= ;;
  esac
  tag_floor=${3:-$tag_floor}
  # shellcheck disable=SC2059 # tag_channel is a fixed format fragment.
  printf "format=plaingym-release-manifest/2\nversion=%s\nimage=ghcr.io/example/app\ndigest=%s\nrollback_floor=%s\n${tag_channel}revision=%s\nmigrations=sha256:%s\n" \
    "$1" "$digest" "$tag_floor" "$(printf '1%.0s' $(seq 40))" "$(printf "$2"'%.0s' $(seq 64))" > "$FIXTURES/$1.manifest"
  openssl pkeyutl -sign -inkey "$tag_key" -rawin -in "$FIXTURES/$1.manifest" -out "$FIXTURES/$1.manifest.sig"
}
releases() { # TAG:FLAG...: GitHub's list, newest first, each release with its draft and prerelease flags
  releases_list=
  for releases_entry in "$@"; do
    releases_list="$releases_list${releases_list:+, }{\"tag_name\": \"${releases_entry%%:*}\", \"draft\": false, \"prerelease\": ${releases_entry#*:}}"
  done
  printf '[%s]\n' "$releases_list" > "$FIXTURES/releases.json"
}
nightly_install() { # NAME: an install on the nightly channel, which has both keys
  make_install "$1"
  printf 'UPDATE_CHANNEL=nightly\n' >> "$case_dir/.env"
  cp "$temporary/release/prerelease-public.pem" "$case_dir/prerelease-signing.pem"
}
keys_kept() {
  cmp -s "$temporary/release/public.pem" "$case_dir/release-signing.pem" && cmp -s "$temporary/release/prerelease-public.pem" "$case_dir/prerelease-signing.pem"
}
nightly_pin() { printf 'ghcr.io/example/app:%s@%s' "$1" "$digest"; }
tag_manifest v1.2.0-nightly.1 c
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.1.5 c
# On v1.2.0-nightly.1 with .2 published and the same migrations, the night installs .2, never the older v1.1.5.
nightly_install nightly-next
releases v1.2.0-nightly.2:true v1.2.0-nightly.1:true v1.1.5:false v1.1.4:false
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
recorded '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
never 'releases/download/v1.1.5/'
keys_kept
# This compose.yaml predates passing UPDATE_CHANNEL to the app, so the update writes update-channel.yaml, lists it in
# COMPOSE_FILE for ordinary Compose commands, and starts the app with it; compose.yaml itself is never written.
grep -qx "      UPDATE_CHANNEL: '\${UPDATE_CHANNEL:-stable}'" "$case_dir/update-channel.yaml"
# The schema guard, written later in the update, follows it.
grep -qx 'COMPOSE_FILE=compose.yaml:update-channel.yaml:schema-compatibility.yaml' "$case_dir/.env"
grep -q "update-channel.yaml up -d .* app IMAGE=$(nightly_pin v1.2.0-nightly.2) " "$CALLS"
cmp -s "$FIXTURES/compose.yaml" "$case_dir/compose.yaml"
# With .3 published, whose migrations differ, it stays on .2 and the owner's update.sh IMAGE installs .3.
tag_manifest v1.2.0-nightly.3 e
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true v1.1.5:false
: > "$CALLS"
expect_status 0 DISTINCT_IDS=1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
recorded '--result skipped --reason migrations_changed --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
never ' pull app'; never ' stop app'
# v1.2.0 ships with .2's migrations: the night installs it, signed with the release key, above every nightly of v1.2.
tag_manifest v1.2.0 c
releases v1.2.0:false v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true v1.1.5:false
: > "$CALLS"
expect_status 0 DISTINCT_IDS=1 --patch --now
pinned "$(nightly_pin v1.2.0)"
recorded '--result updated --from v1.2.0-nightly.2 --to v1.2.0'
keys_kept
# An update by hand to a nightly shows on System health at once, as one to a release does.
# Its compose.yaml already passes UPDATE_CHANNEL, so no update-channel.yaml is written or listed.
nightly_install nightly-manual
# shellcheck disable=SC2016 # Compose's own interpolation, written as compose.yaml has it.
printf '      UPDATE_CHANNEL: ${UPDATE_CHANNEL:-stable}\n' >> "$case_dir/compose.yaml"
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 "$(nightly_pin v1.2.0-nightly.2)"
pinned "$(nightly_pin v1.2.0-nightly.2)"
recorded '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
[ ! -e "$case_dir/update-channel.yaml" ]
if grep -q '^COMPOSE_FILE=.*update-channel' "$case_dir/.env"; then echo 'Listed update-channel.yaml beside a compose.yaml that passes the channel.' >&2; exit 1; fi
# A nightly update killed while PostgreSQL or Caddy changed, whose restore then fails, reports its nightly versions.
nightly_install nightly-infra-restore
: > "$case_dir/.infrastructure-update"
printf 'v1.2.0-nightly.1 v1.2.0-nightly.2 2026-11-20T03:00:00Z -\n' > "$case_dir/.auto-update.inflight"
expect_status 1 FAIL_AT=infra_restore --patch
recorded '--result failed --reason rollback_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2 --failures 1'
# A newer nightly whose manifest the updater can't use (here signed with the release key) is passed over for an older
# one that installs, and reported after the update, a second later, so the tile names it; once none is left, the night
# is skipped for the one passed over, which is a problem.
nightly_install nightly-pass-over
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.2.0-nightly.3 c
openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/v1.2.0-nightly.3.manifest" -out "$FIXTURES/v1.2.0-nightly.3.manifest.sig"
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
grep -qx 'Passing over v1.2.0-nightly.3: signature_invalid.' "$temporary/output"
# The refusal also goes to the owners; the update itself sends no notice.
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--result skipped --reason signature_invalid --from v1.2.0-nightly.2 --to v1.2.0-nightly.3' "$NOTIFIED"
# The update's own history row keeps its versions.
awk -F '\t' 'END { exit !($2 == "v1.2.0-nightly.2" && $4 == "update") }' "$case_dir/version-history.tsv"
expect_status 1 DISTINCT_IDS=1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
recorded '--result skipped --reason signature_invalid --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
# With .4 changing the database, .3 refused and .2 installing, the refused .3 is reported and then .4, the newest
# version waiting, so the tile names it and why.
nightly_install nightly-refused-older
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.2.0-nightly.3 c
tag_manifest v1.2.0-nightly.4 e
openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/v1.2.0-nightly.3.manifest" -out "$FIXTURES/v1.2.0-nightly.3.manifest.sig"
releases v1.2.0-nightly.4:true v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.2 --to v1.2.0-nightly.3' \
  '--result skipped --reason migrations_changed --from v1.2.0-nightly.2 --to v1.2.0-nightly.4'
awk -F '\t' 'END { exit !($2 == "v1.2.0-nightly.2" && $4 == "update") }' "$case_dir/version-history.tsv"
# A night whose chosen candidate is held back (it failed twice) reports the refusals found that night after it.
nightly_install nightly-refused-held
printf 'failures.v1.2.0-nightly.2=2\n' > "$case_dir/auto-update.state"
expect_status 0 CURRENT_LABEL=v1.2.0-nightly.1 FAKE_HOUR=02 --patch
never ' pull app'
records_are '--result skipped --reason repeated_failure --from v1.2.0-nightly.1 --to v1.2.0-nightly.2 --failures 2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3' \
  '--result skipped --reason migrations_changed --from v1.2.0-nightly.1 --to v1.2.0-nightly.4'
# A newer one passed over only because its manifest couldn't be downloaded waits for no one, so it isn't reported after
# the refusal: the refused .3 stays the night's latest result.
nightly_install nightly-refused-unavailable
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_MANIFEST_TAG=v1.2.0-nightly.4 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
grep -qx 'Passing over v1.2.0-nightly.4: manifest_unavailable.' "$temporary/output"
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
rm "$FIXTURES/v1.2.0-nightly.4.manifest" "$FIXTURES/v1.2.0-nightly.4.manifest.sig"
# When the chosen .2 rolls back, the refused .3 is still reported that night, after the rollback, and both go to the
# owners as notices.
nightly_install nightly-refused-rollback
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 1 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=health --patch --now
records_are '--result rolled_back --reason health_check_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2 --failures 1' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
[ "$(wc -l < "$NOTIFIED")" -eq 2 ]
head -n 1 "$NOTIFIED" | grep -q -- '--result rolled_back --reason health_check_failed'
tail -n 1 "$NOTIFIED" | grep -q -- '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
# A chosen .2 that fails a later check (its image can't be pulled) reports the refused .3 after that result too.
nightly_install nightly-refused-pull
expect_status 1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=pull --patch --now
never ' stop app'
records_are '--result skipped --reason pull_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
# A failed pull sends no notice; only the refusal reaches the owners.
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3' "$NOTIFIED"
# A backup that fails after the swap began (the exit handler's path) reports the refused .3 after it too.
nightly_install nightly-refused-snapshot
expect_status 1 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=snapshot --patch --now
records_are '--result skipped --reason snapshot_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
[ "$(wc -l < "$NOTIFIED")" -eq 1 ]
grep -q -- '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3' "$NOTIFIED"
# With nothing refused, a newer one that changes the database is still reported after the night's update, so the tile
# names the version that waits for an update by hand.
nightly_install nightly-held
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.2.0-nightly.3 e
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2' \
  '--result skipped --reason migrations_changed --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
awk -F '\t' 'END { exit !($2 == "v1.2.0-nightly.2" && $4 == "update") }' "$case_dir/version-history.tsv"
# A newer nightly whose signed rollback floor is above the running version is passed over for an older one, and the
# night is an update with nothing refused: on the older one, the next night takes it. Alone, it is still refused.
nightly_install nightly-floor
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.2.0-nightly.3 c v1.2.0-nightly.2
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.2)"
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
grep -qx 'Passing over v1.2.0-nightly.3: rollback_floor_above (its rollback floor v1.2.0-nightly.2 is above v1.2.0-nightly.1).' "$temporary/output"
[ ! -s "$NOTIFIED" ]
: > "$RECORDS"
expect_status 0 DISTINCT_IDS=1 --patch --now
pinned "$(nightly_pin v1.2.0-nightly.3)"
records_are '--result updated --from v1.2.0-nightly.2 --to v1.2.0-nightly.3'
nightly_install nightly-floor-alone
releases v1.2.0-nightly.3:true v1.2.0-nightly.1:true
expect_status 1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
never ' pull app'
recorded '--result skipped --reason rollback_floor_above --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
# Its manifest isn't refused: the tile names the floor, and no owner is emailed.
[ ! -s "$NOTIFIED" ] && [ ! -e "$case_dir/auto-update.notices" ]
# An app older than that reason gets manifest_invalid in its place, which still emails no one.
nightly_install nightly-floor-older-app
releases v1.2.0-nightly.3:true v1.2.0-nightly.1:true
expect_status 1 OLD_APP=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
records_are '--result skipped --reason manifest_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
[ ! -s "$NOTIFIED" ] && [ ! -e "$case_dir/auto-update.notices" ]
# A nightly whose host files can't be given back the release key in the prerelease key's place installs nothing, and
# emails no one.
nightly_install nightly-key-copy
cp "$FIXTURES/manifest" "$temporary/shared.manifest" && cp "$FIXTURES/manifest.sig" "$temporary/shared.manifest.sig"
host_release
cp "$temporary/release/prerelease-public.pem" "$FIXTURES/host/deploy/release-signing.pem"
tar -czf "$FIXTURES/host.tar.gz" -C "$FIXTURES/host" deploy
tag_manifest v1.2.0-nightly.2 c
printf 'host_format=1\ndeploy_archive=plaingym-deploy-v1.2.0-nightly.2.tar.gz\ndeploy_archive_sha256=sha256:%s\n' \
  "$(sha256sum "$FIXTURES/host.tar.gz" | cut -d' ' -f1)" >> "$FIXTURES/v1.2.0-nightly.2.manifest"
for file in update.sh lib.sh rotate-key.sh restore.sh release-signing.pem systemd/plaingym-update.service systemd/plaingym-update.timer; do
  printf 'host.%s=sha256:%s\n' "$(printf '%s' "$file" | tr '[:upper:]' '[:lower:]')" \
    "$(sha256sum "$FIXTURES/host/deploy/$file" | cut -d' ' -f1)" >> "$FIXTURES/v1.2.0-nightly.2.manifest"
done
openssl pkeyutl -sign -inkey "$temporary/release/prerelease.pem" -rawin -in "$FIXTURES/v1.2.0-nightly.2.manifest" -out "$FIXTURES/v1.2.0-nightly.2.manifest.sig"
releases v1.2.0-nightly.2:true v1.2.0-nightly.1:true
expect_status 1 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=key_copy --patch --now
records_are '--result skipped --reason release_key_copy_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
never ' stop app'
keys_kept
[ ! -s "$NOTIFIED" ] && [ ! -e "$case_dir/auto-update.notices" ]
# An app older than that reason gets manifest_invalid in its place, which still emails no one.
: > "$RECORDS"
expect_status 1 DISTINCT_IDS=1 OLD_APP=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=key_copy --patch --now
records_are '--result skipped --reason manifest_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
keys_kept
[ ! -s "$NOTIFIED" ] && [ ! -e "$case_dir/auto-update.notices" ]
# Without the failure the same nightly installs, and both keys stay.
: > "$RECORDS"
expect_status 0 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
records_are '--result updated --from v1.2.0-nightly.1 --to v1.2.0-nightly.2'
keys_kept
rm -rf "$FIXTURES/host" "$FIXTURES/host.tar.gz"
mv "$temporary/shared.manifest" "$FIXTURES/manifest" && mv "$temporary/shared.manifest.sig" "$FIXTURES/manifest.sig"
tag_manifest v1.2.0-nightly.2 c
# An app that takes six minutes to record each result still gets the night's results stamped within one run (the
# tile groups results up to five minutes apart): every one is stamped before the first is sent.
nightly_install nightly-slow-app
releases v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.2.0-nightly.1:true
tag_manifest v1.2.0-nightly.2 c
tag_manifest v1.2.0-nightly.3 c
openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/v1.2.0-nightly.3.manifest" -out "$FIXTURES/v1.2.0-nightly.3.manifest.sig"
expect_status 1 DISTINCT_IDS=1 CURRENT_LABEL=v1.2.0-nightly.1 FAIL_AT=health SLOW_APP=360 --patch --now
rm -f "$FIXTURES/clock-offset"
records_are '--result rolled_back --reason health_check_failed --from v1.2.0-nightly.1 --to v1.2.0-nightly.2 --failures 1' \
  '--result skipped --reason signature_invalid --from v1.2.0-nightly.1 --to v1.2.0-nightly.3'
first_at=$(head -n 1 "$RECORDS" | cut -d ' ' -f 2); last_at=$(tail -n 1 "$RECORDS" | cut -d ' ' -f 2)
gap=$(($(/bin/date -u -d "$last_at" +%s) - $(/bin/date -u -d "$first_at" +%s)))
[ "$gap" -gt 0 ] && [ "$gap" -lt 300 ] || { echo "The night's results were stamped $gap seconds apart." >&2; cat "$RECORDS" >&2; exit 1; }
[ "$(wc -l < "$NOTIFIED")" -eq 2 ]
# Nothing newer of the running major is up to date: never a lower version, nor another major.
nightly_install nightly-lower
releases v2.0.0-nightly.1:true v1.2.0-nightly.1:true v1.1.5:false
tag_manifest v2.0.0-nightly.1 c
expect_status 0 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
recorded '--result up_to_date --from v1.2.0-nightly.1'
never 'releases/download/'; never ' pull app'
grep -q '^Automatic patch update: up to date (v1.2.0-nightly.1; the newest release of its major version on the nightly channel).$' "$temporary/output"
# A nightly not marked prerelease, a release marked so and a draft are no candidates.
nightly_install nightly-flags
printf '[{"tag_name": "v1.2.0-nightly.2", "draft": false, "prerelease": false}, {"prerelease": true, "draft": false, "tag_name": "v1.2.1"},\n {"tag_name": "v1.2.0", "draft": true, "prerelease": false}]\n' > "$FIXTURES/releases.json"
expect_status 0 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
recorded '--result up_to_date --from v1.2.0-nightly.1'
# Without the prerelease key the nightly channel skips, never trying the release key instead.
nightly_install nightly-no-key
rm "$case_dir/prerelease-signing.pem"
expect_status 0 CURRENT_LABEL=v1.2.0-nightly.1 --patch --now
recorded '--result skipped --reason no_prerelease_key --from v1.2.0-nightly.1'
never 'releases'
# A stable install with the same releases takes none of the nightlies, and reads none of their manifests.
make_install stable-channel-list
releases v1.2.0:false v1.2.0-nightly.3:true v1.2.0-nightly.2:true v1.1.5:false
expect_status 0 CURRENT_LABEL=v1.1.4 DISTINCT_IDS=1 --patch --now
pinned "$(nightly_pin v1.1.5)"
recorded '--result updated --from v1.1.4 --to v1.1.5'
never 'nightly'
[ ! -e "$case_dir/prerelease-signing.pem" ]
# A channel the updater doesn't know changes nothing.
make_install invalid-channel
printf 'UPDATE_CHANNEL=weekly\n' >> "$case_dir/.env"
env_before=$(sha256sum "$case_dir/.env")
expect_status 1 --patch --now
recorded '--result skipped --reason invalid_update_channel --from v1.2.3'
[ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
never 'releases'; never ' pull app'
rm -f "$FIXTURES/"*.manifest "$FIXTURES/"*.manifest.sig
printf '[{"tag_name": "v2.0.0"}, {"tag_name":"v1.3.0"},\n {"tag_name": "v1.2.5"}, {"tag_name": "v1.2.4"}, {"tag_name": "v1.2.3"}]\n' > "$FIXTURES/releases.json"

# --- The updater updating itself -------------------------------------------------------------------------------------
# self_release TAG FORMAT [UNDERSTANDS]: TAG's signed manifest in manifest format FORMAT, with host files whose updater
# marks each run in generations (host_release). With UNDERSTANDS=3 that updater also understands manifest format 3,
# which the installed one doesn't.
self_release() {
  host_release
  [ "${3:-}" != 3 ] || sed -i 's#plaingym-release-manifest/2)#plaingym-release-manifest/2|plaingym-release-manifest/3)#' "$FIXTURES/host/deploy/lib.sh"
  tar -czf "$FIXTURES/host.tar.gz" -C "$FIXTURES/host" deploy
  printf 'format=plaingym-release-manifest/%s\nversion=%s\nimage=ghcr.io/example/app\ndigest=%s\nrollback_floor=v1.2.0\nrevision=%s\nmigrations=sha256:%s\nhost_format=1\ndeploy_archive=plaingym-deploy-%s.tar.gz\ndeploy_archive_sha256=sha256:%s\n' \
    "$2" "$1" "$digest" "$(printf '1%.0s' $(seq 40))" "$(printf 'c%.0s' $(seq 64))" "$1" "$(sha256sum "$FIXTURES/host.tar.gz" | cut -d' ' -f1)" > "$FIXTURES/$1.manifest"
  for file in update.sh lib.sh rotate-key.sh restore.sh release-signing.pem systemd/plaingym-update.service systemd/plaingym-update.timer; do
    printf 'host.%s=sha256:%s\n' "$(printf '%s' "$file" | tr '[:upper:]' '[:lower:]')" \
      "$(sha256sum "$FIXTURES/host/deploy/$file" | cut -d' ' -f1)" >> "$FIXTURES/$1.manifest"
  done
  self_sign "$1"
}
self_sign() { openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/$1.manifest" -out "$FIXTURES/$1.manifest.sig"; }
# The install's own update.sh and lib.sh (and every other host file) in place, and no self-update journal left.
updater_kept() {
  if ! cmp -s "$source_dir/update.sh" "$case_dir/update.sh" || ! cmp -s "$source_dir/lib.sh" "$case_dir/lib.sh"; then
    echo 'The old updater is not in place.' >&2; exit 1
  fi
  [ "$(stat -c %a "$case_dir/update.sh")" = 700 ] && [ "$(stat -c %a "$case_dir/lib.sh")" = 644 ]
  # The other host files, in the cases with a release's host files (host_release).
  [ ! -e "$case_dir/rotate-key.sh" ] || cmp -s "$source_dir/rotate-key.sh" "$case_dir/rotate-key.sh"
  [ ! -e "$SYSTEMD_UNIT_DIR/plaingym-update.service" ] || grep -qx 'old unit plaingym-update.service' "$SYSTEMD_UNIT_DIR/plaingym-update.service"
  [ -z "$(find "$case_dir" -maxdepth 1 -name '.host-self-*' -print)" ] || { echo 'A self-update journal was left.' >&2; exit 1; }
}
generations() { if [ -f "$FIXTURES/generations" ]; then grep -c . "$FIXTURES/generations"; else echo 0; fi; }
never_unsigned() {
  if grep -q -- '--unsigned\|no release version label' "$temporary/output"; then echo 'A labelled image was called unlabelled.' >&2; exit 1; fi
}
# An updater that doesn't understand a release's manifest format installs the release's own update.sh and lib.sh,
# checked against the signed manifest, and runs them once; they take the update. The old pair is the generation the
# update replaced, so --rollback brings it back.
make_install self-manual
self_release v1.2.5 3 3
expect_status 0 "$target"
pinned "$target"
grep -q 'installed the update.sh and lib.sh of v1.2.5' "$temporary/output"
[ "$(generations)" -eq 1 ]
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh" && cmp -s "$case_dir/lib.sh" "$FIXTURES/host/deploy/lib.sh"
cmp -s "$source_dir/update.sh" "$case_dir/.host-history/${PREVIOUS_ID#sha256:}/files/update.sh"
[ -z "$(find "$case_dir" -maxdepth 1 -name '.host-self-*' -print)" ]
expect_status 0 CURRENT_LABEL=v1.2.5 --rollback
old_hosts "$PREVIOUS_ID"
# The nightly timer's run does the same, in its window without --now: the updater it starts is the same night's run.
make_install self-night
self_release v1.2.5 3 3
expect_status 0 --patch
pinned "$target"
records_are '--result updated --from v1.2.3 --to v1.2.5'
[ "$(generations)" -eq 1 ]
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
[ -z "$(find "$case_dir" -maxdepth 1 -name '.host-self-*' -print)" ]
# A host.update.sh digest the archive doesn't match changes no file, by hand or at night.
make_install self-bad-digest
self_release v1.2.5 3 3
sed -i "s/^host.update.sh=.*/host.update.sh=sha256:$(printf '0%.0s' $(seq 64))/" "$FIXTURES/v1.2.5.manifest"
self_sign v1.2.5
env_before=$(sha256sum "$case_dir/.env")
expect_status 1 "$target"
grep -q "This updater (from v1.2.3) doesn't understand the format of the signed release manifest of v1.2.5, and the update.sh or lib.sh of v1.2.5 failed its signed checks" "$temporary/output"
updater_kept
[ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
[ "$(generations)" -eq 0 ]
never ' stop app'
never_unsigned
expect_status 1 --patch --now
records_are '--result skipped --reason manifest_invalid --from v1.2.3 --to v1.2.5'
updater_kept
[ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
# A version label it doesn't understand, whose release's updater doesn't understand it either: that updater runs once,
# refuses by name, and the old pair is back. Never a second self-update, and never --unsigned.
make_install self-once
self_release v1.3.0-rc.1 2
expect_status 1 TARGET_LABEL=v1.3.0-rc.1 "ghcr.io/example/app:v1.3.0-rc.1@$digest"
grep -q 'installed the update.sh and lib.sh of v1.3.0-rc.1' "$temporary/output"
grep -q "This updater (from v1.3.0-rc.1) doesn't understand the image's version label v1.3.0-rc.1, even after it updated itself once in this run" "$temporary/output"
[ "$(generations)" -eq 1 ]
[ "$(grep -c 'installed the update.sh' "$temporary/output")" -eq 1 ]
updater_kept
pinned ghcr.io/example/app:v1.2.3
never ' stop app'
never_unsigned
# Labels it doesn't understand are named, with this updater's version, never called unlabelled: a nightly-like label
# of no published shape (here older than the running release, so no self-update), and one whose manifest can't be read.
for channel_case in stable nightly; do
  if [ "$channel_case" = nightly ]; then nightly_install "self-label-$channel_case"; else make_install "self-label-$channel_case"; fi
  expect_status 1 TARGET_LABEL=v1.2.1-nightly.3 "ghcr.io/example/app:v1.2.1-nightly.3@$digest"
  grep -q "This updater (from v1.2.3) doesn't understand the image's version label v1.2.1-nightly.3, and v1.2.1-nightly.3 isn't newer than this updater" "$temporary/output"
  never_unsigned
  expect_status 1 TARGET_LABEL=v1.4.0-beta.2 FAIL_AT=manifest "ghcr.io/example/app:v1.4.0-beta.2@$digest"
  grep -q "This updater (from v1.2.3) doesn't understand the image's version label v1.4.0-beta.2, and it couldn't download the signed release manifest of v1.4.0-beta.2" "$temporary/output"
  never_unsigned
  updater_kept
  never ' stop app'
done
# --unsigned behaves as before: such an image installs unchecked.
make_install self-label-unsigned
expect_status 0 TARGET_LABEL=v1.4.0-beta.2 --unsigned "ghcr.io/example/app:v1.4.0-beta.2@$digest"
pinned "ghcr.io/example/app:v1.4.0-beta.2@$digest"
never 'releases/download/'
# A development build's label, with + build metadata, names no release: it is unlabelled, as before.
make_install self-label-development
expect_status 1 TARGET_LABEL=1.2.4+3.gdeadbee "ghcr.io/example/app@$digest"
grep -q 'This image has no release version label' "$temporary/output"
grep -q -- 'run ./update.sh --unsigned IMAGE' "$temporary/output"
never 'releases/download/'
updater_kept
pinned ghcr.io/example/app:v1.2.3
# An updater compares a release with its own version, which its release stamped in lib.sh (updater_version), not
# with the running image's label. On an image with no version label (installed with --unsigned, say), it updates itself
# from a newer signed release whose manifest format it doesn't understand, and that release's updater completes the
# update. A release that isn't newer than the updater, the same or an older one, is refused by name and changes nothing.
stamped_install() { # CASE VERSION
  make_install "$1"
  sed -i "s/^updater_version=\$/updater_version=$2/" "$case_dir/lib.sh"
  grep -qx "updater_version=$2" "$case_dir/lib.sh"
  cp "$case_dir/lib.sh" "$temporary/install-lib.sh"
}
stamped_kept() {
  if ! cmp -s "$source_dir/update.sh" "$case_dir/update.sh" || ! cmp -s "$temporary/install-lib.sh" "$case_dir/lib.sh"; then
    echo 'The old updater is not in place.' >&2; exit 1
  fi
  [ -z "$(find "$case_dir" -maxdepth 1 -name '.host-self-*' -print)" ] || { echo 'A self-update journal was left.' >&2; exit 1; }
}
stamped_install self-unlabelled v1.2.3
self_release v1.2.5 3 3
expect_status 0 CURRENT_LABEL=none "$target"
pinned "$target"
grep -q 'installed the update.sh and lib.sh of v1.2.5' "$temporary/output"
[ "$(generations)" -eq 1 ]
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh" && cmp -s "$case_dir/lib.sh" "$FIXTURES/host/deploy/lib.sh"
[ -z "$(find "$case_dir" -maxdepth 1 -name '.host-self-*' -print)" ]
for refused in v1.2.3 v1.2.2; do
  stamped_install "self-unlabelled-$refused" v1.2.3
  self_release "$refused" 3 3
  env_before=$(sha256sum "$case_dir/.env")
  expect_status 1 CURRENT_LABEL=none "TARGET_LABEL=$refused" "ghcr.io/example/app:$refused@$digest"
  grep -q "This updater (from v1.2.3) doesn't understand the format of the signed release manifest of $refused, and $refused isn't newer than this updater" "$temporary/output"
  stamped_kept
  [ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
  [ "$(generations)" -eq 0 ]
  never ' stop app'
  never 'plaingym-deploy-'
done
# Without the stamp (a checkout's lib.sh, or one from before releases stamped it) the updater knows only the running
# image's label: on an unlabelled image it can't tell whether a release is newer, so it refuses and changes nothing.
make_install self-unlabelled-unstamped
self_release v1.2.5 3 3
env_before=$(sha256sum "$case_dir/.env")
expect_status 1 CURRENT_LABEL=none "$target"
grep -q "This updater (from an image with no release version label) doesn't understand the format of the signed release manifest of v1.2.5, and v1.2.5 isn't newer than this updater" "$temporary/output"
updater_kept
[ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
never ' stop app'
# With a schema recovery pending, an updater without the stamp is the release the failed update started from (the
# recovery record's from_version), whose update.sh and lib.sh are back in place, even when the running image is gone or
# unlabelled: it names that release, and refuses a release that isn't newer.
make_install self-recovery-unstamped
self_release v1.2.3 3 3
printf '1|abc\tv1.2.3\tv1.2.4\tsha256:%s\tv1.2.0\t-\n' "$(printf 'b%.0s' $(seq 64))" > "$case_dir/.schema-recovery"
recovery_before=$(sha256sum "$case_dir/.schema-recovery")
env_before=$(sha256sum "$case_dir/.env")
expect_status 1 CURRENT_LABEL=none TARGET_LABEL=v1.2.3 "ghcr.io/example/app:v1.2.3@$digest"
grep -q "This updater (from v1.2.3) doesn't understand the format of the signed release manifest of v1.2.3, and v1.2.3 isn't newer than this updater" "$temporary/output"
updater_kept
[ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
[ "$recovery_before" = "$(sha256sum "$case_dir/.schema-recovery")" ]
never ' stop app'
# An update that fails after the updater updated itself leaves the old pair in place.
make_install self-failed
self_release v1.2.5 3 3
expect_status 1 FAIL_AT=health "$target"
pinned ghcr.io/example/app:v1.2.3
called "up -d .* IMAGE=$PREVIOUS_ID"
[ "$(generations)" -eq 1 ]
updater_kept
# Killed while installing the new pair: the next run puts the old pair back before anything else, and a later update
# updates the updater again.
make_install self-killed-install
self_release v1.2.5 3 3
expect_status 137 FAIL_AT=host_killed "$target"
[ -d "$case_dir/.host-self-update" ]
expect_status 1
grep -q 'Restoring update.sh and lib.sh from before the updater updated itself.' "$temporary/output"
updater_kept
expect_status 0 "$target"
pinned "$target"
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
# Killed while the new updater ran the update: the next run puts the old pair back, and the old updater reports the
# interrupted automatic update.
make_install self-killed-after
self_release v1.2.5 3 3
expect_status 137 FAIL_AT=snapshot_killed --patch --now
[ -d "$case_dir/.host-self-update" ]
cmp -s "$case_dir/update.sh" "$FIXTURES/host/deploy/update.sh"
expect_status 1 --patch --now
grep -q 'Restoring update.sh and lib.sh from before the updater updated itself.' "$temporary/output"
recorded '--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1'
updater_kept
pinned ghcr.io/example/app:v1.2.3
# rotate-key.sh waits for update.sh to recover such a run.
make_install self-rotation
self_release v1.2.5 3 3
expect_status 137 FAIL_AT=snapshot_killed --patch --now
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'rotate-key.sh ran over an unfinished self-update.' >&2; exit 1; fi
grep -q 'Run ./update.sh with no arguments' "$temporary/output"
[ -d "$case_dir/.host-self-update" ]
rm -rf "$FIXTURES/host" "$FIXTURES/host.tar.gz" "$FIXTURES/"*.manifest "$FIXTURES/"*.manifest.sig

# Update now (--request, the updater sidecar's run): the version the app names (request=), installed only when it is a
# newer signed release of the channel. Its skips are recorded with --trigger request, so a refusal ends the owner's
# request too; its other results and the nightly run's above carry none.
make_install request-none
expect_status 0 --request
called 'auto-update check'
never 'auto-update record'
never ' pull app'
make_install request-older
printf 'request=1.2.2\n' >> "$FIXTURES/check"
expect_status 1 --request
recorded '--result skipped --reason not_offered --from v1.2.3 --to v1.2.2 --trigger request'
grep -qx 'Update now: skipped, not_offered (running v1.2.3, newest v1.2.2).' "$temporary/output"
never ' pull app'
pinned ghcr.io/example/app:v1.2.3
make_install request-unlisted
printf 'request=1.2.9\n' >> "$FIXTURES/check"
expect_status 1 FAIL_MANIFEST_TAG=v1.2.9 --request
recorded '--result skipped --reason manifest_unavailable --from v1.2.3 --to v1.2.9 --trigger request'
never ' pull app'
# An app from before --trigger still takes the update's result, which the app ends the request on without it.
make_install request-update
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 0 NO_TRIGGER=1 --request
pinned "$target"
recorded '--result updated --from v1.2.3 --to v1.2.5'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qx 'Update now: updated from v1.2.3 to v1.2.5.' "$temporary/output"
# It waited for the start to settle before pinning, and its in-flight marker went with the swap.
[ "$(line_of 'inspect container-1')" -lt "$(line_of 'auto-update record')" ]
[ ! -e "$case_dir/.auto-update.inflight" ]
make_install request-rolled-back
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=health --request
pinned ghcr.io/example/app:v1.2.3
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
# A release that passes its first health check and then restarts is rolled back too, as in the nightly run.
make_install request-settle
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=settle --request
pinned ghcr.io/example/app:v1.2.3
recorded '--result rolled_back --reason health_check_failed --from v1.2.3 --to v1.2.5 --failures 1'
[ "$(wc -l < "$RECORDS")" -eq 1 ]
grep -qx 'Update now: rolled_back, health_check_failed (running v1.2.3, newest v1.2.5).' "$temporary/output"
grep 'up -d ' "$CALLS" | tail -n 1 | grep -q "IMAGE=$PREVIOUS_ID"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/.schema-attempt" ]
# A rollback that fails after the attempt was settled (the previous image doesn't start) keeps the in-flight marker,
# marked rollback_failed: the failure is reported once, later runs start the pinned image again without reporting it,
# and the first that runs it reports the recovery, with when the app went down; nothing is reported after that.
make_install request-restart-failed
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=rollback --request
grep -qx 'Update now: failed, rollback_failed (from v1.2.3 to v1.2.5).' "$temporary/output"
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/.schema-attempt" ]
[ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
# Update now's marker says so on its second line, which marking it keeps.
head -n 1 "$case_dir/.auto-update.inflight" | grep -Eq '^v1\.2\.3 v1\.2\.5 [0-9T:Z-]+ rollback_failed$'
[ "$(sed -n 2p "$case_dir/.auto-update.inflight")" = request ] && [ "$(wc -l < "$case_dir/.auto-update.inflight")" -eq 2 ]
down=$(head -n 1 "$case_dir/.auto-update.inflight" | cut -d ' ' -f 3)
pinned ghcr.io/example/app:v1.2.3
: > "$CALLS"
expect_status 1 FAIL_AT=pinned --request
expect_status 1 FAIL_AT=pinned FAKE_HOUR=14 --patch
grep -q 'still does not start' "$temporary/output"
grep -q ' up -d --no-deps --wait --wait-timeout 90 app IMAGE=configured' "$CALLS"
never 'auto-update check'
[ ! -s "$RECORDS" ] && [ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ] && [ -e "$case_dir/.auto-update.inflight" ]
expect_status 1 --request
[ "$(wc -l < "$RECORDS")" -eq 2 ]
head -n 1 "$RECORDS" | grep -Eq '^--at [0-9T:Z-]+ --result failed --reason rollback_failed --from v1\.2\.3 --to v1\.2\.5 --failures 1$'
recorded "--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at $down"
# Reported as the Update now it finishes, as its marker says.
grep -qx 'Update now: rolled_back, rollback_failed (running v1.2.3, newest v1.2.5).' "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/auto-update.result" ]
pinned ghcr.io/example/app:v1.2.3
# The rolled_back result ended the app's request.
checks
: > "$RECORDS"
expect_status 0 --request
expect_status 0 FAKE_HOUR=14 --patch
[ ! -s "$RECORDS" ]
# The failed update changed the database (a recovery record): the pinned version can't run on it, so no run starts it
# again. A marker whose failure was reported goes without a word; one that wasn't is reported once.
recovery_record() {
  printf '%s\tv1.2.3\tv1.2.5\t%s\tv1.2.5\t%s\n' "$(printf 'c%.0s' $(seq 64))" "$digest" 01234567-89ab-7def-8123-456789abcdef > "$case_dir/.schema-recovery"
}
make_install request-recovery-reported
recovery_record
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z rollback_failed\n' > "$case_dir/.auto-update.inflight"
: > "$FIXTURES/down"
expect_status 0 --request
grep -q "Retry v1.2.5 with ./update.sh IMAGE" "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ]
never ' up -d '
make_install request-recovery-unreported
recovery_record
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
: > "$FIXTURES/down"
expect_status 1 --request
grep -Eqx '[0-9T:Z-]+ failed rollback_failed v1.2.3 v1.2.5 1 -' "$case_dir/auto-update.result"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -s "$RECORDS" ]
expect_status 0 --request
[ "$(wc -l < "$case_dir/auto-update.result")" -eq 1 ]
never ' up -d '
# A rollback that fails and leaves the attempt record (PostgreSQL can't be read) is reported once: the runs after it
# that settle the attempt again and fail report nothing, Update now's and the nightly run's alike, and the first that
# puts v1.2.3 back reports the recovery, with when the app went down.
make_install request-rollback-failed
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=health_database --request
recorded '--result failed --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1'
[ "$(wc -l < "$RECORDS")" -eq 1 ] && [ -e "$case_dir/.schema-attempt" ]
down=$(sed -n 's/^attempt_rollback_failed=[a-f0-9]\{64\} \([0-9T:Z-]*\)$/\1/p' "$case_dir/auto-update.state")
[ -n "$down" ]
# The in-flight marker stays too, marked as reported, with the same outage start.
grep -qx "v1.2.3 v1.2.5 $down rollback_failed" "$case_dir/.auto-update.inflight"
[ "$(sed -n 2p "$case_dir/.auto-update.inflight")" = request ]
: > "$RECORDS"; : > "$CALLS"
expect_status 1 --request
expect_status 1 --patch
[ ! -s "$RECORDS" ] && [ ! -e "$case_dir/auto-update.result" ] && [ -e "$case_dir/.schema-attempt" ]
never 'auto-update check'
rm -f "$FIXTURES/database_down"
expect_status 1 --patch
recorded "--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at $down"
# The nightly run that settled it reports it as the Update now it was.
grep -qx 'Update now: rolled_back, rollback_failed (running v1.2.3, newest v1.2.5).' "$temporary/output"
[ "$(wc -l < "$RECORDS")" -eq 1 ]
[ ! -e "$case_dir/.schema-attempt" ] && ! grep -q '^attempt_rollback_failed=' "$case_dir/auto-update.state"
pinned ghcr.io/example/app:v1.2.3
# The recovery took the marker with it, so no later run reports the failure or the recovery again.
[ ! -e "$case_dir/.auto-update.inflight" ]
checks
: > "$RECORDS"
expect_status 0 --request
expect_status 0 FAKE_HOUR=14 --patch
[ ! -s "$RECORDS" ]
# Update now's check finishing a nightly run that was killed outright reports it as that nightly run.
make_install request-finishes-patch
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=record --request
grep -Eqx '[0-9T:Z-]+ rolled_back interrupted v1.2.3 v1.2.5 1 -' "$case_dir/auto-update.result"
grep -qx 'Automatic patch update: rolled_back, interrupted (running v1.2.3, newest v1.2.5).' "$temporary/output"
never 'auto-update check'
[ ! -e "$case_dir/.auto-update.inflight" ]
# A result the app couldn't take yet keeps its trigger in the queue until it can.
make_install request-queued
printf 'request=1.2.2\n' >> "$FIXTURES/check"
expect_status 1 FAIL_AT=record --request
grep -Eqx '[0-9T:Z-]+ skipped not_offered v1.2.3 v1.2.2 - - request' "$case_dir/auto-update.result"
[ ! -s "$RECORDS" ]
checks
expect_status 0 --request
recorded '--result skipped --reason not_offered --from v1.2.3 --to v1.2.2 --trigger request'
[ "$(wc -l < "$RECORDS")" -eq 1 ] && [ ! -e "$case_dir/auto-update.result" ]
# The nightly run finishing an Update now that was killed outright reports it as that Update now, in the queue too.
make_install patch-finishes-request
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\nrequest\n' > "$case_dir/.auto-update.inflight"
expect_status 1 FAIL_AT=record --patch
grep -Eqx '[0-9T:Z-]+ rolled_back interrupted v1.2.3 v1.2.5 1 - request' "$case_dir/auto-update.result"
grep -qx 'Update now: rolled_back, interrupted (running v1.2.3, newest v1.2.5).' "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ]
# So does a failed restore of PostgreSQL or Caddy after it, and the marker keeps saying whose it is.
make_install infra-marker-request
: > "$case_dir/.infrastructure-update"
printf 'v1.2.3 v1.2.5 2026-11-20T03:00:00Z -\nrequest\n' > "$case_dir/.auto-update.inflight"
expect_status 1 FAIL_AT=infra_restore --patch
recorded '--result failed --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1'
grep -qx 'Update now: failed, rollback_failed (from v1.2.3 to v1.2.5).' "$temporary/output"
[ "$(head -n 1 "$case_dir/.auto-update.inflight")" = 'v1.2.3 v1.2.5 2026-11-20T03:00:00Z rollback_failed' ]
[ "$(sed -n 2p "$case_dir/.auto-update.inflight")" = request ]
# Update now killed outright as the new version starts leaves its attempt record and its marker. An update by hand
# settles the attempt and reports it as that Update now, and the marker goes with it, so the next run by hand runs.
make_install request-killed-by-hand
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 137 FAIL_AT=startup_killed --request
[ -e "$case_dir/.schema-attempt" ] && [ "$(sed -n 2p "$case_dir/.auto-update.inflight")" = request ]
: > "$RECORDS"
expect_status 1 ghcr.io/example/app:v1.3.0
recorded '--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1'
grep -qx 'Update now: rolled_back, interrupted (running v1.2.3, newest v1.2.5).' "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/.schema-attempt" ]
never 'IMAGE=ghcr.io/example/app:v1.3.0'
pinned ghcr.io/example/app:v1.2.3
: > "$RECORDS"
expect_status 0 "$target"
pinned "$target"
grep -qx 'Update by hand: updated from v1.2.3 to v1.2.5.' "$temporary/output"
if grep -q 'interrupted' "$temporary/output"; then echo 'The update by hand was taken over again.' >&2; exit 1; fi
# An update by hand killed outright leaves its attempt record and no marker. Update now's check and the nightly run that
# settle it report it as the update by hand it was, not under their own label.
make_install hand-killed-by-request
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 137 FAIL_AT=startup_killed --request
rm -f "$case_dir/.auto-update.inflight"
[ -e "$case_dir/.schema-attempt" ]
: > "$RECORDS"
expect_status 1 --request
recorded '--result rolled_back --reason interrupted --from v1.2.3 --to v1.2.5 --failures 1'
grep -qx 'Update by hand: rolled_back, interrupted (running v1.2.3, newest v1.2.5).' "$temporary/output"
[ ! -e "$case_dir/.schema-attempt" ]
make_install hand-killed-by-patch
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 137 FAIL_AT=startup_killed --request
rm -f "$case_dir/.auto-update.inflight"
: > "$RECORDS"
expect_status 1 --patch
grep -qx 'Update by hand: rolled_back, interrupted (running v1.2.3, newest v1.2.5).' "$temporary/output"
# One by hand whose rollback fails keeps the marker, marked as reported, with the outage start the marker had; the run
# that puts v1.2.3 back reports the recovery from then.
make_install request-killed-rollback-failed
printf 'request=1.2.5\n' >> "$FIXTURES/check"
expect_status 137 FAIL_AT=startup_killed --request
printf 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z -\nrequest\n' > "$case_dir/.auto-update.inflight"
: > "$FIXTURES/database_down"
: > "$RECORDS"
expect_status 1 --rollback
# Queued, with Update now's trigger, until the app runs again.
grep -Eqx '[0-9T:Z-]+ failed rollback_failed v1.2.3 v1.2.5 1 - request' "$case_dir/auto-update.result"
grep -qx 'Update now: failed, rollback_failed (from v1.2.3 to v1.2.5).' "$temporary/output"
grep -Eqx 'attempt_rollback_failed=[a-f0-9]{64} 2026-11-03T09:02:00Z' "$case_dir/auto-update.state"
[ "$(head -n 1 "$case_dir/.auto-update.inflight")" = 'v1.2.3 v1.2.5 2026-11-03T09:02:00Z rollback_failed' ]
rm -f "$FIXTURES/database_down"
: > "$RECORDS"
expect_status 1 ghcr.io/example/app:v1.3.0
recorded '--result rolled_back --reason rollback_failed --from v1.2.3 --to v1.2.5 --failures 1 --down-at 2026-11-03T09:02:00Z'
head -n 1 "$RECORDS" | grep -Eq '^--at [0-9T:Z-]+ --result failed --reason rollback_failed --from v1\.2\.3 --to v1\.2\.5 --failures 1$'
[ "$(wc -l < "$RECORDS")" -eq 2 ] && [ ! -e "$case_dir/auto-update.result" ]
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -e "$case_dir/.schema-attempt" ]
pinned ghcr.io/example/app:v1.2.3
# A marker whose first field doesn't parse, beside a recovery record: the notice names the version from the record.
make_install request-recovery-garbled
recovery_record
printf 'unknown v1.2.5 2026-11-03T09:02:00Z -\n' > "$case_dir/.auto-update.inflight"
: > "$FIXTURES/down"
expect_status 1 --request
grep -q "The failed update changed the database, and v1.2.3 can't run on it." "$temporary/output"
[ ! -e "$case_dir/.auto-update.inflight" ] && [ ! -s "$RECORDS" ]

# --- The updater sidecar's move to a release's image -----------------------------------------------------------------
updater_v5="ghcr.io/example/updater:v1.2.5@sha256:$(printf '9%.0s' $(seq 64))"
updater_v3="ghcr.io/example/updater:v1.2.3@sha256:$(printf '8%.0s' $(seq 64))"
# The moved updater's first run prints the result of the run before the move, then how the move ended. An updater image
# it didn't keep is removed, unless .env still names it.
make_install updater-kept
printf 'kept\t%s\t%s\t-\nUpdate now: updated from v1.2.3 to v1.2.5.\n' "$updater_v5" "$updater_v3" > "$case_dir/.updater-replaced"
expect_status 0 --request
grep -qxF "Before the updater's move: Update now: updated from v1.2.3 to v1.2.5." "$temporary/output"
grep -qF "The updater's image $updater_v5 did not keep running, so the updater stays on $updater_v3" "$temporary/output"
called "image rm sha256:${updater_v5##*@sha256:}"
[ ! -e "$case_dir/.updater-replaced" ]
make_install updater-failed-pinned
printf 'UPDATER_IMAGE=%s\n' "$updater_v5" >> "$case_dir/.env"
printf 'failed\t%s\t%s\t-\n' "$updater_v5" "$updater_v3" > "$case_dir/.updater-replaced"
expect_status 0 --request
grep -qF "did not keep running, and starting it on $updater_v3 again failed too" "$temporary/output"
if grep -q "Before the updater's move" "$temporary/output"; then echo 'Printed a run result the record has none of.' >&2; exit 1; fi
never 'image rm '
# A move that Docker or the host cut short is finished by its container first; no run starts before it has.
make_install updater-move-pending
printf '%s\t%s\t%s\n\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replacing"
expect_status 75 REPLACER=1 UPDATE_BUSY_STATUS=75 --patch --now
grep -qxF "The updater's move to $updater_v5 was cut short and is finishing; this run does nothing." "$temporary/output"
called 'start plaingym-updater-replace'
never 'auto-update check'
expect_status 1 REPLACER=1 "$target"
pinned ghcr.io/example/app:v1.2.3
# Without that container nothing finishes it: the run says how to put the updater back, and goes on.
expect_status 0 --request
grep -qF "set UPDATER_IMAGE=$updater_v3 in .env" "$temporary/output"
[ ! -e "$case_dir/.updater-replacing" ]
called 'auto-update check'
# One Docker can't start finishes nothing either: it goes, so it can't hold up every later run.
make_install updater-move-dead
printf '%s\t%s\t%s\n\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replacing"
expect_status 0 REPLACER=dead UPDATE_BUSY_STATUS=75 --request
grep -qF "set UPDATER_IMAGE=$updater_v3 in .env" "$temporary/output"
[ ! -e "$case_dir/.updater-replacing" ]
called 'rm -f plaingym-updater-replace'
called 'auto-update check'
# No updater container, as while Compose recreates it: .env's COMPOSE_PROJECT_NAME names the move's container, or else
# the folder it mounts does. A run by hand starts it again and leaves the marker it needs to finish.
make_install updater-move-no-updater
printf '%s\t%s\t%s\n\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replacing"
expect_status 1 UPDATER=none FOLDER_REPLACER=gym-updater-replace "$target"
grep -qF "The updater's move to $updater_v5 was cut short and is finishing; this run does nothing." "$temporary/output"
called "^ps -a --filter volume=$case_dir --filter volume=$case_dir --filter name=-updater-replace"
called 'start gym-updater-replace'
[ -s "$case_dir/.updater-replacing" ]
# Reached through a link, the folder is looked up by its own path too, which is the one the container mounts.
ln -s "$case_dir" "$temporary/linked-install"
: > "$CALLS"
status=0
env UPDATER=none FOLDER_REPLACER=gym-updater-replace sh "$temporary/linked-install/update.sh" "$target" > "$temporary/output" 2>&1 || status=$?
[ "$status" -eq 1 ]
called "^ps -a --filter volume=$temporary/linked-install --filter volume=$case_dir --filter name=-updater-replace"
called 'start gym-updater-replace'
[ -s "$case_dir/.updater-replacing" ]
printf 'COMPOSE_PROJECT_NAME=plaingym\n' >> "$case_dir/.env"
: > "$CALLS"
expect_status 1 UPDATER=none REPLACER=1 "$target"
called 'start plaingym-updater-replace'
never '^ps -a --filter volume='
[ -s "$case_dir/.updater-replacing" ]
pinned ghcr.io/example/app:v1.2.3
# While Docker doesn't say whether there is one, or can neither start nor remove it, the marker stays too.
: > "$CALLS"
expect_status 75 UPDATER=none FOLDER_REPLACER=unknown UPDATE_BUSY_STATUS=75 --request
grep -qF "Docker didn't say whether the updater's move to $updater_v5" "$temporary/output"
[ -s "$case_dir/.updater-replacing" ]
expect_status 75 UPDATER=none REPLACER=dead REPLACER_RM=fails UPDATE_BUSY_STATUS=75 --request
grep -qF 'Docker could neither start nor remove its container plaingym-updater-replace' "$temporary/output"
[ -s "$case_dir/.updater-replacing" ]
never 'auto-update check'
# With none, the run goes on as it does beside an updater.
expect_status 0 UPDATER=none --request
grep -qF "set UPDATER_IMAGE=$updater_v3 in .env" "$temporary/output"
[ ! -e "$case_dir/.updater-replacing" ]
# One a failed removal left dead never starts again, so it can't hold up every later run either.
make_install updater-move-half-removed
printf '%s\t%s\t%s\n\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replacing"
expect_status 0 REPLACER=dead REPLACER_RM=halfway UPDATE_BUSY_STATUS=75 --request
grep -qF "set UPDATER_IMAGE=$updater_v3 in .env" "$temporary/output"
[ ! -e "$case_dir/.updater-replacing" ]
called 'auto-update check'
# The move's container: a wait for the update lock that ends never replaces a record no run has printed yet, and the
# container removes itself however it ends (Docker would start it again).
replace_script=$(sed -n "/^updater_replace_script='/,/^ended \"\$?\"'\$/p" "$source_dir/update.sh" | sed "1s/^updater_replace_script='//; \$s/'\$//")
mkdir "$temporary/busy-lock"
printf '#!/bin/sh\nexit 1\n' > "$temporary/busy-lock/flock"
chmod 0755 "$temporary/busy-lock/flock"
make_install updater-move-waited
printf 'moved\t%s\t%s\t%s\nAutomatic patch update: updated from v1.2.3 to v1.2.5.\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replaced"
cp "$case_dir/.updater-replaced" "$temporary/replaced-before"
status=0
PATH="$temporary/busy-lock:$PATH" COMPOSE_PROJECT_NAME=plaingym sh -c "$replace_script" updater-replace "$case_dir" updater-1 "$updater_v5" 'Update now: updated from v1.2.3 to v1.2.5.' || status=$?
[ "$status" -eq 1 ] && cmp -s "$case_dir/.updater-replaced" "$temporary/replaced-before"
called 'rm -f plaingym-updater-replace'
rm -f "$case_dir/.updater-replaced"
PATH="$temporary/busy-lock:$PATH" COMPOSE_PROJECT_NAME=plaingym sh -c "$replace_script" updater-replace "$case_dir" updater-1 "$updater_v5" 'Update now: updated from v1.2.3 to v1.2.5.' || true
printf 'waited\t%s\t-\t-\nUpdate now: updated from v1.2.3 to v1.2.5.\n' "$updater_v5" | cmp -s - "$case_dir/.updater-replaced"
# The move's container, started for the updater container CONTAINER, with the install's own lib.sh, expecting STATUS.
move() { # STATUS CONTAINER
  status=0
  COMPOSE_PROJECT_NAME=plaingym sh -c "$replace_script" updater-replace "$case_dir" "$2" "$updater_v5" \
    'Update now: updated from v1.2.3 to v1.2.5.' > "$temporary/output" 2>&1 || status=$?
  [ "$status" -eq "$1" ] || { echo "Expected the move to exit $1, got $status" >&2; exit 1; }
}
# One that can't remove itself is never started again, and one that can needs no such change.
make_install updater-move-not-removed
printf 'UPDATER_IMAGE=%s\n' "$updater_v5" >> "$case_dir/.env"
move 0 updater-0
called 'rm -f plaingym-updater-replace'
never 'update --restart=no'
REPLACER_RM=fails; export REPLACER_RM
move 0 updater-0
unset REPLACER_RM
called 'update --restart=no plaingym-updater-replace'
[ ! -e "$case_dir/.updater-replaced" ] && [ ! -e "$case_dir/.updater-replacing" ]
# A full disk: the move changes nothing and leaves a record, which the updater's next run prints.
make_install updater-move-unwritten
printf 'UPDATER_IMAGE=%s\n' "$updater_v5" >> "$case_dir/.env"
ln -s /dev/full "$case_dir/.updater-replacing.next"
UPDATER_RUNNING=$updater_v3; export UPDATER_RUNNING
move 1 updater-1
grep -qF "The updater did not move to $updater_v5, because the move could not write in the project folder" "$temporary/output"
printf 'failed\t%s\t%s\tunwritten\nUpdate now: updated from v1.2.3 to v1.2.5.\n' "$updater_v5" "$updater_v3" | cmp -s - "$case_dir/.updater-replaced"
[ ! -e "$case_dir/.updater-replacing" ] && [ ! -L "$case_dir/.updater-replacing.next" ]
never ' up -d '
never 'exec updater-1 '
called 'rm -f plaingym-updater-replace'
expect_status 0 --request
grep -qF "The updater did not move to $updater_v5, because the move could not write in the project folder; it stays on $updater_v3 and moves with the project's next start." "$temporary/output"
if grep -q 'did not keep running' "$temporary/output"; then echo 'Said a move that never started had failed to run.' >&2; exit 1; fi
never 'image rm '
[ ! -e "$case_dir/.updater-replaced" ]
# Where the record can't be written either, the line goes to the updater's own log.
ln -s /dev/full "$case_dir/.updater-replacing.next"
ln -s /dev/full "$case_dir/.updater-replaced.next"
move 1 updater-1
called '^exec updater-1 sh -c printf .* > /proc/1/fd/2 sh The updater did not move to '
[ ! -e "$case_dir/.updater-replaced" ] && [ ! -L "$case_dir/.updater-replaced.next" ]
never ' up -d '
unset UPDATER_RUNNING
# An update that pins the release's updater image checks it first. One this run pulled that doesn't match its signed
# digest is removed again, and the updater stays on its image.
updater_install() { # NAME
  make_install "$1"
  awk -v image="$updater_v3" '{ print } /^services:$/ { print "  updater:"; print "    image: ${UPDATER_IMAGE:-" image "}" }' \
    "$FIXTURES/compose.yaml" > "$case_dir/compose.yaml"
  printf 'updater_image=%s\n' "$updater_v5" >> "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "$temporary/release/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
updater_install updater-digest-mismatch
# Not on the host until a pull brings it.
printf '%s\n' "$updater_v5" > "$FIXTURES/removed"
expect_status 0 --patch --now
recorded '--result updated --from v1.2.3 --to v1.2.5'
grep -qF "The updater's image $updater_v5 does not match its signed digest, so the updater stays on its image." "$temporary/output"
called ' pull updater'
called "image rm sha256:${updater_v5##*@sha256:}"
never 'updater-replace'
if grep -q '^UPDATER_IMAGE=' "$case_dir/.env"; then echo 'Pinned an updater image that failed its check.' >&2; exit 1; fi
# Compose files of the install's own that Compose can't read are not files that name the updater's image.
updater_install updater-config-broken
printf 'services: {}\n' > "$case_dir/compose.override.yaml"
expect_status 0 UPDATER_CONFIG=broken --patch --now
recorded '--result updated --from v1.2.3 --to v1.2.5'
grep -qF 'required variable GYM_DOMAIN is missing a value' "$temporary/output"
grep -qF "Compose could not read this install's Compose files (the error above), so the updater stays on its image." "$temporary/output"
if grep -q 'name an image for the updater' "$temporary/output"; then echo 'Called a Compose error an own updater image.' >&2; exit 1; fi
never ' pull updater'
# The run's end starts the move's container. One left over, stopped or started again for an updater container that is
# gone, goes first; one that waits to move this updater stays the only one.
for left in none stopped gone waiting; do
  updater_install "updater-move-after-$left"
  expect_status 0 "REPLACER=$left" "UPDATER_REPO_DIGEST=ghcr.io/example/updater@${updater_v5##*@}" --patch --now
  recorded '--result updated --from v1.2.3 --to v1.2.5'
  grep -qx "UPDATER_IMAGE=$updater_v5" "$case_dir/.env"
  if [ "$left" = waiting ]; then
    grep -qF "is waiting for the update lock; it moves to the image .env names, $updater_v5." "$temporary/output"
    never 'rm -f plaingym-updater-replace'
    never '^run -d '
    continue
  fi
  grep -qxF "Once this run ends, the updater moves to $updater_v5." "$temporary/output"
  called '^run -d --restart unless-stopped --name plaingym-updater-replace '
  if [ "$left" = none ]; then never '^rm -f plaingym-updater-replace'
  else [ "$(line_of '^rm -f plaingym-updater-replace')" -lt "$(line_of '^run -d ')" ]; fi
done

# A move that didn't happen with its update is tried again by a later night's run that leaves the app on its release, from
# that release's signed manifest. night DAY [NAME=VALUE...]: that night's scheduled run, beside an updater still on
# $updater_v3 unless a case says otherwise. It never stops or fails anything.
night() {
  night_day=$1; shift
  : > "$CALLS"
  expect_status 0 "FAKE_DAY=$night_day" "UPDATER_RUNNING=$updater_v3" "$@" --patch
  never ' stop app'; never ' up -d '
}
updater_digest="UPDATER_REPO_DIGEST=ghcr.io/example/updater@${updater_v5##*@}"
retried() { # The night pinned the release's updater image and started the move, with the app as it was.
  pinned "$target"
  [ "$(grep -c '^UPDATER_IMAGE=' "$case_dir/.env")" -eq 1 ]
  grep -qx "UPDATER_IMAGE=$updater_v5" "$case_dir/.env"
  grep -qx 'FAKE_SECRET=private-test-value' "$case_dir/.env"
  called '^run -d --restart unless-stopped --name plaingym-updater-replace '
  grep -qxF "The updater is older than v1.2.5; trying its move to $updater_v5 again." "$temporary/output"
}
not_retried() { never ' pull updater'; never '^run -d '; }
no_updater_pin() { if grep -q '^UPDATER_IMAGE=' "$case_dir/.env"; then echo 'Pinned an updater image.' >&2; exit 1; fi; }
# A failed pull, which the next night mends; the same night isn't used twice.
updater_install updater-retry-pull
expect_status 0 FAIL_AT=updater_pull "UPDATER_RUNNING=$updater_v3" --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
grep -qF "Could not pull the updater's image $updater_v5" "$temporary/output"
no_updater_pin
night 2026-11-03 "$updater_digest"
not_retried
night 2026-11-04 FAIL_AT=updater_pull
recorded '--result up_to_date --from v1.2.5'
called ' pull updater'; never '^run -d '
no_updater_pin
night 2026-11-05 "$updater_digest"
recorded '--result up_to_date --from v1.2.5'
retried
# The move's container gets the night's own result, for the moved updater's log.
called " updater-replace $case_dir updater-1 $updater_v5 Automatic patch update: up to date (v1.2.5; no newer patch)"
# Once the updater runs the release's image, or a newer one, no night asks for the manifest.
for running in "$updater_v5" "ghcr.io/example/updater:v1.3.0@${updater_v3##*@}"; do
  rm -f "$case_dir/auto-update.state"
  night 2026-11-06 "UPDATER_RUNNING=$running"
  not_retried; never 'release-manifest'
done
# A digest mismatch: the image goes again each night, until one gives the signed digest.
updater_install updater-retry-digest
printf '%s\n' "$updater_v5" > "$FIXTURES/removed"
expect_status 0 "UPDATER_RUNNING=$updater_v3" --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
printf '%s\n' "$updater_v5" > "$FIXTURES/removed"
night 2026-11-04
grep -qF "The updater's image $updater_v5 does not match its signed digest" "$temporary/output"
called "image rm sha256:${updater_v5##*@sha256:}"; never '^run -d '
no_updater_pin
night 2026-11-05 "$updater_digest"
retried
# An own Compose file that names the updater's image holds it, said each night, until the owner removes the line.
updater_install updater-retry-own
printf 'services: {}\n' > "$case_dir/compose.override.yaml"
expect_status 0 UPDATER_CONFIG=own "UPDATER_RUNNING=$updater_v3" --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
night 2026-11-04 UPDATER_CONFIG=own UPDATER_RUNNING=example/updater:mine
grep -qxF "This install's own Compose files name an image for the updater, so it stays on its image." "$temporary/output"
not_retried
no_updater_pin
night 2026-11-05 "$updater_digest"
retried
# An image that didn't keep running is left until the next release, whatever night it is; the owner's run with --now
# tries it, and once it moved nothing holds it back.
updater_install updater-retry-broken
expect_status 0 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
updater_back() { # RESULT: the move ended on the previous image, which .env names again (lib.sh, updater_replace)
  sed -i "s#^UPDATER_IMAGE=.*#UPDATER_IMAGE=$updater_v3#" "$case_dir/.env"
  printf '%s\t%s\t%s\t-\n\n' "$1" "$updater_v5" "$updater_v3" > "$case_dir/.updater-replaced"
}
for ended in kept failed; do
  updater_back "$ended"
  rm -f "$case_dir/auto-update.state"
  for day in 2026-11-04 2026-11-05; do
    night "$day" "$updater_digest"
    recorded '--result up_to_date --from v1.2.5'
    grep -qF "The updater's image $updater_v5 did not keep running before, so the updater stays on its image until the next release." "$temporary/output"
    not_retried
    grep -qx "UPDATER_IMAGE=$updater_v3" "$case_dir/.env"
  done
done
expect_status 0 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch --now
retried
printf 'moved\t%s\t%s\t%s\n\n' "$updater_v5" "$updater_v3" "$PREVIOUS_ID" > "$case_dir/.updater-replaced"
night 2026-11-06 "UPDATER_RUNNING=$updater_v5"
if grep -q '^updater_kept=' "$case_dir/auto-update.state"; then echo 'Kept holding back an updater image that runs.' >&2; exit 1; fi
# .env already names the release's image, but the updater still runs the one before (its move waited too long, or the disk
# was full): the move starts again.
updater_install updater-retry-unmoved
expect_status 0 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
printf 'waited\t%s\t-\t-\n\n' "$updater_v5" > "$case_dir/.updater-replaced"
night 2026-11-04 "$updater_digest"
retried
# Only a manifest that verifies names an image; the night's result stays what it was.
updater_install updater-retry-unsigned
expect_status 0 FAIL_AT=updater_pull "UPDATER_RUNNING=$updater_v3" --patch
openssl pkeyutl -sign -inkey "$temporary/release/other.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
night 2026-11-04 "$updater_digest"
recorded '--result up_to_date --from v1.2.5'
grep -qF 'could not be used (signature_invalid).' "$temporary/output"
not_retried
no_updater_pin
# A newer release signed with a key only the missed updater image has is refused, and the same night mends the updater
# from the running release's manifest. The refusal is still the night's result and exit status.
updater_install updater-retry-new-key
expect_status 0 FAIL_AT=updater_pull "UPDATER_RUNNING=$updater_v3" --patch
cp "$FIXTURES/releases.json" "$temporary/releases-before"
printf '[{"tag_name": "v1.2.6"}, {"tag_name": "v1.2.5"}]\n' > "$FIXTURES/releases.json"
sed 's/^version=.*/version=v1.2.6/' "$FIXTURES/manifest" > "$FIXTURES/v1.2.6.manifest"
openssl pkeyutl -sign -inkey "$temporary/release/other.pem" -rawin -in "$FIXTURES/v1.2.6.manifest" -out "$FIXTURES/v1.2.6.manifest.sig"
expect_status 1 FAKE_DAY=2026-11-04 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
recorded '--result skipped --reason signature_invalid --from v1.2.5 --to v1.2.6'
retried
cp "$temporary/releases-before" "$FIXTURES/releases.json"
rm -f "$FIXTURES/v1.2.6.manifest" "$FIXTURES/v1.2.6.manifest.sig"
# With automatic updates off, no night changes anything.
updater_install updater-retry-off
expect_status 0 FAIL_AT=updater_pull "UPDATER_RUNNING=$updater_v3" --patch
checks false false
night 2026-11-04 "$updater_digest"
recorded '--result skipped --reason disabled --from v1.2.5'
not_retried
checks
# The pin can't be written (a folder in the next .env's place): the image this night pulled goes again.
updater_install updater-retry-unwritten
expect_status 0 FAIL_AT=updater_pull "UPDATER_RUNNING=$updater_v3" --patch
printf '%s\n' "$updater_v5" > "$FIXTURES/removed"
mkdir "$case_dir/.env.updater-replace"
night 2026-11-04 "$updater_digest"
grep -qF 'Could not write .env, so the updater stays on its image' "$temporary/output"
called "image rm sha256:${updater_v5##*@sha256:}"
no_updater_pin
never '^run -d '
# An install that left the nightly channel waits for a stable release, and its nights retry the move too: to the image the
# running nightly's manifest names, which only the prerelease key signs. Once a night, never an image that didn't keep
# running, and nothing for an updater that runs it. The night's result and exit status stay.
updater_n3="ghcr.io/example/updater:v1.2.0-nightly.3@sha256:$(printf '7%.0s' $(seq 64))"
updater_n2="ghcr.io/example/updater:v1.2.0-nightly.2@${updater_v3##*@}"
nightly_updater_digest="UPDATER_REPO_DIGEST=ghcr.io/example/updater@${updater_n3##*@}"
nightly_updater_manifest() { # KEY: the running nightly's manifest, which names its updater's image, signed with KEY
  tag_manifest v1.2.0-nightly.3 c
  printf 'updater_image=%s\n' "$updater_n3" >> "$FIXTURES/v1.2.0-nightly.3.manifest"
  openssl pkeyutl -sign -inkey "$1" -rawin -in "$FIXTURES/v1.2.0-nightly.3.manifest" -out "$FIXTURES/v1.2.0-nightly.3.manifest.sig"
}
waiting_night() { # DAY [NAME=VALUE...]: that night's run on the nightly, which waits for a stable release
  night "$1" CURRENT_LABEL=1.2.0-nightly.3 "UPDATER_RUNNING=$updater_n2" "$nightly_updater_digest" ${2:+"$2"}
  recorded '--result skipped --reason waiting_for_stable --from v1.2.0-nightly.3'
}
updater_install updater-retry-waiting
cp "$temporary/release/prerelease-public.pem" "$case_dir/prerelease-signing.pem"
nightly_updater_manifest "$temporary/release/key.pem"
waiting_night 2026-11-04
grep -qF 'could not be used (signature_invalid).' "$temporary/output"
not_retried
no_updater_pin
nightly_updater_manifest "$temporary/release/prerelease.pem"
night 2026-11-04 CURRENT_LABEL=1.2.0-nightly.3 "UPDATER_RUNNING=$updater_n2" "$nightly_updater_digest"
not_retried; never 'curl '
printf 'updater_kept=%s\n' "$updater_n3" >> "$case_dir/auto-update.state"
waiting_night 2026-11-05
grep -qF "The updater's image $updater_n3 did not keep running before" "$temporary/output"
not_retried
sed -i '/^updater_kept=/d' "$case_dir/auto-update.state"
waiting_night 2026-11-06 "UPDATER_RUNNING=$updater_n3"
not_retried; never 'curl '
waiting_night 2026-11-07
grep -qx "UPDATER_IMAGE=$updater_n3" "$case_dir/.env"
grep -qxF "The updater is older than v1.2.0-nightly.3; trying its move to $updater_n3 again." "$temporary/output"
called " updater-replace $case_dir updater-1 $updater_n3 Automatic patch update: skipped, waiting_for_stable (running v1.2.0-nightly.3, newest -)"
pinned ghcr.io/example/app:v1.2.3
[ "$(wc -l < "$RECORDS")" -eq 4 ]
rm -f "$FIXTURES/v1.2.0-nightly.3.manifest" "$FIXTURES/v1.2.0-nightly.3.manifest.sig"

# --- The updater container's own scripts (PLAINGYM_INSTALL_ROOT) -----------------------------------------------------
# own_install NAME: the install's folder with an earlier release's updater files in it, which say so when they run, and
# another signing key; update.sh, lib.sh and the keys a run uses are in $own_scripts, as in the updater's image.
own_install() {
  updater_install "$1"
  own_scripts="$temporary/$1-image"
  mkdir "$own_scripts"
  mv "$case_dir/update.sh" "$case_dir/lib.sh" "$own_scripts/"
  mv "$case_dir/release-signing.pem" "$own_scripts/release-signing.pem"
  cp "$temporary/release/prerelease-public.pem" "$own_scripts/prerelease-signing.pem"
  for file in update.sh lib.sh rotate-key.sh restore.sh; do printf '#!/bin/sh\necho ran >> "%s/folder-ran"\nexit 9\n' "$temporary" > "$case_dir/$file"; done
  openssl pkey -in "$temporary/release/other.pem" -pubout -out "$case_dir/release-signing.pem"
  cp "$case_dir/release-signing.pem" "$case_dir/prerelease-signing.pem"
  rm -f "$temporary/folder-ran"
  own_before=$(own_folder)
}
own_folder() { (cd "$case_dir" && sha256sum update.sh lib.sh rotate-key.sh restore.sh release-signing.pem prerelease-signing.pem); }
own_run() { # STATUS [NAME=VALUE...] ARGS...
  own_expected=$1; shift
  own_status=0
  own_assignments=
  while [ "$#" -gt 0 ]; do case "$1" in [A-Z]*=*) own_assignments="$own_assignments $1"; shift ;; *) break ;; esac; done
  # Fixture values hold no spaces.
  # shellcheck disable=SC2086
  env PLAINGYM_INSTALL_ROOT="$case_dir" UPDATER_STAGED_SCRIPTS="$own_scripts/self" $own_assignments sh "$own_scripts/update.sh" "$@" \
    > "$temporary/output" 2>&1 || own_status=$?
  [ "$own_status" -eq "$own_expected" ] || { echo "Expected exit $own_expected, got $own_status:$own_assignments $*" >&2; exit 1; }
  [ ! -e "$temporary/folder-ran" ] || { echo "A script in the project folder ran." >&2; exit 1; }
  [ "$own_before" = "$(own_folder)" ] || { echo "The run changed a script or key in the project folder." >&2; exit 1; }
  [ -z "$(find "$case_dir" -maxdepth 1 -name '.host-*' -print)" ] || { echo 'The run left host files in the project folder.' >&2; exit 1; }
}
# The nightly run and Update now use the image's scripts and key, whatever the folder holds, and write no host file there.
# The container that moves the updater reads lib.sh from the image too.
own_install own-night
own_run 0 "UPDATER_REPO_DIGEST=ghcr.io/example/updater@${updater_v5##*@}" --patch --now
pinned "$target"
recorded '--result updated --from v1.2.3 --to v1.2.5'
grep -qx "UPDATER_IMAGE=$updater_v5" "$case_dir/.env"
called '^run -d --restart unless-stopped --name plaingym-updater-replace '
called " updater-replace $case_dir updater-1 $updater_v5 .* /usr/share/plaingym-updater"
# It never restarts the server it runs on, which it doesn't manage.
own_install own-no-restart
: > "$RESTART_FILES_ROOT/var/run/reboot-required"
own_run 0 FAKE_HOUR=02 --patch
recorded '--result updated --from v1.2.3 --to v1.2.5'
restarts_are 0
if grep -q 'restart' "$temporary/output" || [ -e "$case_dir/server-restart.state" ]; then echo 'The updater container considered a restart.' >&2; exit 1; fi
rm "$RESTART_FILES_ROOT/var/run/reboot-required"
own_install own-request
printf 'request=1.2.5\n' >> "$FIXTURES/check"
own_run 0 --request
pinned "$target"
# A release signed with the folder's key, not the image's, is refused.
own_install own-folder-key
write_manifest v1.2.5 "$temporary/release/other.pem"
own_run 1 --patch --now
recorded '--result skipped --reason signature_invalid --from v1.2.3 --to v1.2.5'
pinned ghcr.io/example/app:v1.2.3
# What the folder's old updater left halfway is dropped, not put back or run.
own_install own-old-journals
mkdir -p "$case_dir/.host-update/before/files" "$case_dir/.host-update/before/units" "$case_dir/.host-self-update/before/files" "$case_dir/.host-retired.abc"
echo ghcr.io/example/app:v1.2.4 > "$case_dir/.host-update/target"
echo ghcr.io/example/app:v1.2.3 > "$case_dir/.host-self-update/pin"
echo v1.2.4 > "$case_dir/.host-self-update/label"
for file in update.sh lib.sh; do
  printf 'exit 9\n' > "$case_dir/.host-update/before/files/$file"
  printf 'exit 9\n' > "$case_dir/.host-self-update/before/files/$file"
done
own_run 0 --patch --now
pinned "$target"
# A release this updater doesn't understand: its update.sh and lib.sh run from the container's own files, with the
# image's key, and the folder and the image's scripts stay as they are.
own_install own-self-update
# host_release copies the installer's files, so it works on a copy of the folder.
own_dir=$case_dir
case_dir="$temporary/own-self-source"
mkdir "$case_dir"
cp "$own_scripts/update.sh" "$own_scripts/lib.sh" "$own_scripts/release-signing.pem" "$own_dir/compose.yaml" "$case_dir/"
self_release v1.2.5 3 3
case_dir=$own_dir
own_image=$(cd "$own_scripts" && sha256sum update.sh lib.sh release-signing.pem prerelease-signing.pem)
own_run 0 --patch
pinned "$target"
grep -q 'installed the update.sh and lib.sh of v1.2.5' "$temporary/output"
[ "$(generations)" -eq 1 ]
[ "$own_image" = "$(cd "$own_scripts" && sha256sum update.sh lib.sh release-signing.pem prerelease-signing.pem)" ]
cmp -s "$own_scripts/self/release-signing.pem" "$own_scripts/release-signing.pem"
# One that stops before it installs leaves nothing to put back: the image's scripts take the next run.
own_install own-self-failed
own_dir=$case_dir
case_dir="$temporary/own-self-failed-source"
mkdir "$case_dir"
cp "$own_scripts/update.sh" "$own_scripts/lib.sh" "$own_scripts/release-signing.pem" "$own_dir/compose.yaml" "$case_dir/"
self_release v1.2.5 3 3
case_dir=$own_dir
own_run 1 FAIL_AT=pull --patch
pinned ghcr.io/example/app:v1.2.3
[ "$(generations)" -eq 1 ]
checks
own_run 0 --request
[ "$(generations)" -eq 1 ]
# A check says whether others can write in the folder; an app from before the flag is asked again without it.
own_install own-folder-said
own_run 0 UPDATER_FOLDER=loose --request
called 'auto-update check --folder loose IMAGE='
never 'auto-update check IMAGE='
own_install own-folder-old-app
printf 'request=1.2.5\n' >> "$FIXTURES/check"
own_run 0 NO_FOLDER=1 UPDATER_FOLDER=closed --request
pinned "$target"
if grep -q '^Usage: gym-app' "$temporary/output"; then echo 'Showed the old app refusing the flag.' >&2; exit 1; fi
# So does the release the updater's image came with, where its release stamped one; an app from before that flag is asked
# with the folder's alone.
own_install own-version-said
sed -i 's/^updater_version=$/updater_version=v1.2.3/' "$own_scripts/lib.sh"
own_run 0 UPDATER_FOLDER=loose --request
called 'auto-update check --folder loose --updater v1.2.3 IMAGE='
never 'auto-update check --folder loose IMAGE='
: > "$CALLS"
own_run 0 NO_UPDATER_FLAG=1 UPDATER_FOLDER=loose --request
called 'auto-update check --folder loose IMAGE='
never 'auto-update check IMAGE='
# A running release whose manifest this updater doesn't understand: that release's own updater moves the updater, and only
# that. The night keeps the one result and exit status the first run gave, which the move carries.
outdated_install() { # NAME: an install on v1.2.5, whose manifest its v1.2.3 updater can't read
  own_install "$1"
  own_dir=$case_dir
  case_dir="$temporary/$1-source"
  mkdir "$case_dir"
  cp "$own_scripts/update.sh" "$own_scripts/lib.sh" "$own_scripts/release-signing.pem" "$own_dir/compose.yaml" "$case_dir/"
  self_release v1.2.5 3 3
  printf 'updater_image=%s\n' "$updater_v5" >> "$FIXTURES/v1.2.5.manifest"
  self_sign v1.2.5
  case_dir=$own_dir
  sed -i 's/^updater_version=$/updater_version=v1.2.3/' "$own_scripts/lib.sh"
  sed -i "s#^APP_IMAGE=.*#APP_IMAGE=$target#" "$case_dir/.env"
  : > "$RECORDS"
}
results_are() { [ "$(wc -l < "$RECORDS")" -eq "$1" ] || { echo "Expected $1 results." >&2; cat "$RECORDS" >&2; exit 1; }; }
outdated_install own-retry-outdated
own_run 0 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
recorded '--result up_to_date --from v1.2.5'
results_are 1
[ "$(generations)" -eq 1 ]
retried
[ "$(grep -c '^Automatic patch update: ' "$temporary/output")" -eq 1 ]
called " updater-replace $case_dir updater-1 $updater_v5 Automatic patch update: up to date (v1.2.5; no newer patch)"
# What holds the updater back is said each night, and each night still has one result: an own Compose file that names its
# image, and an image that didn't keep running. A night whose check fails is one failed night, and two are two.
for held_by in own kept failed; do
  outdated_install "own-outdated-$held_by"
  held_status=0; held_setting=; held_record='--result up_to_date --from v1.2.5'
  case "$held_by" in
    own) printf 'services: {}\n' > "$case_dir/compose.override.yaml"
      held_setting=UPDATER_CONFIG=own; held_line="This install's own Compose files name an image for the updater, so it stays on its image." ;;
    kept) printf 'updater_kept=%s\n' "$updater_v5" > "$case_dir/auto-update.state"
      held_line="The updater's image $updater_v5 did not keep running before, so the updater stays on its image until the next release." ;;
    failed) held_status=1; held_setting=FAIL_AT=releases; held_record='--result skipped --reason release_list_unavailable --from v1.2.5'
      held_line="Once this run ends, the updater moves to $updater_v5." ;;
  esac
  held_nights=0
  for held_day in 2026-11-04 2026-11-05; do
    held_nights=$((held_nights + 1))
    own_run "$held_status" "FAKE_DAY=$held_day" "UPDATER_RUNNING=$updater_v3" "$updater_digest" ${held_setting:+"$held_setting"} --patch
    recorded "$held_record"
    results_are "$held_nights"
    [ "$(generations)" -eq "$held_nights" ]
    grep -qxF "$held_line" "$temporary/output"
    # The same night's later hours do nothing.
    own_run 0 "FAKE_DAY=$held_day" FAKE_HOUR=04 "UPDATER_RUNNING=$updater_v3" "$updater_digest" ${held_setting:+"$held_setting"} --patch
    results_are "$held_nights"
  done
done
# So on an install whose updater still runs the folder's scripts, where the server's restart comes once, after the move
# has started, and the folder's own update.sh and lib.sh are back.
updater_install outdated-restart
self_release v1.2.5 3 3
printf 'updater_image=%s\n' "$updater_v5" >> "$FIXTURES/v1.2.5.manifest"
self_sign v1.2.5
sed -i "s#^APP_IMAGE=.*#APP_IMAGE=$target#" "$case_dir/.env"
sed -i 's/^updater_version=$/updater_version=v1.2.3/' "$case_dir/lib.sh"
cp "$case_dir/lib.sh" "$temporary/install-lib.sh"
: > "$RESTART_FILES_ROOT/var/run/reboot-required"
expect_status 0 FAKE_HOUR=02 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
recorded '--result up_to_date --from v1.2.5'
results_are 1
[ "$(generations)" -eq 1 ]
retried
stamped_kept
restarts_are 1
[ "$(line_of '^run -d ')" -lt "$(line_of '^systemctl reboot')" ]
expect_status 0 FAKE_HOUR=03 "UPDATER_RUNNING=$updater_v3" "$updater_digest" --patch
results_are 1
restarts_are 1
rm "$RESTART_FILES_ROOT/var/run/reboot-required"

echo 'PASS:patch selection,signature, digest and migration checks, setting off, skipped snapshot, rollback, window, pending results; signed host generations, tampering, partial failure, interruption and rollback; PostgreSQL and Caddy image updates, checks, restores and the marker, pulled images that never ran, a failed restore after a killed automatic update, and an edited compose.yaml image line; the tunnel'"'"'s image, moved only where compose.yaml has its service and started only where it ran, its failed swap, restore and marker, and one in a restart loop; the nightly channel; the updater updating itself, labels it does not understand, and restoring the old updater; Update now (--request), its refusals and their trigger, its settle and rollback, its failed rollbacks and their recovery reported once, its marker beside a recovery record, and an interrupted nightly run it finishes; Update now'"'"'s marker, reported as Update now by the run that finishes it, an update by hand settling its attempt included; the updater'"'"'s move to a release'"'"'s image, its record and the run'"'"'s result, the images it leaves, a move cut short, also with no updater container, an unreported record a wait keeps, a container that can'"'"'t remove itself, and a move that can'"'"'t write in the folder; a missed move, tried again by a later nightly run; the updater container'"'"'s own scripts and key, whatever the project folder holds.'
