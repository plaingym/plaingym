#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises `update.sh IMAGE` across a rollback floor with Docker and curl fixtures and a real signature. The Docker
# fixture refuses the previous image under a guard above it, as the app's startup does, so a failed update that leaves
# the guard up shows as an install that won't start. Needs root and OpenSSL 3.
set -eu
umask 077
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
[ "$(id -u)" -eq 0 ] || { echo 'Run this test as root in a disposable environment.' >&2; exit 1; }
temporary=$(mktemp -d)
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -f "$temporary/output" ]; then echo '--- last update.sh output:' >&2; cat "$temporary/output" >&2; fi
  rm -rf -- "$temporary"
}
trap cleanup EXIT
mkdir "$temporary/bin" "$temporary/release"
export PATH="$temporary/bin:$PATH" CALLS="$temporary/calls" FIXTURES="$temporary/release" UPDATE_INFRA_SETTLE_SECONDS=0
digest=sha256:$(printf 'd%.0s' $(seq 64))
export DIGEST="$digest"
PREVIOUS_ID="sha256:$(printf 'a%.0s' $(seq 64))"
export PREVIOUS_ID
OLDER_ID="sha256:$(printf '8%.0s' $(seq 64))"
export OLDER_ID
INITIAL_ID=$digest
export INITIAL_ID
snapshot=00000000-0000-4000-8000-000000000001
cp "$source_dir/lib.sh" "$FIXTURES/lib.sh"

cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
# shellcheck source=deploy/lib.sh
. "$FIXTURES/lib.sh"
if [ "${SNAPSHOT_CHECK_PRINT_ARGS:-}" = true ]; then
  printf '%s\0' "$@" "IMAGE=${APP_IMAGE:-configured}"
  exit 0
fi
printf '%s IMAGE=%s POSTGRES_IMAGE=%s CADDY_IMAGE=%s TUNNEL_IMAGE=%s\n' "$*" "${APP_IMAGE:-configured}" "${POSTGRES_IMAGE:-unset}" \
  "${CADDY_IMAGE:-unset}" "${TUNNEL_IMAGE:-unset}" >> "$CALLS"
guard=
for argument in "$@"; do case "$argument" in *schema-compatibility.yaml) guard=$argument ;; esac; done
version_of() {
  case "$1" in
    "$OLDER_ID") echo v1.8.0 ;;
    *:v1.9.0|"$PREVIOUS_ID") echo v1.9.0 ;;
    *"$INITIAL_ID") echo "$INITIAL_TARGET" ;;
    *) echo "$TARGET" ;;
  esac
}
compatible() {
  [ -n "$guard" ] || return 0
  floor=$(awk '$1 == "SCHEMA_ROLLBACK_FLOOR:" { gsub(/\047/, "", $2); print $2 }' "$guard")
  version_at_least "$(version_of "$1")" "$floor" || { echo "Cannot start $(version_of "$1") under $floor" >&2; exit 1; }
}
case "$*" in
  *' ps --status running --services') [ "${APP_STATE:-running}" != running ] || echo app ;;
  # PostgreSQL, Caddy and the tunnel (whose container runs): their checks, their own starts and the database check pass;
  # an image's ID is its digest.
  *' --entrypoint postgres '*) echo 'postgres (PostgreSQL) 18.2' ;;
  *' --entrypoint caddy '*) echo 'v2.11.8 h1:fixture' ;;
  *' --entrypoint cloudflared '*) echo 'cloudflared version 2026.12.1 (built 2026-12-10-1200 UTC)' ;;
  *' up -d '*' postgres caddy'|*' up -d '*' postgres caddy tunnel'|*' up -d '*' postgres'|*' up -d '*' caddy'|*' up -d '*' tunnel') ;;
  *' ps -q caddy') echo caddy-1 ;;
  *' ps -q tunnel'|*' ps -q --status running tunnel'|*' ps -a -q tunnel') echo tunnel-1 ;;
  'inspect caddy-1 '*|'inspect tunnel-1 '*) echo 'running 0' ;;
  *' exec -T postgres '*server_version_num*) echo '18|t' ;;
  "image inspect "*" --format {{.Id}}")
    case "$3" in *:v1.9.0|"$PREVIOUS_ID") [ "${PIN_REMOVED:-}" != true ] || { echo 'No such image' >&2; exit 1; } ;; esac
    case "$3" in
      postgres:*|caddy:*|cloudflare/cloudflared:*) echo "sha256:${3##*@sha256:}" ;;
      "$OLDER_ID") echo "$OLDER_ID" ;; *:v1.9.0|"$PREVIOUS_ID") echo "$PREVIOUS_ID" ;; *"$INITIAL_ID") echo "$INITIAL_ID" ;; *) echo "$DIGEST" ;;
    esac ;;
  'image inspect '*'org.opencontainers.image.version'*) version_of "$3" ;;
  'image inspect '*RepoDigests*) echo "ghcr.io/example/app@$DIGEST" ;;
  *' snapshot-check '*)
    printf '%s\0' "$@" "IMAGE=${APP_IMAGE:-configured}" > "$SNAPSHOTS/check-args"
    if [ "$PPID" = "${SNAPSHOT_CHECK_TIMEOUT_PID:-}" ]; then
      echo 'snapshot-check client ran directly under timeout' >> "$CALLS"
    fi
    check_name=
    while [ "$#" -gt 0 ]; do
      case "$1" in --name) check_name=$2; shift ;; esac
      checked_snapshot=$1; shift
    done
    case "$check_name" in plaingym-snapshot-check-*) ;; *) echo 'snapshot-check needs its own container name' >&2; exit 1 ;; esac
    case "${SNAPSHOT_CHECK_EXIT:-0}" in
      1) echo 'Snapshot availability: available'; exit 1 ;; # Compose already removed the container.
      124|137) exit "$SNAPSHOT_CHECK_EXIT" ;; # The daemon has not created the container yet.
    esac
    touch "$SNAPSHOTS/$check_name.container"
    [ "${SNAPSHOT_CHECK_STALL:-}" != true ] || sleep 60
    if [ -f "$SNAPSHOTS/$checked_snapshot" ]; then echo 'Snapshot availability: available'
    else echo 'Snapshot availability: missing or incomplete'; fi
    rm "$SNAPSHOTS/$check_name.container" ;;
  'rm -f plaingym-snapshot-check-'*)
    [ "${SNAPSHOT_CLEANUP:-}" != daemon-error ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
    [ "${SNAPSHOT_CLEANUP:-}" != first-remove-timeout ] || exit 124
    if [ -f "$SNAPSHOTS/$3.container" ]; then
      case "${SNAPSHOT_CLEANUP:-}" in
        late-remove-error) echo 'Removal failed' >&2; exit 1 ;;
        late-create|late-removal-finished|late-removal-polls|late-removal-pending|late-removal-inspect-timeout|late-remove-killed)
          case "$SNAPSHOT_CLEANUP" in
            late-create|late-removal-finished) rm "$SNAPSHOTS/$3.container" ;;
            late-removal-polls) printf '2\n' > "$SNAPSHOTS/$3.polls" ;;
            late-removal-inspect-timeout) touch "$SNAPSHOTS/$3.removing" ;;
          esac
          echo "Error response from daemon: removal of container $3 is already in progress" >&2
          [ "$SNAPSHOT_CLEANUP" != late-remove-killed ] || exit 137
          exit 1 ;;
      esac
      rm "$SNAPSHOTS/$3.container"
      if [ "${SNAPSHOT_CLEANUP:-}" = late-already-removed ]; then
        printf 'WARNING: Docker configuration could not be loaded\nError response from daemon: No such container: %s\n' "$3" >&2
        exit 1
      fi
    else
      # The create lands after the daemon has looked up the name for the first rm.
      case "${SNAPSHOT_CLEANUP:-}" in
        late-create) touch "$SNAPSHOTS/$3.creating" ;;
        late*) touch "$SNAPSHOTS/$3.container" ;;
      esac
      echo "Error response from daemon: No such container: $3" >&2
      exit 1
    fi ;;
  'container inspect plaingym-snapshot-check-'*)
    case "${SNAPSHOT_CLEANUP:-}" in
      daemon-error) echo 'Cannot connect to the Docker daemon' >&2; exit 1 ;;
      inspect-timeout) exit 124 ;;
      inspect-killed) exit 137 ;;
      late-removal-inspect-timeout) [ ! -f "$SNAPSHOTS/$3.removing" ] || exit 124 ;;
      inspect-warning|inspect-other-name) echo 'WARNING: Docker configuration could not be loaded' >&2 ;;
    esac
    if [ "${SNAPSHOT_CLEANUP:-}" = inspect-other-name ]; then
      echo "Error: No such container: $3-other" >&2
      exit 1
    fi
    if [ -f "$SNAPSHOTS/$3.polls" ]; then
      polls_left=$(cat "$SNAPSHOTS/$3.polls")
      if [ "$polls_left" -eq 0 ]; then
        rm "$SNAPSHOTS/$3.polls" "$SNAPSHOTS/$3.container"
      else
        printf '%s\n' "$((polls_left - 1))" > "$SNAPSHOTS/$3.polls"
      fi
    fi
    if [ -f "$SNAPSHOTS/$3.container" ]; then
      case "${SNAPSHOT_CLEANUP:-}" in
        late-create) echo '[{"State":{"Status":"created"}}]' ;;
        late-removal-polls|late-removal-pending) echo '[{"State":{"Status":"removing"}}]' ;;
        *) echo '[{}]' ;;
      esac
    else
      if [ -f "$SNAPSHOTS/$3.creating" ]; then
        # The create lands after this inspect has looked up the name.
        rm "$SNAPSHOTS/$3.creating"
        touch "$SNAPSHOTS/$3.container"
      fi
      echo '[]'
      echo "Error response from daemon: No such container: $3" >&2
      exit 1
    fi ;;
  *' snapshot pre-upgrade'|*' snapshot manual')
    compatible "${APP_IMAGE:-$PREVIOUS_ID}"
    case "${FAIL_AT:-}" in snapshot|snapshot_rollback) exit 1 ;; esac
    # Pruning runs before capture and keeps only the two latest pre-upgrade snapshots. Manual snapshots
    # use separate retention tiers; their timing is irrelevant to the pre-upgrade quota tested here.
    if [ -f "$SNAPSHOTS/pre-upgrade" ]; then
      for expired in $(head -n -2 "$SNAPSHOTS/pre-upgrade"); do rm -f "$SNAPSHOTS/$expired"; done
      tail -n 2 "$SNAPSHOTS/pre-upgrade" > "$SNAPSHOTS/retained"
      mv "$SNAPSHOTS/retained" "$SNAPSHOTS/pre-upgrade"
    fi
    number=$(cat "$SNAPSHOTS/count")
    number=$((number + 1))
    printf '%s\n' "$number" > "$SNAPSHOTS/count"
    snapshot=$(printf '00000000-0000-4000-8000-%012x' "$number")
    case "$*" in *' snapshot pre-upgrade') printf '%s\n' "$snapshot" >> "$SNAPSHOTS/pre-upgrade" ;; esac
    cp "$FIXTURES/schema" "$SNAPSHOTS/$snapshot"
    printf 'Snapshot: %s\n' "$snapshot" ;;
  *' exec -T postgres '*) [ "${FAIL_AT:-}" != database ] && [ ! -e "$FIXTURES/database_down" ] || exit 1; cat "$FIXTURES/schema" ;;
  *' node /app/deploy/healthcheck.mjs')
    # SHORT_ENV_AT: from this step on, .env rewrites are cut short (the awk fixture).
    [ "${SHORT_ENV_AT:-}" != health ] || : > "$FIXTURES/short_env"
    [ "${FAIL_AT:-}" != health ] ;;
  *'up -d '*)
    compatible "${APP_IMAGE:-$PREVIOUS_ID}"
    [ "${FAIL_AT:-}" != snapshot_rollback ] || exit 1
    if [ "${APP_IMAGE:-}" != "$PREVIOUS_ID" ] && [ "${APP_IMAGE:-}" != "$OLDER_ID" ]; then
      [ "${SHORT_ENV_AT:-}" != startup ] || : > "$FIXTURES/short_env"
      case "${FAIL_AT:-}" in
        before_migrating) exit 1 ;;
        database_lost) : > "$FIXTURES/database_down"; exit 1 ;;
        after_migrating) echo "${MIGRATED_STATE:-21|2000}" > "$FIXTURES/schema"; exit 1 ;;
        killed) kill -KILL "$PPID"; exit 1 ;;
        killed_after_migrating) echo '21|2000' > "$FIXTURES/schema"; kill -KILL "$PPID"; exit 1 ;;
        *) echo "${MIGRATED_STATE:-21|2000}" > "$FIXTURES/schema" ;;
      esac
    fi ;;
