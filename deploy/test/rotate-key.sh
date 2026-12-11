#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises rotate-key.sh's host orchestration with a command fixture: the order of steps, when .env changes,
# resuming after a failure, and that no key reaches a command line or the output.
set -eu
umask 077
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
mkdir "$temporary/bin"
export PATH="$temporary/bin:$PATH"
export CALLS="$temporary/calls" RECEIVED="$temporary/received"
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$CALLS"
arguments="$*"
env_value() { awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$INSTALL/.env"; }
# The secrets volume of an install with secret files: one file per secret, named in lower case.
volume_file() { printf '%s/.volume/%s\n' "$INSTALL" "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"; }
# What the image does when the app or a maintenance one-off starts: with secret-files.yaml loaded, a key file that
# differs from .env refuses the start.
app_reads() {
  case "$arguments" in
    *"-f $INSTALL/secret-files.yaml "*)
      [ "$(cat "$(volume_file APP_ENCRYPTION_KEY)")" = "$(env_value APP_ENCRYPTION_KEY)" ] \
        || { echo 'APP_ENCRYPTION_KEY is set and differs from the file APP_ENCRYPTION_KEY_FILE names; remove one of the two. Refusing to start.' >&2; exit 1; } ;;
  esac
}
# The app itself: only the key the stored secrets use opens them (the rotation's one-off is given both keys).
app_starts() {
  app_reads
  [ "$(cat "$INSTALL/.stored")" = "$(env_value APP_ENCRYPTION_KEY)" ] || { echo 'The stored secrets do not open with this key.' >&2; exit 1; }
}
# Runs of the init so far in this case; FAIL_AT=init-signal and resync-signal stop the script during the first and second.
init_run() {
  runs=$(($(cat "$INSTALL/.init-runs" 2>/dev/null || echo 0) + 1))
  echo "$runs" > "$INSTALL/.init-runs"
  case "${FAIL_AT:-}:$runs" in init-signal:1|resync-signal:2) kill -TERM "$PPID"; exit 1 ;; esac
}
case "$*" in
  *' ps --status running --services') [ "${APP_DOWN:-}" = true ] || echo app ;;
  *' run --rm --no-deps -T --entrypoint node -e NEW_APP_ENCRYPTION_KEY app /app/maintenance.mjs rotate-key')
    # The entrypoint checks app connectivity and cannot run while CONNECT is fenced.
    grep -qx 'may_have_committed=true' "$INSTALL/.rotate-key.inflight" || exit 99
    printf '%s\n' "${NEW_APP_ENCRYPTION_KEY:-}" > "$RECEIVED"
    app_reads
    [ "${FAIL_AT:-}" != partial ] || exit 2
    [ "${FAIL_AT:-}" != killed ] || exit 137
    [ "${FAIL_AT:-}" != unexpected ] || exit 1
    [ "${FAIL_AT:-}" != signal ] || { kill -TERM "$PPID"; exit 1; }
    case "${FAIL_AT:-}" in rotate|preflight-connect) echo 'Stored secrets open with neither key, so this run changed nothing.' >&2; exit 3 ;; esac
    [ "${FAIL_AT:-}" != unstarted ] || { echo 'No stored secret uses the new key yet.' >&2; exit 4; }
    printf '%s\n' "$NEW_APP_ENCRYPTION_KEY" > "$INSTALL/.stored" ;;
  *' run --rm --no-deps -T --entrypoint node app /app/maintenance.mjs restore-connect')
    # A one-off like the rotation: the key never reaches it, and the host decides when the fence lifts.
    [ -z "${NEW_APP_ENCRYPTION_KEY:-}" ] || exit 98
    case "${FAIL_AT:-}" in connect|preflight-connect) exit 1 ;; esac
    app_reads ;;
  *' --profile init run --rm --no-deps -T init')
    # The init, as gym-app init does it: every value checked against its file before any file is written. It runs with
    # the candidate secret-files.yaml only, and never with a key in its environment.
    case "$*" in *"-f $INSTALL/.secret-files.next "*) [ -f "$INSTALL/.secret-files.next" ] ;; *) exit 97 ;; esac
    [ -z "${SECRET_FILES_KEY:-}" ] || exit 98
    init_run
    [ "${INIT_STATUS:-0}" -eq 0 ] || exit "$INIT_STATUS"
    for name in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN; do
      if [ -f "$(volume_file "$name")" ] && [ "$(cat "$(volume_file "$name")")" != "$(env_value "$name")" ]; then
        echo "$name is set and differs from the file ${name}_FILE names; remove one of the two. Refusing to start." >&2
        exit 4
      fi
    done
    mkdir -p "$INSTALL/.volume"
    for name in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN; do
      if [ -f "$(volume_file "$name")" ]; then echo "kept ${name}_FILE"
      else printf '%s' "$(env_value "$name")" > "$(volume_file "$name")"; echo "seeded ${name}_FILE"; fi
    done ;;
  *' --profile init run --rm --no-deps -T --entrypoint sh -e SECRET_FILES_KEY init -c '*)
    # The key file's own write runs for real, on the test's volume; the key arrives only in the environment.
    case "$*" in *"-f $INSTALL/.secret-files.next "*) [ -f "$INSTALL/.secret-files.next" ] ;; *) exit 97 ;; esac
    [ -n "${SECRET_FILES_KEY:-}" ] || exit 96
    # What keeps the init from running (INIT_STATUS=1: a Compose or volume error) keeps this one-off from running too.
    [ "${INIT_STATUS:-0}" -ne 1 ] || { echo 'service "init" refers to undefined volume secrets' >&2; exit 1; }
    key_file=$(volume_file APP_ENCRYPTION_KEY)
    case "${FAIL_AT:-}" in
      key-file) echo 'sh: 1: cannot create the file: No space left on device' >&2; exit 2 ;;
      key-file-signal) printf '%s' "${SECRET_FILES_KEY%????????????????}" > "$key_file.rotate"; kill -TERM "$PPID"; exit 1 ;;
    esac
    for script do :; done
    APP_ENCRYPTION_KEY_FILE=$key_file sh -c "$script" ;;
  *' run --rm --no-deps -T --entrypoint sh app -c '*)
    # The install check runs for real, with the app service's settings: a single-gym install's unless a case sets others.
    [ "${FAIL_AT:-}" != check ] || exit 125
    for check do :; done
    TENANCY=${APP_TENANCY-single} MAINTENANCE_DATABASE_URL=${APP_MAINTENANCE_URL-postgres://maintenance} sh -c "$check" ;;
  *' run '*) echo 'Unexpected rotation command' >&2; exit 99 ;;
  *'up -d '*) [ "${FAIL_AT:-}" != startup ]; app_starts ;;
  *' exec -T postgres sh -c exec pg_isready '*)
    # The database answers after STARTING_CHECKS failed checks, or never with FAIL_AT=database.
    [ "${FAIL_AT:-}" != database ] || exit 2
    checks=$(cat "$INSTALL/.database-checks" 2>/dev/null || echo 0)
    echo $((checks + 1)) > "$INSTALL/.database-checks"
    [ "$checks" -ge "${STARTING_CHECKS:-0}" ] || exit 1 ;;
  *' exec -T postgres '*) echo 'Unexpected database command' >&2; exit 99 ;;
  *' node /app/deploy/healthcheck.mjs') [ "${FAIL_AT:-}" != health ] ;;
