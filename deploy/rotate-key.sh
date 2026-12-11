#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# ./rotate-key.sh   Replace APP_ENCRYPTION_KEY (deploy/README.md, "Rotating the encryption key"): stop the app,
#                   re-encrypt every stored secret with a new key, write that key to .env and then to its file in the
#                   secrets volume, and start the app with it. Until it finishes, both keys stay in
#                   .rotate-key.inflight; run it again to finish an interrupted one.
# The exit trap calls cleanup and what it uses, which shellcheck reads as unreachable.
# shellcheck disable=SC2317
set -eu
umask 077
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# Bootstrap recovery must stay self-contained: this script and lib.sh may be different generations.
# Keep this protocol in sync with update.sh; take the lock before reading or restoring host files.
[ "$(id -u)" -eq 0 ] || { echo 'Run rotate-key.sh as root.' >&2; exit 1; }
[ -f "$ROOT/.env" ] || { echo 'Missing installation .env.' >&2; exit 1; }
exec 9>"$ROOT/.update.lock"
flock -n 9 || { echo 'An update, key rotation or installer run is running; run this again once it finishes. Nothing was changed.' >&2; exit 1; }
# An update whose updater updated itself stopped before it finished; only update.sh puts the old update.sh and lib.sh back.
[ ! -d "$ROOT/.host-self-update" ] || { echo 'An update stopped before it finished. Run ./update.sh with no arguments, which recovers it before showing its usage, then run this again. Nothing was changed.' >&2; exit 1; }
bootstrap_recover() {
  [ -d "$ROOT/.host-update" ] || return 0
  [ -s "$ROOT/.host-update/target" ] && [ -d "$ROOT/.host-update/before/files" ] || return 1
  bootstrap_units=${SYSTEMD_UNIT_DIR:-/etc/systemd/system}
  bootstrap_pin=$(awk 'index($0, "APP_IMAGE=") == 1 { value=substr($0, 11) } END { print value }' "$ROOT/.env") || return 1
  bootstrap_restored=false
  if [ "$bootstrap_pin" != "$(cat "$ROOT/.host-update/target")" ]; then
    echo 'Restoring host files from the unfinished update.' >&2
    for bootstrap_file in update.sh lib.sh rotate-key.sh restore.sh systemd/plaingym-update.service systemd/plaingym-update.timer; do
      bootstrap_dest="$ROOT/$bootstrap_file"
      if [ -f "$ROOT/.host-update/before/files/$bootstrap_file" ]; then
        case "$bootstrap_file" in update.sh|rotate-key.sh|restore.sh) bootstrap_mode=0700 ;; *) bootstrap_mode=0644 ;; esac
        mkdir -p "$(dirname "$bootstrap_dest")" || return 1
        install -m "$bootstrap_mode" "$ROOT/.host-update/before/files/$bootstrap_file" "$bootstrap_dest.host-next" || return 1
        mv -f "$bootstrap_dest.host-next" "$bootstrap_dest" || return 1
      else rm -f "$bootstrap_dest" || return 1; fi
    done
    for bootstrap_unit in plaingym-update.service plaingym-update.timer; do
      bootstrap_dest="$bootstrap_units/$bootstrap_unit"
      if [ -f "$ROOT/.host-update/before/units/$bootstrap_unit" ]; then
        mkdir -p "$bootstrap_units" || return 1
        install -m 0644 "$ROOT/.host-update/before/units/$bootstrap_unit" "$bootstrap_dest.host-next" || return 1
        mv -f "$bootstrap_dest.host-next" "$bootstrap_dest" || return 1
      else rm -f "$bootstrap_dest" || return 1; fi
    done
    sync -f "$ROOT" "$bootstrap_units" || return 1
    systemctl daemon-reload || return 1
    bootstrap_restored=true
  fi
  sync -f "$ROOT" "$bootstrap_units" || return 1
  bootstrap_retired=$(mktemp -d "$ROOT/.host-retired.XXXXXX") || return 1
  mv "$ROOT/.host-update" "$bootstrap_retired/transaction" || return 1
  sync -f "$ROOT" || return 1
  rm -rf -- "$bootstrap_retired" || return 1
}
bootstrap_recover || { echo 'Host file recovery failed; run update.sh again to retry it.' >&2; exit 1; }
if [ "${bootstrap_restored:-false}" = true ]; then exec sh "$ROOT/rotate-key.sh" "$@" 9>&-; fi
# shellcheck source=deploy/lib.sh
. "$ROOT/lib.sh"
[ "$(id -u)" -eq 0 ] || fail 'Run rotate-key.sh as root.'
[ "$#" -eq 0 ] || fail 'Usage: ./rotate-key.sh'
[ -f "$ROOT/.env" ] || fail 'Missing installation .env.'
INFLIGHT="$ROOT/.rotate-key.inflight"
valid_key() { printf '%s\n' "$1" | grep -Eq '^[a-fA-F0-9]{64}$'; }
inflight_value() { # KEY
  awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$INFLIGHT"
}
host_recover || fail 'Could not recover host files from an interrupted update.'