esac
MOCK
cat > "$temporary/bin/curl" <<'MOCK'
#!/bin/sh
url= output=
while [ "$#" -gt 0 ]; do case "$1" in -o) output=$2; shift 2 ;; https://*) url=$1; shift ;; *) shift ;; esac; done
case "$url" in
  https://github.com/example/app/releases/download/*/release-manifest.txt) [ "${FAIL_AT:-}" != manifest ] || exit 22; cp "$FIXTURES/manifest" "$output" ;;
  https://github.com/example/app/releases/download/*/release-manifest.txt.sig) cp "$FIXTURES/manifest.sig" "$output" ;;
  *) exit 22 ;;
esac
MOCK
REAL_AWK=$(command -v awk)
export REAL_AWK
cat > "$temporary/bin/awk" <<'MOCK'
#!/bin/sh
# While short_env exists, a rewrite of .env keeps only its first line, as a write cut short by a full disk would, and
# exits with the status short_env holds (0 when it is empty). While short_recovery exists, the schema recovery
# record's rewrite keeps only its first 20 bytes and exits 0. Every other awk program runs as it is.
if [ -e "$FIXTURES/short_recovery" ]; then
  for argument do
    case "$argument" in *'$6=snapshot'*) "$REAL_AWK" "$@" | head -c 20; exit 0 ;; esac
  done
fi
if [ -e "$FIXTURES/short_env" ]; then
  for argument do
    case "$argument" in
      '!/^COMPOSE_FILE=/'|*'"APP_IMAGE=" image'*)
        "$REAL_AWK" "$@" | head -n 1
        short_status=$(cat "$FIXTURES/short_env")
        exit "${short_status:-0}" ;;
    esac
  done
fi
exec "$REAL_AWK" "$@"
MOCK
chmod 0700 "$temporary/bin/docker" "$temporary/bin/curl" "$temporary/bin/awk"
cat > "$temporary/bin/timeout" <<'MOCK'
#!/bin/sh
set -eu
case "$*" in
  '-k 5 40 sh '*)
    SNAPSHOT_CHECK_TIMEOUT_PID=$$
    export SNAPSHOT_CHECK_TIMEOUT_PID
    if [ "${SNAPSHOT_CHECK_STALL:-}" = true ]; then
      printf 'snapshot-check deadline: %s\n' "$1 $2 $3" >> "$CALLS"
      shift 3
      exec /usr/bin/timeout -k 1 1 "$@"
    fi ;;
  *' docker rm -f plaingym-snapshot-check-'*|*' docker container inspect plaingym-snapshot-check-'*)
    printf 'snapshot-check cleanup deadline: %s\n' "$*" >> "$CALLS" ;;
esac
exec /usr/bin/timeout "$@"
MOCK
cat > "$temporary/bin/sleep" <<'MOCK'
#!/bin/sh
if [ "${SNAPSHOT_CLEANUP_TEST:-}" = true ] && [ "$*" = 1 ]; then
  printf 'snapshot-check cleanup sleep: %s\n' "$*" >> "$CALLS"
  exit 0
fi
exec /usr/bin/sleep "$@"
MOCK
chmod 0700 "$temporary/bin/timeout" "$temporary/bin/sleep"
openssl genpkey -algorithm ed25519 -out "$FIXTURES/key.pem" 2>/dev/null
openssl pkey -in "$FIXTURES/key.pem" -pubout -out "$FIXTURES/public.pem"