esac
MOCK
REAL_AWK=$(command -v awk)
export REAL_AWK SHORT_ENV="$temporary/short_env"
cat > "$temporary/bin/awk" <<'MOCK'
#!/bin/sh
# While short_env exists, the rewrite that names the new key keeps only the first line of .env and exits 0, as a write
# cut short by a full disk can; when short_env says key, it keeps every line but cuts the key's own line short. Every
# other awk program runs as it is.
if [ -e "$SHORT_ENV" ]; then
  for argument do
    case "$argument" in
      *'"APP_ENCRYPTION_KEY=" key; found=1'*)
        if [ "$(cat "$SHORT_ENV")" = key ]; then
          "$REAL_AWK" "$@" | "$REAL_AWK" '/^APP_ENCRYPTION_KEY=/ { print substr($0, 1, 30); next } { print }'
        else
          "$REAL_AWK" "$@" | head -n 1
        fi
        exit 0 ;;
    esac
  done
fi
exec "$REAL_AWK" "$@"
MOCK
chmod 0700 "$temporary/bin/docker" "$temporary/bin/awk"
[ "$(id -u)" -eq 0 ] || { echo 'Run this test as root in a disposable environment.' >&2; exit 1; }
original=$(printf 'a%.0s' $(seq 64))
make_install() { # NAME [files]: with files, an installer's .env holding every bootstrap secret, and its compose.yaml
  case_dir="$temporary/$1"
  export INSTALL="$case_dir"
  mkdir "$case_dir"
  cp "$source_dir/rotate-key.sh" "$source_dir/lib.sh" "$case_dir/"
  : > "$case_dir/compose.yaml"
  printf 'APP_IMAGE=example:v1.0.0\nAPP_ENCRYPTION_KEY=%s\nFAKE_SECRET=private-test-value\n' "$original" > "$case_dir/.env"
  if [ "${2:-}" = files ]; then
    cp "$source_dir/compose.yaml" "$case_dir/compose.yaml"
    printf 'GYM_HOSTNAME=gym.example.com\nPOSTGRES_PASSWORD=%s\nAPP_PASSWORD=%s\nMAINTENANCE_PASSWORD=%s\nAUTH_SECRET=%s\nSETUP_TOKEN=%s\n' \
      private-postgres-password private-app-password private-maintenance-password private-auth-secret private-setup-token >> "$case_dir/.env"
  fi
  # The key the stored secrets open with (the fixture's rotation moves it).
  printf '%s\n' "$original" > "$case_dir/.stored"
  : > "$CALLS"
  rm -f "$RECEIVED"
}
key_of() { awk 'index($0, "APP_ENCRYPTION_KEY=") == 1 { print substr($0, 20) }' "$case_dir/.env"; }
line_of() { grep -n -- "$1" "$CALLS" | head -n 1 | cut -d: -f1; }
# Neither key, nor anything else from .env, is in a command line or the output.
no_leaks() { # KEY...
  for value in private-test-value "$@"; do
    if grep -q -- "$value" "$CALLS" "$temporary/output"; then echo 'Leaked a private value' >&2; exit 1; fi
  done
}