stopped=false
switched=false
interrupted=false
may_have_committed=false
write_inflight() { # MAY_HAVE_COMMITTED; replace atomically and durably before changing the in-memory state.
  printf 'old=%s\nnew=%s\nmay_have_committed=%s\n' "$old" "$new" "$1" > "$INFLIGHT.next"
  mv "$INFLIGHT.next" "$INFLIGHT"
  sync
}
restore_connect() {
  # As the maintenance role (the database owner), grants CONNECT back to app only; PUBLIC stays revoked as in bootstrap.
  # Like the rotation, a one-off that bypasses the entrypoint, whose app-role check cannot connect under the fence.
  compose run --rm --no-deps -T --entrypoint node app /app/maintenance.mjs restore-connect </dev/null
}
require_single_gym() {
  # On a multi-gym install the app service doesn't hold the maintenance role, so the one-offs could only fail, after the
  # app was stopped. Read what they would get from a one-off of that service: its settings may come from any Compose or
  # environment file, and the app may be stopped. Exit 10 is this check's own.
  install_status=0
  # shellcheck disable=SC2016
  # The maintenance URL may also come from MAINTENANCE_PASSWORD_FILE, which the image builds it from (secret files).
  compose run --rm --no-deps -T --entrypoint sh app -c 'if [ "${TENANCY:-}" = multi ] || { [ -z "${MAINTENANCE_DATABASE_URL:-}" ] && [ -z "${MAINTENANCE_PASSWORD_FILE:-}" ]; }; then exit 10; fi' </dev/null || install_status=$?
  case "$install_status" in
    0) ;;
    10) fail 'rotate-key.sh is for single-gym installs, and the app service here runs TENANCY=multi or has neither MAINTENANCE_DATABASE_URL nor MAINTENANCE_PASSWORD_FILE. This run changed nothing; deploy/README.md, "Rotating the encryption key", has the commands to run instead.' ;;
    *) fail 'Could not check the app service in a one-off container (reason above). This run changed nothing; run this again once that is fixed.' ;;
  esac
}
wait_for_database() {
  # The one-off below skips the entrypoint's database wait, so a database still starting would read as an
  # uncertain failure: wait here, before an attempt is recorded as one that may commit.
  tries=0
  # shellcheck disable=SC2016
  until compose exec -T postgres sh -c 'exec pg_isready -q -h 127.0.0.1 -U postgres -d "$POSTGRES_DB"' </dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    sleep 1
  done
}
cleanup() {
  exit_status=$?
  trap - EXIT HUP INT TERM
  unset NEW_APP_ENCRYPTION_KEY
  if [ "$exit_status" -ne 0 ] && [ "$stopped" = true ] && [ "$switched" = false ]; then
    if [ "$interrupted" = true ]; then
      echo 'Interrupted. The app stays stopped; run ./rotate-key.sh again to finish the key rotation.' >&2
    elif [ "$may_have_committed" = true ]; then
      # A previous or current attempt may have committed pages: the old key is unsafe for startup.
      echo 'Stored secrets may use the new key, but .env was not updated (reason above). The app stays stopped; run ./rotate-key.sh again to finish.' >&2
    else
      # Every attempt so far was definitely refused before committing any pages.
      echo 'The key rotation did not finish (reason above). Restarting the app with the current key; run ./rotate-key.sh again to finish.' >&2
      if restore_connect; then
        compose up -d --no-deps --pull never --wait --wait-timeout 90 app || echo 'The app did not restart; run ./rotate-key.sh again.' >&2
      else
        echo 'CONNECT could not be restored. The app stays stopped; run ./rotate-key.sh again.' >&2
      fi
    fi
  fi
  exit "$exit_status"
}
trap cleanup EXIT
trap 'interrupted=true; exit 130' HUP INT TERM

current=$(read_env APP_ENCRYPTION_KEY)
if [ -f "$INFLIGHT" ]; then
  old=$(inflight_value old)
  new=$(inflight_value new)
  { valid_key "$old" && valid_key "$new"; } || fail ".rotate-key.inflight is damaged. Keep it and .env, and don't run this again; see deploy/README.md, \"Rotating the encryption key\"."
  [ "$current" = "$old" ] || [ "$current" = "$new" ] || fail 'APP_ENCRYPTION_KEY in .env is neither key of the interrupted rotation in .rotate-key.inflight. Nothing was changed.'
  # Markers from older scripts have no state line: they may describe a partial rewrite.
  case "$(inflight_value may_have_committed)" in
    false) may_have_committed=false ;;
    *) may_have_committed=true ;;
  esac
  require_single_gym
  echo 'Finishing the interrupted key rotation.'
else
  valid_key "$current" || fail 'APP_ENCRYPTION_KEY in .env is not 64 hex characters. Nothing was changed.'
  compose ps --status running --services | grep -qx app || fail 'The app must be running before a key rotation. Nothing was changed.'
  require_single_gym
  old=$current
  new=$(openssl rand -hex 32)
  # Both keys are on disk before any secret is written with the new one.
  write_inflight false