# make_install NAME VERSION FLOOR: an install on v1.9.0 and a signed release VERSION with that rollback floor.
make_install() {
  case_dir="$temporary/$1"
  mkdir "$case_dir"
  SNAPSHOTS="$case_dir/snapshots"
  export SNAPSHOTS
  mkdir "$SNAPSHOTS"
  printf '0\n' > "$SNAPSHOTS/count"
  cp "$source_dir/update.sh" "$source_dir/lib.sh" "$case_dir/"
  cp "$FIXTURES/public.pem" "$case_dir/release-signing.pem"
  : > "$case_dir/compose.yaml"
  printf 'APP_IMAGE=ghcr.io/example/app:v1.9.0\nRELEASE_REPOSITORY=example/app\n' > "$case_dir/.env"
  printf '20|1000\n' > "$FIXTURES/schema"
  rm -f "$FIXTURES/short_env" "$FIXTURES/short_recovery"
  : > "$CALLS"
  TARGET=$2 INITIAL_TARGET=$2 DIGEST=$digest
  export TARGET INITIAL_TARGET DIGEST
  write_release "$2" "$3"
}
write_release() { # VERSION FLOOR [DIGEST]: change the signed release without changing an install or its earlier image.
  TARGET=$1 DIGEST=${3:-$digest}
  export TARGET DIGEST
  printf 'format=plaingym-release-manifest/2\nversion=%s\nimage=ghcr.io/example/app\ndigest=%s\nrollback_floor=%s\nrevision=%s\nmigrations=sha256:%s\n' \
    "$1" "$DIGEST" "$2" "$(printf '1%.0s' $(seq 40))" "$(printf 'c%.0s' $(seq 64))" > "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "$FIXTURES/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
update_with() { # EXPECTED_STATUS ARGUMENTS [NAME=VALUE]: run update.sh with ARGUMENTS, split at spaces
  expected=$1; arguments=$2; shift 2
  status=0
  # shellcheck disable=SC2086
  env "$@" sh "$case_dir/update.sh" $arguments > "$temporary/output" 2>&1 || status=$?
  [ "$status" -eq "$expected" ] || { echo "Expected exit $expected, got $status: $arguments $*" >&2; exit 1; }
}
update() { # EXPECTED_STATUS [NAME=VALUE]: update to the fixture's target
  update_expected=$1; shift
  update_with "$update_expected" "ghcr.io/example/app:$TARGET" "$@"
}
said() { grep -q -- "$1" "$temporary/output" || { echo "Expected the output: $1" >&2; exit 1; }; }
pinned() { grep -qx "APP_IMAGE=$1" "$case_dir/.env"; }
no_guard() {
  [ ! -e "$case_dir/schema-compatibility.yaml" ] && [ ! -e "$case_dir/schema-compatibility.yaml.before" ] && [ ! -e "$case_dir/.schema-attempt" ] && [ ! -e "$case_dir/.schema-recovery" ]
  if grep -q COMPOSE_FILE "$case_dir/.env"; then echo 'COMPOSE_FILE was left behind.' >&2; exit 1; fi
}
served_previous() { tail -n 1 "$CALLS" | grep -q "up -d .* IMAGE=$PREVIOUS_ID"; }
outcomes() { [ "$(cut -f4 "$case_dir/version-history.tsv" | tr '\n' ' ')" = "$1" ] || { echo "Expected the history: $1" >&2; cat "$case_dir/version-history.tsv" >&2; exit 1; }; }
# shellcheck source=deploy/lib.sh
installed() { (ROOT=$case_dir; . "$case_dir/lib.sh"; "$@"); }
floor() { installed schema_floor; }

# A missing manual release manifest gives an actionable error before stopping the app.
make_install manifest-unavailable v2.0.0 v2.0.0
update 1 FAIL_AT=manifest
said 'Could not download the signed release manifest and signature'
said 'RELEASE_REPOSITORY'
if grep -q 'stop app\|snapshot pre-upgrade\|up -d' "$CALLS"; then exit 1; fi

# A registry tag can be moved: a release tag must be the pulled image's own version, here a signed v1.9.5 or an
# unlabelled image under v1.10.0. Refused before anything stops, with or without --unsigned, with the v or without.
make_install moved_tag v1.9.5 v1.9.0
for arguments in ghcr.io/example/app:v1.10.0 '--unsigned ghcr.io/example/app:v1.10.0' ghcr.io/example/app:1.10.0 \
  "ghcr.io/example/app:v1.10.0@$digest" ghcr.io/example/app:v01.10.0; do
  for label in v1.9.5 development; do
    before=$(sha256sum "$case_dir/.env")
    update_with 1 "$arguments" TARGET="$label"
    said "The image's version doesn't match the requested tag. Nothing was changed."
    pinned ghcr.io/example/app:v1.9.0
    [ "$before" = "$(sha256sum "$case_dir/.env")" ]
    if grep -q ' stop app\|up -d' "$CALLS"; then echo "Stopped the app for a moved tag: $arguments" >&2; exit 1; fi
  done
done
# The tag and the label agree and the manifest verifies: the update goes ahead as before.
update_with 0 ghcr.io/example/app:v1.9.5
pinned "ghcr.io/example/app:v1.9.5@$digest"

# --unsigned never skips the checks of a labelled image.
make_install unsigned_labelled v1.10.0 v1.9.0
printf 'changed\n' >> "$FIXTURES/manifest"
before=$(sha256sum "$case_dir/.env")
update_with 1 '--unsigned ghcr.io/example/app:v1.10.0'
said 'Invalid signed release manifest.'
[ "$before" = "$(sha256sum "$case_dir/.env")" ]
if grep -q ' stop app\|up -d' "$CALLS"; then echo 'Stopped the app for an unverified labelled image.' >&2; exit 1; fi
# An image with no release version label installs only with --unsigned, unverified as before.
make_install unlabelled v1.10.0 v1.9.0
update_with 1 ghcr.io/example/app:v1.10.0-dev TARGET=development
said 'This image has no release version label'
said 'run ./update.sh --unsigned IMAGE. Nothing was changed.'
pinned ghcr.io/example/app:v1.9.0
if grep -q ' stop app\|up -d' "$CALLS"; then echo 'Stopped the app for an unlabelled image without --unsigned.' >&2; exit 1; fi
update_with 0 '--unsigned ghcr.io/example/app:v1.10.0-dev' TARGET=development
pinned ghcr.io/example/app:v1.10.0-dev
no_guard

for app_state in stopped restarting; do
  make_install "rollback_snapshot_$app_state" v1.10.0 v1.9.0
  installed history_record v1.8.0 "$OLDER_ID" install v1.8.0 -
  installed history_record v1.9.0 "$PREVIOUS_ID" update v1.8.0 -
  if APP_STATE="$app_state" FAIL_AT=snapshot sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then exit 1; fi
  said 'the app stays stopped'
  if grep -q 'up -d' "$CALLS"; then echo 'Restarted an app that was already down after a failed snapshot.' >&2; exit 1; fi
  pinned ghcr.io/example/app:v1.9.0
done

# A snapshot failure that also fails to restart the original image reports the failed rollback first.
make_install rollback_snapshot_restart_failed v1.10.0 v1.9.0
installed history_record v1.8.0 "$OLDER_ID" install v1.8.0 -
installed history_record v1.9.0 "$PREVIOUS_ID" update v1.8.0 -
if FAIL_AT=snapshot_rollback sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then exit 1; fi
said 'Rollback: failed, rollback_failed'
if grep -q 'Rollback: skipped, snapshot_failed' "$temporary/output"; then exit 1; fi

# A migrated failure can recover after the obsolete pinned image has been pruned.
make_install recovery-pruned v2.0.0 v2.0.0
update 1 FAIL_AT=after_migrating
update 1 PIN_REMOVED=true APP_STATE=stopped FAIL_AT=database
said "The database's migrations couldn't be read. The app stays stopped"
if grep -q 'current version is restarting' "$temporary/output"; then exit 1; fi
update 137 PIN_REMOVED=true APP_STATE=stopped FAIL_AT=killed
[ -e "$case_dir/.schema-attempt" ]
update 1 PIN_REMOVED=true APP_STATE=stopped
said 'An earlier update was interrupted'
[ ! -e "$case_dir/.schema-attempt" ] && [ -e "$case_dir/.schema-recovery" ]
update 0 PIN_REMOVED=true APP_STATE=stopped
pinned "ghcr.io/example/app:$TARGET@$digest"

# The owner is told before anything stops; the attempt fails before migrating; the previous version starts again and
# the floor doesn't stay, so a later rollback isn't refused because of an update that changed nothing.
make_install before_migrating v2.0.0 v2.0.0
update 1 FAIL_AT=before_migrating
said 'v2.0.0 has rollback floor v2.0.0'
[ "$(grep -n 'rollback floor' "$temporary/output" | cut -d: -f1)" -lt "$(grep -n 'Update failed' "$temporary/output" | cut -d: -f1)" ]
served_previous
pinned ghcr.io/example/app:v1.9.0
no_guard
outcomes 'install starting abandoned rollback '
[ "$(floor)" = v1.9.0 ]
# The next attempt crosses for real and leaves the guard, with its own snapshot.
update 0
pinned "ghcr.io/example/app:$TARGET@$digest"
grep -q "SCHEMA_ROLLBACK_FLOOR: 'v2.0.0'" "$case_dir/schema-compatibility.yaml"
grep -qx 'COMPOSE_FILE=compose.yaml:schema-compatibility.yaml' "$case_dir/.env"
[ ! -e "$case_dir/.schema-attempt" ] && [ ! -e "$case_dir/schema-compatibility.yaml.before" ]
outcomes 'install starting abandoned rollback starting update '
[ "$(floor)" = v2.0.0 ]

# Forward recovery from a stopped or crash-looping app uses a compatible snapshot image. A second failure before
# migrating must keep the original recovery record, and neither failure may start the pinned, incompatible image.
for app_state in stopped restarting; do
  make_install "retry_$app_state" v2.0.0 v2.0.0
  update 1 FAIL_AT=after_migrating
  said 'Retry v2.0.0'
  [ -e "$case_dir/.schema-recovery" ]
  cp "$case_dir/schema-compatibility.yaml" "$temporary/recovery_guard"
  cp "$case_dir/.schema-recovery" "$temporary/recovery_record"
  : > "$CALLS"
  # The release's tag moved to an image without its label is a mismatch; an unlabelled image asked for by its own tag
  # still needs a signed release, with or without --unsigned.
  update 1 APP_STATE="$app_state" TARGET=development
  said "The image's version doesn't match the requested tag. Nothing was changed."
  for arguments in ghcr.io/example/app:v2.0.0-dev '--unsigned ghcr.io/example/app:v2.0.0-dev'; do
    update_with 1 "$arguments" APP_STATE="$app_state" TARGET=development
    said 'Recovery requires v2.0.0'
  done
  cp "$FIXTURES/manifest" "$temporary/signed_manifest"
  printf 'changed\n' >> "$FIXTURES/manifest"
  update 1 APP_STATE="$app_state"
  said 'Invalid signed release manifest'
  cp "$temporary/signed_manifest" "$FIXTURES/manifest"
  if grep -q 'up -d\|maintenance.mjs snapshot ' "$CALLS"; then echo 'Started an unverified recovery image.' >&2; exit 1; fi
  update 1 APP_STATE="$app_state" FAIL_AT=snapshot
  said 'The app stays stopped'
  cmp "$case_dir/.schema-recovery" "$temporary/recovery_record"
  outcomes 'install starting failed '
  update 1 APP_STATE="$app_state" FAIL_AT=before_migrating
  said 'the previous version stays stopped'
  if grep -q 'restarting the previous image' "$temporary/output"; then echo 'Promised a restart during recovery.' >&2; exit 1; fi
  cmp "$case_dir/schema-compatibility.yaml" "$temporary/recovery_guard"
  cmp "$case_dir/.schema-recovery" "$temporary/recovery_record"
  outcomes 'install starting failed starting abandoned '
  [ "$(floor)" = v2.0.0 ]
  if grep -q "up -d .* IMAGE=$PREVIOUS_ID" "$CALLS"; then echo 'Started incompatible code during recovery.' >&2; exit 1; fi
  grep -q -- "snapshot node /app/maintenance.mjs snapshot manual IMAGE=$digest" "$CALLS"
  update 0 APP_STATE="$app_state"
  pinned "ghcr.io/example/app:$TARGET@$digest"
  cmp "$case_dir/schema-compatibility.yaml" "$temporary/recovery_guard"
  [ ! -e "$case_dir/.schema-recovery" ] && [ ! -e "$case_dir/.schema-attempt" ]
  outcomes 'install starting failed starting abandoned starting update '

  # A skipped minor migrated and failed. Below-floor rollback and an older signed target are both refused;
  # even a release above the floor must be at least the failed target. A newer release can then recover.
  make_install "newer_$app_state" v1.11.0 v1.10.0
  installed history_record v1.8.0 "$OLDER_ID" install v1.8.0 -
  installed history_record v1.9.0 "$PREVIOUS_ID" update v1.8.0 -
  update 1 FAIL_AT=after_migrating
  before=$(cat "$case_dir/.env" "$case_dir/version-history.tsv" "$case_dir/schema-compatibility.yaml" | sha256sum)
  : > "$CALLS"
  if APP_STATE="$app_state" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then echo 'Rolled back below the migrated floor.' >&2; exit 1; fi
  said 'Cannot roll back'
  said "$snapshot"
  said 'Or retry v1.11.0 with ./update.sh IMAGE'
  newer_id=sha256:$(printf 'e%.0s' $(seq 64))
  write_release v1.10.0 v1.9.0 "$newer_id"
  update 1 APP_STATE="$app_state"
  said 'Recovery requires v1.11.0'
  write_release v3.0.0 v3.0.0 "$newer_id"
  update 1 APP_STATE="$app_state"
  said 'rollback floor covers v1.11.0'
  [ "$before" = "$(cat "$case_dir/.env" "$case_dir/version-history.tsv" "$case_dir/schema-compatibility.yaml" | sha256sum)" ]
  # The refused rollback above checks its restore point with the read-only snapshot-check; only a snapshot is a start.
  if grep -q 'up -d\|maintenance.mjs snapshot ' "$CALLS"; then echo 'Started an image for a refused recovery.' >&2; exit 1; fi
  write_release v1.12.0 v1.11.0 "$newer_id"
  # Several unchanged retries raise a pending floor before being abandoned. Their new snapshots must
  # neither replace the original restore point in messages nor evict it from the pre-upgrade quota.
  for retry in 2 3 4; do
    update 1 APP_STATE="$app_state" FAIL_AT=before_migrating
    said "Snapshot: $(printf '00000000-0000-4000-8000-%012x' "$retry")"
    said "restore pre-upgrade snapshot $snapshot;"
    [ "$(cut -f6 "$case_dir/.schema-recovery")" = "$snapshot" ]
    [ "$(cat "$SNAPSHOTS/$snapshot")" = '20|1000' ]
    [ "$(floor)" = v1.10.0 ]
    grep -q "SCHEMA_SNAPSHOT: '$snapshot'" "$case_dir/schema-compatibility.yaml"
    if APP_STATE="$app_state" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
      echo 'Rolled back below the migrated floor after an unchanged retry.' >&2; exit 1
    fi
    said "Restore pre-upgrade snapshot $snapshot;"
    said 'The named snapshot is available'
  done
  update 1 APP_STATE="$app_state" FAIL_AT=after_migrating MIGRATED_STATE='22|3000'
  said 'Retry v1.12.0'
  said 'Snapshot: 00000000-0000-4000-8000-000000000005'
  said "restore pre-upgrade snapshot $snapshot;"
  [ "$(cut -f3 "$case_dir/.schema-recovery")" = v1.12.0 ]
  [ "$(cut -f6 "$case_dir/.schema-recovery")" = "$snapshot" ]
  [ "$(installed floor_snapshot v1.11.0)" = "$snapshot" ]
  grep -q "SCHEMA_SNAPSHOT: '$snapshot'" "$case_dir/schema-compatibility.yaml"
  if APP_STATE="$app_state" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
    echo 'Rolled back below the floor after another failed migration.' >&2; exit 1
  fi
  said "Restore pre-upgrade snapshot $snapshot;"
  if grep -q "up -d .* IMAGE=$PREVIOUS_ID" "$CALLS"; then echo 'Restarted incompatible code after another migration.' >&2; exit 1; fi
  update 0 APP_STATE="$app_state" MIGRATED_STATE='22|3000'
  pinned "ghcr.io/example/app:$TARGET@$newer_id"
  grep -q -- "snapshot node /app/maintenance.mjs snapshot manual IMAGE=$digest" "$CALLS"
  grep -q "SCHEMA_ROLLBACK_FLOOR: 'v1.11.0'" "$case_dir/schema-compatibility.yaml"
  grep -q "SCHEMA_SNAPSHOT: '$snapshot'" "$case_dir/schema-compatibility.yaml"
  [ "$(floor)" = v1.11.0 ]
  [ ! -e "$case_dir/.schema-recovery" ]
  [ "$(cat "$SNAPSHOTS/$snapshot")" = '20|1000' ]
  [ "$(cat "$SNAPSHOTS/pre-upgrade")" = "$snapshot" ]
  # The guard retains the restore point after success clears the recovery record.
  [ "$(installed floor_snapshot v1.11.0)" = "$snapshot" ]
  if APP_STATE="$app_state" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
    echo 'Rolled back below the floor after successful recovery.' >&2; exit 1
  fi
  said "Restore pre-upgrade snapshot $snapshot;"
  if grep -q 'Or retry' "$temporary/output"; then echo 'Offered forward recovery after it finished.' >&2; exit 1; fi
done

# Once the target migrated, the previous version can't run: no restart, the guard stays, and the snapshot is named.
make_install after_migrating v2.0.0 v2.0.0
update 1 FAIL_AT=after_migrating
said 'changed the database'
said "$snapshot"
if served_previous; then echo 'Restarted the previous image on the migrated database.' >&2; exit 1; fi
[ "$(grep -c 'up -d' "$CALLS")" -eq 1 ]
pinned ghcr.io/example/app:v1.9.0
grep -q "SCHEMA_ROLLBACK_FLOOR: 'v2.0.0'" "$case_dir/schema-compatibility.yaml"
[ ! -e "$case_dir/.schema-attempt" ]
outcomes 'install starting failed '
[ "$(floor)" = v2.0.0 ]

# A recovery record rewrite cut short (a full disk) keeps the old record and the attempt, and a later run settles it.
make_install recovery_short v1.11.0 v1.10.0
update 1 FAIL_AT=after_migrating
[ -e "$case_dir/.schema-recovery" ] && [ ! -e "$case_dir/.schema-attempt" ]
cp "$case_dir/.schema-recovery" "$temporary/recovery_before"
write_release v1.12.0 v1.11.0 "sha256:$(printf 'e%.0s' $(seq 64))"
: > "$FIXTURES/short_recovery"
update 1 FAIL_AT=after_migrating MIGRATED_STATE='22|3000'
said 'Could not write the schema recovery record (is the disk full?), so v1.9.0 stays stopped. Free some space and run update.sh again.'
cmp "$case_dir/.schema-recovery" "$temporary/recovery_before"
[ -e "$case_dir/.schema-attempt" ] && [ ! -e "$case_dir/.schema-recovery.next" ]
[ "$(cut -f3 "$case_dir/.schema-attempt")" = v1.12.0 ]
if [ "$(cut -f6 "$case_dir/.schema-attempt")" = "$snapshot" ]; then echo 'The attempt took the recovery snapshot.' >&2; exit 1; fi
rm "$FIXTURES/short_recovery"
update 1
said 'changed the database'
[ ! -e "$case_dir/.schema-attempt" ]
[ "$(cut -f3 "$case_dir/.schema-recovery")" = v1.12.0 ]
[ "$(cut -f6 "$case_dir/.schema-recovery")" = "$snapshot" ]

# A guard from an earlier release comes back as it was, with an owner's own Compose list.
make_install earlier_guard v2.0.0 v2.0.0
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
cp "$case_dir/schema-compatibility.yaml" "$temporary/guard"
cp "$case_dir/.env" "$temporary/environment"
update 1 FAIL_AT=before_migrating
cmp "$case_dir/schema-compatibility.yaml" "$temporary/guard"
cmp "$case_dir/.env" "$temporary/environment"
make_install owner_compose v2.0.0 v2.0.0
printf 'COMPOSE_FILE=compose.yaml:compose.override.yaml\n' >> "$case_dir/.env"
cp "$case_dir/.env" "$temporary/environment"
update 1 FAIL_AT=before_migrating
[ "$(sort "$case_dir/.env")" = "$(sort "$temporary/environment")" ]
[ ! -e "$case_dir/schema-compatibility.yaml" ]

# Compose loads compose.override.yaml by default only while .env has no COMPOSE_FILE line, so the guard's first line
# lists an override file that exists, before the guard.
guarded_env() { # LINE: .env is the install's own two lines, unchanged and in order, then LINE
  printf 'APP_IMAGE=ghcr.io/example/app:v1.9.0\nRELEASE_REPOSITORY=example/app\n%s\n' "$1" | cmp - "$case_dir/.env"
}
make_install override_listed v2.0.0 v2.0.0
: > "$case_dir/compose.override.yaml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yaml:schema-compatibility.yaml'
# A second write lists the guard once.
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yaml:schema-compatibility.yaml'
# Taking the guard down removes only its own entry.
installed restore_schema_guard
[ ! -e "$case_dir/schema-compatibility.yaml" ]
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yaml'
make_install override_yml v2.0.0 v2.0.0
: > "$case_dir/compose.override.yml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yml:schema-compatibility.yaml'
make_install override_both v2.0.0 v2.0.0
: > "$case_dir/compose.override.yaml"
: > "$case_dir/compose.override.yml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
# With both, Compose loads only compose.override.yml, so the guard lists that one.
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yml:schema-compatibility.yaml'
# Compose's older names load too, after the two compose.override names.
make_install override_docker_yml v2.0.0 v2.0.0
: > "$case_dir/docker-compose.override.yml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:docker-compose.override.yml:schema-compatibility.yaml'
make_install override_docker_yaml v2.0.0 v2.0.0
: > "$case_dir/docker-compose.override.yaml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:docker-compose.override.yaml:schema-compatibility.yaml'
make_install override_docker_and_yaml v2.0.0 v2.0.0
: > "$case_dir/docker-compose.override.yml"
: > "$case_dir/compose.override.yaml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:compose.override.yaml:schema-compatibility.yaml'
# An owner's own list stays as it is, with the guard after it.
make_install override_own_list v2.0.0 v2.0.0
printf 'COMPOSE_FILE=compose.yaml:mine.yaml\n' >> "$case_dir/.env"
: > "$case_dir/compose.override.yaml"
installed write_schema_guard v1.8.0 v1.9.0 00000000-0000-4000-8000-000000000008
guarded_env 'COMPOSE_FILE=compose.yaml:mine.yaml:schema-compatibility.yaml'
# A real update across the floor lists the override in .env, and the updater's own Compose calls load it too, after
# compose.yaml and before the guard.
make_install override_update v2.0.0 v2.0.0
: > "$case_dir/compose.override.yaml"
update 0
printf 'APP_IMAGE=ghcr.io/example/app:%s@%s\nRELEASE_REPOSITORY=example/app\nCOMPOSE_FILE=compose.yaml:compose.override.yaml:schema-compatibility.yaml\n' \
  "$TARGET" "$digest" | cmp - "$case_dir/.env"
up_call=$(grep ' up -d ' "$CALLS" | tail -n 1)
case "$up_call" in
  "compose --project-directory $case_dir --env-file $case_dir/.env -f $case_dir/compose.yaml -f $case_dir/compose.override.yaml -f $case_dir/schema-compatibility.yaml up -d "*) ;;
  *) echo "The updater's own up call changed: $up_call" >&2; exit 1 ;;