make_install success
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
new=$(cat "$RECEIVED")
printf '%s\n' "$new" | grep -Eqx '[a-f0-9]{64}'
[ "$new" != "$original" ]
[ "$(key_of)" = "$new" ]
grep -qx 'APP_IMAGE=example:v1.0.0' "$case_dir/.env"
grep -qx 'FAKE_SECRET=private-test-value' "$case_dir/.env"
[ "$(stat -c %a "$case_dir/.env")" = 600 ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
[ "$(line_of ' stop app')" -lt "$(line_of ' rotate-key')" ]
[ "$(line_of ' rotate-key')" -lt "$(line_of ' up -d ')" ]
[ "$(line_of ' up -d ')" -lt "$(line_of '/healthcheck.mjs')" ]
grep -q 'runs with the new key' "$temporary/output"
no_leaks "$original" "$new"

# Partial rewrites and abnormal exits keep the app stopped and recover with the same keys.
for failure in partial killed unexpected signal connect; do
  make_install "$failure"
  if FAIL_AT="$failure" sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
  new=$(cat "$RECEIVED")
  if grep -q ' up -d ' "$CALLS"; then echo 'Started app after an incomplete rotation' >&2; exit 1; fi
  [ -f "$case_dir/.rotate-key.inflight" ]
  grep -qx 'may_have_committed=true' "$case_dir/.rotate-key.inflight"
  if [ "$failure" != connect ]; then
    [ "$(key_of)" = "$original" ]
    if grep -q ' restore-connect' "$CALLS"; then echo 'Released fence after an uncertain rotation' >&2; exit 1; fi
  fi
  no_leaks "$original" "$new"
  if [ "$failure" = partial ]; then
    : > "$CALLS"
    if FAIL_AT=rotate APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
    if grep -q ' up -d ' "$CALLS"; then echo 'Started app after a failed partial-rotation retry' >&2; exit 1; fi
    if grep -q ' restore-connect' "$CALLS"; then echo 'Released fence after a failed partial-rotation retry' >&2; exit 1; fi
    grep -qx 'may_have_committed=true' "$case_dir/.rotate-key.inflight"
    no_leaks "$original" "$new"
  fi
  : > "$CALLS"
  APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
  [ "$(key_of)" = "$new" ]
  [ "$(line_of ' restore-connect')" -lt "$(line_of ' up -d ')" ]
  [ ! -e "$case_dir/.rotate-key.inflight" ]
  no_leaks "$original" "$new"
done

# A preflight failure cannot restart the app if CONNECT restoration fails too.
make_install preflight-connect
if FAIL_AT=preflight-connect sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
if grep -q ' up -d ' "$CALLS"; then echo 'Started app without restoring CONNECT' >&2; exit 1; fi
[ "$(key_of)" = "$original" ]
grep -q 'CONNECT could not be restored' "$temporary/output"
no_leaks "$original" "$(cat "$RECEIVED")"

# A clean refusal: .env keeps the current key, the app restarts, and both keys wait in the inflight file.
make_install failed
if FAIL_AT=rotate sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the rotation to fail' >&2; exit 1; fi
new=$(cat "$RECEIVED")
[ "$(key_of)" = "$original" ]
grep -qx "old=$original" "$case_dir/.rotate-key.inflight"
grep -qx "new=$new" "$case_dir/.rotate-key.inflight"
grep -qx 'may_have_committed=false' "$case_dir/.rotate-key.inflight"
[ "$(stat -c %a "$case_dir/.rotate-key.inflight")" = 600 ]
tail -n 1 "$CALLS" | grep -q ' up -d '
[ "$(line_of ' restore-connect')" -lt "$(line_of ' up -d ')" ]
grep -q 'run ./rotate-key.sh again' "$temporary/output"
no_leaks "$original" "$new"
# A second clean refusal still restarts the healthy app so the owner can fix a setting in the admin.
: > "$CALLS"
if FAIL_AT=rotate sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
[ "$(key_of)" = "$original" ]
[ "$(cat "$RECEIVED")" = "$new" ]
grep -qx 'may_have_committed=false' "$case_dir/.rotate-key.inflight"
grep -q ' up -d ' "$CALLS"
if grep -q 'Stored secrets may use the new key' "$temporary/output"; then exit 1; fi
no_leaks "$original" "$new"
# Run again: the same new key, even with the app now running again, and then .env names it.
: > "$CALLS"
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
grep -q 'Finishing the interrupted key rotation' "$temporary/output"
[ "$(cat "$RECEIVED")" = "$new" ]
[ "$(key_of)" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
no_leaks "$original" "$new"

# Old inflight markers contain only keys: a clean refusal cannot prove that a past attempt changed nothing.
make_install legacy
new=$(printf 'b%.0s' $(seq 64))
printf 'old=%s\nnew=%s\n' "$original" "$new" > "$case_dir/.rotate-key.inflight"
if FAIL_AT=rotate APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qx 'may_have_committed=true' "$case_dir/.rotate-key.inflight"
if grep -q -e ' up -d ' -e ' restore-connect' "$CALLS"; then echo 'Released a legacy partial fence' >&2; exit 1; fi
: > "$CALLS"
APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(key_of)" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
no_leaks "$original" "$new"

# Exit 4 found no value under the new key: even after an uncertain attempt, the host clears the state, lifts the
# fence and restarts the app with the current key, so the unreadable setting can be fixed in the admin.
for earlier in legacy partial; do
  make_install "unstarted-$earlier"
  if [ "$earlier" = legacy ]; then
    new=$(printf 'b%.0s' $(seq 64))
    printf 'old=%s\nnew=%s\n' "$original" "$new" > "$case_dir/.rotate-key.inflight"
  else
    if FAIL_AT=partial sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
    new=$(cat "$RECEIVED")
    : > "$CALLS"
  fi
  if FAIL_AT=unstarted APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
  grep -qx 'may_have_committed=false' "$case_dir/.rotate-key.inflight"
  grep -qx "new=$new" "$case_dir/.rotate-key.inflight"
  [ "$(key_of)" = "$original" ]
  [ "$(line_of ' rotate-key$')" -lt "$(line_of ' restore-connect')" ]
  [ "$(line_of ' restore-connect')" -lt "$(line_of ' up -d ')" ]
  grep -q 'Restarting the app with the current key' "$temporary/output"
  if grep -q 'Stored secrets may use the new key' "$temporary/output"; then exit 1; fi
  no_leaks "$original" "$new"
done
# A database still starting is waited for, before the attempt is recorded as one that may commit.
make_install starting
STARTING_CHECKS=2 sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(grep -c ' pg_isready ' "$CALLS")" -eq 3 ]
[ "$(line_of ' pg_isready ')" -lt "$(line_of ' stop app')" ]
[ "$(key_of)" = "$(cat "$RECEIVED")" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
# One that never answers: the rerun stops before the app or the marker, so a clean marker stays clean.
make_install unready
new=$(printf 'b%.0s' $(seq 64))
printf 'old=%s\nnew=%s\nmay_have_committed=false\n' "$original" "$new" > "$case_dir/.rotate-key.inflight"
if FAIL_AT=database sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'PostgreSQL is not accepting connections' "$temporary/output"
grep -qx 'may_have_committed=false' "$case_dir/.rotate-key.inflight"
if grep -q -e ' stop app' -e ' rotate-key$' -e ' up -d ' "$CALLS"; then echo 'Acted without the database' >&2; exit 1; fi
[ "$(key_of)" = "$original" ]
no_leaks "$original" "$new"

# The marker can't record a new attempt: the rotation never starts, so a clean state still restarts the app.
make_install unrecorded
printf 'old=%s\nnew=%s\nmay_have_committed=false\n' "$original" "$new" > "$case_dir/.rotate-key.inflight"
mkdir "$case_dir/.rotate-key.inflight.next"
if APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
if grep -q ' rotate-key$' "$CALLS"; then echo 'Started a rotation without recording it' >&2; exit 1; fi
if grep -q 'Stored secrets may use the new key' "$temporary/output"; then exit 1; fi
grep -q ' up -d ' "$CALLS"
grep -qx 'may_have_committed=false' "$case_dir/.rotate-key.inflight"
no_leaks "$original" "$new"

# .env can't be written after the rotation committed: the app stays stopped instead of starting with the old key,
# and the next run finishes the same rotation.
make_install unswitched
mkdir "$case_dir/.env.next"
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the .env switch to fail' >&2; exit 1; fi
new=$(cat "$RECEIVED")
[ "$(key_of)" = "$original" ]
grep -qx "new=$new" "$case_dir/.rotate-key.inflight"
if grep -q ' up -d ' "$CALLS"; then echo 'Started the app with the old key' >&2; exit 1; fi
grep -q 'The app stays stopped' "$temporary/output"
rmdir "$case_dir/.env.next"
: > "$CALLS"
APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(cat "$RECEIVED")" = "$new" ]
[ "$(key_of)" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
no_leaks "$original" "$new"
# A rewrite of .env cut short never replaces it: .env keeps the old key and every line, the inflight file stays, and
# the next run finishes the same rotation.
make_install short-env
cp "$case_dir/.env" "$temporary/environment"
: > "$SHORT_ENV"
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the short .env write to fail' >&2; exit 1; fi
rm "$SHORT_ENV"
grep -qF 'Could not write the new key to .env (is the disk full?); rerun with the same keys in .rotate-key.inflight.' "$temporary/output"
new=$(cat "$RECEIVED")
cmp "$case_dir/.env" "$temporary/environment"
[ ! -e "$case_dir/.env.next" ]
grep -qx "new=$new" "$case_dir/.rotate-key.inflight"
if grep -q ' up -d ' "$CALLS"; then echo 'Started the app with the old key' >&2; exit 1; fi
: > "$CALLS"
APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(cat "$RECEIVED")" = "$new" ]
[ "$(key_of)" = "$new" ]
grep -qx 'APP_IMAGE=example:v1.0.0' "$case_dir/.env"
grep -qx 'FAKE_SECRET=private-test-value' "$case_dir/.env"
[ ! -e "$case_dir/.rotate-key.inflight" ]
no_leaks "$original" "$new"
# A write cut short in the key's own line, every other line kept, is refused too.
make_install short-key
cp "$case_dir/.env" "$temporary/environment"
printf 'key\n' > "$SHORT_ENV"
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the cut-short key line to fail' >&2; exit 1; fi
rm "$SHORT_ENV"
grep -qF 'Could not write the new key to .env (is the disk full?); rerun with the same keys in .rotate-key.inflight.' "$temporary/output"
new=$(cat "$RECEIVED")
cmp "$case_dir/.env" "$temporary/environment"
[ ! -e "$case_dir/.env.next" ]
grep -qx "new=$new" "$case_dir/.rotate-key.inflight"
if grep -q ' up -d ' "$CALLS"; then echo 'Started the app with a cut-short key' >&2; exit 1; fi
: > "$CALLS"
APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(key_of)" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
no_leaks "$original" "$new"

# The app doesn't start after .env changed: nothing is undone, and the next run only starts it.
make_install startup
if FAIL_AT=startup sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the start to fail' >&2; exit 1; fi
new=$(cat "$RECEIVED")
[ "$(key_of)" = "$new" ]
[ -f "$case_dir/.rotate-key.inflight" ]
: > "$CALLS"
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
if grep -q -e ' stop app' -e ' rotate-key' "$CALLS"; then echo 'Rotated twice' >&2; exit 1; fi
grep -q ' up -d ' "$CALLS"
[ "$(key_of)" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]

# Refusals change nothing: the app not running, the lock held, arguments, a damaged or foreign inflight file.
make_install stopped
if APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'Nothing was changed' "$temporary/output"
[ "$(key_of)" = "$original" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
if grep -q -e ' stop app' -e ' rotate-key' "$CALLS"; then exit 1; fi
# A multi-gym install, one whose app service lacks the maintenance role, and a check that can't run: the app keeps
# running and no marker is left, or an earlier run's marker stays as it was.
refused_install() { # MESSAGE NAME=VALUE...
  refusal=$1; shift
  cp "$case_dir/.env" "$temporary/environment"
  for marker in none earlier; do
    if [ "$marker" = earlier ]; then
      printf 'old=%s\nnew=%s\nmay_have_committed=true\n' "$original" "$(printf 'b%.0s' $(seq 64))" > "$case_dir/.rotate-key.inflight"
      cp "$case_dir/.rotate-key.inflight" "$temporary/marker"
    fi
    if env "$@" sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo 'Expected the install to be refused' >&2; exit 1; fi
    grep -qF "$refusal" "$temporary/output"
    if grep -q -e ' stop app' -e ' rotate-key$' -e ' restore-connect' -e ' up -d ' "$CALLS"; then echo 'Acted on a refused install' >&2; exit 1; fi
    cmp "$case_dir/.env" "$temporary/environment"
    if [ "$marker" = none ]; then [ ! -e "$case_dir/.rotate-key.inflight" ]; else cmp "$case_dir/.rotate-key.inflight" "$temporary/marker"; fi
    no_leaks "$original"
  done
}
multi_refusal='deploy/README.md, "Rotating the encryption key", has the commands to run instead.'
make_install multi-gym
refused_install "$multi_refusal" APP_TENANCY=multi APP_MAINTENANCE_URL=
make_install multi-gym-maintenance
refused_install "$multi_refusal" APP_TENANCY=multi
make_install no-maintenance
refused_install "$multi_refusal" APP_TENANCY= APP_MAINTENANCE_URL=
make_install unchecked
refused_install 'Could not check the app service' FAIL_AT=check
make_install locked
if flock "$case_dir/.update.lock" sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qxF 'An update, key rotation or installer run is running; run this again once it finishes. Nothing was changed.' "$temporary/output"
[ ! -s "$CALLS" ]
if sh "$case_dir/rotate-key.sh" --now > "$temporary/output" 2>&1; then exit 1; fi
[ ! -s "$CALLS" ]
printf 'old=short\nnew=%s\n' "$original" > "$case_dir/.rotate-key.inflight"
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'damaged' "$temporary/output"
printf 'old=%s\nnew=%s\n' "$(printf 'b%.0s' $(seq 64))" "$(printf 'c%.0s' $(seq 64))" > "$case_dir/.rotate-key.inflight"
if sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'neither key' "$temporary/output"
[ "$(key_of)" = "$original" ]
[ ! -s "$CALLS" ]

# --- Secret files (deploy/README.md, "Secret files") ------------------------------------------------------------------
# no_leaks with the other bootstrap secrets of an installer's .env.
files_leaks() { no_leaks "$@" private-postgres-password private-app-password private-maintenance-password private-auth-secret private-setup-token; }
volume_of() { cat "$case_dir/.volume/$1"; }
# Every file equals its .env value, the app reads them, and .env's key opens the stored secrets.
files_equal() {
  for name in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN; do
    [ "$(volume_of "$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')")" = "$(read_value "$name")" ] \
      || { echo "The file of $name differs from .env" >&2; exit 1; }
  done
  [ -f "$case_dir/secret-files.yaml" ]
  [ ! -e "$case_dir/.secret-files.next" ]
  [ ! -e "$case_dir/.volume/app_encryption_key.rotate" ]
  [ "$(cat "$case_dir/.stored")" = "$(key_of)" ]
}
read_value() { awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$case_dir/.env"; }
inflight_key() { awk -F= -v key="$1" '$1 == key { print $2 }' "$case_dir/.rotate-key.inflight"; }

# An installer install: the files are checked against .env before the app stops, and the key's file follows .env once
# the stored secrets use the new key, before the app starts with it.
make_install files files
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
new=$(cat "$RECEIVED")
[ "$(key_of)" = "$new" ]
files_equal
[ "$(stat -c '%u:%g %a' "$case_dir/.volume/app_encryption_key")" = '1000:1000 600' ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
[ "$(line_of ' -T init$')" -lt "$(line_of ' stop app')" ]
[ "$(line_of ' rotate-key$')" -lt "$(line_of ' SECRET_FILES_KEY init ')" ]
[ "$(line_of ' SECRET_FILES_KEY init ')" -lt "$(line_of ' up -d ')" ]
grep -q -- "-f $case_dir/secret-files.yaml up -d " "$CALLS"
grep -q 'runs with the new key' "$temporary/output"
files_leaks "$original" "$new"

# A crash or a failure at each step: .env names the key the stored secrets open with, the key's file names it or the
# old key beside it in .rotate-key.inflight, the app never starts on a file that differs from .env, and the next run
# leaves .env, the file and the stored secrets on the same new key.
for failure in init-signal signal key-file key-file-signal resync-signal startup; do
  make_install "files-$failure" files
  if FAIL_AT="$failure" sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1; then echo "Expected $failure to stop the rotation" >&2; exit 1; fi
  [ -f "$case_dir/.rotate-key.inflight" ]
  [ "$(inflight_key old)" = "$original" ]
  new=$(inflight_key new)
  [ "$(key_of)" = "$(cat "$case_dir/.stored")" ]
  if [ -f "$case_dir/.volume/app_encryption_key" ]; then
    case "$(volume_of app_encryption_key)" in "$original"|"$new") ;; *) echo "The key's file names neither key after $failure" >&2; exit 1 ;; esac
  fi
  case "$failure" in
    init-signal|startup) ;;
    *) if grep -q ' up -d ' "$CALLS"; then echo "Started the app after $failure" >&2; exit 1; fi ;;
  esac
  [ "$failure" != key-file ] || grep -qF 'its file in the secrets volume could not be written' "$temporary/output"
  files_leaks "$original" "$new"
  : > "$CALLS"
  APP_DOWN=true sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
  [ "$(key_of)" = "$new" ]
  files_equal
  [ ! -e "$case_dir/.rotate-key.inflight" ]
  case "$failure" in
    init-signal|signal) ;;
    *) if grep -q ' rotate-key$' "$CALLS"; then echo "Rotated twice after $failure" >&2; exit 1; fi ;;
  esac
  files_leaks "$original" "$new"
done

# A key file an older rotate-key.sh left behind (it changed .env alone, after a rollback): the app reads .env alone
# until this script writes the file again, then the files once more.
make_install files-stale files
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
stale=$(printf 'c%.0s' $(seq 64))
awk -v key="$stale" '/^APP_ENCRYPTION_KEY=/ { print "APP_ENCRYPTION_KEY=" key; next } { print }' "$case_dir/.env" > "$case_dir/.env.stale"
mv "$case_dir/.env.stale" "$case_dir/.env"
printf '%s\n' "$stale" > "$case_dir/.stored"
: > "$CALLS"
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
grep -qF 'could not be checked against their files (reason above), so the app reads them from .env alone' "$temporary/output"
new=$(cat "$RECEIVED")
[ "$(key_of)" = "$new" ]
files_equal
# The refusal's marker goes once the files are checked equal again.
[ ! -e "$case_dir/.secret-files.refused" ]
files_leaks "$original" "$stale" "$new"

# An init that can't run at all (an install's own Compose file clashing with it, a volume driver error) is no refusal:
# the rotation finishes, secret-files.yaml stays removed, and the app starts with the new key from .env alone, never on
# the key's file, which keeps what it held.
make_install files-init-fails files
sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
files_equal
before=$(key_of)
: > "$CALLS"
INIT_STATUS=1 sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1 \
  || { echo 'The rotation stopped when the init could not run:' >&2; cat "$temporary/output" >&2; exit 1; }
new=$(cat "$RECEIVED")
[ "$new" != "$before" ]
[ "$(key_of)" = "$new" ]
[ "$(cat "$case_dir/.stored")" = "$new" ]
[ ! -e "$case_dir/.rotate-key.inflight" ]
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.next" ]
[ ! -e "$case_dir/.secret-files.refused" ]
[ "$(volume_of app_encryption_key)" = "$before" ]
grep -q ' up -d ' "$CALLS"
if grep -q -e "-f $case_dir/secret-files.yaml up -d " -e ' SECRET_FILES_KEY init ' "$CALLS"; then
  echo 'Wrote the key file or started the app on the files after an init that could not run.' >&2; exit 1
fi
grep -qF 'The init could not run to check the secret files (reason above), so the app starts with the new key from .env alone' "$temporary/output"
grep -q 'runs with the new key' "$temporary/output"
files_leaks "$original" "$before" "$new"

# An image from before the files: no file is written, and the app reads .env as before.
make_install files-old-image files
INIT_STATUS=3 sh "$case_dir/rotate-key.sh" > "$temporary/output" 2>&1
[ "$(key_of)" = "$(cat "$RECEIVED")" ]
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.volume" ]
if grep -q ' SECRET_FILES_KEY init ' "$CALLS"; then echo 'Wrote a key file the image never reads' >&2; exit 1; fi
files_leaks "$original" "$(cat "$RECEIVED")"
echo 'PASS: key rotation order, fenced entrypoint bypass, database wait, durable retry state, definite refusals, exit 4 clearing uncertainty, uncertain failures, resume, no key on a command line; the key file follows .env through a crash at each step, and an init that cannot run leaves the app on .env.'