fi

wait_for_database || fail 'PostgreSQL is not accepting connections (see docker compose ps postgres). This run changed nothing; run this again once it is.'
# The secret files (deploy/README.md, "Secret files"): checked against .env before the app stops, so every container
# below reads its key from .env alone unless the key's file equals it. A run cut short after .env named the new key
# left the old key in the file, so that check fails until the file is written below. The key's file is written only
# after the files were checked or the init refused them (status 0 or 1): an init that couldn't run (2) has already
# removed secret-files.yaml, and the app then starts on .env alone.
files_status=0
secret_files_sync "$(read_env APP_IMAGE)" || files_status=$?
case "$files_status" in 0|1) key_file=true ;; *) key_file=false ;; esac
if [ "$current" = "$old" ]; then
  stopped=true
  compose stop app
  # Bypass the image entrypoint: its app-role check cannot connect under a retained fence. This image already ran
  # on this install, so no startup wait/resume/migrate is needed; rotate-key checks the restore gate itself.
  previously_committed=$may_have_committed
  # A killed host or an unclassified command failure must leave durable evidence that pages may have committed.
  write_inflight true
  may_have_committed=true
  rotation_status=0
  # Both keys reach the one-off container through the environment, never a command line, and only this one gets
  # the new key: the restore-connect one-off in cleanup runs without it.
  # Exported, not a prefix assignment: POSIX leaves unspecified whether one reaches a shell function's commands.
  export NEW_APP_ENCRYPTION_KEY="$new"
  compose run --rm --no-deps -T --entrypoint node -e NEW_APP_ENCRYPTION_KEY app /app/maintenance.mjs rotate-key || rotation_status=$?
  unset NEW_APP_ENCRYPTION_KEY
  if [ "$rotation_status" -ne 0 ]; then
    # Exit 3 proves only that this attempt changed nothing, so it cannot clear an earlier attempt's uncertainty.
    # Exit 4 also found no stored value under the new key: no attempt, earlier ones included, committed a page.
    if [ "$rotation_status" -eq 4 ] || { [ "$rotation_status" -eq 3 ] && [ "$previously_committed" = false ]; }; then
      write_inflight false
      may_have_committed=false
    fi
    fail 'The key rotation failed (reason above); rerun with the same keys in .rotate-key.inflight.'
  fi
  # Every stored secret now opens with the new key: only then does .env name it. env_install checks every other line,
  # and the new file must name the whole new key, so a write cut short in the key's own line never replaces .env.
  { awk -v key="$new" 'BEGIN { found=0 } /^APP_ENCRYPTION_KEY=/ { print "APP_ENCRYPTION_KEY=" key; found=1; next } { print } END { if (!found) print "APP_ENCRYPTION_KEY=" key }' "$ROOT/.env" > "$ROOT/.env.next" \
    && [ "$(read_env APP_ENCRYPTION_KEY "$ROOT/.env.next")" = "$new" ] \
    && env_install "$ROOT/.env.next" APP_ENCRYPTION_KEY; } \
    || { rm -f "$ROOT/.env.next"; fail 'Could not write the new key to .env (is the disk full?); rerun with the same keys in .rotate-key.inflight.'; }
  sync
  switched=true
fi
# The key's file follows .env, inside the same recovery: until it names the new key, .rotate-key.inflight keeps both
# keys, the app stays stopped, and the next run writes it again. Then the files are checked again, and the app reads
# them from its start below.
if [ "$key_file" = true ]; then
  secret_key_file "$new" \
    || fail 'The stored secrets and .env use the new key, but its file in the secrets volume could not be written (reason above). The app stays stopped; run ./rotate-key.sh again.'
  secret_files_sync "$(read_env APP_IMAGE)" || true
elif [ "$files_status" -eq 2 ]; then
  rm -f "$ROOT/secret-files.yaml"
  echo 'The init could not run to check the secret files (reason above), so the app starts with the new key from .env alone and its file in the secrets volume keeps what it held. Fix that reason, then run ./rotate-key.sh again to write the file. See deploy/README.md, "Secret files".' >&2
fi
# Idempotent even after a crash between the .env rename and this grant.
restore_connect || fail 'CONNECT could not be restored. Run ./rotate-key.sh again.'
# Recreated from .env, the app starts with the new key.
compose up -d --no-deps --pull never --wait --wait-timeout 90 app \
  || fail 'The stored secrets and .env use the new key, but the app did not start. Check its log (docker compose logs app), then run ./rotate-key.sh again.'
compose exec -T app node /app/deploy/healthcheck.mjs \
  || fail 'The stored secrets and .env use the new key, but the app is not healthy. Check its log (docker compose logs app), then run ./rotate-key.sh again.'
rm -f "$INFLIGHT"
echo 'APP_ENCRYPTION_KEY was replaced, and the app runs with the new key. Keep a copy of the new .env somewhere safe: backups taken from now on carry the new key.'