esac

# env_install takes a new .env only when every line but the named key's is there unchanged and in order.
make_install env_install v2.0.0 v2.0.0
printf 'COMPOSE_FILE=compose.yaml:compose.override.yaml\n' >> "$case_dir/.env"
cp "$case_dir/.env" "$temporary/environment"
pin='APP_IMAGE=ghcr.io/example/app:v1.9.0\n' repository='RELEASE_REPOSITORY=example/app\n'
for next in '' "${pin}COMPOSE_FILE=compose.yaml\n" "${pin}RELEASE_REPOSITORY=example/other\nCOMPOSE_FILE=compose.yaml\n" \
  "$pin${repository}EXTRA=1\n" "$repository$pin"; do
  # shellcheck disable=SC2059
  printf "$next" > "$case_dir/.env.test-next"
  if installed env_install "$case_dir/.env.test-next" COMPOSE_FILE; then echo "Installed a .env that lost or changed a line: $next" >&2; exit 1; fi
  [ ! -e "$case_dir/.env.test-next" ]
  cmp "$case_dir/.env" "$temporary/environment"
done
for next in "$pin${repository}COMPOSE_FILE=compose.yaml:other.yaml\n" "$pin$repository" "${pin}COMPOSE_FILE=compose.yaml\n$repository"; do
  # shellcheck disable=SC2059
  printf "$next" > "$case_dir/.env.test-next"
  chmod 0644 "$case_dir/.env.test-next"
  installed env_install "$case_dir/.env.test-next" COMPOSE_FILE
  # shellcheck disable=SC2059
  printf "$next" | cmp - "$case_dir/.env"
  [ "$(stat -c %a "$case_dir/.env")" = 600 ]
done

# A rewrite of .env cut short (the awk fixture keeps its first line) never replaces it, whatever the writer's exit
# status. Without the fixture each rewrite gives the same .env as before.
make_install short_restore v2.0.0 v2.0.0
cp "$case_dir/.env" "$temporary/original"
installed write_schema_guard v1.9.0 v1.10.0 -
cp "$case_dir/.env" "$temporary/environment"
for short_status in '' 1; do
  printf '%s' "$short_status" > "$FIXTURES/short_env"
  if installed restore_schema_guard; then echo 'Restored the guard over a cut-short .env.' >&2; exit 1; fi
  cmp "$case_dir/.env" "$temporary/environment"
  [ -f "$case_dir/schema-compatibility.yaml" ] && [ ! -e "$case_dir/.env.guard-next" ]
done
rm "$FIXTURES/short_env"
installed restore_schema_guard
cmp "$case_dir/.env" "$temporary/original"
no_guard
make_install short_guard v2.0.0 v2.0.0
cp "$case_dir/.env" "$temporary/environment"
: > "$FIXTURES/short_env"
if installed write_schema_guard v1.9.0 v1.10.0 - 2> "$temporary/output"; then echo 'Wrote the guard over a cut-short .env.' >&2; exit 1; fi
said 'Could not rewrite .env. Nothing was changed.'
cmp "$case_dir/.env" "$temporary/environment"
[ ! -e "$case_dir/.env.guard-next" ]
# .env never got the guard, so taking it down needs no rewrite and works on the same full disk.
installed restore_schema_guard
cmp "$case_dir/.env" "$temporary/environment"
no_guard
rm "$FIXTURES/short_env"
installed write_schema_guard v1.9.0 v1.10.0 -
printf 'APP_IMAGE=ghcr.io/example/app:v1.9.0\nRELEASE_REPOSITORY=example/app\nCOMPOSE_FILE=compose.yaml:schema-compatibility.yaml\n' | cmp - "$case_dir/.env"
# The pin: the update fails, .env keeps the previous pin and every other line, and the previous image starts again.
make_install short_pin v1.10.0 v1.9.0
update 1 SHORT_ENV_AT=health
said 'Could not write .env; the update was not applied.'
said 'Update failed; restarting the previous image.'
pinned ghcr.io/example/app:v1.9.0
grep -qx RELEASE_REPOSITORY=example/app "$case_dir/.env"
[ "$(wc -l < "$case_dir/.env")" -eq 3 ] && [ ! -e "$case_dir/.env.next" ]
served_previous
# A failed attempt whose guard can't be taken down leaves the previous version stopped and its record in place; the
# next run settles it and starts the previous version.
make_install short_settle v2.0.0 v2.0.0
update 1 FAIL_AT=before_migrating SHORT_ENV_AT=startup
said 'Could not rewrite .env (is the disk full?), so v1.9.0 stays stopped. Free some space and run update.sh again.'
[ -e "$case_dir/.schema-attempt" ] && [ -e "$case_dir/schema-compatibility.yaml" ]
grep -qx 'COMPOSE_FILE=compose.yaml:schema-compatibility.yaml' "$case_dir/.env"
if served_previous; then echo 'Started the previous image under the guard it could not take down.' >&2; exit 1; fi
rm "$FIXTURES/short_env"
update 1
said 'interrupted'
served_previous
no_guard

# A skipped minor crosses too: v1.9 to v1.11, whose floor is v1.10.0.
make_install skipped_minor v1.11.0 v1.10.0
update 1 FAIL_AT=before_migrating
said 'v1.11.0 has rollback floor v1.10.0'
served_previous
no_guard

# Within the floor nothing is at stake: no notice, and the previous image runs under the guard even after a migration.
make_install within_floor v1.10.0 v1.9.0
update 1 FAIL_AT=after_migrating
if grep -q 'rollback floor' "$temporary/output"; then echo 'Warned within the floor.' >&2; exit 1; fi
served_previous
grep -q "SCHEMA_ROLLBACK_FLOOR: 'v1.9.0'" "$case_dir/schema-compatibility.yaml"
[ ! -e "$case_dir/.schema-attempt" ]
outcomes 'install starting failed rollback '

# A failed attempt within the compatibility window must not raise the floor if it changed no migrations.
# With v1.8 and v1.9 installed, v1.10 (floor v1.9) must leave the rollback to v1.8 available.
make_install unchanged_within_floor v1.10.0 v1.9.0
installed history_record v1.8.0 "$OLDER_ID" install v1.8.0 -
installed history_record v1.9.0 "$PREVIOUS_ID" update v1.8.0 -
update 1 FAIL_AT=before_migrating
served_previous
no_guard
outcomes 'install update starting abandoned rollback '
[ "$(floor)" = v1.8.0 ]
sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1
said 'Rolled back to v1.8.0'
pinned "$OLDER_ID"

# If a requested rollback fails its health check, its recovery message names rollback and restarts the original image.
make_install rollback_health v1.10.0 v1.9.0
installed history_record v1.8.0 "$OLDER_ID" install v1.8.0 -
installed history_record v1.9.0 "$PREVIOUS_ID" update v1.8.0 -
if APP_STATE=stopped FAIL_AT=health sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
  echo 'Accepted an unhealthy rollback image.' >&2; exit 1
fi
said 'Rollback failed; restarting the original image'
said 'Rollback: rolled_back'
if grep -q 'Automatic patch update' "$temporary/output"; then echo 'A requested rollback was called automatic.' >&2; exit 1; fi
if grep -q 'Update failed' "$temporary/output"; then echo 'A rollback failure was called an update.' >&2; exit 1; fi
grep -q "up -d .* IMAGE=$PREVIOUS_ID" "$CALLS"
pinned ghcr.io/example/app:v1.9.0

# When the migrations can't be read nothing crosses, and the previous version is restarted.
make_install unreadable v2.0.0 v2.0.0
update 1 FAIL_AT=database
said "migrations couldn't be read"
served_previous
no_guard
outcomes 'install '

# The database stops answering during the failure: the attempt stays open as failed, and the next run settles it. An
# attempt that turns out to have changed nothing leaves no floor, though its failed row was written first.
make_install lost_database v2.0.0 v2.0.0
update 1 FAIL_AT=database_lost
said "database can't be read"
[ -e "$case_dir/.schema-attempt" ]
outcomes 'install starting failed '
[ "$(floor)" = v2.0.0 ]
rm "$FIXTURES/database_down"
update 1
said 'interrupted'
served_previous
no_guard
outcomes 'install starting failed abandoned rollback '
[ "$(floor)" = v1.9.0 ]

# A run killed outright: the next run of any kind finishes it, by the same rules.
make_install killed v2.0.0 v2.0.0
update 137 FAIL_AT=killed
[ -e "$case_dir/.schema-attempt" ]
pinned ghcr.io/example/app:v1.9.0
update 1
said 'interrupted'
served_previous
no_guard
outcomes 'install starting abandoned rollback '
[ "$(floor)" = v1.9.0 ]
update 0
pinned "ghcr.io/example/app:$TARGET@$digest"
# --rollback after a killed update only finishes that update, and doesn't call it a rollback.
make_install killed_then_rollback v1.10.0 v1.9.0
update 137 FAIL_AT=killed
if sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then echo 'Claimed a rollback that never ran.' >&2; exit 1; fi
said 'interrupted'
if grep -q 'Rollback' "$temporary/output"; then echo 'Called the interrupted update a rollback.' >&2; exit 1; fi
served_previous
make_install killed_after v2.0.0 v2.0.0
update 137 FAIL_AT=killed_after_migrating
: > "$CALLS"
update 1
said 'changed the database'
[ "$(grep -c 'up -d' "$CALLS")" -eq 0 ]
grep -q "SCHEMA_ROLLBACK_FLOOR: 'v2.0.0'" "$case_dir/schema-compatibility.yaml"
outcomes 'install starting failed '

# Killed once the new image was pinned, the update is done: its record goes, and nothing is undone.
make_install killed_pinned v2.0.0 v2.0.0
update 0
printf '20|1000\tv1.9.0\tv2.0.0\t%s\tv2.0.0\t%s\n' "$digest" "$snapshot" > "$case_dir/.schema-attempt"
: > "$CALLS"
sh "$case_dir/update.sh" "ghcr.io/example/app@$digest" > "$temporary/output" 2>&1
said 'Already on the requested image'
[ ! -e "$case_dir/.schema-attempt" ]
grep -q "SCHEMA_ROLLBACK_FLOOR: 'v2.0.0'" "$case_dir/schema-compatibility.yaml"

# A guard with no snapshot ID isn't a restore point: the history names the snapshot instead.
make_install placeholder_snapshot v1.11.0 v1.10.0
installed history_record v1.11.0 "$digest" starting v1.10.0 "$snapshot"
installed write_schema_guard v1.10.0 v1.11.0 -
[ "$(installed floor_snapshot v1.10.0)" = "$snapshot" ]
[ -z "$(installed guard_floor_snapshot v1.10.0)" ]

# A history fallback is named honestly when the guard has no snapshot or names a different floor.
make_install unprotected_history v1.11.0 v1.10.0
update 0
for guard_floor in v1.10.0 v1.9.0; do
  guard_id=00000000-0000-4000-8000-000000000099
  [ "$guard_floor" != v1.10.0 ] || guard_id=-
  rm "$case_dir/schema-compatibility.yaml"
  installed write_schema_guard "$guard_floor" v1.11.0 "$guard_id"
  if sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
    echo 'Rolled back below the floor with a history fallback.' >&2; exit 1
  fi
  said "Restore pre-upgrade snapshot $snapshot;"
  said 'This history snapshot is not protected by the active schema guard'
done
# The different floor may still protect the very same snapshot; do not falsely call it unprotected.
rm "$case_dir/schema-compatibility.yaml"
installed write_schema_guard v1.9.0 v1.11.0 "$snapshot"
if sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
  echo 'Rolled back below the floor with a shared guard snapshot.' >&2; exit 1
fi
said "Restore pre-upgrade snapshot $snapshot;"
if grep -q 'not protected by the active schema guard' "$temporary/output"; then
  echo 'Misreported a snapshot protected by another floor as unprotected.' >&2; exit 1
fi

# A named restore point can be removed outside the app; the refusal must say it is gone.
make_install missing_restore_point v2.0.0 v2.0.0
update 0
rm -f "$SNAPSHOTS/$snapshot"
before=$(cat "$case_dir/.env" "$case_dir/version-history.tsv" | sha256sum)
if sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
  echo 'Accepted rollback with a missing floor snapshot.' >&2; exit 1
fi
said "The named snapshot $snapshot is missing or incomplete"
[ "$before" = "$(cat "$case_dir/.env" "$case_dir/version-history.tsv" | sha256sum)" ]

snapshot_check_state() {
  sha256sum "$case_dir/.env" "$case_dir/version-history.tsv" "$FIXTURES/schema" "$SNAPSHOTS/count"
  if [ -f "$case_dir/schema-compatibility.yaml" ]; then sha256sum "$case_dir/schema-compatibility.yaml"; fi
}
before=$(snapshot_check_state)
refuse_after_failed_check() {
  : > "$CALLS"
  if env SNAPSHOT_CLEANUP_TEST=true "$@" sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1; then
    echo "Accepted rollback after a failed check: $*" >&2; exit 1
  fi
  said 'Cannot roll back to v1.9.0: the schema requires v2.0.0'
  said 'Snapshot availability could not be checked'
  said 'Nothing was changed'
  [ "$before" = "$(snapshot_check_state)" ]
  if grep -Eq 'stop app|up -d|maintenance\.mjs snapshot ' "$CALLS"; then
    echo 'Changed services or took a snapshot during a refused rollback.' >&2; exit 1
  fi
  snapshot_container=$(sed -n 's/.* --name \(plaingym-snapshot-check-[^ ]*\) .* snapshot-check .*/\1/p' "$CALLS")
  [ -n "$snapshot_container" ]
  grep -qxF 'snapshot-check client ran directly under timeout' "$CALLS"
  check_image=$(sed -n 's/^APP_IMAGE=//p' "$case_dir/.env")
  (
    ROOT=$case_dir
    export APP_IMAGE="$check_image" SNAPSHOT_CHECK_PRINT_ARGS=true
    # shellcheck source=deploy/lib.sh
    . "$ROOT/lib.sh"
    compose_exec run --rm --name "$snapshot_container" --no-deps -T --entrypoint node app /app/maintenance.mjs snapshot-check "$snapshot"
  ) > "$temporary/expected-check-args"
  cmp "$temporary/expected-check-args" "$SNAPSHOTS/check-args"
}
snapshot_cleanup_calls_are() {
  expected_cleanup=$(
    for operation do
      case "$operation" in
        'sleep 1') printf 'snapshot-check cleanup sleep: 1\n' ;;
        *)
          printf 'snapshot-check cleanup deadline: -k 5 10 docker %s %s\n' "$operation" "$snapshot_container"
          printf '%s %s\n' "$operation" "$snapshot_container" ;;
      esac
    done
  )
  actual_cleanup=$(sed -n -e '/^snapshot-check cleanup \(deadline\|sleep\): /p' \
    -e 's/^\(rm -f .*\|container inspect .*\) IMAGE=.*$/\1/p' "$CALLS")
  [ "$actual_cleanup" = "$expected_cleanup" ] || { echo "Unexpected snapshot cleanup calls: $actual_cleanup" >&2; exit 1; }
}
cleanup_warning='Could not remove snapshot-check container'
cleanup_warnings_are() {
  [ "$(grep -cF "$cleanup_warning" "$temporary/output" || true)" -eq "$1" ]
  if [ "$1" -gt 0 ]; then grep -qxF "$cleanup_warning $snapshot_container; remove it when Docker is available." "$temporary/output"; fi
}

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=1
snapshot_cleanup_calls_are
cleanup_warnings_are 0

# Use the real timeout to kill a hung command tree, shortening just the production deadline.
refuse_after_failed_check SNAPSHOT_CHECK_STALL=true
grep -q 'snapshot-check deadline: -k 5 40' "$CALLS"
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 0
[ ! -e "$SNAPSHOTS/$snapshot_container.container" ]

for check_status in 124 137; do
  refuse_after_failed_check SNAPSHOT_CHECK_EXIT="$check_status" SNAPSHOT_CLEANUP=late
  snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f'
  cleanup_warnings_are 0
  [ ! -e "$SNAPSHOTS/$snapshot_container.container" ]
done

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-already-removed
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f'
cleanup_warnings_are 0
[ ! -e "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=daemon-error
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 1

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-remove-error
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f'
cleanup_warnings_are 1
[ -f "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-removal-finished
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f' 'container inspect'
cleanup_warnings_are 0
[ ! -e "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-removal-polls
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f' \
  'container inspect' 'sleep 1' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 0
[ ! -e "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-removal-pending
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f' \
  'container inspect' 'sleep 1' 'container inspect' 'sleep 1' 'container inspect' \
  'sleep 1' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 1
[ -f "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-create
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'sleep 1' 'container inspect' 'rm -f' 'container inspect'
cleanup_warnings_are 0
[ ! -e "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=inspect-warning
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 0

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=inspect-other-name
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'sleep 1' 'container inspect'
cleanup_warnings_are 1

for cleanup_mode in inspect-timeout inspect-killed; do
  refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP="$cleanup_mode"
  snapshot_cleanup_calls_are 'rm -f' 'container inspect'
  cleanup_warnings_are 1
done

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=first-remove-timeout
snapshot_cleanup_calls_are 'rm -f'
cleanup_warnings_are 1

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-remove-killed
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f'
cleanup_warnings_are 1
[ -f "$SNAPSHOTS/$snapshot_container.container" ]

refuse_after_failed_check SNAPSHOT_CHECK_EXIT=124 SNAPSHOT_CLEANUP=late-removal-inspect-timeout
snapshot_cleanup_calls_are 'rm -f' 'container inspect' 'rm -f' 'container inspect'
cleanup_warnings_are 1
[ -f "$SNAPSHOTS/$snapshot_container.container" ]

# The history fallback still runs the check when there is no compatibility file.
rm "$case_dir/schema-compatibility.yaml"
before=$(snapshot_check_state)
refuse_after_failed_check SNAPSHOT_CHECK_EXIT=1
said 'This history snapshot is not protected by the active schema guard'
snapshot_cleanup_calls_are
cleanup_warnings_are 0

# With no floor recorded, as with development builds, nothing bounds a rollback.
make_install no_floor v2.0.0 v2.0.0
printf 'APP_IMAGE=ghcr.io/example/app@%s\n' "$digest" > "$case_dir/.env"
printf '2026-11-01T00:00:00Z\tv1.9.0\t%s\tinstall\t-\t-\n2026-11-02T00:00:00Z\tv2.0.0\t%s\tupdate\t-\t-\n' "$PREVIOUS_ID" "$digest" > "$case_dir/version-history.tsv"
sh "$case_dir/update.sh" --rollback > "$temporary/output" 2>&1
said 'Rolled back to v1.9.0'
pinned "$PREVIOUS_ID"

# PostgreSQL, Caddy and tunnel images: a manual update to a newer signed release applies its images as the nightly
# patch does; --rollback, an update to an older release and a recovery update leave all three as they are.
infra_digest() { printf 'sha256:%s' "$(printf '%064d' 0 | tr 0 "$1")"; }
P0="postgres:18@$(infra_digest 3)" P1="postgres:18.2@$(infra_digest 4)"
C0="caddy:2.11.7-alpine@$(infra_digest 6)" C1="caddy:2.11.8-alpine@$(infra_digest 7)"
T0="cloudflare/cloudflared:2026.12.0@$(infra_digest 8)" T1="cloudflare/cloudflared:2026.12.1@$(infra_digest 9)"
infra_install() { # The install's compose.yaml pins P0 and C0, and T0 for the tunnel's service behind its profile.
  printf 'services:\n  postgres:\n    image: %s\n  app:\n    image: app\n  caddy:\n    image: %s\n  tunnel:\n    image: %s\n    profiles: [tunnel]\n' \
    "$P0" "$C0" "$T0" > "$case_dir/compose.yaml"
  cp "$case_dir/compose.yaml" "$temporary/compose.yaml"
}
infra_release() { # POSTGRES CADDY TUNNEL: the fixture's signed release also names these images
  printf 'postgres_image=%s\ncaddy_image=%s\ntunnel_image=%s\n' "$1" "$2" "$3" >> "$FIXTURES/manifest"
  openssl pkeyutl -sign -inkey "$FIXTURES/key.pem" -rawin -in "$FIXTURES/manifest" -out "$FIXTURES/manifest.sig"
}
line_of() { grep -n -- "$1" "$CALLS" | head -n 1 | cut -d: -f1; }
no_infrastructure_calls() {
  if grep -Eq 'pull (postgres|caddy|cloudflare/cloudflared):|--entrypoint (postgres|caddy|cloudflared) |120 postgres|60 caddy|60 tunnel|ps -a -q tunnel|server_version_num' "$CALLS"; then
    echo 'Unexpected PostgreSQL, Caddy or tunnel call.' >&2; cat "$CALLS" >&2; exit 1
  fi
}
no_infrastructure_pins() { # WHAT: .env names none of the three images
  if grep -Eq '^(POSTGRES|CADDY|TUNNEL)_IMAGE=' "$case_dir/.env"; then echo "$1 changed an image." >&2; exit 1; fi
}
make_install infra_manual v1.10.0 v1.9.0
infra_install
infra_release "$P1" "$C1" "$T1"
update 0
pinned "ghcr.io/example/app:$TARGET@$digest"
infra_pins() { # The three images the release names, in .env.
  grep -qx "POSTGRES_IMAGE=$P1" "$case_dir/.env" || return 1
  grep -qx "CADDY_IMAGE=$C1" "$case_dir/.env" || return 1
  grep -qx "TUNNEL_IMAGE=$T1" "$case_dir/.env"
}
infra_pins
grep -qx 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml:schema-compatibility.yaml' "$case_dir/.env"
grep -qx "    image: '\${POSTGRES_IMAGE:-$P0}'" "$case_dir/infrastructure-images.yaml"
grep -qx "    image: '\${CADDY_IMAGE:-$C0}'" "$case_dir/infrastructure-images.yaml"
grep -qx "    image: '\${TUNNEL_IMAGE:-$T0}'" "$case_dir/infrastructure-images.yaml"
cmp -s "$temporary/compose.yaml" "$case_dir/compose.yaml"
[ ! -e "$case_dir/.infrastructure-update" ]
for check in "pull $P1" "pull $C1" "pull $T1" ' --entrypoint postgres ' ' --entrypoint caddy ' ' --entrypoint cloudflared '; do
  [ "$(line_of "$check")" -lt "$(line_of ' stop app')" ]
done
[ "$(line_of ' snapshot pre-upgrade')" -lt "$(line_of "120 postgres IMAGE=configured POSTGRES_IMAGE=$P1 CADDY_IMAGE=unset")" ]
[ "$(line_of 'server_version_num')" -lt "$(line_of " 90 app IMAGE=ghcr.io/example/app:$TARGET@$digest")" ]
[ "$(line_of ' node /app/deploy/healthcheck.mjs')" -lt "$(line_of "60 caddy IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=$C1")" ]
# The running tunnel is recreated on its new image after Caddy.
[ "$(line_of '60 caddy IMAGE')" -lt "$(line_of "60 tunnel IMAGE=configured POSTGRES_IMAGE=unset CADDY_IMAGE=unset TUNNEL_IMAGE=$T1")" ]
for replaced in 3 6 8; do grep -q "^image rm $(infra_digest "$replaced") " "$CALLS"; done
: > "$CALLS"
update_with 0 --rollback
said 'Rolled back to v1.9.0'
no_infrastructure_calls
infra_pins
make_install infra_older v1.8.0 v1.8.0
infra_install
printf '2026-11-01T00:00:00Z\tv1.9.0\t%s\tinstall\tv1.8.0\t-\n' "$PREVIOUS_ID" > "$case_dir/version-history.tsv"
infra_release "$P1" "$C1" "$T1"
update 0
pinned "ghcr.io/example/app:v1.8.0@$digest"
no_infrastructure_calls
[ ! -e "$case_dir/infrastructure-images.yaml" ]
no_infrastructure_pins 'An older release'
make_install infra_recovery v2.0.0 v2.0.0
infra_install
update 1 FAIL_AT=after_migrating
[ -e "$case_dir/.schema-recovery" ]
infra_release "$P1" "$C1" "$T1"
: > "$CALLS"
update 0 APP_STATE=stopped
pinned "ghcr.io/example/app:$TARGET@$digest"
no_infrastructure_calls
[ ! -e "$case_dir/infrastructure-images.yaml" ]
no_infrastructure_pins 'A recovery update'
# Taking the schema guard down keeps the override listed, wherever the guard is in the list.
make_install infra_guard v2.0.0 v2.0.0
printf "services:\n  app:\n    environment:\n      SCHEMA_ROLLBACK_FLOOR: 'v2.0.0'\n" > "$case_dir/schema-compatibility.yaml"
printf 'COMPOSE_FILE=compose.yaml:schema-compatibility.yaml:infrastructure-images.yaml\n' >> "$case_dir/.env"
installed restore_schema_guard
grep -qx 'COMPOSE_FILE=compose.yaml:infrastructure-images.yaml' "$case_dir/.env"
[ ! -e "$case_dir/schema-compatibility.yaml" ]

# The history: rollbacks walk back, a rollback's restart of the running version changes nothing, and an update
# from there leaves the version it replaced as the way back.
ROOT="$temporary/history"
mkdir "$ROOT"
# shellcheck source=deploy/lib.sh
. "$source_dir/lib.sh"
one=sha256:$(printf '1%.0s' $(seq 64)) two=sha256:$(printf '2%.0s' $(seq 64)) three=sha256:$(printf '3%.0s' $(seq 64))
row() { history_record "$1" "$2" "$3" "$4" -; }
row v1.2.3 "$one" install v1.2.3; row v1.2.4 "$two" update v1.2.0; row v1.2.5 "$three" update v1.2.0
[ "$(previous_version "$three" | cut -f2)" = v1.2.4 ]
row v1.2.4 "$two" rollback v1.2.0
[ "$(previous_version "$two" | cut -f2)" = v1.2.3 ]
declined_patch v1.2.5
declined_patch v1.2.4 # An older patch than the one left stays out too.
if declined_patch v1.2.6; then echo 'Held back a newer patch.' >&2; exit 1; fi
if declined_patch v1.3.0; then echo 'Held back another minor.' >&2; exit 1; fi
row v1.2.3 "$one" rollback v1.2.0
[ -z "$(previous_version "$one")" ]
# A failed update restarts the running version with a rollback row: nothing was left, and the stack doesn't move.
row v1.2.5 "$three" failed v1.2.0; row v1.2.3 "$one" rollback v1.2.0
[ -z "$(previous_version "$one")" ]
# Installing a release again by hand clears its hold, and it can be rolled back from again.
row v1.2.5 "$three" update v1.2.0
if declined_patch v1.2.5; then echo 'Kept holding a release the owner installed again.' >&2; exit 1; fi
declined_patch v1.2.4
[ "$(previous_version "$three" | cut -f2)" = v1.2.3 ]
# A patch of another minor keeps its own hold.
row v1.3.0 "$two" update v1.2.0; row v1.2.5 "$three" rollback v1.2.0
declined_patch v1.3.0
if declined_patch v1.2.6; then echo 'Held back a patch of the version running.' >&2; exit 1; fi
echo 'PASS: floor notices, abandoned attempts, guarded rollback, stopped and restarting forward recovery, retained original snapshots across retries, earlier guards, skipped minors, killed runs and history replay; PostgreSQL, Caddy and tunnel images on manual updates.'
