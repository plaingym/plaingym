#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# ./update.sh IMAGE           Update to an explicit image, run by the owner (deploy/README.md, "Updates and recovery").
# ./update.sh --unsigned IMAGE The same for an image with no release version label, which has no signature to check.
# ./update.sh --patch [--now] The nightly timer's run: install the newest signed patch release of the running minor
#                             version, once a night in the three hours from the start hour the owner picks in
#                             Settings → Updates (default 02:00–05:00), in the gym's timezone (--now: at once). With
#                             UPDATE_CHANNEL=nightly: the newest newer release or nightly prerelease of the running
#                             major whose migrations are the running image's. Whatever it did about the app, a run in
#                             that window ends with a restart of the server when an Ubuntu security update needs one,
#                             at most once a night (SERVER_RESTART=off in .env turns that off; never with --now).
# ./update.sh --request       The updater container's run for Update now (deploy/README.md, "The updater sidecar"):
#                             install the version an owner asked for in Settings → Updates, as an update by hand does,
#                             only when its signed release lists it, it is newer than the running version and its
#                             signed rollback floor covers the running version; every outcome is reported to the app.
# Before taking a signed release whose version label, manifest format or host_format is newer than it understands, the
# updater updates itself from that release (self_update) and runs again as the release's own update.sh.
# The exit trap calls cleanup and what it uses, which shellcheck reads as unreachable.
# shellcheck disable=SC2317,SC2329
set -eu
umask 077
# Where this script runs from, with its lib.sh and the release signing keys beside it: the install folder (ROOT) on an
# installer install. The updater container runs its image's copies instead and names the install folder in
# PLAINGYM_INSTALL_ROOT (updater/updater.sh). It then runs and trusts no script or key in that folder, and writes none.
SCRIPTS=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ROOT=${PLAINGYM_INSTALL_ROOT:-$SCRIPTS}
own_scripts=false
[ -z "${PLAINGYM_INSTALL_ROOT:-}" ] || own_scripts=true
# Bootstrap recovery must stay self-contained: this script and lib.sh may be different generations.
# Keep this protocol in sync with rotate-key.sh; take the lock before reading or restoring host files.
[ "$(id -u)" -eq 0 ] || { echo 'Run update.sh as root.' >&2; exit 1; }
[ -f "$ROOT/.env" ] || { echo 'Missing installation .env.' >&2; exit 1; }
# An updater that updated itself (self_update below) runs the new update.sh with the update lock still held on fd 9 and
# its release in PLAINGYM_SELF_UPDATE; that run keeps the lock instead of opening it again.
self_label=${PLAINGYM_SELF_UPDATE:-}
# Set by updater_retry for the update.sh it hands over to: the exit status and the result line of the night's run, which
# has reported already. That update.sh then only moves the updater (below, "The updater's own move").
night_status=${PLAINGYM_NIGHT_STATUS:-}
night_result=${PLAINGYM_NIGHT_RESULT:-}
unset PLAINGYM_SELF_UPDATE PLAINGYM_NIGHT_STATUS PLAINGYM_NIGHT_RESULT
case "$night_status" in *[!0-9]*|????*) night_status= ;; esac
# Compare resolved paths: ROOT keeps any symbolic link in the install's path, and /proc never does.
self_lock_fd=$(readlink "/proc/$$/fd/9" 2>/dev/null || true)
if [ -z "$self_label" ] || [ -z "$self_lock_fd" ] || [ "$self_lock_fd" != "$(readlink -f "$ROOT/.update.lock" 2>/dev/null || true)" ]; then
  exec 9>"$ROOT/.update.lock"
fi
# A scheduled run that finds the lock taken does nothing. The updater sidecar sets UPDATE_BUSY_STATUS, the status such a
# run exits with, so it tries its nightly run again soon instead of an hour later (updater/updater.sh); else it's 0.
busy_status=${UPDATE_BUSY_STATUS:-0}
case "$busy_status" in ''|*[!0-9]*|???*) busy_status=0 ;; esac
flock -n 9 || { case "${1:-}" in --patch|--request) echo 'Another update is running; this run does nothing.'; exit "$busy_status" ;; esac; echo 'An update, key rotation or installer run is running.' >&2; exit 1; }
# self_update keeps the install's update.sh and lib.sh in .host-self-update until the update the new update.sh runs
# finishes; the run it started, and only that one, owns it (self_journal). Any other run finds an unfinished one: the
# kept pair goes back unless that update changed the app's pin in .env, and the restored update.sh runs. Like
# bootstrap_recover, this uses nothing from lib.sh, which may be the other generation.
self_journal=false
self_restored=false
self_settle() {
  for self_leftover in "$ROOT"/.host-self-prepare.* "$ROOT"/.host-self-retired.*; do
    [ ! -d "$self_leftover" ] || rm -rf -- "$self_leftover" || return 1
  done
  [ -d "$ROOT/.host-self-update" ] || return 0
  [ -s "$ROOT/.host-self-update/pin" ] && [ -f "$ROOT/.host-self-update/before/files/update.sh" ] \
    && [ -f "$ROOT/.host-self-update/before/files/lib.sh" ] || return 1
  self_pin=$(awk 'index($0, "APP_IMAGE=") == 1 { value=substr($0, 11) } END { print value }' "$ROOT/.env") || return 1
  if [ "$self_pin" = "$(cat "$ROOT/.host-self-update/pin")" ]; then
    echo 'Restoring update.sh and lib.sh from before the updater updated itself.' >&2
    for self_file in lib.sh update.sh; do
      self_mode=0644; [ "$self_file" != update.sh ] || self_mode=0700
      install -m "$self_mode" "$ROOT/.host-self-update/before/files/$self_file" "$ROOT/$self_file.host-next" || return 1
      mv -f "$ROOT/$self_file.host-next" "$ROOT/$self_file" || return 1
    done
    self_restored=true
  fi
  sync -f "$ROOT" || return 1
  self_retired=$(mktemp -d "$ROOT/.host-self-retired.XXXXXX") || return 1
  mv "$ROOT/.host-self-update" "$self_retired/journal" || return 1
  sync -f "$ROOT" || return 1
  rm -rf -- "$self_retired"
}
# Whether this run is the one an updater that updated itself started.
self_updated=false
if [ "$own_scripts" = true ]; then
  # A run of the updater container's own scripts installs no host files, so it has no journal of them. One here is from
  # an earlier release's updater, which ran the folder's scripts: it goes, and nothing it kept is put back or run.
  for self_leftover in "$ROOT"/.host-update "$ROOT"/.host-self-update "$ROOT"/.host-prepare.* "$ROOT"/.host-retired.* \
    "$ROOT"/.host-self-prepare.* "$ROOT"/.host-self-retired.*; do
    { [ ! -e "$self_leftover" ] && [ ! -L "$self_leftover" ]; } || rm -rf -- "$self_leftover" \
      || { echo "Could not remove $self_leftover." >&2; exit 1; }
  done
  [ -z "$self_label" ] || self_updated=true
elif [ -n "$self_label" ] && [ -d "$ROOT/.host-self-update" ] && [ "$self_label" = "$(cat "$ROOT/.host-self-update/label" 2>/dev/null || true)" ]; then
  self_journal=true
  self_updated=true
  # Until the update's own exit handler takes over, an early exit settles the journal too.
  self_exit() {
    self_status=$?
    trap - EXIT
    self_settle || { echo 'Restoring update.sh and lib.sh failed; run update.sh again to retry it.' >&2; self_status=1; }
    exit "$self_status"
  }
  trap self_exit EXIT
else
  self_settle || { echo 'Restoring update.sh and lib.sh failed; run update.sh again to retry it.' >&2; exit 1; }
  if [ "$self_restored" = true ]; then exec sh "$ROOT/update.sh" "$@" 9>&-; fi
fi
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
if [ "${bootstrap_restored:-false}" = true ]; then exec sh "$ROOT/update.sh" "$@" 9>&-; fi
# shellcheck source=deploy/lib.sh
. "$SCRIPTS/lib.sh"
[ "$(id -u)" -eq 0 ] || fail 'Run update.sh as root.'
[ -f "$ROOT/.env" ] || fail 'Missing installation .env.'
# PostgreSQL, Caddy and the tunnel run the images .env names, except where a call below passes a new one.
unset POSTGRES_IMAGE CADDY_IMAGE TUNNEL_IMAGE
usage='Usage: ./update.sh [--unsigned] IMAGE (explicit semver tag or sha256 digest) | ./update.sh --patch [--now] | ./update.sh --rollback | ./update.sh --request'
patch=false
now=false
requested_rollback=false
# Update now: the version comes from the app, and every outcome goes back to it.
owner_request=false
# Set when this run settles the attempt record an update by hand left: its result carries that update's label.
settled_by_hand=false
# --unsigned allows only an image with no release version label; a labelled image is always verified.
unsigned=false
request=
case "$#:${1:-}:${2:-}" in
  1:--rollback:) requested_rollback=true ;;
  1:--request:) owner_request=true ;;
  1:--patch:) patch=true ;;
  2:--patch:--now) patch=true; now=true ;;
  2:--unsigned:-*) fail "$usage" ;;
  2:--unsigned:*) unsigned=true; request=$2; valid_image "$2" || fail 'Use an explicit semver tag or sha256 digest.' ;;
  1:-*) fail "$usage" ;;
  1:*) request=$1; valid_image "$1" || fail 'Use an explicit semver tag or sha256 digest.' ;;
  *) fail "$usage" ;;
esac
current=$(read_env APP_IMAGE)
# The install's update channel (lib.sh, update_channel). An invalid one stops an update or a nightly run before it
# changes anything; recovering an interrupted run and --rollback still work. On the nightly channel, the versions this
# updater installs and records include nightly prereleases; the state it wrote itself (a recovery, an interrupted run,
# a recorded floor) reads back on either channel, so an install can leave the nightly channel and update by hand.
channel=$(update_channel) || channel=invalid
published=valid_version
[ "$channel" != nightly ] || published=valid_published_version
nightly_refusal='Nightly prereleases need UPDATE_CHANNEL=nightly. See docs/update-reference.md#nightly-prereleases. Nothing was changed.'
STATE="$ROOT/auto-update.state"
PENDING="$ROOT/auto-update.result"
NOTICES="$ROOT/auto-update.notices"
INFLIGHT="$ROOT/.auto-update.inflight"
ATTEMPT="$ROOT/.schema-attempt"
RECOVERY="$ROOT/.schema-recovery"
# Exists exactly while PostgreSQL, Caddy or the tunnel may run another image than .env names; the next run starts those
# first. It says `tunnel` once the tunnel's container is being moved (infrastructure_restore).
INFRA="$ROOT/.infrastructure-update"
recovery_version=
work=
host_source=
# After this updater updated itself, the host files from before it did are the generation an update replaces (lib.sh,
# host_apply), so a failed update or a later --rollback puts the old update.sh and lib.sh back.
host_before=
[ "$self_journal" = false ] || host_before="$ROOT/.host-self-update/before"
# A requested update fails; the nightly patch run and the updater container's check for Update now have nothing to do.
rotation_check() {
  [ -f "$ROOT/.rotate-key.inflight" ] || return 0
  message='Key rotation is unfinished; update skipped. Rerun rotate-key.sh before updating.'
  [ "$patch" = true ] || [ "$owner_request" = true ] || fail "$message"
  echo "$message"
  exit 0
}
target_floor=-
snapshot=-
target_id=
history_started=false
snapshot_file=

# --- Swapping the app image, shared by both paths ---------------------------------------------------------
# `stage` says how far a swap got, so the exit handler knows what to undo and the patch path what to report.
stage=none
stopped=false
was_running=false
changed=false
interrupted=false
previous_id=
swap_pin=
attempt_end=failed
# When the app went down for the swap (or, in a run that only settles an earlier attempt, this run's start), and whether
# an earlier automatic run already reported that attempt's failed rollback (patch_finish).
down_since=-
attempt_reported=false
# The PostgreSQL, Caddy and tunnel images this update moves to (infrastructure_plan), the IDs of the images they
# replace, whether the tunnel's container ran before the update (only then is it started on its new image), and whether
# any service was started on its new image. infra_step names the service being started and checked on its new image
# (postgres, caddy or tunnel), and is empty otherwise, so a failure there reports infrastructure_failed.
infra_postgres=
infra_caddy=
infra_tunnel=
infra_postgres_before=
infra_caddy_before=
infra_tunnel_before=
infra_tunnel_running=false
infra_started=false
# Whether that container was in a restart loop, so it is started on its new image but not checked there.
infra_tunnel_restarting=false
# The updater image this update moves the updater sidecar to (updater_plan), or nothing, and whether this run pulled it.
updater_next=
updater_fresh=false
# Whether a nightly run got far enough that its result leaves the app on its release (finish then retries the updater's
# move, updater_retry), and whether that retry pinned the image the exit handler moves the updater to.
updater_retry_ready=false
updater_retried=false
# Whether a nightly run knows the gym's timezone and window, so its end may restart the server (server_restart_due).
restart_ready=false
restarting=false
# The journal line of this run's own result (queue_result), which the updater's move keeps for the moved updater's log.
run_result=
infra_step=
recovery_notice() {
  # The versions come from the record, which also names them when the in-flight marker beside it doesn't.
  recovered_version=$(cut -f2 "$RECOVERY")
  failed_version=$(cut -f3 "$RECOVERY")
  restore_snapshot=$(cut -f6 "$RECOVERY")
  echo "The failed update changed the database, and $recovered_version can't run on it. Retry $failed_version with ./update.sh IMAGE, or update to a newer compatible signed release. To go back, restore pre-upgrade snapshot $restore_snapshot; see docs/restoring.md." >&2
}
# Stop the target before comparing migrations. An unchanged attempt never counts towards the floor.
settle_attempt() {
  [ -f "$ATTEMPT" ] || return 0
  compose stop app || true
  state=$(schema_state)
  if [ -z "$state" ]; then
    echo "The database can't be read, so $from_version stays stopped. Once PostgreSQL is running, run update.sh again." >&2
    return 1
  fi
  if [ "$state" != "$(cut -f1 "$ATTEMPT")" ]; then
    rm -f "$ROOT/schema-compatibility.yaml.before"
    if version_at_least "$from_version" "$(schema_floor)"; then rm -f "$ATTEMPT"; return 0; fi
    if [ -f "$RECOVERY" ]; then
      # A later migration changes the recovery release, but its snapshot is already past the original boundary.
      restore_snapshot=$(cut -f6 "$RECOVERY")
      # Checked here, where set -e is off inside rollback: a write cut short (empty, or missing the snapshot that ends
      # the line) never replaces the record.
      if awk -F '\t' -v snapshot="$restore_snapshot" 'BEGIN { OFS="\t" } { $6=snapshot; print }' "$ATTEMPT" > "$RECOVERY.next" \
        && [ -s "$RECOVERY.next" ] && [ "$(cut -f6 "$RECOVERY.next")" = "$restore_snapshot" ] \
        && mv "$RECOVERY.next" "$RECOVERY"; then
        rm -f "$ATTEMPT"
      else
        rm -f "$RECOVERY.next"
        echo "Could not write the schema recovery record (is the disk full?), so $from_version stays stopped. Free some space and run update.sh again." >&2
        return 1
      fi
    else
      mv "$ATTEMPT" "$RECOVERY"
    fi
    recovery_notice
    return 1
  fi
  # Keep the attempt when .env can't be rewritten, so the next run settles it again.
  restore_schema_guard || { echo "Could not rewrite .env (is the disk full?), so $from_version stays stopped. Free some space and run update.sh again." >&2; return 1; }
  rm -f "$ATTEMPT"
  attempt_end=abandoned
  target_floor=-
}
infrastructure_restore() ( # PostgreSQL, Caddy and a tunnel being moved, on the images .env names.
  # A call that failed under set -e leaves its APP_IMAGE=, POSTGRES_IMAGE=, CADDY_IMAGE= or TUNNEL_IMAGE= in the exit
  # handler's environment; here every value comes from .env.
  unset APP_IMAGE POSTGRES_IMAGE CADDY_IMAGE TUNNEL_IMAGE
  compose up -d --no-deps --pull never --wait --wait-timeout 120 postgres caddy || return 1
  # Naming the tunnel starts it, even in a route its profile leaves off. So only the tunnel's container an update was
  # moving (the marker says so) is named, and only while the project has it. In its own call: the app needs PostgreSQL
  # and Caddy, never the tunnel, so a tunnel that doesn't start is reported and holds nothing back. The marker stays for
  # it, so the next run tries it again; else it goes.
  if grep -qx tunnel "$INFRA" 2>/dev/null && [ -n "$(compose ps -a -q tunnel 2>/dev/null)" ] \
    && ! compose up -d --no-deps --pull never --wait --wait-timeout 30 tunnel; then
    echo "The tunnel did not start on the image .env names; PostgreSQL, Caddy and the app don't wait for it, and the updater's next run tries it again. Read the tunnel container's log." >&2
    return 0
  fi
  rm -f "$INFRA" || true
)
rollback() {
  # PostgreSQL first, so the attempt can be settled and the previous app started against the image .env names.
  if [ "$infra_started" = true ]; then
    compose stop app || true
    if ! infrastructure_restore; then
      echo 'Could not start PostgreSQL and Caddy on their previous images.' >&2
      return 1
    fi
    infra_started=false
  fi
  settle_attempt || return 1
  # A recovery retry that changed nothing still cannot restart code below the already-migrated floor.
  if [ -f "$RECOVERY" ]; then
    recovery_notice
    return 1
  fi
  APP_IMAGE="$previous_id" compose up -d --no-deps --pull never --wait --wait-timeout 90 app && return 0
  # An own Compose file that broke since the last start would keep the previous version down too: try once without.
  [ -n "$(owner_compose_files)" ] || return 1
  echo "The previous version didn't start with this install's own Compose files, so it starts without them. Fix them, then run sudo docker compose up -d." >&2
  OWN_COMPOSE_FILES=off APP_IMAGE="$previous_id" compose up -d --no-deps --pull never --wait --wait-timeout 90 app
}
cleanup() {
  exit_status=$?
  trap - EXIT HUP INT TERM
  # The rename of .env commits both the image and its host files, even if a signal arrived immediately after it.
  if { [ "$changed" = true ] || [ "$stage" = finished ]; } && [ "$(read_env APP_IMAGE)" = "$swap_pin" ]; then
    changed=false; stopped=false; stage=finished
    rm -f "$ATTEMPT" "$RECOVERY" "$ROOT/schema-compatibility.yaml.before" "$INFRA"
    infra_started=false
    exit_status=0
  fi
  # Restore before rollback uses Compose or any other release-owned file. Leave the journal for a retry on failure.
  if ! host_recover; then echo 'Host file recovery failed; run update.sh again to retry it.' >&2; exit_status=1; fi
  if [ "$self_journal" = true ] && ! self_settle; then
    echo 'Restoring update.sh and lib.sh failed; run update.sh again to retry it.' >&2; exit_status=1
  fi
  outcome=unchanged
  if [ "$exit_status" -ne 0 ] && [ "$changed" = true ]; then
    if [ "$requested_rollback" = true ]; then echo 'Rollback failed; restarting the original image.' >&2
    elif [ -f "$RECOVERY" ]; then echo 'Update failed; the previous version stays stopped.' >&2
    else echo 'Update failed; restarting the previous image.' >&2; fi
    if rollback; then outcome=rolled_back; else outcome=rollback_failed; exit_status=1; fi
  elif [ "$stopped" = true ] && [ "$was_running" = true ]; then
    if rollback; then outcome=restarted; else outcome=rollback_failed; exit_status=1; fi
  fi
  # Update now reports how its swap ended as the nightly run does, so the app's request ends with it.
  if { [ "$patch" = true ] || [ "$owner_request" = true ]; } && [ "$stage" != none ]; then patch_finish; fi
  if [ "$history_started" = true ]; then
    if [ "$stage" = finished ]; then
      history_outcome=update
      [ "$requested_rollback" = false ] || history_outcome=rollback
      history_record "$to_version" "$target_id" "$history_outcome" "$target_floor" "$snapshot"
      # An update by hand to a release shows on System health at once, as a rollback does.
      if [ "$requested_rollback" = true ]; then report updated -
      elif [ "$patch" = false ] && [ "$owner_request" = false ] && valid_published_version "$from_version" && "$published" "$to_version"; then report updated -; fi
      # After the update's own row, so its image tops the rollback stack.
      if [ "$requested_rollback" = false ]; then
        prune_images || true; prune_host_history || true
        infrastructure_prune "$infra_postgres" "$infra_postgres_before"
        infrastructure_prune "$infra_caddy" "$infra_caddy_before"
        infrastructure_prune "$infra_tunnel" "$infra_tunnel_before"
        prune_infrastructure_pulled || true
      fi
    else
      history_record "$to_version" "$target_id" "$attempt_end" "$target_floor" "$snapshot"
      if [ "$outcome" = rolled_back ] || [ "$outcome" = restarted ]; then
        history_record "$from_version" "$previous_id" rollback "$(schema_floor)" "$snapshot"
      fi
    fi
  fi
  if [ "$requested_rollback" = true ] && [ "$stage" != none ] && [ "$stage" != finished ]; then
    if [ "$outcome" = rollback_failed ]; then report failed rollback_failed
    elif [ "$stage" = snapshot ]; then report skipped snapshot_failed
    elif [ "$stage" = startup ]; then report rolled_back startup_failed
    else report rolled_back health_check_failed; fi
  fi
  # Send once, after every result for this run has reached the app.
  send_notices || true
  if server_restart_due; then restarting=true; fi
  [ -z "$work" ] || rm -rf -- "$work"
  [ -z "$snapshot_file" ] || rm -f -- "$snapshot_file"
  # Last: an update, or a nightly run's retry (updater_retry), that pinned a newer updater image moves the updater to it
  # once this run has released the lock.
  if { [ "$stage" = finished ] || [ "$updater_retried" = true ]; } && [ -n "$updater_next" ] && [ "$(read_env UPDATER_IMAGE 2>/dev/null || true)" = "$updater_next" ]; then
    updater_replace_start || echo "Could not start the updater's move to $updater_next; it moves with the project's next start." >&2
  elif [ -n "$updater_next" ] && [ "$updater_fresh" = true ]; then
    # An update that didn't finish leaves no updater image of its own behind.
    remove_image "$(docker image inspect "$updater_next" --format '{{.Id}}' 2>/dev/null || true)" || true
  fi
  # With the update lock still held, so no other update, key rotation or installer run starts before the restart.
  if [ "$restarting" = true ]; then restart_server "$timezone" "$window_start"; fi
  exit "$exit_status"
}
# Whether this run ends with a restart of the server for a security update (lib.sh, restart_due): only a nightly run in
# its window, whatever it did about the app, and only once nothing is left half done and the app says that no restore
# runs. The updater container's runs never do: they don't manage the host. A run that isn't the night's first one checks
# too, so a restart that had to wait for a package install, say, still happens tonight.
server_restart_due() {
  if [ "$restart_ready" = false ] || [ "$now" = true ] || [ "$interrupted" = true ] || [ "$own_scripts" = true ]; then return 1; fi
  restart_due "$timezone" "$window_start" || return 1
  for restart_leftover in "$INFLIGHT" "$ATTEMPT" "$RECOVERY" "$INFRA" "$ROOT/.rotate-key.inflight" "$ROOT/.host-update" "$ROOT/.host-self-update"; do
    if [ -e "$restart_leftover" ]; then restart_waits 'an update or key rotation is unfinished'; return 1; fi
  done
  # Asked again: the night's run may have taken an hour since its first question.
  if ! app_running || ! ask_app; then
    restart_waits "the app doesn't answer, so a restore can't be ruled out"
    return 1
  fi
  if [ "$(value_of "$work/check" restore)" != false ]; then restart_waits 'a restore is in progress'; return 1; fi
  # Snapshots, restores and migrations hold these locks from start to end (packages/db/src/locks.ts).
  # shellcheck disable=SC2016 # Expanded by the database container's shell.
  restart_locks=$(compose exec -T postgres sh -c 'psql -X -U postgres -d "$POSTGRES_DB" -qtAc "$1"' sh \
    "select count(*) from pg_locks where locktype = 'advisory' and classid::bigint = 1886151021 and objid::bigint in (1, 2) and objsubid = 2" 2>/dev/null) || restart_locks=
  case "$restart_locks" in
    0) return 0 ;;
    '') restart_waits "the database doesn't answer, so a backup can't be ruled out" ;;
    *) restart_waits 'a backup or restore is running' ;;
  esac
  return 1
}
# Both snapshot paths bypass the normal entrypoint, which may be why the app cannot start.
# Keep its database checks and verified restore resumption, but never migrate before the snapshot.
maintenance_snapshot() { # KIND
  # shellcheck disable=SC2016
  compose run --rm --no-deps -T --entrypoint sh app -ec '
    /app/deploy/database.sh wait
    /app/deploy/database.sh roles
    node ${PLAINGYM_NODE_FLAGS:-} /app/maintenance.mjs resume
    shift
    exec node ${PLAINGYM_NODE_FLAGS:-} "$@"
  ' snapshot node /app/maintenance.mjs snapshot "$1"
}
# Stop the app, snapshot, start the target, check it, and pin it. The manual path pulls first.
swap_image() { # TARGET
  swap_pin=$1
  # Preserve Compose's own diagnostics: an unavailable daemon or bad file is not a stopped app.
  running_services=$(compose ps --status running --services) || fail 'Could not check whether the app is running; fix the Compose error above and retry.'
  if printf '%s\n' "$running_services" | grep -qx app; then was_running=true; else was_running=false; fi
  if [ "$requested_rollback" = false ] && [ -z "$recovery_version" ]; then
    [ "$was_running" = true ] || fail 'The app must be running before an update.'
  fi
  update_channel_plan || echo 'Could not write update-channel.yaml, so the app may name the stable channel until the next update. See docs/update-reference.md#nightly-prereleases.' >&2
  if [ -z "$recovery_version" ]; then previous_id=$(docker image inspect "$current" --format '{{.Id}}')
  else
    # Host-file history still needs the old image's identity, even when the image itself is gone.
    previous_id=$(awk -F '\t' -v version="$from_version" '$2 == version && $4 ~ /^(install|update|rollback)$/ { image=$3 } END { print image }' "$ROOT/version-history.tsv")
  fi
  if [ "$patch" = false ] && [ "$requested_rollback" = false ] && [ -z "$target_id" ]; then
    stage=pull
    APP_IMAGE="$1" compose pull app
  fi
  # The secret files, checked against .env by the target's own init before anything stops (lib.sh, secret_files_sync):
  # the target reads them, or .env alone when they can't be checked. An image from before them reads .env anyway.
  secret_files_sync "$1" || true
  stage=snapshot
  # From here on a run killed outright leaves the marker, and the next run starts the pinned image first. It holds the
  # versions, when the app stopped, and why it was left (- while the swap runs; see inflight_mark). Update now writes
  # it too: no one watches its run either, so a failed rollback is started again by a later run, as a nightly one's is.
  # Update now's marker has a second line, `request` (its fifth field, which older updaters never read: they read only
  # the first line), so the run that finishes it reports it as Update now's (inflight_kind).
  down_since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if [ "$patch" = true ] || [ "$owner_request" = true ]; then
    { printf '%s %s %s -\n' "$from_version" "$to_version" "$down_since"; [ "$owner_request" = false ] || echo request; } > "$INFLIGHT"
  fi
  stopped=true
  compose stop app
  # One coordinated install snapshot: stored age recipient, encrypted recovery bundle,
  # immutable upload references, multipart retry/abort, retention, and backup_runs.
  # Its own message above says why it failed, such as backups that aren't set up yet (Settings → Integrations).
  snapshot_file=$(mktemp "$ROOT/.snapshot.XXXXXX")
  if [ -n "$recovery_version" ]; then
    # The pinned image is below the floor. Use the recorded compatible image without migrating first.
    recovery_image=$(cut -f4 "$RECOVERY")
    if [ "$(image_version "$recovery_image")" != "$recovery_version" ] || ! version_at_least "$recovery_version" "$(schema_floor)"; then
      fail 'The recovery image is missing or incompatible. Restore the pre-upgrade snapshot; see docs/restoring.md.'
    fi
    # Keep retries out of the two pre-upgrade slots, so they cannot evict the pre-migration restore point.
    APP_IMAGE="$recovery_image" maintenance_snapshot manual > "$snapshot_file" \
      || fail 'The pre-upgrade snapshot failed (reason above). The app stays stopped; retry the recovery update.'
  else
    snapshot_failure='The pre-upgrade snapshot failed (reason above). Nothing was changed; the app stays stopped.'
    [ "$was_running" = false ] || snapshot_failure='The pre-upgrade snapshot failed (reason above). Nothing was changed; the current version is restarting.'
    maintenance_snapshot pre-upgrade > "$snapshot_file" \
      || fail "$snapshot_failure"
  fi
  snapshot_output=$(cat "$snapshot_file")
  rm -f -- "$snapshot_file"
  snapshot_file=
  [ -z "$snapshot_output" ] || printf '%s\n' "$snapshot_output"
  snapshot=$(printf '%s\n' "$snapshot_output" | sed -n 's/^Snapshot: \([a-f0-9-]\{36\}\)$/\1/p' | tail -n 1)
  [ -n "$snapshot" ] || snapshot=-
  target_id=$(docker image inspect "$1" --format '{{.Id}}')
  if "$published" "$to_version" && "$published" "$target_floor" && [ "$requested_rollback" = false ]; then
    effective_floor=$(schema_floor)
    if [ -z "$effective_floor" ] || version_at_least "$target_floor" "$effective_floor"; then effective_floor=$target_floor; fi
    # Record every manual upgrade, including attempts within the compatibility window. Automatic patches already
    # proved their migrations identical and keep their existing recovery path.
    if [ "$patch" = false ]; then
      schema_before=$(schema_state)
      if [ -z "$schema_before" ]; then
        if [ -n "$recovery_version" ]; then fail "The database's migrations couldn't be read. The app stays stopped; retry the recovery update."
        else fail "The database's migrations couldn't be read. Nothing was changed; the current version is restarting."; fi
      fi
      keep_schema_guard
      printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$schema_before" "$from_version" "$to_version" "$target_id" "$target_floor" "$snapshot" > "$ATTEMPT"
    fi
    schema_snapshot=$snapshot
    [ ! -f "$RECOVERY" ] || schema_snapshot=$(cut -f6 "$RECOVERY")
    # On the nightly channel the floor and release may be nightly prereleases (lib.sh, write_schema_guard). So may the
    # floor alone after the install left that channel: a nightly's floor this updater recorded, which the release
    # (checked above for the channel) still runs on.
    if [ "$channel" = nightly ] || nightly_version "$effective_floor"; then write_schema_guard "$effective_floor" "$to_version" "$schema_snapshot" prerelease
    else write_schema_guard "$effective_floor" "$to_version" "$schema_snapshot"; fi
  fi
  history_record "$to_version" "$target_id" starting "$target_floor" "$snapshot"
  history_started=true
  stopped=false
  changed=true
  stage=startup
  # The snapshot above ran on the old PostgreSQL, and the app is stopped.
  if [ -n "$infra_postgres" ]; then
    # Appended to, here and for Caddy: a tunnel an earlier run left to be tried again stays named in the marker.
    : >> "$INFRA"
    infra_started=true
    infra_step=postgres
    POSTGRES_IMAGE="$infra_postgres" compose up -d --no-deps --pull never --wait --wait-timeout 120 postgres
    infrastructure_database_check || fail "PostgreSQL on $infra_postgres is not major 18 or its collation version differs from the database's; restoring the previous images."
    infra_step=
  fi
  APP_IMAGE="$1" compose up -d --no-deps --pull never --wait --wait-timeout 90 app
  stage=health
  APP_IMAGE="$1" compose exec -T app node /app/deploy/healthcheck.mjs
  # The unattended runs, the nightly one and Update now, wait for the start to settle; an update by hand doesn't.
  if [ "$patch" = true ] || [ "$owner_request" = true ]; then settle "$1"; fi
  if [ -n "$infra_caddy" ]; then
    : >> "$INFRA"
    infra_started=true
    infra_step=caddy
    CADDY_IMAGE="$infra_caddy" compose up -d --no-deps --pull never --wait --wait-timeout 60 caddy
    infrastructure_settle caddy || fail "Caddy on $infra_caddy did not keep running; restoring the previous images."
    infra_step=
  fi
  # The tunnel's container last, and only one that ran before the update: naming the service starts it.
  if [ -n "$infra_tunnel" ] && [ "$infra_tunnel_restarting" = true ]; then
    # It didn't keep running before the update either, so nothing it does on the new image fails the update.
    printf 'tunnel\n' > "$INFRA"
    infra_started=true
    TUNNEL_IMAGE="$infra_tunnel" compose up -d --no-deps --pull never tunnel \
      || echo "The tunnel, which kept restarting before the update, did not start on $infra_tunnel either; the update goes on. Read the tunnel container's log." >&2
  elif [ -n "$infra_tunnel" ] && [ "$infra_tunnel_running" = true ]; then
    printf 'tunnel\n' > "$INFRA"
    infra_started=true
    infra_step=tunnel
    TUNNEL_IMAGE="$infra_tunnel" compose up -d --no-deps --pull never --wait --wait-timeout 60 tunnel
    infrastructure_settle tunnel || fail "The tunnel on $infra_tunnel did not keep running; restoring the previous images."
    infra_step=
  fi
  # The updater container's own scripts move with its image (updater_plan): the folder gets no host files.
  if [ -n "$host_source" ] && [ "$own_scripts" = false ]; then host_apply "$host_source" "$1" "$previous_id" || fail 'Could not install the signed host files; restoring the previous copies.'; fi
  # Startup completes migrations before reporting healthy. Publish the pin only afterwards, in one rename with the
  # PostgreSQL, Caddy and tunnel images it ran with (the tunnel's whether or not it runs, so the tunnel route starts the
  # new one) and the updater image the run's end moves the updater to (updater_plan).
  set -- APP_IMAGE
  [ -z "$infra_postgres" ] || set -- "$@" POSTGRES_IMAGE
  [ -z "$infra_caddy" ] || set -- "$@" CADDY_IMAGE
  [ -z "$infra_tunnel" ] || set -- "$@" TUNNEL_IMAGE
  [ -z "$updater_next" ] || set -- "$@" UPDATER_IMAGE
  awk -v image="$swap_pin" -v postgres="$infra_postgres" -v caddy="$infra_caddy" -v tunnel="$infra_tunnel" -v updater="$updater_next" '
    function put(key, value) { if (!(key in done)) print key "=" value; done[key] = 1 }
    /^APP_IMAGE=/ { print "APP_IMAGE=" image; found=1; next }
    postgres != "" && /^POSTGRES_IMAGE=/ { put("POSTGRES_IMAGE", postgres); next }
    caddy != "" && /^CADDY_IMAGE=/ { put("CADDY_IMAGE", caddy); next }
    tunnel != "" && /^TUNNEL_IMAGE=/ { put("TUNNEL_IMAGE", tunnel); next }
    updater != "" && /^UPDATER_IMAGE=/ { put("UPDATER_IMAGE", updater); next }
    { print }
    END {
      if (!found) print "APP_IMAGE=" image
      if (postgres != "") put("POSTGRES_IMAGE", postgres)
      if (caddy != "") put("CADDY_IMAGE", caddy)
      if (tunnel != "") put("TUNNEL_IMAGE", tunnel)
      if (updater != "") put("UPDATER_IMAGE", updater)
    }' "$ROOT/.env" > "$ROOT/.env.next" \
    || { rm -f "$ROOT/.env.next"; fail 'Could not write .env; the update was not applied.'; }
  env_install "$ROOT/.env.next" "$@" || fail 'Could not write .env; the update was not applied.'
  rm -f "$RECOVERY" "$ATTEMPT" "$ROOT/schema-compatibility.yaml.before" "$INFRA"
  infra_started=false
  stage=finished
  changed=false
}
# A healthy start must stay healthy: wait, then check that the same container still runs, healthy and never restarted.
settle() { # TARGET
  container=$(compose ps -q app)
  sleep "${UPDATE_SETTLE_SECONDS:-60}"
  [ "$(compose ps -q app)" = "$container" ] || return 1
  [ "$(docker inspect "$container" --format '{{.State.Health.Status}} {{.RestartCount}}')" = 'healthy 0' ] || return 1
  APP_IMAGE="$1" compose exec -T app node /app/deploy/healthcheck.mjs
}

# --- The update channel the app reads (docs/update-reference.md, "Nightly prereleases") ------------------------------
# The current compose.yaml passes UPDATE_CHANNEL to the app, and an update never writes compose.yaml. On the nightly
# channel, an install whose compose.yaml doesn't pass it gets update-channel.yaml, which passes the .env value, so the
# app's update check and Settings → Updates follow the channel from the app's next start. The file stays when the install
# leaves the channel: it then passes stable. Returns 1 when a file can't be written; that never stops an update.
update_channel_plan() {
  [ "$channel" = nightly ] || return 0
  ! grep -Eq '^[[:space:]]+UPDATE_CHANNEL:' "$ROOT/compose.yaml" || return 0
  if [ ! -f "$ROOT/update-channel.yaml" ]; then
    { update_channel_file > "$ROOT/update-channel.yaml.next" && mv "$ROOT/update-channel.yaml.next" "$ROOT/update-channel.yaml"; } \
      || { rm -f "$ROOT/update-channel.yaml.next"; return 1; }
  fi
  # Ordinary `docker compose` commands load the same files as the updater's explicit -f arguments. Compose loads an
  # override file by default only while COMPOSE_FILE is unset, so the first list names it, as the schema guard does.
  channel_listed=$(read_env COMPOSE_FILE)
  case ":$channel_listed:" in
    *:update-channel.yaml:*) ;;
    *)
      if [ -z "$channel_listed" ]; then
        channel_listed=compose.yaml
        channel_override=$(default_override_file)
        [ -z "$channel_override" ] || channel_listed="$channel_listed:$channel_override"
      fi
      { awk '!/^COMPOSE_FILE=/' "$ROOT/.env" > "$ROOT/.env.channel-next" \
        && printf 'COMPOSE_FILE=%s\n' "$channel_listed:update-channel.yaml" >> "$ROOT/.env.channel-next" \
        && env_install "$ROOT/.env.channel-next" COMPOSE_FILE; } \
        || { rm -f "$ROOT/.env.channel-next"; return 1; } ;;
  esac
}

# --- PostgreSQL and Caddy images (docs/update-reference.md, "PostgreSQL and Caddy images") ----------------------------
# An update to a newer signed release moves them to the images its manifest names, and the tunnel of an install whose
# compose.yaml has that service (the one-file Compose install's) too. compose.yaml is never written: the override
# infrastructure-images.yaml reads POSTGRES_IMAGE, CADDY_IMAGE and TUNNEL_IMAGE from .env, which the pin's rename commits.

# How messages name the services an update moves: the tunnel too where compose.yaml has its service.
infrastructure_names() { # CONJUNCTION [ARTICLE]: PostgreSQL and Caddy, or PostgreSQL, Caddy and [the] tunnel
  if [ -n "$(compose_image "$ROOT/compose.yaml" tunnel 2>/dev/null)" ]; then
    printf 'PostgreSQL, Caddy %s %stunnel' "$1" "${2:+$2 }"
  else
    printf 'PostgreSQL %s Caddy' "$1"
  fi
}
own_compose_files() { # Whether this install has Compose files of its own (lib.sh, owner_compose_files).
  # Every Compose call loads them, but infrastructure-images.yaml comes after them and would replace an image they name.
  [ -n "$(owner_compose_files)" ]
}
# Whether an own Compose file names the app's image, which would replace the release every Compose call starts.
own_app_image() {
  own_compose_files || return 1
  own_probe=plaingym-update-probe
  own_images=$(APP_IMAGE=$own_probe compose config --images app 2>/dev/null) || return 1
  # Compose lists the images of the services the app depends on too, in no fixed order.
  [ -n "$own_images" ] && ! printf '%s\n' "$own_images" | grep -qxF -- "$own_probe"
}
# Sets infra_postgres, infra_caddy and infra_tunnel to the images to move to, and pulls and checks them before anything
# stops. Returns 2 when an image can't be pulled, and 1 when one fails its check or the Compose files can't be written.
infrastructure_plan() { # MANIFEST
  infrastructure_pin_notice
  infra_postgres=
  infra_caddy=
  infra_tunnel=
  infra_tunnel_running=false
  infra_tunnel_restarting=false
  [ -n "$(manifest_value "$1" postgres_image)$(manifest_value "$1" tunnel_image)" ] || return 0
  [ -z "$recovery_version" ] || return 0
  # The running version may be a nightly an install that left the nightly channel still runs.
  valid_published_version "$from_version" && "$published" "$to_version" || return 0
  [ "$to_version" != "$from_version" ] && version_at_least "$to_version" "$from_version" || return 0
  if own_compose_files; then
    echo "This install has its own Compose files, so its $(infrastructure_names and) images stay as they are. See docs/update-reference.md."
    return 0
  fi
  infra_services=
  for infra_service in postgres caddy tunnel; do
    infra_base=$(compose_image "$ROOT/compose.yaml" "$infra_service") || infra_base=
    case "$infra_service" in
      postgres) infra_pattern=$postgres_image_pattern; infra_current=$(read_env POSTGRES_IMAGE) ;;
      caddy) infra_pattern=$caddy_image_pattern; infra_current=$(read_env CADDY_IMAGE) ;;
      # Only an install whose compose.yaml has the tunnel's service takes part; others have nothing to move.
      *) [ -n "$infra_base" ] || continue; infra_pattern=$tunnel_image_pattern; infra_current=$(read_env TUNNEL_IMAGE) ;;
    esac
    if ! printf '%s\n' "$infra_base" | grep -Eq "$infra_pattern"; then
      echo "compose.yaml names its own image for $infra_service, so it stays as it is."
      continue
    fi
    infra_services="$infra_services $infra_service"
    [ -n "$infra_current" ] || infra_current=$infra_base
    infra_new=$(manifest_value "$1" "${infra_service}_image")
    # A manifest without an image for the service (the tunnel's, before releases named it) leaves the service as it is.
    [ -n "$infra_new" ] && [ "$infra_new" != "$infra_current" ] || continue
    infra_before=$(docker image inspect "$infra_current" --format '{{.Id}}' 2>/dev/null) || infra_before=
    case "$infra_service" in
      postgres) infra_postgres=$infra_new; infra_postgres_before=$infra_before ;;
      caddy) infra_caddy=$infra_new; infra_caddy_before=$infra_before ;;
      *) infra_tunnel=$infra_new; infra_tunnel_before=$infra_before ;;
    esac
  done
  [ -n "$infra_postgres$infra_caddy$infra_tunnel" ] || return 0
  if [ -n "$infra_tunnel" ]; then
    # Only a tunnel container that runs now, or one in a restart loop, is recreated on the new image: naming the service
    # starts it, even in a route its profile leaves off. TUNNEL_IMAGE moves either way, so the tunnel route starts the
    # new image. One in a restart loop isn't checked there: the loop isn't the new image's doing.
    case "$(infrastructure_tunnel_state)" in
      restarting)
        infra_tunnel_restarting=true
        echo "The tunnel keeps restarting, so it is started on $infra_tunnel without checking that it keeps running there." ;;
      running) infra_tunnel_running=true ;;
      *) echo "The tunnel isn't running, so it isn't started; it runs $infra_tunnel once the tunnel route starts it." ;;
    esac
  fi
  settle_infrastructure_pulls
  for infra_new in "$infra_postgres" "$infra_caddy" "$infra_tunnel"; do
    [ -n "$infra_new" ] || continue
    infra_had=$(docker image inspect "$infra_new" --format '{{.Id}}' 2>/dev/null) || infra_had=
    # Written before the pull, so a run killed before the record still has the image listed by the next one.
    [ -n "$infra_had" ] || { printf '%s\n' "$infra_new" >> "$ROOT/infrastructure-pulling.txt"; } 2>/dev/null || true
    docker pull "$infra_new" || { settle_infrastructure_pulls; return 2; }
    remember_infrastructure_image "$infra_new" "$infra_had" || true
  done
  settle_infrastructure_pulls
  if [ -n "$infra_postgres" ]; then
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pull never \
      --entrypoint postgres "$infra_postgres" --version | grep -Eq '^postgres \(PostgreSQL\) 18\.' || return 1
  fi
  if [ -n "$infra_caddy" ]; then
    # The caddy binary carries the capability to bind ports 80 and 443, and can't run where it is dropped.
    docker run --rm --network none --read-only --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
      --pull never --entrypoint caddy "$infra_caddy" version | grep -q '^v2\.' || return 1
  fi
  if [ -n "$infra_tunnel" ]; then
    # cloudflared needs no capability to report its version, nor any network.
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pull never \
      --entrypoint cloudflared "$infra_tunnel" --version | grep -Eq '^cloudflared version [0-9]{4}\.' || return 1
  fi
  # Until .env names another image the override gives each service compose.yaml's own, so this changes nothing yet.
  # shellcheck disable=SC2086 # Service names only.
  infrastructure_file $infra_services > "$ROOT/infrastructure-images.yaml.next" \
    || { rm -f "$ROOT/infrastructure-images.yaml.next"; return 1; }
  if cmp -s "$ROOT/infrastructure-images.yaml.next" "$ROOT/infrastructure-images.yaml"; then
    rm -f "$ROOT/infrastructure-images.yaml.next"
  else
    mv "$ROOT/infrastructure-images.yaml.next" "$ROOT/infrastructure-images.yaml" \
      || { rm -f "$ROOT/infrastructure-images.yaml.next"; return 1; }
  fi
  # Ordinary `docker compose` commands load the same files as the updater's explicit -f arguments.
  infra_listed=$(read_env COMPOSE_FILE)
  case ":$infra_listed:" in
    *:infrastructure-images.yaml:*) ;;
    *)
      { awk '!/^COMPOSE_FILE=/' "$ROOT/.env" > "$ROOT/.env.infrastructure-next" \
        && printf 'COMPOSE_FILE=%s\n' "${infra_listed:-compose.yaml}:infrastructure-images.yaml" >> "$ROOT/.env.infrastructure-next" \
        && env_install "$ROOT/.env.infrastructure-next" COMPOSE_FILE; } \
        || { rm -f "$ROOT/.env.infrastructure-next"; return 1; } ;;
  esac
}
# The tunnel's container before an update moves it: running, restarting (in a restart loop) or stopped (none too). A loop
# is `running` between two restarts, so one that runs but has restarted before is watched for as long as its new image
# would be (infrastructure_settle): one that doesn't get through that now can't be expected to there. One that does, such
# as a tunnel that restarted once long ago, keeps the check of its new image.
infrastructure_tunnel_state() {
  infra_container=$(compose ps -a -q tunnel 2>/dev/null | head -n 1) || infra_container=
  [ -n "$infra_container" ] || { echo stopped; return 0; }
  infra_state=$(docker inspect "$infra_container" --format '{{.State.Status}} {{.RestartCount}}' 2>/dev/null) || infra_state=
  case "$infra_state" in
    'running 0') ;;
    running\ *)
      infra_state_before=$infra_state
      sleep "${UPDATE_INFRA_SETTLE_SECONDS:-10}"
      infra_state=$(docker inspect "$infra_container" --format '{{.State.Status}} {{.RestartCount}}' 2>/dev/null) || infra_state=
      # Someone starting it again meanwhile sets its count back to 0, and one they stopped isn't running: no loop either.
      case "$infra_state" in "$infra_state_before"|'running 0') ;; running\ *) infra_state=restarting ;; esac ;;
  esac
  case "$infra_state" in
    running\ *) echo running ;;
    restarting*) echo restarting ;;
    *) echo stopped ;;
  esac
}
infrastructure_database_check() { # PostgreSQL answers on major 18, with the collation version its database recorded.
  # shellcheck disable=SC2016
  [ "$(compose exec -T postgres sh -c 'exec psql -X -U postgres -d "$POSTGRES_DB" -qtAc "$1"' sh \
    "select current_setting('server_version_num')::int / 10000, coalesce((select datcollversion is not distinct from pg_database_collation_actual_version(oid) from pg_database where datname = current_database()), true)")" = '18|t' ]
}
infrastructure_settle() { # SERVICE (caddy or tunnel) keeps running on its new image: the same container, never restarted.
  infra_container=$(compose ps -q "$1") && [ -n "$infra_container" ] || return 1
  sleep "${UPDATE_INFRA_SETTLE_SECONDS:-10}"
  [ "$(compose ps -q "$1")" = "$infra_container" ] || return 1
  [ "$(docker inspect "$infra_container" --format '{{.State.Status}} {{.RestartCount}}')" = 'running 0' ]
}
# A nightly's deploy archive carries the prerelease key in release-signing.pem's place (host_download checked it is
# the key that verified the manifest). The installed release key goes back in that place, so an update never replaces
# either key; prerelease-signing.pem is no host file at all.
keep_release_key() {
  [ -n "$host_source" ] && nightly_version "$to_version" || return 0
  cp "$SCRIPTS/release-signing.pem" "$host_source/release-signing.pem"
}
infrastructure_prune() { # NEW_IMAGE BEFORE_ID: after a successful update, the image a service ran before goes.
  [ -n "$1" ] && [ -n "$2" ] || return 0
  [ "$(docker image inspect "$1" --format '{{.Id}}' 2>/dev/null || true)" != "$2" ] || return 0
  remove_image "$2" || true
}
# Each PostgreSQL, Caddy or tunnel image an update pulled is listed once in infrastructure-pulled.txt, so a later successful
# update removes one that never ran (its update failed, and a later release names others). An image the host already
# had before the pull (pulled by hand, or kept for something else) isn't listed, though one an earlier update listed
# stays listed. Returns 1 when the list can't be written, which never fails an update.
remember_infrastructure_image() { # IMAGE ID_BEFORE_THE_PULL
  infra_pulled_id=$(docker image inspect "$1" --format '{{.Id}}' 2>/dev/null) || return 0
  printf '%s\n' "$infra_pulled_id" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 0
  [ "$infra_pulled_id" != "${2:-}" ] || return 0
  if [ -f "$ROOT/infrastructure-pulled.txt" ] && grep -qxF "$infra_pulled_id" "$ROOT/infrastructure-pulled.txt"; then return 0; fi
  { printf '%s\n' "$infra_pulled_id" >> "$ROOT/infrastructure-pulled.txt"; } 2>/dev/null && return 0
  # Said once a run, however many images it could not list.
  [ -n "${infra_record_warned:-}" ] || echo "Could not record the pulled $(infrastructure_names or) image for later cleanup." >&2
  infra_record_warned=true
  return 1
}
# infrastructure-pulling.txt names each image an update started to pull that the host didn't have. Every run that
# gets past its startup checks settles it first, and an update again once its pulls are over: each one on the host is
# listed in infrastructure-pulled.txt even though it is there before the next pull (a run cut off between the pull and
# its record), and one that isn't on the host is dropped, so an image the owner pulls by hand after that run is never
# listed. One pulled by hand between a run cut off during its pull and the next run that settles the file is listed
# (Docker records no pull time), and a later successful update removes it unless a container uses it, another name
# refers to it, or .env or compose.yaml names it.
# The file keeps only the images the list couldn't take, so a later run lists them.
settle_infrastructure_pulls() {
  [ -f "$ROOT/infrastructure-pulling.txt" ] || return 0
  # A daemon failure is not evidence that a pending image is absent: the file stays for a later run.
  docker image ls --quiet --no-trunc > /dev/null 2>&1 || return 0
  { : > "$ROOT/infrastructure-pulling.txt.next"; } 2>/dev/null || return 0
  while IFS= read -r infra_pulling || [ -n "$infra_pulling" ]; do
    printf '%s\n' "$infra_pulling" | grep -Eq "$postgres_image_pattern|$caddy_image_pattern|$tunnel_image_pattern" || continue
    docker image inspect "$infra_pulling" --format '{{.Id}}' > /dev/null 2>&1 || continue
    remember_infrastructure_image "$infra_pulling" "" \
      || { printf '%s\n' "$infra_pulling" >> "$ROOT/infrastructure-pulling.txt.next"; } 2>/dev/null || true
  done < "$ROOT/infrastructure-pulling.txt"
  if [ -s "$ROOT/infrastructure-pulling.txt.next" ]; then
    mv -f "$ROOT/infrastructure-pulling.txt.next" "$ROOT/infrastructure-pulling.txt" \
      || rm -f "$ROOT/infrastructure-pulling.txt.next"
  else
    rm -f "$ROOT/infrastructure-pulling.txt.next" "$ROOT/infrastructure-pulling.txt"
  fi
}
# After a successful update, each listed image goes unless .env or compose.yaml names it; one Docker refuses to remove
# (a container uses it) stays listed, so a later update tries again. Never forced.
prune_infrastructure_pulled() {
  settle_infrastructure_pulls
  [ -f "$ROOT/infrastructure-pulled.txt" ] || return 0
  infra_keep=
  for infra_named in "$(read_env POSTGRES_IMAGE)" "$(read_env CADDY_IMAGE)" "$(read_env TUNNEL_IMAGE)" \
    "$(compose_image "$ROOT/compose.yaml" postgres)" "$(compose_image "$ROOT/compose.yaml" caddy)" \
    "$(compose_image "$ROOT/compose.yaml" tunnel)"; do
    [ -n "$infra_named" ] || continue
    infra_named_id=$(docker image inspect "$infra_named" --format '{{.Id}}' 2>/dev/null) || continue
    infra_keep=$(printf '%s\n%s' "$infra_keep" "$infra_named_id")
  done
  : > "$ROOT/infrastructure-pulled.txt.next" || return 1
  while IFS= read -r infra_pulled_id || [ -n "$infra_pulled_id" ]; do
    printf '%s\n' "$infra_pulled_id" | grep -Eq '^sha256:[a-f0-9]{64}$' || continue
    ! grep -qxF "$infra_pulled_id" "$ROOT/infrastructure-pulled.txt.next" || continue
    if ! printf '%s\n' "$infra_keep" | grep -qxF "$infra_pulled_id"; then
      remove_image "$infra_pulled_id" || true
      docker image inspect "$infra_pulled_id" >/dev/null 2>&1 || continue
    fi
    printf '%s\n' "$infra_pulled_id" >> "$ROOT/infrastructure-pulled.txt.next" \
      || { rm -f "$ROOT/infrastructure-pulled.txt.next"; return 1; }
  done < "$ROOT/infrastructure-pulled.txt"
  mv "$ROOT/infrastructure-pulled.txt.next" "$ROOT/infrastructure-pulled.txt"
}
# Once .env names a service's image, the override gives it that image and compose.yaml's image line does nothing. Says
# so when that line changed since the override was written; it changes no file. A line infrastructure_plan treats as
# the install's own image gets its own message there, and a rewritten override leaves that service to compose.yaml.
infrastructure_pin_notice() {
  [ -f "$ROOT/infrastructure-images.yaml" ] || return 0
  for infra_service in postgres caddy tunnel; do
    case "$infra_service" in
      postgres) infra_variable=POSTGRES_IMAGE; infra_pattern=$postgres_image_pattern ;;
      caddy) infra_variable=CADDY_IMAGE; infra_pattern=$caddy_image_pattern ;;
      *) infra_variable=TUNNEL_IMAGE; infra_pattern=$tunnel_image_pattern ;;
    esac
    infra_pin=$(read_env "$infra_variable")
    infra_written=$(compose_image "$ROOT/infrastructure-images.yaml" "$infra_service") || infra_written=
    infra_written=${infra_written#*:-}
    infra_written=${infra_written%\}}
    infra_base=$(compose_image "$ROOT/compose.yaml" "$infra_service") || infra_base=
    [ -n "$infra_pin" ] && [ -n "$infra_written" ] && [ -n "$infra_base" ] || continue
    [ "$infra_base" != "$infra_written" ] && [ "$infra_base" != "$infra_pin" ] || continue
    printf '%s\n' "$infra_base" | grep -Eq "$infra_pattern" || continue
    echo "compose.yaml names $infra_base for $infra_service, but $infra_variable in .env decides its image ($infra_pin). To change it, edit $infra_variable in .env."
  done
}
# The restore after a run killed outright failed. With an automatic update's marker this is that update's failed
# rollback: report it once, as the in-flight block reports its own failed start, and each later run tries again.
infrastructure_restore_failed() {
  infra_message='PostgreSQL or Caddy did not start on the images .env names. Fix the error above and run update.sh again.'
  [ -f "$INFLIGHT" ] || fail "$infra_message"
  read -r from_version to_version down_at left_by < "$INFLIGHT" || true
  valid_published_version "$from_version" || from_version=-
  valid_published_version "$to_version" || to_version=-
  [ "${left_by:-}" != rollback_failed ] || fail "$infra_message"
  # Reported as the run it finishes, the nightly one or Update now, whichever run started this one.
  inflight_kind
  requested_rollback=false
  work=$(mktemp -d)
  send_pending || true
  echo "$infra_message" >&2
  inflight_mark rollback_failed
  if [ "$from_version" = - ] || [ "$to_version" = - ]; then exit 1; fi
  count_failure
  finish failed rollback_failed 1
}

# --- The updater sidecar's image (deploy/README.md, "The updater sidecar") --------------------------------------------
# Where compose.yaml takes the updater's image from UPDATER_IMAGE, an update to a newer signed release moves the
# updater to the image its manifest names: updater_plan pulls and checks it before anything stops, the pin's rename
# commits it to .env with APP_IMAGE, and once this run has ended the updater replaces itself (updater_replace_start; lib.sh,
# updater_replace). A rolled-back update writes nothing, and an image that can't be pulled or checked leaves the updater
# as it is: neither ever stops the update. A nightly run that leaves the app on its release tries a move that didn't
# happen again (updater_retry).
updater_plan() { # MANIFEST: sets updater_next to the image to move to, or to nothing
  updater_next=
  updater_new=$(manifest_value "$1" updater_image)
  [ -n "$updater_new" ] && [ -z "$recovery_version" ] || return 0
  valid_published_version "$from_version" && "$published" "$to_version" || return 0
  [ "$to_version" != "$from_version" ] && version_at_least "$to_version" "$from_version" || return 0
  updater_named || return 0
  [ "$updater_new" != "$updater_current" ] || return 0
  updater_fetch
}
updater_named() { # Sets updater_current to the image the updater's service is named; 1 where UPDATER_IMAGE names none
  updater_base=$(compose_image "$ROOT/compose.yaml" updater) || updater_base=
  # shellcheck disable=SC2016 # compose.yaml's own text, which Compose expands.
  case "$updater_base" in
    '${UPDATER_IMAGE:-'*'}') updater_base=${updater_base#'${UPDATER_IMAGE:-'}; updater_base=${updater_base%'}'} ;;
    '${UPDATER_IMAGE:'*) updater_base= ;;
    *) return 1 ;; # No updater service, or one whose image compose.yaml names itself.
  esac
  updater_current=$(read_env UPDATER_IMAGE) || return 1
  [ -n "$updater_current" ] || updater_current=$updater_base
}
updater_fetch() { # Pulls and checks updater_new, and sets updater_next to it; says why where it can't
  if own_compose_files; then
    # Compose's own message is shown only when it can't read the files at all, which is not an image named for the
    # updater (a ${VAR:?} whose variable isn't set, say).
    if ! updater_images=$(UPDATER_IMAGE=$updater_new compose config --images updater 2> "$work/updater-config"); then
      cat "$work/updater-config" >&2
      echo "Compose could not read this install's Compose files (the error above), so the updater stays on its image. Fix them; a later nightly check moves it." >&2
      return 0
    fi
    if ! printf '%s\n' "$updater_images" | grep -qxF -- "$updater_new"; then
      echo "This install's own Compose files name an image for the updater, so it stays on its image."
      return 0
    fi
  fi
  updater_fresh=false
  docker image inspect "$updater_new" >/dev/null 2>&1 || updater_fresh=true
  if ! UPDATER_IMAGE=$updater_new compose pull updater; then
    echo "Could not pull the updater's image $updater_new, so the updater stays on its image until a later nightly check or update." >&2
    return 0
  fi
  updater_repository=${updater_new%@sha256:*}
  updater_repository=${updater_repository%:*}
  if ! docker image inspect "$updater_new" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -qxF "$updater_repository@${updater_new##*@}"; then
    echo "The updater's image $updater_new does not match its signed digest, so the updater stays on its image." >&2
    # One this run pulled goes again (never forced: a container that uses it keeps it).
    [ "$updater_fresh" = false ] || remove_image "$(docker image inspect "$updater_new" --format '{{.Id}}' 2>/dev/null || true)" || true
    return 0
  fi
  updater_next=$updater_new
}
# The nightly run's retry, once its result is reported (finish) and the app stays on from_version: an updater that runs an
# older release's image, because its move with an update didn't happen, moves to the one from_version's signed manifest
# names. Whatever the night's result: a release signed with a new key is refused by the very updater that missed it. An
# image that didn't keep running (updater_replace_report) waits for the next release, or the owner's run with --now. The
# night's own check limits it to once a night; nothing here changes the run's result or its exit status.
updater_retry() { # STATUS: the exit status the run ends with
  [ "$updater_retry_ready" = true ] || return 0
  updater_next=
  updater_named || return 0
  # What the updater runs, which can be older than what .env names (a move that waited too long, say).
  retry_container=$(compose ps -q updater 2>/dev/null | head -n 1) || retry_container=
  if [ -n "$retry_container" ]; then
    retry_state=$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.Image}}' "$retry_container" 2>/dev/null) || return 0
    updater_current=${retry_state#* }
    updater_current=${updater_current% *}
  fi
  # Its tag is its release: one of this release or a newer one (after a rollback of the app) stays, with no download.
  retry_tag=${updater_current%@sha256:*}
  retry_tag=${retry_tag##*:}
  if valid_published_version "$retry_tag" && version_at_least "$retry_tag" "$from_version"; then return 0; fi
  signing_key=$(release_key_for "$from_version")
  if ! fetch_manifest "$from_version"; then
    # A manifest only a newer updater reads: that release's own updater takes this retry, and nothing else of the night.
    # It gets the exit status and the result this run has reported, for its own end and the moved updater's log.
    if [ "$problem" = updater_outdated ]; then
      export PLAINGYM_NIGHT_STATUS="$1" PLAINGYM_NIGHT_RESULT="$run_result"
      self_update_night "$from_version"
      unset PLAINGYM_NIGHT_STATUS PLAINGYM_NIGHT_RESULT
    fi
    echo "The updater is older than $from_version, and the signed manifest that names its image could not be used ($problem). A later nightly check tries again." >&2
    return 0
  fi
  updater_new=$(manifest_value "$work/manifest" updater_image)
  [ -n "$updater_new" ] && [ "$updater_new" != "$updater_current" ] || return 0
  if [ "$now" = false ] && [ "$(value_of "$STATE" updater_kept)" = "$updater_new" ]; then
    echo "The updater's image $updater_new did not keep running before, so the updater stays on its image until the next release."
    return 0
  fi
  echo "The updater is older than $from_version; trying its move to $updater_new again."
  updater_fetch
  [ -n "$updater_next" ] || return 0
  updater_retried=true
  updater_replace_pin "$updater_next" || echo "Could not write .env, so the updater stays on its image; a later nightly check tries again." >&2
}
# The run's last step, from the exit handler once the pin named updater_next: a container of the updater's current
# image, with the socket and the project folder at its path on the host, that waits for the update lock (up to two
# hours) and then runs lib.sh's updater_replace, with this run's own result for the moved updater's log: from that image
# (its fifth argument names lib.sh's folder) when this run's scripts came from it, else from the install folder.
# Its name allows one at a time; a second update's pin waits for the first's. Docker starts it again when Docker or the
# host restarts, so a move cut short is finished (lib.sh, updater_replace); it removes itself once it has ended, and where
# that fails it stays stopped for the next move to remove, instead of being started again. A record no run has printed
# yet is never replaced by a wait's.
# shellcheck disable=SC2016 # The container's own script, with its own arguments.
updater_replace_script='umask 077
ended() {
  docker rm -f "$COMPOSE_PROJECT_NAME-updater-replace" >/dev/null 2>&1 \
    || docker update --restart=no "$COMPOSE_PROJECT_NAME-updater-replace" >/dev/null 2>&1
  exit "$1"
}
exec 9>"$1/.update.lock" || ended 1
if ! flock -w 7200 9; then
  (set -C; printf "waited\t%s\t-\t-\n%s\n" "$3" "$4" > "$1/.updater-replaced") 2>/dev/null || true
  ended 1
fi
ROOT=$1
. "${5:-$ROOT}/lib.sh"
command -v updater_replace >/dev/null 2>&1 || ended 0
updater_replace "$2" "$4"
ended "$?"'
updater_replace_start() {
  replace_container=$(compose ps -q updater 2>/dev/null | head -n 1) || replace_container=
  if [ -z "$replace_container" ]; then
    echo "The updater isn't running; it starts on $updater_next with the project's next start."
    return 0
  fi
  replace_labels=$(docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project"}}' "$replace_container") || return 1
  replace_image=${replace_labels%% *}
  replace_project=${replace_labels#* }
  printf '%s\n' "$replace_project" | grep -Eq '^[a-z0-9][a-z0-9_-]*$' || return 1
  # One that no longer runs (stopped by hand, or it couldn't remove itself) is left over: it goes, so it can't block every
  # later move. One that runs moves the updater to the image .env names when its turn comes. One started for an updater
  # container that is gone (its fifth argument; Docker started it again after its move had ended) would move nothing: it
  # goes too. This run holds the update lock and updater_replace_pending found no move cut short, so it is only waiting.
  replace_running=$(docker container inspect --format '{{.State.Running}} {{index .Config.Cmd 4}}' "$replace_project-updater-replace" 2>/dev/null) || replace_running=
  if [ "$replace_running" = "true $replace_container" ]; then
    echo "The updater's move to another image is waiting for the update lock; it moves to the image .env names, $updater_next."
    return 0
  fi
  [ -z "$replace_running" ] || docker rm -f "$replace_project-updater-replace" >/dev/null 2>&1 || true
  replace_scripts=$ROOT
  [ "$own_scripts" = false ] || replace_scripts=$updater_image_scripts
  docker run -d --restart unless-stopped --name "$replace_project-updater-replace" --network none --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --security-opt no-new-privileges:true \
    --memory 256m --pids-limit 128 --log-driver json-file --log-opt max-size=1m \
    -e "COMPOSE_PROJECT_NAME=$replace_project" -v /var/run/docker.sock:/var/run/docker.sock -v "$ROOT:$ROOT" \
    --entrypoint sh "$replace_image" -c "$updater_replace_script" updater-replace "$ROOT" "$replace_container" "$updater_next" "$run_result" "$replace_scripts" >/dev/null \
    || return 1
  echo "Once this run ends, the updater moves to $updater_next."
}
# A move of the updater cut short by a restart of Docker or the host (lib.sh, .updater-replacing) is finished by its
# container, which Docker starts again; no run starts before it has, as none starts while a move runs. Without that
# container (removed by hand, or one Docker can't start) nothing finishes it: the run says how to, and goes on. While
# Docker can't say whether there is one, or can't remove one it may still start, .updater-replacing stays and the run
# does nothing.
updater_replace_pending() {
  [ -f "$ROOT/.updater-replacing" ] || return 0
  pending_new=; pending_previous=
  IFS='	' read -r pending_new pending_previous _ < "$ROOT/.updater-replacing" || true
  # The move's container is named after the project, as the updater's own container names it. That one can be missing (a
  # restart while Compose recreated it) or Compose unable to read the install's files: then as Compose names the project.
  pending_updater=$(compose ps -a -q updater 2>/dev/null | head -n 1) || pending_updater=
  pending_label=
  [ -z "$pending_updater" ] || pending_label=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$pending_updater" 2>/dev/null) || pending_label=
  pending_container=
  for pending_project in "$pending_label" "${COMPOSE_PROJECT_NAME:-$(read_env COMPOSE_PROJECT_NAME)}"; do
    if [ -n "$pending_project" ] && docker container inspect "$pending_project-updater-replace" >/dev/null 2>&1; then
      pending_container=$pending_project-updater-replace
      break
    fi
  done
  # The project may be named nowhere but on the command line that started it: by the folder the container mounts,
  # also where this run reached it through a link. No answer isn't the answer that there is none.
  if [ -z "$pending_container" ]; then
    pending_container=$(docker ps -a --filter "volume=$ROOT" --filter "volume=$(readlink -f "$ROOT")" --filter 'name=-updater-replace$' --format '{{.Names}}' 2>/dev/null) \
      || updater_replace_unfinished "Docker didn't say whether the updater's move to $pending_new, which was cut short, is finishing; this run does nothing."
    pending_container=$(printf '%s\n' "$pending_container" | head -n 1)
  fi
  if [ -n "$pending_container" ]; then
    # One stopped by hand starts again: it finishes the move once it has the lock. One Docker can't start would make
    # every run wait for it forever: it goes.
    if docker start "$pending_container" >/dev/null 2>&1; then
      updater_replace_unfinished "The updater's move to $pending_new was cut short and is finishing; this run does nothing."
    fi
    # A removal that failed halfway leaves it dead, which Docker never starts again: that finishes nothing either.
    docker rm -f "$pending_container" >/dev/null 2>&1 \
      || [ "$(docker container inspect --format '{{.State.Dead}}' "$pending_container" 2>/dev/null)" = true ] \
      || updater_replace_unfinished "The updater's move to $pending_new was cut short, and Docker could neither start nor remove its container $pending_container; this run does nothing."
  fi
  rm -f "$ROOT/.updater-replacing"
  echo "The updater's move to $pending_new was cut short, and nothing finishes it. If the updater doesn't keep running, set UPDATER_IMAGE=$pending_previous in .env and start the project again." >&2
}
# Ends a run that finds a move cut short which its container may still finish.
updater_replace_unfinished() { # MESSAGE
  case "$patch:$owner_request" in *true*) echo "$1"; exit "$busy_status" ;; esac
  fail "$1 Run update.sh again in a minute."
}
# Prints how the last move of the updater ended, once, after the result of the run that started it (whose log went with
# the container the move replaced), and removes the image the updater no longer runs: the one it moved from, or the new
# one it didn't keep.
updater_replace_report() {
  # The name lib.sh's updater_replace_record writes, also when lib.sh is another generation's. Its first line is the
  # move's; the second, the run's result, which older updaters never read.
  [ -f "$ROOT/.updater-replaced" ] || return 0
  replaced_result=''; replaced_new=''; replaced_previous=''; replaced_previous_id=''
  IFS='	' read -r replaced_result replaced_new replaced_previous replaced_previous_id < "$ROOT/.updater-replaced" || true
  replaced_run=$(sed -n '2{p;q;}' "$ROOT/.updater-replaced" | tr -cd '[:print:]')
  # An image that didn't keep running isn't tried again every night (updater_retry).
  case "${replaced_result:-}:$replaced_previous_id" in
    failed:unwritten) ;;
    kept:*|failed:*) state_set updater_kept "$replaced_new" || true ;;
    moved:*) state_unset updater_kept || true ;;
  esac
  rm -f "$ROOT/.updater-replaced"
  [ -z "$replaced_run" ] || echo "Before the updater's move: $replaced_run"
  case "${replaced_result:-}" in
    moved)
      echo "The updater moved to $replaced_new."
      remove_image "$replaced_previous_id" || true ;;
    kept) echo "The updater's image $replaced_new did not keep running, so the updater stays on $replaced_previous, which .env names again. The next release's update tries again." >&2 ;;
    waited) echo "Another update ran for hours, so the updater did not move to $replaced_new; it moves with the project's next start." >&2 ;;
    # A move that stopped before it changed anything (lib.sh, updater_replace) says so in the last field.
    failed) if [ "$replaced_previous_id" = unwritten ]; then
        echo "The updater did not move to $replaced_new, because the move could not write in the project folder; it stays on $replaced_previous and moves with the project's next start. Check the disk's free space." >&2
      else echo "The updater's image $replaced_new did not keep running, and starting it on $replaced_previous again failed too. Check UPDATER_IMAGE in .env, then start the project again." >&2; fi ;;
  esac
  # The new image the updater didn't keep goes too, unless .env still names it (never forced: a container keeps it).
  case "${replaced_result:-}" in
    kept|failed)
      if [ -n "$replaced_new" ] && [ "$(read_env UPDATER_IMAGE 2>/dev/null || true)" != "$replaced_new" ]; then
        remove_image "$(docker image inspect "$replaced_new" --format '{{.Id}}' 2>/dev/null || true)" || true
      fi ;;
  esac
}

# --- Automatic patch updates (--patch) ---------------------------------------------------------------------
# The app never holds the Docker socket: the owner's setting and each result cross through `gym-app auto-update`
# in the app container. Results the app can't take yet (it is down or restoring) wait in auto-update.result, in
# order, and are sent first on the next run.
from_version=-
to_version=-
# Sent with a report: how many automatic attempts at to_version failed, and when a recovered site went down.
report_failures=-
report_down_at=-
# On the nightly channel: the newest newer candidate refused on purpose (signature_invalid or manifest_invalid) while an
# older one was chosen, and why; and the newest newer one passed over because it changes the database.
refused=
refused_problem=
held=
held_problem=
# Set once the nightly channel chose a candidate: from then on every result of the night is followed by those reports.
refusals_follow=false
value_of() { # FILE KEY; nothing when the file doesn't exist yet
  [ -f "$1" ] || return 0
  read_env "$2" "$1"
}
# A write cut short (a full disk) leaves the state as it was: a caller that carries on has no set -e in here.
state_set() { # KEY VALUE
  if { { [ ! -f "$STATE" ] || awk -v key="$1" 'index($0, key "=") != 1' "$STATE"; } && printf '%s=%s\n' "$1" "$2"; } > "$STATE.next" \
    && mv "$STATE.next" "$STATE"; then return 0; fi
  rm -f "$STATE.next"
  return 1
}
state_unset() { # KEY
  { [ -f "$STATE" ] && grep -q "^$1=" "$STATE"; } || return 0
  if awk -v key="$1" 'index($0, key "=") != 1' "$STATE" > "$STATE.next" && mv "$STATE.next" "$STATE"; then return 0; fi
  rm -f "$STATE.next"
  return 1
}
# The manual update's attempt record names one attempt: its database state, versions, image and snapshot.
attempt_id() { sha256sum < "$ATTEMPT" | cut -c1-64; }
app_running() { compose ps --status running --services 2>/dev/null | grep -qx app; }
# The app's answer to `gym-app auto-update check`, in $work/check. The updater container also says in UPDATER_FOLDER
# whether others can write in the project folder (updater/updater.sh), which Health shows; an app from before that
# refuses the flag with exit 2, and is asked without it. So with the release the container's own image came with
# (lib.sh, updater_version), which Health compares with the app's: only its own scripts carry it, not a newer release's
# that it runs for one run (self_update).
ask_app() {
  case "${UPDATER_FOLDER:-}" in
    loose|closed)
      set -- --folder "$UPDATER_FOLDER"
      if [ "$own_scripts" = true ] && [ "$self_updated" = false ] && valid_published_version "${updater_version:-}"; then
        ask_flags "$@" --updater "$updater_version"
        [ "$ask_status" -eq 2 ] || return "$ask_status"
      fi
      ask_flags "$@"
      [ "$ask_status" -eq 2 ] || return "$ask_status" ;;
  esac
  compose exec -T app gym-app auto-update check > "$work/check"
}
ask_flags() { # FLAGS...: one check with them, its exit status in ask_status; an app that refuses them says nothing here
  ask_status=0
  compose exec -T app gym-app auto-update check "$@" > "$work/check" 2> "$work/check-error" || ask_status=$?
  [ "$ask_status" -eq 2 ] || cat "$work/check-error" >&2
}
pending_args() { # COMMAND: the current checked queue line, shared by result recording and notice retries.
  set -- "$1" --at "$pending_at" --result "$pending_result"
  [ "$pending_reason" = - ] || set -- "$@" --reason "$pending_reason"
  [ "$pending_from" = - ] || set -- "$@" --from "$pending_from"
  [ "$pending_to" = - ] || set -- "$@" --to "$pending_to"
  [ "${pending_failures:--}" = - ] || set -- "$@" --failures "$pending_failures"
  [ "${pending_down:--}" = - ] || set -- "$@" --down-at "$pending_down"
  # Only Update now's skip needs it (the app ends the request on any other result at its version by itself), so an app
  # from before the flag, which refuses it, still takes every other result.
  [ "$1" != record ] || [ "${pending_trigger:-}" != request ] || [ "$pending_result" != skipped ] || set -- "$@" --trigger request
  [ "$1" != record ] || set -- "$@" --notice deferred
  compose exec -T app gym-app auto-update "$@" >/dev/null
}
older_reason() { # REASON: the reason an app older than REASON knows in its place, or nothing
  case "$1" in
    infrastructure_check_failed) echo image_check_failed ;;
    infrastructure_failed) echo startup_failed ;;
    waiting_for_stable) echo version_unknown ;;
    rollback_floor_above|release_key_copy_failed|not_offered) echo manifest_invalid ;;
    *) return 1 ;;
  esac
}
app_single_gym() { # Whether the running app serves one gym, from its own environment (compose.yaml sets it, not .env).
  # An app that can't be asked counts as single-gym, so its results wait as before.
  # shellcheck disable=SC2016 # Expanded by the app container's shell.
  app_tenancy=$(compose exec -T app sh -c 'printf "%s\n" "${TENANCY:-single}"' 2>/dev/null) || return 0
  [ "$app_tenancy" = single ]
}
send_pending() { # Oldest first; each result leaves the file once the app took it, and a later one never replaces it.
  [ -f "$PENDING" ] || return 0
  # A multi-gym app records no results (gym-app auto-update record refuses them), so none waits for one.
  if [ -s "$PENDING" ] && app_running && ! app_single_gym; then
    rm -f "$PENDING"
    echo 'Automatic update results are kept only on a single-gym install (TENANCY=single); the queued results were dropped.'
    return 0
  fi
  while [ -s "$PENDING" ]; do
    # Written by report below from checked values only: instants, fixed words, release versions and a count.
    read -r pending_at pending_result pending_reason pending_from pending_to pending_failures pending_down pending_trigger < "$PENDING" || return 1
    app_running || return 1
    queued_reason=$pending_reason
    record_status=0
    pending_args record || record_status=$?
    # An app older than the reason (after a rollback, say) refused it and recorded nothing: send the reason it replaced.
    if [ "$record_status" -eq 2 ] && older=$(older_reason "$pending_reason"); then
      echo "The app doesn't know the reason \"$pending_reason\"; sent it as \"$older\"." >&2
      pending_reason=$older
      record_status=0
      pending_args record || record_status=$?
    fi
    # Exit 2 is the app refusing the result itself, which no retry changes: say so, and go on with the next.
    if [ "$record_status" -eq 2 ]; then echo "The app refused the recorded result \"$pending_result $queued_reason\" from $pending_at; it was dropped." >&2
    elif [ "$record_status" -ne 0 ]; then return 1
    else
      # A release refused for its manifest is a notice too; the app sends one per refused version and reason, however
      # many nights report it. The queued reason decides, not one sent in its place to an older app.
      case "$pending_result:$queued_reason" in rolled_back:*|failed:*|skipped:signature_invalid|skipped:manifest_invalid)
        pending_line=$(head -n 1 "$PENDING")
        # Append before removing the result. A crash replays the stored result and its per-owner delivery key.
        if [ ! -f "$NOTICES" ] || ! grep -qxF "$pending_line" "$NOTICES"; then printf '%s\n' "$pending_line" >> "$NOTICES" || return 1; fi ;;
      esac
    fi
    tail -n +2 "$PENDING" > "$PENDING.next" || return 1
    mv "$PENDING.next" "$PENDING" || return 1
  done
  rm -f "$PENDING"
}
send_notices() {
  # Results are drained first, including a recovered failed rollback, so owners hear the whole outage in one notice.
  [ ! -s "$PENDING" ] || return 1
  [ -s "$NOTICES" ] || return 0
  app_running || return 1
  awk '
    NR == FNR { if ($2 == "rolled_back" && $3 == "rollback_failed" && $7 != "-") {
      n++; from[n]=$4; to[n]=$5; down[n]=$7; recovered[n]=$1
    } next }
    $2 == "failed" && $3 == "rollback_failed" {
      for (i=1;i<=n;i++) if ($4 == from[i] && $5 == to[i] && $1 >= down[i] && $1 <= recovered[i]) next
    }
    { print }' "$NOTICES" "$NOTICES" > "$NOTICES.next" || return 1
  mv "$NOTICES.next" "$NOTICES" || return 1
  : > "$NOTICES.retry" || return 1
  # Try each notice once: a refused mailbox cannot starve any later notice.
  while read -r pending_at pending_result pending_reason pending_from pending_to pending_failures pending_down pending_trigger; do
    queued_reason=$pending_reason
    notice_status=0
    pending_args notice </dev/null || notice_status=$?
    if [ "$notice_status" -eq 2 ] && older=$(older_reason "$pending_reason"); then
      echo "The app doesn't know the reason \"$pending_reason\"; sent it as \"$older\"." >&2
      pending_reason=$older
      notice_status=0
      pending_args notice </dev/null || notice_status=$?
    fi
    case "$notice_status" in
      0) ;;
      2) echo 'The app refused an automatic update notice; it was dropped.' >&2 ;;
      # The retry keeps the queue's own line.
      *) printf '%s %s %s %s %s %s %s%s\n' "$pending_at" "$pending_result" "$queued_reason" "$pending_from" "$pending_to" "${pending_failures:--}" "${pending_down:--}" \
        "$([ "${pending_trigger:-}" != request ] || echo ' request')" >> "$NOTICES.retry" || return 1 ;;
    esac
  done < "$NOTICES"
  mv "$NOTICES.retry" "$NOTICES" || return 1
  if [ -s "$NOTICES" ]; then echo 'An owner notice could not be sent yet; the next run retries it.' >&2; return 1; fi
  rm -f "$NOTICES"
}
summary() { # RESULT REASON: the journal's words for one result
  case "$1:$2" in
    updated:*) printf 'updated from %s to %s' "$from_version" "$to_version" ;;
    up_to_date:*)
      if [ "$channel" = nightly ]; then
        printf 'up to date (%s; the newest release of its major version on the nightly channel)' "$from_version"
      else
        printf 'up to date (%s; no newer patch)' "$from_version"
      fi ;;
    failed:*) printf 'failed, %s (from %s to %s)' "$2" "$from_version" "$to_version" ;;
    *:-) printf '%s (running %s, newest %s)' "$1" "$from_version" "$to_version" ;;
    *) printf '%s, %s (running %s, newest %s)' "$1" "$2" "$from_version" "$to_version" ;;
  esac
}
report() { # RESULT REASON: keep the result after any still unsent, say it on the journal, and give them all to the app.
  queue_result "$1" "$2"
  send_results
}
send_results() { send_pending || echo 'The app could not record this result yet; the next run sends it.' >&2; }
queue_result() { # RESULT REASON: stamp the result and keep it after any still unsent, and say it on the journal.
  # A run stamps all its results before sending any, so a slow app can't push the later ones out of the night's run.
  # Update now's results end in `request`, so the app ends the owner's request on its skip too (pending_args); the
  # nightly run's lines keep their seven fields, which an older update.sh put back by a rollback still reads.
  printf '%s %s %s %s %s %s %s%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$from_version" "$to_version" "$report_failures" "$report_down_at" \
    "$([ "$owner_request" = false ] || echo ' request')" >> "$PENDING"
  if [ "$requested_rollback" = true ]; then
    result_line=$(printf 'Rollback: %s%s (from %s to %s).' "$1" "$([ "$2" = - ] || printf ', %s' "$2")" "$from_version" "$to_version")
  elif [ "$settled_by_hand" = true ]; then
    result_line="Update by hand: $(summary "$1" "$2")."
  elif [ "$owner_request" = true ]; then
    result_line="Update now: $(summary "$1" "$2")."
  elif [ "$patch" = false ]; then
    result_line="Update by hand: $(summary "$1" "$2")."
  else
    result_line="Automatic patch update: $(summary "$1" "$2")."
  fi
  printf '%s\n' "$result_line"
  # The run's own result, the first it gives: the updater's move carries it to the moved updater's log.
  [ -n "$run_result" ] || run_result=$result_line
}
finish() { # RESULT REASON [STATUS]: report and stop. Expected situations exit 0; problems exit 1.
  queue_result "$1" "$2"
  # A chosen nightly that is held back or fails a later check still names the newer ones refused or held that night.
  [ "$refusals_follow" = false ] || refused_report "$from_version"
  send_results
  updater_retry "${3:-0}" || true
  exit "${3:-0}"
}
# A release whose automatic attempts failed twice (rolled back or failed, an interrupted run too) waits for a newer patch
# or the owner's retry (--now). auto-update.state keeps the count per release until a patch update succeeds.
failure_count() { # VERSION: the failed attempts so far, or 0
  count=$(value_of "$STATE" "failures.$1")
  case "$count" in ''|*[!0-9]*|0*) echo 0 ;; ????*) echo 999 ;; *) echo "$count" ;; esac
}
count_failure() { # to_version failed once more: count it, and send the count with the report.
  "$published" "$to_version" || return 0
  report_failures=$(($(failure_count "$to_version") + 1))
  [ "$report_failures" -le 999 ] || report_failures=999
  state_set "failures.$to_version" "$report_failures"
}
clear_failures() {
  [ -f "$STATE" ] || return 0
  awk 'index($0, "failures.") != 1' "$STATE" > "$STATE.next"
  mv "$STATE.next" "$STATE"
}
inflight_mark() { # REASON: why the marker stays. After rollback_failed the next run reports a recovery, not an interruption.
  [ -f "$INFLIGHT" ] || return 0
  read -r mark_from mark_to mark_down _ < "$INFLIGHT" || true
  { printf '%s %s %s %s\n' "${mark_from:--}" "${mark_to:--}" "${mark_down:--}" "$1"; ! inflight_request || echo request; } > "$INFLIGHT.next"
  mv "$INFLIGHT.next" "$INFLIGHT"
}
# Whether Update now wrote the marker: its second line is `request` (swap_image).
inflight_request() { [ "$(sed -n 2p "$INFLIGHT" 2>/dev/null)" = request ]; }
# The run that finishes the marker's update reports it as that update's kind: Update now's, or the nightly run's (also
# for a marker an older updater wrote, which has no second line).
inflight_kind() {
  if inflight_request; then patch=false; owner_request=true; else patch=true; owner_request=false; fi
}
valid_instant() { printf '%s\n' "$1" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'; }
refused_report() { # RUNNING: after a nightly result, the newer candidates refused or held, each as its own later result.
  [ -n "$refused$held" ] || return 0
  # The exit handler's history rows still read the night's versions after this.
  refused_from=$from_version
  refused_to=$to_version
  refused_failures=$report_failures
  refused_down_at=$report_down_at
  from_version=$1
  # A skipped candidate's result carries no failure count or outage start.
  report_failures=-
  report_down_at=-
  # The app keeps one result per reported second; the tile shows the latest beside the update before it. They are
  # stamped right after the night's own result and sent with it (the caller sends them all).
  if [ -n "$refused" ]; then
    sleep 1
    to_version=$refused
    queue_result skipped "$refused_problem"
  fi
  # A newer candidate that changes the database comes last, so the tile names the newest version that waits for the
  # owner and why, not an older refused one. It is reported with no refusal too.
  if [ -n "$held" ] && [ "$held" != "$refused" ]; then
    sleep 1
    to_version=$held
    queue_result skipped "$held_problem"
  fi
  to_version=$refused_to
  from_version=$refused_from
  report_failures=$refused_failures
  report_down_at=$refused_down_at
}
patch_finish() { # From the exit handler, once a swap started.
  # A failed rollback that leaves a manual update's attempt record (Update now's too) is settled again by every later
  # run, before anything else. It is reported once, as the in-flight marker does for the nightly run: a later run that
  # fails again reports nothing, and the first one that puts the previous version back reports the recovery. The
  # in-flight marker that run left, marked rollback_failed, goes with it, so the recovery isn't reported again.
  if [ "$attempt_reported" = true ]; then
    [ "$outcome" != rollback_failed ] || return 0
    rm -f "$INFLIGHT"
    state_unset attempt_rollback_failed || true
    report_failures=$(failure_count "$to_version"); [ "$report_failures" -gt 0 ] || report_failures=-
    report_down_at=$down_since
    queue_result rolled_back rollback_failed
    send_results
    return 0
  fi
  # The pinned image may not be running after a failed rollback: keep the marker, so the next run starts it again.
  [ "$outcome" = rollback_failed ] || rm -f "$INFLIGHT"
  if [ "$outcome" = rollback_failed ] && [ -f "$ATTEMPT" ]; then state_set attempt_rollback_failed "$(attempt_id) $down_since" || true
  else state_unset attempt_rollback_failed || true; fi
  case "$stage:$outcome:$interrupted:${infra_step:--}" in
    finished:*) clear_failures; queue_result updated -; refused_report "$to_version" ;;
    *:rollback_failed:*) count_failure; inflight_mark rollback_failed; queue_result failed rollback_failed ;;
    # Stopped before the new version started, even by a signal: nothing was installed.
    snapshot:*) queue_result skipped snapshot_failed ;;
    *:true:*) count_failure; queue_result rolled_back interrupted ;;
    # PostgreSQL, Caddy or the tunnel didn't run on the release's signed image: the release failed, as when its app
    # doesn't start.
    *:rolled_back:false:postgres|*:rolled_back:false:caddy|*:rolled_back:false:tunnel)
      count_failure; queue_result rolled_back infrastructure_failed ;;
    startup:rolled_back:*) count_failure; queue_result rolled_back startup_failed ;;
    *:rolled_back:*) count_failure; queue_result rolled_back health_check_failed ;;
    *) count_failure; queue_result failed rollback_failed ;;
  esac
  # After a rollback or a failed backup, the night's own result comes first and the refusals follow, as after an update.
  [ "$stage" = finished ] || refused_report "$from_version"
  send_results
}
image_version() { installed_version "$1" || true; }
registry_pin() { # IMAGE_ID TAG: NAME:TAG@DIGEST from the image's registry digests (the running image's name first), or nothing
  pin_name=${current%@sha256:*}
  case "${pin_name##*/}" in *:*) pin_name=${pin_name%:*} ;; esac
  pin=$(docker image inspect "$1" --format '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null | awk -v name="$pin_name" -v tag="$2" '
    /^[^@]+@sha256:[a-f0-9]{64}$/ { split($0, part, "@"); ref = part[1] ":" tag "@" part[2]; if (part[1] == name) { found = ref; exit } if (first == "") first = ref }
    END { print (found != "" ? found : first) }') || return 0
  # Only a pin that names this very image.
  valid_image "$pin" && [ "$(docker image inspect "$pin" --format '{{.Id}}' 2>/dev/null)" = "$1" ] && printf '%s\n' "$pin"
  return 0
}
remember_image() { # ID PIN VERSION: each image this updater pulled is listed once.
  printf '%s\n' "$1" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 0
  if [ -f "$ROOT/auto-update-images.tsv" ] && cut -f2 "$ROOT/auto-update-images.tsv" | grep -qxF "$1"; then return 0; fi
  printf '%s\t%s\t%s\n' "$2" "$1" "$3" >> "$ROOT/auto-update-images.tsv" \
    || echo 'Could not record the pulled image for later cleanup.' >&2
}
remember_manual_image() { # IMAGE VERSION: retain a pullable pin for rollback, without changing history's format.
  manual_id=$(docker image inspect "$1" --format '{{.Id}}' 2>/dev/null) || return 0
  manual_pin=$(registry_pin "$manual_id" "$2")
  [ -n "$manual_pin" ] || return 0
  remember_image "$manual_id" "$manual_pin" "$2"
}
remove_image() { # IMAGE_ID: never forced, and bounded, so maintenance can't hold the update lock forever.
  printf '%s\n' "$1" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
  docker image inspect "$1" >/dev/null 2>&1 || return 0
  # Docker refuses an image a container uses or that names in other repositories refer to; that refusal stands.
  timeout -k 5 30 docker image rm "$1" >/dev/null 2>&1
}
docker_reports() { # STDERR MESSAGE: match a complete Docker error line even when warnings precede it.
  printf '%s\n' "$1" | grep -Fxq -e "$2" -e "Error: $2" -e "Error response from daemon: $2"
}
cleanup_snapshot_check() {
  # Docker may still be creating the container when the first removal runs.
  timeout -k 5 10 docker rm -f "$1" >/dev/null 2>&1 || case "$?" in 124|137) return 1 ;; esac
  for snapshot_check_attempt in 1 2; do
    [ "$snapshot_check_attempt" -eq 1 ] || sleep 1
    # Capture stderr while discarding stdout, which can include container configuration.
    if snapshot_check_error=$(timeout -k 5 10 docker container inspect "$1" 2>&1 >/dev/null); then
      break
    else
      case "$?" in 124|137) return 1 ;; esac
    fi
    if [ "$snapshot_check_attempt" -eq 2 ]; then
      docker_reports "$snapshot_check_error" "No such container: $1"
      return
    fi
  done

  if snapshot_check_error=$(timeout -k 5 10 docker rm -f "$1" 2>&1 >/dev/null); then
    return 0
  else
    case "$?" in 124|137) return 1 ;; esac
  fi
  if ! docker_reports "$snapshot_check_error" "removal of container $1 is already in progress"; then
    docker_reports "$snapshot_check_error" "No such container: $1"
    return
  fi

  for snapshot_check_poll in 1 2 3 4 5; do
    [ "$snapshot_check_poll" -eq 1 ] || sleep 1
    if snapshot_check_error=$(timeout -k 5 10 docker container inspect "$1" 2>&1 >/dev/null); then
      continue
    else
      case "$?" in 124|137) return 1 ;; esac
    fi
    if docker_reports "$snapshot_check_error" "No such container: $1"; then
      return 0
    fi
  done
  return 1
}
# After a successful update, keep the current image and the two before it (the rollback stack's top
# `rollback_depth` entries, lib.sh). Older entries' images go, the installer's too, and each removed one leaves what
# --rollback offers (a `trimmed` history row); so do images this updater pulled that are off the stack (a rolled-back release).
# No global prune runs, and images nothing here recorded are left alone.
prune_images() {
  [ -f "$ROOT/version-history.tsv" ] || return 0
  kept=$(awk -F '\t' -v depth="$rollback_depth" "$history_stack"'END { for (i = n; i > 0 && i > n - depth; i--) print image[i] }' "$ROOT/version-history.tsv") || return 0
  # The new image tops the stack after an update. Anything else means the history can't be relied on: nothing goes.
  [ "$(printf '%s\n' "$kept" | head -n 1)" = "$target_id" ] || return 0
  kept=$(printf '%s\n%s\n%s\n' "$kept" "$target_id" "$previous_id"; [ ! -f "$RECOVERY" ] || cut -f4 "$RECOVERY")
  awk -F '\t' -v depth="$rollback_depth" "$history_stack"'END { for (i = 1; i <= n - depth; i++) print version[i] "\t" image[i] }' \
    "$ROOT/version-history.tsv" > "$work/trimmed" || return 0
  while IFS="$(printf '\t')" read -r trim_version trim_id; do
    printf '%s\n' "$kept" | grep -qxF "$trim_id" && continue
    # Only a removed image leaves the stack: one Docker refused or timed out on stays there, so the next prune tries again.
    remove_image "$trim_id" || continue
    history_record "$trim_version" "$trim_id" trimmed - -
  done < "$work/trimmed"
  [ -f "$ROOT/auto-update-images.tsv" ] || return 0
  : > "$ROOT/auto-update-images.tsv.next"
  while IFS="$(printf '\t')" read -r pulled_ref pulled_id pulled_version; do
    # A kept image stays listed even if it was removed outside the updater: --rollback pulls it again by this pin.
    if ! printf '%s\n' "$kept" | grep -qxF "$pulled_id"; then
      # Other references removed or retagged outside the updater no longer belong in its inventory.
      [ "$(docker image inspect "$pulled_ref" --format '{{.Id}}' 2>/dev/null || true)" = "$pulled_id" ] || continue
      remove_image "$pulled_id" && continue
    fi
    printf '%s\t%s\t%s\n' "$pulled_ref" "$pulled_id" "$pulled_version" >> "$ROOT/auto-update-images.tsv.next"
  done < "$ROOT/auto-update-images.tsv"
  mv "$ROOT/auto-update-images.tsv.next" "$ROOT/auto-update-images.tsv"
}
migrations_of() { # IMAGE: a digest of the migrations the image applies when it starts
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint sh "$1" \
    -c 'cd /app/migrations && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum' | awk '{ print $1 }'
}
prune_host_history() { # After prune_images, which keeps saved pins only for images --rollback can still use.
  [ -d "$ROOT/.host-history" ] || return 0
  # A daemon failure is not evidence that every image disappeared.
  host_images=$(docker image ls --quiet --no-trunc) || return 0
  # --rollback pulls a kept image again by its saved pin, so its generation stays while the pin does.
  if [ -f "$ROOT/auto-update-images.tsv" ]; then
    host_images=$(printf '%s\n' "$host_images"; cut -f2 "$ROOT/auto-update-images.tsv") || return 0
  fi
  for host_history in "$ROOT/.host-history/"*; do
    [ -d "$host_history" ] || continue
    host_id=${host_history##*/}
    printf '%s\n' "$host_id" | grep -Eq '^[a-f0-9]{64}$' || continue
    printf '%s\n' "$host_images" | grep -qxF "sha256:$host_id" || rm -rf -- "$host_history" || return 1
  done
}

# --- Updating the updater (docs/update-reference.md, "How the updater updates itself") --------------------------------
# The release repository, or a refusal; a release's signing key must be installed whatever key its manifest needs.
release_source() {
  repository=$(read_env RELEASE_REPOSITORY); [ -n "$repository" ] || repository=plaingym/plaingym
  valid_repository "$repository" || fail 'Invalid release repository.'
  [ -f "$SCRIPTS/release-signing.pem" ] || fail 'Install the release signing public key before updating a release. For forks, set RELEASE_REPOSITORY to the repository publishing its signed releases; see docs/update-reference.md#the-release-signing-key. Nothing was changed.'
}
signing_key_check() {
  [ -f "$signing_key" ] || fail 'Install the prerelease signing public key (prerelease-signing.pem) before updating to a nightly prerelease; see docs/update-reference.md#nightly-prereleases. Nothing was changed.'
}
# The release this updater came with: the one it updated itself to in this run, or the one its release stamped in
# lib.sh (updater_version). Without a stamp (a checkout's lib.sh, or one from before releases stamped it), the version
# of what it runs: with a schema recovery pending, the version the failed update started from, whose update.sh and
# lib.sh are back in place (the running image may have been pruned since); otherwise the running image's label.
# Prints nothing when none of these names one.
updater_own_version() {
  if [ -n "$self_label" ]; then printf '%s\n' "$self_label"
  elif [ -n "${updater_version:-}" ]; then printf '%s\n' "$updater_version"
  elif [ -f "$RECOVERY" ]; then cut -f2 "$RECOVERY" 2>/dev/null || true
  else image_version "$current"; fi
}
# updater_own_version as messages name it.
updater_name() {
  updater_from=$(updater_own_version)
  if [ -n "$updater_from" ]; then shown_label "$updater_from"; else echo 'an image with no release version label'; fi
}
# TAG's release is newer than this updater understands (its version label, manifest format or host_format), and its
# manifest in $work/manifest verified with signing_key. Installs TAG's update.sh and lib.sh, each checked against the
# manifest's SHA-256, and runs the new update.sh once with this run's arguments, keeping the update lock. Returns only
# when it doesn't, with why in self_problem: once (this run already updated itself), older (TAG isn't newer than this
# updater), unavailable (the deploy archive couldn't be downloaded) or invalid (a line or file failed a check).
self_update() { # TAG
  if [ -n "$self_label" ]; then self_problem=once; return 1; fi
  loosely_newer "$1" "$(updater_own_version)" || { self_problem=older; return 1; }
  # The key that verified the manifest is the one its channel names: the prerelease key only for channel=prerelease.
  self_problem=invalid
  case "$signing_key:$(manifest_value "$work/manifest" channel)" in
    "$SCRIPTS/prerelease-signing.pem:prerelease"|"$SCRIPTS/release-signing.pem:") ;;
    *) return 1 ;;
  esac
  self_status=0
  self_update_prepare "$work/manifest" "https://github.com/$repository/releases/download/$1" "$work" "$1" || self_status=$?
  [ "$self_status" -ne 2 ] || self_problem=unavailable
  [ "$self_status" -eq 0 ] || return 1
  self_problem=install_failed
  if [ "$own_scripts" = true ]; then
    # In the container's own files, for this run only: the next one starts from the image's scripts again.
    self_update_stage "$work" || return 1
    self_scripts=$updater_staged_scripts
  else
    # From here the exit handler puts the old pair back if this run stops before the new update.sh starts.
    self_journal=true
    self_update_install "$work" "$1" || return 1
    self_scripts=$ROOT
  fi
  echo "This updater doesn't understand $1, so it installed the update.sh and lib.sh of $1 from its signed release, and runs them now."
  self_tag=$1
  if [ "$patch" = true ]; then set -- --patch; [ "$now" = false ] || set -- --patch --now
  elif [ "$owner_request" = true ]; then set -- --request
  else set -- "$request"; fi
  rm -rf -- "$work"
  work=
  PLAINGYM_SELF_UPDATE=$self_tag
  export PLAINGYM_SELF_UPDATE
  exec sh "$self_scripts/update.sh" "$@"
}
# Why self_update didn't run TAG's updater, as the end of a sentence.
self_refusal() { # TAG
  case "$self_problem" in
    once) echo ", even after it updated itself once in this run" ;;
    older) echo ", and $1 isn't newer than this updater, so it doesn't update itself from it" ;;
    unavailable) echo ", and it couldn't download the deployment files of $1 to update itself" ;;
    install_failed) echo ", and installing the update.sh and lib.sh of $1 failed (check the disk), so the old ones stay" ;;
    *) echo ", and the update.sh or lib.sh of $1 failed its signed checks" ;;
  esac
}
# The nightly timer's self_update: returns only when it doesn't run TAG's updater, with the run's reason in problem.
self_update_night() { # TAG
  self_update "$1" && return 0
  echo "This updater (from $(updater_name)) doesn't understand the release manifest of $1$(self_refusal "$1")." >&2
  if [ "$self_problem" = unavailable ]; then problem=manifest_unavailable; else problem=manifest_invalid; fi
}
# The nightly run's and Update now's manifest: checked with signing_key from the release repository.
fetch_manifest() { # TAG: TAG's checked manifest in $work/manifest, or fails with the reason in problem
  problem=
  if ! { download "https://github.com/$repository/releases/download/$1/release-manifest.txt" "$work/manifest" \
    && download "https://github.com/$repository/releases/download/$1/release-manifest.txt.sig" "$work/manifest.sig"; }; then
    problem=manifest_unavailable
  elif ! manifest_verify "$signing_key" "$work/manifest" "$work/manifest.sig"; then problem=signature_invalid
  # A newer manifest format or host_format than this updater's: the caller has the release's own updater take it.
  elif ! manifest_understood "$work/manifest"; then problem=updater_outdated
  elif ! manifest_check "$work/manifest" "$1" || ! manifest_channel_check "$work/manifest" "$1"; then problem=manifest_invalid; fi
  [ -z "$problem" ]
}

rotation_check
updater_replace_pending
trap cleanup EXIT
trap 'interrupted=true; exit 130' HUP INT TERM
host_recover || fail 'Could not recover host files from an interrupted update.'
# A pull an earlier run started is settled every run, whether or not this one changes PostgreSQL, Caddy or the tunnel.
# Settling is best effort and never stops a run.
settle_infrastructure_pulls || true
# How the updater's last move to a release's image ended, in the updater's log.
updater_replace_report

# A run killed outright while PostgreSQL, Caddy or the tunnel may have run a new image: put them back on the images .env
# names first (the tunnel only when that run was moving it). The blocks below then start the pinned app as before.
if [ -f "$INFRA" ]; then
  echo "An earlier update stopped while changing $(infrastructure_names or the); starting the images .env names." >&2
  infrastructure_restore || infrastructure_restore_failed
fi

# A run killed outright during a manual update left its record: finish what its exit handler would have done.
# This run only does that, even when --rollback started it, so it reports the earlier update, not a rollback.
if [ -f "$ATTEMPT" ]; then
  read -r _ from_version to_version target_id target_floor snapshot < "$ATTEMPT"
  if [ -f "$RECOVERY" ]; then
    from_version=$(cut -f2 "$RECOVERY")
    # The obsolete pinned image may have been pruned. Only inspect opportunistically to detect a committed pin.
    committed_id=$(docker image inspect "$current" --format '{{.Id}}' 2>/dev/null || true)
  else
    previous_id=$(docker image inspect "$current" --format '{{.Id}}')
    committed_id=$previous_id
  fi
  if [ "$committed_id" = "$target_id" ]; then
    rm -f "$RECOVERY" "$ATTEMPT" "$ROOT/schema-compatibility.yaml.before"
  else
    history_started=true
    changed=true
    stage=startup
    interrupted=true
    requested_rollback=false
    # The app is down at least since now. When an earlier automatic run reported this attempt's failed rollback, it
    # kept when the app went down, and this run reports only a recovery (patch_finish).
    down_since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    # Update now killed outright leaves its in-flight marker beside the attempt. Whatever run settles the attempt, an
    # update by hand or --rollback too, reports it as that Update now and ends the marker with it (patch_finish), so no
    # later run finishes it a second time; the app went down when the marker says.
    if [ -f "$INFLIGHT" ]; then
      inflight_kind
      read -r _ _ inflight_down _ < "$INFLIGHT" || true
      if valid_instant "${inflight_down:-}"; then down_since=$inflight_down; fi
    else
      # No marker: an update by hand made this attempt, whatever run settles it, so the journal labels it that way.
      settled_by_hand=true
    fi
    reported=$(value_of "$STATE" attempt_rollback_failed)
    if [ -n "$reported" ] && [ "${reported%% *}" = "$(attempt_id)" ]; then
      attempt_reported=true
      if valid_instant "${reported#* }"; then down_since=${reported#* }; fi
    fi
    fail 'An earlier update was interrupted; checking the database, and restarting the pinned image if it can run. Run the update again afterwards.'
  fi
fi

if [ -f "$RECOVERY" ] && [ "$patch" = false ]; then
  recovery_version=$(cut -f3 "$RECOVERY")
  valid_published_version "$recovery_version" || fail 'Invalid schema recovery state. Restore the pre-upgrade snapshot; see docs/restoring.md.'
fi

# Update now's failed update that changed the database left a recovery record: the pinned version can't run on that
# database, so the marker never starts it, and the owner recovers by hand (recovery_notice). A marker whose failure was
# already reported goes, and this run goes on as asked; the block below reports one that wasn't.
if [ -f "$INFLIGHT" ] && [ -f "$RECOVERY" ]; then
  read -r _ _ _ left_by < "$INFLIGHT" || true
  [ "${left_by:-}" != rollback_failed ] || rm -f "$INFLIGHT"
fi

if [ -f "$INFLIGHT" ]; then
  # Finish the interrupted patch or Update now before accepting a separate manual update or rollback request. It is
  # reported as the run it finishes (the marker says which), whichever run started this one.
  inflight_kind
  requested_rollback=false
  work=$(mktemp -d)
  send_pending || true
  read -r from_version to_version down_at left_by < "$INFLIGHT" || true
  valid_published_version "$from_version" || from_version=-
  valid_published_version "$to_version" || to_version=-
  valid_instant "${down_at:-}" || down_at=-
  [ "${left_by:-}" = rollback_failed ] || left_by=-
  # A run killed outright whose attempt a later update by hand or --rollback settled into a recovery record: its
  # failure is reported here, once, and the version stays stopped.
  if [ -f "$RECOVERY" ]; then
    rm -f "$INFLIGHT"
    recovery_notice
    if [ "$from_version" = - ] || [ "$to_version" = - ]; then exit 1; fi
    count_failure
    finish failed rollback_failed 1
  fi
  if [ "$left_by" = rollback_failed ]; then echo 'The previous automatic update and its rollback failed; starting the pinned image again.' >&2
  else echo 'The previous automatic update was interrupted; starting the pinned image again.' >&2; fi
  if ! compose up -d --no-deps --wait --wait-timeout 90 app; then
    [ "$left_by" = - ] || fail 'The pinned image still does not start; the next run tries again.'
    inflight_mark rollback_failed
    if [ "$from_version" = - ] || [ "$to_version" = - ]; then exit 1; fi
    count_failure
    finish failed rollback_failed 1
  fi
  rm -f "$INFLIGHT"
  if [ "$from_version" = - ] || [ "$to_version" = - ]; then exit 1; fi
  if [ "$(image_version "$current")" = "$to_version" ]; then clear_failures; finish updated -; fi
  if [ "$left_by" = rollback_failed ]; then
    report_failures=$(failure_count "$to_version"); [ "$report_failures" -gt 0 ] || report_failures=-
    report_down_at=$down_at
    finish rolled_back rollback_failed 1
  fi
  count_failure
  finish rolled_back interrupted 1
fi

# The expand step of the secret files (deploy/README.md, "Secret files"): an install whose files this updater hasn't
# written yet, such as one an older updater moved to this release, gets them now from .env through the running image's
# init. The app reads them from its next start; .env keeps every value, and a failure only leaves the app on .env. On
# a --patch run (the hourly timer), a check the init refused for this .env and image isn't run again (lib.sh,
# secret_files_refused): it would only be refused again, every hour. Manual, --request and --rollback runs ignore the
# marker and check again so fixing the cause without changing .env or the image adopts the files and clears it.
if [ ! -f "$ROOT/secret-files.yaml" ] && secret_files_apply && { [ "$patch" = false ] || ! secret_files_refused "$current"; }; then
  secret_files_sync "$current" || true
fi

if [ "$requested_rollback" = true ]; then
  [ -s "$ROOT/version-history.tsv" ] || fail 'No version history exists. Restore the pre-upgrade snapshot; see docs/restoring.md.'
  current_id=$(docker image inspect "$current" --format '{{.Id}}')
  candidate=$(previous_version "$current_id")
  [ -n "$candidate" ] || fail 'There is no previous installed version in version-history.tsv.'
  to_version=$(printf '%s\n' "$candidate" | cut -f2)
  target=$(printf '%s\n' "$candidate" | cut -f3)
  target_floor=$(schema_floor)
  if [ -n "$target_floor" ] && ! version_at_least "$to_version" "$target_floor"; then
    restore_snapshot=$(floor_snapshot "$target_floor")
    snapshot_protection=
    if [ -n "$restore_snapshot" ] && [ "$restore_snapshot" != "$(guard_floor_snapshot)" ]; then
      snapshot_protection=' This history snapshot is not protected by the active schema guard and may have been pruned under normal retention.'
    fi
    # Use the current image's maintenance entry only: no migrations, snapshot, or service changes.
    snapshot_availability='Snapshot availability could not be checked; verify the backup destination before restoring.'
    if printf '%s\n' "$restore_snapshot" | grep -Eq '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'; then
      check_image=$current
      [ -z "$recovery_version" ] || check_image=$(cut -f4 "$RECOVERY")
      snapshot_check_name="plaingym-snapshot-check-$$-$(date +%s)"
      # Replace the timed shell so the deadline follows the Compose client through signal handling.
      # shellcheck disable=SC2016
      if snapshot_check=$(APP_IMAGE="$check_image" timeout -k 5 40 sh -c '
        ROOT=$1; scripts=$2; shift 2
        . "$scripts/lib.sh"
        compose_exec "$@"
      ' sh "$ROOT" "$SCRIPTS" run --rm --name "$snapshot_check_name" --no-deps -T --entrypoint node app /app/maintenance.mjs snapshot-check "$restore_snapshot" 2>/dev/null); then
        :
      else
        snapshot_check_status=$?
        snapshot_check=
        case "$snapshot_check_status" in
          124|137)
            # A timed-out Compose client may leave its one-off container behind.
            cleanup_snapshot_check "$snapshot_check_name" \
              || echo "Could not remove snapshot-check container $snapshot_check_name; remove it when Docker is available." >&2 ;;
        esac
      fi
      case "$snapshot_check" in
        'Snapshot availability: available') snapshot_availability='The named snapshot is available at the configured backup destination.' ;;
        'Snapshot availability: missing or incomplete') snapshot_availability="The named snapshot $restore_snapshot is missing or incomplete at the configured backup destination; choose another verified backup or retry a compatible release." ;;
      esac
    fi
    forward=
    [ -z "$recovery_version" ] || forward=" Or retry $recovery_version with ./update.sh IMAGE, or update to a newer compatible signed release, which keeps the data written since that snapshot."
    fail "Cannot roll back to $to_version: the schema requires $target_floor. Restore pre-upgrade snapshot ${restore_snapshot:-listed in version-history.tsv}; see docs/restoring.md.$snapshot_protection $snapshot_availability$forward Nothing was changed."
  fi
  printf '%s\n' "$target" | grep -Eq '^sha256:[a-f0-9]{64}$' || fail 'The previous image digest is invalid.'
  if ! target_id=$(docker image inspect "$target" --format '{{.Id}}' 2>/dev/null); then
    saved_pin=
    if [ -f "$ROOT/auto-update-images.tsv" ]; then
      saved_pin=$(awk -F '\t' -v image="$target" -v version="$to_version" '$2 == image && $3 == version { print $1; exit }' "$ROOT/auto-update-images.tsv")
    fi
    valid_image "$saved_pin" || fail 'The previous image is no longer local and has no saved registry pin. Pull its original image again or restore its pre-upgrade snapshot; see docs/restoring.md.'
    case "$saved_pin" in *":$to_version@sha256:"*) ;; *) fail 'The saved rollback image pin is invalid.' ;; esac
    APP_IMAGE="$saved_pin" compose pull app || fail 'Could not pull the previous image by its saved digest. Nothing was changed.'
    target_id=$(docker image inspect "$saved_pin" --format '{{.Id}}') || fail 'Could not inspect the pulled rollback image.'
  fi
  if [ "$target_id" != "$target" ] || [ "$(image_version "$target")" != "$to_version" ]; then
    fail 'The previous image identity does not match the history.'
  fi
  from_version=$(image_version "$current")
  # Pin it by name, tag and digest like an update, so the image can be pulled again if it is ever removed. An image
  # with no registry digest (a local build) has nowhere to come back from, so it keeps its image ID.
  pin=$(registry_pin "$target_id" "$to_version")
  if [ -d "$ROOT/.host-history/${target_id#sha256:}" ]; then host_source="$ROOT/.host-history/${target_id#sha256:}"; fi
  swap_image "${pin:-$target}"
  printf 'Rolled back to %s by digest. Pre-upgrade snapshot: %s.\n' "$to_version" "$snapshot"
  exit 0
fi

# --- Update now (--request) -------------------------------------------------------------------------------
# The updater container runs this every few minutes (deploy/README.md, "The updater sidecar"). The app only names a
# version an owner confirmed in Settings → Updates (request= in `gym-app auto-update check`); this run decides, as if
# the app asking were hostile: it installs the version only when it is a newer release of the install's channel, its
# signed release lists it with the image's digest, and its signed rollback floor covers the running version, so a
# failed start rolls back to it. Then it updates as ./update.sh IMAGE does: snapshot, migrate, health check, rollback;
# and as the nightly run does, it waits for the start to settle and leaves the in-flight marker while the app is down.
# Every outcome naming the version is reported, which ends the app's request; with no request it does nothing.
if [ "$owner_request" = true ]; then
  work=$(mktemp -d)
  send_pending || true
  # After a failed update that changed the database, the owner recovers by hand (docs/restoring.md).
  if [ -f "$RECOVERY" ]; then recovery_notice; exit 0; fi
  app_running || exit 0
  ask_app || { echo 'The app did not answer the update check; the next run asks again.' >&2; exit 1; }
  [ "$(value_of "$work/check" restore)" != true ] || exit 0
  [ "$(value_of "$work/check" setup)" != false ] || exit 0
  wanted=$(value_of "$work/check" request)
  [ -n "$wanted" ] || exit 0
  # The app names it as its update check offered it, without the v. A version no release could have goes unrecorded.
  valid_published_version "v${wanted#v}" || { echo 'The app asked for a version that names no release; nothing was installed.' >&2; exit 1; }
  to_version=v${wanted#v}
  version=$(image_version "$current")
  if "$published" "$version"; then from_version=$version; fi
  echo "Update now: the app asks for $to_version."
  [ "$channel" != invalid ] || finish skipped invalid_update_channel 1
  # Only a newer release of the install's channel: going back is never Update now's to do.
  "$published" "$to_version" || finish skipped not_offered 1
  [ "$from_version" != - ] || finish skipped version_unknown 1
  [ "$(version_order "$to_version" "$from_version")" = 1 ] || finish skipped not_offered 1
  [ "$(value_of "$work/check" backups)" = true ] || finish skipped backups_not_configured 1
  [ -f "$SCRIPTS/release-signing.pem" ] || finish skipped no_signing_key 1
  [ "$channel" != nightly ] || [ -f "$SCRIPTS/prerelease-signing.pem" ] || finish skipped no_prerelease_key 1
  repository=$(read_env RELEASE_REPOSITORY)
  [ -n "$repository" ] || repository=plaingym/plaingym
  valid_repository "$repository" || finish skipped release_list_unavailable 1
  # A nightly's manifest verifies only with the prerelease key, a release's only with the release key.
  signing_key=$(release_key_for "$to_version")
  if ! fetch_manifest "$to_version"; then
    # A release this updater can't read: its own updater takes the run, or the run stops here.
    [ "$problem" != updater_outdated ] || self_update_night "$to_version"
    finish skipped "$problem" 1
  fi
  target_floor=$(manifest_value "$work/manifest" rollback_floor)
  [ -n "$target_floor" ] || target_floor=$(default_rollback_floor "$to_version")
  if ! version_at_least "$from_version" "$target_floor"; then
    echo "$to_version has rollback floor $target_floor, above $from_version: going back from it would need a restore, so Update now doesn't install it. Update to a release between them first, or by hand (docs/update-reference.md)." >&2
    finish skipped rollback_floor_above 1
  fi
  image=$(manifest_value "$work/manifest" image)
  digest=$(manifest_value "$work/manifest" digest)
  target="$image:$to_version@$digest"
  valid_image "$target" || finish skipped manifest_invalid 1
  if own_app_image; then
    echo "This install's own Compose files name an image for the app, so no release can be installed. Remove that image line; APP_IMAGE in .env names the app's image." >&2
    finish skipped own_app_image 1
  fi
  # Pull while the app runs, and check what arrived before anything stops.
  APP_IMAGE="$target" compose pull app || finish skipped pull_failed 1
  if ! docker image inspect "$target" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -qxF "$image@$digest" \
    || [ "$(image_version "$target")" != "$to_version" ]; then finish skipped digest_mismatch 1; fi
  target_id=$(docker image inspect "$target" --format '{{.Id}}')
  host_status=0
  host_download "$work/manifest" "https://github.com/$repository/releases/download/$to_version" "$work" "$signing_key" || host_status=$?
  [ "$host_status" -ne 2 ] || finish skipped manifest_unavailable 1
  [ "$host_status" -eq 0 ] || finish skipped manifest_invalid 1
  keep_release_key || finish skipped release_key_copy_failed 1
  infra_status=0
  infrastructure_plan "$work/manifest" || infra_status=$?
  [ "$infra_status" -ne 2 ] || finish skipped pull_failed 1
  [ "$infra_status" -eq 0 ] || finish skipped infrastructure_check_failed 1
  updater_plan "$work/manifest"
  history_install
  remember_manual_image "$current" "$from_version"
  remember_manual_image "$target" "$to_version"
  swap_image "$target"
  printf 'Updated to %s with Update now. Coordinated pre-upgrade snapshot completed.\n' "$target"
  exit 0
fi

if [ "$patch" = false ]; then
  [ "$channel" != invalid ] || fail 'UPDATE_CHANNEL in .env is neither stable nor nightly (invalid_update_channel). Set it to one of them, or remove the line to follow stable releases. Nothing was changed.'
  target=$request
  # A registry tag can be moved to another image: a release tag in the request must be the image's own version. A
  # tag with a suffix (v1.2.3-rc.1) or a request by digest alone names no release. A release-shaped tag that isn't
  # canonical (v01.10.0) never matches a label, so it is refused too. A nightly prerelease's tag needs its channel.
  requested_tag=${request%@sha256:*}
  case "${requested_tag##*/}" in
    *:*) requested_tag=${requested_tag##*:}; requested_tag=v${requested_tag#v} ;;
    *) requested_tag= ;;
  esac
  if nightly_version "$requested_tag" && [ "$channel" != nightly ]; then fail "$nightly_refusal"; fi
  if [ -z "$recovery_version" ]; then
    [ "$target" != "$current" ] || { echo 'Already on the requested image.'; exit 0; }
  fi
  ! own_app_image || fail "This install's own Compose files name an image for the app, so an update would start that image instead of the release. Remove that image line (APP_IMAGE in .env names the app's image), then run this again. Nothing was changed."
  # Pull while the app runs, then compare what the request names with the running image: a tag of the running
  # release, or its digest, is the same image however the pin spells it.
  APP_IMAGE="$target" compose pull app
  target_id=$(docker image inspect "$target" --format '{{.Id}}')
  if [ -z "$recovery_version" ] && [ "$target_id" = "$(docker image inspect "$current" --format '{{.Id}}' 2>/dev/null || true)" ]; then
    echo 'Already on the requested image.'
    exit 0
  fi
  history_install
  if [ -n "$recovery_version" ]; then from_version=$(cut -f2 "$RECOVERY"); else from_version=$(image_version "$current"); fi
  to_version=$(image_version "$target")
  # An image labelled as a nightly prerelease is one, however the request names it.
  if nightly_version "$to_version" && [ "$channel" != nightly ]; then fail "$nightly_refusal"; fi
  if { printf '%s\n' "$requested_tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || nightly_version "$requested_tag"; } && [ "$to_version" != "$requested_tag" ]; then
    fail "The image's version doesn't match the requested tag. Nothing was changed."
  fi
  # A release version label this updater doesn't understand (vX.Y.Z with a suffix it doesn't know) is no missing label:
  # the release is signed, and only its own updater can check it, so this one updates itself from the release's signed
  # manifest first (self_update). Any other label (a local build's, say) names no release. With --unsigned the image
  # installs unchecked, as one with no release version label does.
  if [ "$unsigned" = false ] && ! valid_published_version "$to_version" && label_release=$(label_tag "$to_version"); then
    label_refusal="This updater (from $(updater_name)) doesn't understand the image's version label $(shown_label "$to_version")"
    release_source
    work=$(mktemp -d)
    { download "https://github.com/$repository/releases/download/$label_release/release-manifest.txt" "$work/manifest" \
      && download "https://github.com/$repository/releases/download/$label_release/release-manifest.txt.sig" "$work/manifest.sig"; } \
      || fail "$label_refusal, and it couldn't download the signed release manifest of $label_release from $repository to update itself. Check network access and that the release exists, then retry. Nothing was changed."
    # The manifest's channel names the one key it may verify with, as a known version does (lib.sh, release_key_for).
    case "$(manifest_value "$work/manifest" channel)" in
      '') signing_key=$SCRIPTS/release-signing.pem ;;
      prerelease) [ "$channel" = nightly ] || fail "$nightly_refusal"; signing_key=$SCRIPTS/prerelease-signing.pem ;;
      *) fail "$label_refusal, and its release manifest names a channel this updater has no key for. Nothing was changed." ;;
    esac
    signing_key_check
    manifest_verify "$signing_key" "$work/manifest" "$work/manifest.sig" || fail 'Invalid signed release manifest.'
    self_update "$label_release" || fail "$label_refusal$(self_refusal "$label_release"). Nothing was changed."
  fi
  if "$published" "$to_version"; then
    work=$(mktemp -d)
    release_source
    # A nightly's manifest verifies only with the prerelease key, a release's only with the release key.
    signing_key=$(release_key_for "$to_version")
    signing_key_check
    { download "https://github.com/$repository/releases/download/$to_version/release-manifest.txt" "$work/manifest" \
      && download "https://github.com/$repository/releases/download/$to_version/release-manifest.txt.sig" "$work/manifest.sig"; } \
      || fail "Could not download the signed release manifest and signature for $to_version from $repository. Check network access and that the release exists; for forks set RELEASE_REPOSITORY to their release repository (docs/update-reference.md#the-release-signing-key), then retry. Nothing was changed."
    manifest_verify "$signing_key" "$work/manifest" "$work/manifest.sig" || fail 'Invalid signed release manifest.'
    # A manifest format or host_format newer than this updater's: the release's own updater takes it.
    if ! manifest_understood "$work/manifest"; then
      self_update "$to_version" || fail "This updater (from $(updater_name)) doesn't understand the format of the signed release manifest of $to_version$(self_refusal "$to_version"). Nothing was changed."
    fi
    if ! manifest_check "$work/manifest" "$to_version" || ! manifest_channel_check "$work/manifest" "$to_version"; then fail 'Invalid signed release manifest.'; fi
    manifest_image=$(manifest_value "$work/manifest" image); manifest_digest=$(manifest_value "$work/manifest" digest)
    docker image inspect "$target" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -qxF "$manifest_image@$manifest_digest" || fail 'The requested image does not match its signed release digest.'
    # One pin form on every path: the signed name, the release tag and the signed digest.
    target="$manifest_image:$to_version@$manifest_digest"
    target_floor=$(manifest_value "$work/manifest" rollback_floor)
    [ -n "$target_floor" ] || target_floor=$to_version
    previous_floor=$(schema_floor)
    [ -z "$previous_floor" ] || version_at_least "$to_version" "$previous_floor" || fail "The schema requires $previous_floor. Restore the pre-upgrade snapshot; see docs/restoring.md."
    if [ -n "$recovery_version" ]; then
      version_at_least "$to_version" "$recovery_version" || fail "Recovery requires $recovery_version or a newer compatible signed release. Restore the pre-upgrade snapshot to go back; see docs/restoring.md. Nothing was changed."
      version_at_least "$recovery_version" "$target_floor" || fail "Recovery requires a release whose rollback floor covers $recovery_version; $to_version has floor $target_floor. Nothing was changed."
    fi
    if ! version_at_least "$from_version" "$target_floor"; then
      echo "$to_version has rollback floor $target_floor. Once it migrates the database, $from_version can't run on it: --rollback will refuse, and the way back is the pre-upgrade snapshot (docs/restoring.md)."
    fi
    host_status=0
    host_download "$work/manifest" "https://github.com/$repository/releases/download/$to_version" "$work" "$signing_key" || host_status=$?
    [ "$host_status" -ne 2 ] || fail "Could not download the deployment files of $to_version. Nothing was installed."
    [ "$host_status" -eq 0 ] || fail 'Invalid signed host files or release signing key change. Nothing was installed.'
    keep_release_key || fail 'Could not prepare the signed host files. Nothing was installed.'
    infra_status=0
    infrastructure_plan "$work/manifest" || infra_status=$?
    [ "$infra_status" -ne 2 ] || fail "Could not pull the $(infrastructure_names or) image of $to_version. Nothing was changed."
    [ "$infra_status" -eq 0 ] || fail "The $(infrastructure_names or) image of $to_version failed its check. Nothing was changed."
    updater_plan "$work/manifest"
  fi
  if [ -n "$recovery_version" ] && ! "$published" "$to_version"; then
    fail "Recovery requires $recovery_version or a newer compatible signed release. Nothing was changed."
  fi
  if ! "$published" "$to_version" && [ "$unsigned" = false ]; then
    fail "This image has no release version label, so its signature can't be checked. To install it anyway, run ./update.sh --unsigned IMAGE. Nothing was changed."
  fi
  [ -n "$work" ] || work=$(mktemp -d)
  if [ -z "$recovery_version" ]; then remember_manual_image "$current" "$from_version"; fi
  remember_manual_image "$target" "$to_version"
  swap_image "$target"
  printf 'Updated to %s. Coordinated pre-upgrade snapshot completed.\n' "$target"
  exit 0
fi

work=$(mktemp -d)
send_pending || true

# Once a night, in the three hours from the start hour the owner picks (0 to 21, so the window never crosses
# midnight; default 02:00–05:00) where the gym is. The timer fires every hour; the other runs stop here.
# Each run asks the app for the gym's timezone and start hour, so a changed zone counts from its next night. The zone
# and hour it last gave are the fallback while the app can't answer (or a restore holds it); with those, a run outside
# the window stops without a result, and with no zone known yet a failed check is reported. An app that names no
# start hour (one older than the setting) means 02:00.
due() { in_window "$1" "$2" && ! tonight_done "$1" "$2"; }
valid_window_start() { case "$1" in [0-9]|1[0-9]|2[01]) return 0 ;; *) return 1 ;; esac; }
# Once a night: with the same zone and start hour, tonight's date is done. After a change of start hour, tonight's
# date or a run less than six hours ago counts; after a change of zone, only a run less than six hours ago does. So
# moving the window just after a night's run doesn't start a second run the same evening. A state from before the
# start hour was stored means 02:00.
tonight_done() {
  night_zone=$(value_of "$STATE" night_zone)
  night_start=$(value_of "$STATE" night_start)
  valid_window_start "$night_start" || night_start=2
  if [ -z "$night_zone" ] || [ "$night_zone" = "$1" ]; then
    [ "$(value_of "$STATE" night)" != "$(TZ="$1" date +%F)" ] || return 0
    [ "$night_start" != "$2" ] || return 1
  fi
  night_at=$(value_of "$STATE" night_at)
  case "$night_at" in ''|*[!0-9]*) return 1 ;; esac
  [ $(($(date -u +%s) - night_at)) -lt 21600 ]
}
cached=$(value_of "$STATE" timezone)
valid_timezone "$cached" || cached=
cached_start=$(value_of "$STATE" window_start)
valid_window_start "$cached_start" || cached_start=2
answered=false
app_up=false
if app_running; then
  app_up=true
  if ask_app; then answered=true; fi
fi
timezone=$cached
window_start=$cached_start
if [ "$answered" = true ] && [ "$(value_of "$work/check" restore)" != true ]; then
  # Before the setup wizard creates the gym there is nothing to update, and nowhere to record a result.
  if [ "$(value_of "$work/check" setup)" = false ]; then echo 'The gym is not set up yet; nothing to update.'; exit 0; fi
  timezone=$(value_of "$work/check" timezone)
  valid_timezone "$timezone" || timezone=UTC
  [ "$timezone" = "$cached" ] || state_set timezone "$timezone"
  window_start=$(value_of "$work/check" window_start)
  valid_window_start "$window_start" || window_start=2
  [ "$window_start" = "$(value_of "$STATE" window_start)" ] || state_set window_start "$window_start"
fi
restart_ready=true
# The run an updater that updated itself started is tonight's run, already in the window.
if [ "$now" = false ] && [ "$self_updated" = false ] && [ -n "$timezone" ] && ! due "$timezone" "$window_start"; then exit 0; fi
repository=$(read_env RELEASE_REPOSITORY)
[ -n "$repository" ] || repository=plaingym/plaingym
# The updater's own move, handed over by the run that took the night and reported its result (updater_retry): only that,
# with no check, no result and that run's exit status. The exit handler still restarts a server that needs it, which the
# run that handed over left to this one.
if [ "$self_updated" = true ] && [ -n "$night_status" ]; then
  run_result=$night_result
  from_version=$(image_version "$current")
  from_version=${from_version%%+*}
  if valid_published_version "$from_version" && valid_repository "$repository"; then
    updater_retry_ready=true
    updater_retry "$night_status" || true
  fi
  exit "$night_status"
fi
if [ "$answered" = false ]; then
  [ "$app_up" = true ] || echo 'The app is not running.' >&2
  finish skipped check_failed 1
fi
[ "$(value_of "$work/check" restore)" != true ] || finish skipped restore_in_progress
state_set night "$(TZ="$timezone" date +%F)"
state_set night_zone "$timezone"
state_set night_at "$(date -u +%s)"
state_set night_start "$window_start"

version=$(image_version "$current")
if "$published" "$version"; then from_version=$version; fi
[ "$channel" != invalid ] || finish skipped invalid_update_channel 1
[ "$(value_of "$work/check" enabled)" = true ] || finish skipped disabled
[ "$(value_of "$work/check" backups)" = true ] || finish skipped backups_not_configured
[ -f "$SCRIPTS/release-signing.pem" ] || finish skipped no_signing_key
[ "$channel" != nightly ] || [ -f "$SCRIPTS/prerelease-signing.pem" ] || finish skipped no_prerelease_key
# An install that left the nightly channel while on a nightly waits, as expected, for the next stable minor release,
# which the owner installs by hand.
if [ "$from_version" = - ] && [ "$channel" = stable ] && nightly_version "$version"; then
  # Only the checked version goes in the result, without any build metadata after it.
  from_version=${version%%+*}
  # The updater's own move is tried again here too, from the running nightly's manifest.
  ! valid_repository "$repository" || updater_retry_ready=true
  finish skipped waiting_for_stable
fi
[ "$from_version" != - ] || finish skipped version_unknown 1
[ "$from_version" != v0.0.0 ] || finish skipped version_unknown 1

valid_repository "$repository" || finish skipped release_list_unavailable 1
# Every result from here on that isn't an update leaves the app on its release, so the updater's own move is tried again
# after it where it didn't happen.
updater_retry_ready=true
# Only tag names are read from the list; the signed manifest below is what is trusted. Read up to 10 pages of 100
# releases, until a page that isn't full. A page that can't be read ends the run: never choose from part of the list.
tags=
page=1
while :; do
  address="https://api.github.com/repos/$repository/releases?per_page=100"
  [ "$page" -eq 1 ] || address="$address&page=$page"
  download "$address" "$work/releases.json" 5000000 || finish skipped release_list_unavailable 1
  if [ "$channel" = nightly ]; then page_tags=$(release_choices "$work/releases.json") || finish skipped release_list_unavailable 1
  else page_tags=$(grep -Eo '"tag_name"[[:space:]]*:[[:space:]]*"v[0-9]+\.[0-9]+\.[0-9]+"' "$work/releases.json" | grep -Eo 'v[0-9]+\.[0-9]+\.[0-9]+' || true); fi
  tags=$(printf '%s\n%s' "$tags" "$page_tags")
  if [ "$(grep -o '"tag_name"' "$work/releases.json" | wc -l)" -lt 100 ] || [ "$page" -ge 10 ]; then break; fi
  page=$((page + 1))
done
held_back() { # TAG
  # The owner went back from this release or a newer patch: only a newer one installs by itself.
  # On the nightly channel, newer ones refused or held are reported after it (finish).
  if declined_patch "$1"; then finish skipped rolled_back_version; fi
  # A release that failed twice waits for a newer patch; the owner's run with --now tries it again.
  failures=$(failure_count "$1")
  if [ "$now" = false ] && [ "$failures" -ge 2 ]; then report_failures=$failures; finish skipped repeated_failure; fi
}
hash='^[a-f0-9]{64}$'
old=
if [ "$channel" = nightly ]; then
  # The nightly channel takes the newest newer release of the running major, nightly prerelease or release alike,
  # whose signed migrations are the running image's: an automatic update never changes the database, and never goes to
  # a lower version. A newer one that changes them waits for update.sh IMAGE, as a new minor release does. One whose
  # manifest can't be used, or whose signed rollback floor is above the running version, is passed over for an older
  # one; when none installs, the newest passed over says why. When an older one is chosen, the newest refused on purpose
  # is reported after the night's result (refused_report), whether it installed, was held back, failed a later check or
  # rolled back, so the tile names it; and after it the newest that changes the database, which is reported even when
  # nothing was refused.
  old=$(migrations_of "$current") || old=
  printf '%s\n' "$old" | grep -Eq "$hash" || finish skipped image_check_failed 1
  tag=
  passed=
  for candidate in $(newer_in_major "$from_version" "$tags"); do
    signing_key=$(release_key_for "$candidate")
    refusal=
    note=
    if fetch_manifest "$candidate"; then
      candidate_floor=$(manifest_value "$work/manifest" rollback_floor)
      [ -n "$candidate_floor" ] || candidate_floor=$(default_rollback_floor "$candidate")
      if [ "$(manifest_value "$work/manifest" migrations)" != "sha256:$old" ]; then problem=migrations_changed
      # Not a broken manifest: once an older one installs, a later night can reach it.
      elif ! version_at_least "$from_version" "$candidate_floor"; then
        problem=rollback_floor_above
        note=" (its rollback floor $candidate_floor is above $from_version)"
      else tag=$candidate; break; fi
    else
      # The newest release this updater can't read: its own updater takes tonight's run, or it is passed over.
      [ "$problem" != updater_outdated ] || self_update_night "$candidate"
      refusal=$problem
    fi
    echo "Passing over $candidate: $problem$note."
    [ -n "$passed" ] || { passed=$candidate; passed_problem=$problem; }
    # Only one that changes the database waits for the owner; one whose manifest couldn't be downloaded is tried again.
    [ "$problem" != migrations_changed ] || [ -n "$held" ] || { held=$candidate; held_problem=$problem; }
    case "$refusal" in signature_invalid|manifest_invalid) [ -n "$refused" ] || { refused=$candidate; refused_problem=$refusal; } ;; esac
  done
  if [ -z "$tag" ]; then
    [ -n "$passed" ] || finish up_to_date -
    to_version=$passed
    # A newer version that changes the database is expected; one the updater couldn't use is a problem.
    [ "$passed_problem" = migrations_changed ] || finish skipped "$passed_problem" 1
    finish skipped migrations_changed
  fi
  to_version=$tag
  refusals_follow=true
  held_back "$tag"
else
  tag=$(newest_patch "$from_version" "$tags")
  [ -n "$tag" ] || finish up_to_date -
  to_version=$tag
  held_back "$tag"
  signing_key=$SCRIPTS/release-signing.pem
  if ! fetch_manifest "$tag"; then
    [ "$problem" != updater_outdated ] || self_update_night "$tag"
    finish skipped "$problem" 1
  fi
fi
target_floor=$(manifest_value "$work/manifest" rollback_floor)
[ -n "$target_floor" ] || target_floor=$(default_rollback_floor "$tag")
# Only a stable patch gets here with a floor above the running version (a chosen nightly's floor was checked above): a
# patch keeps its minor's floor, so its manifest is broken, and a later night would only pick the same patch again.
version_at_least "$from_version" "$target_floor" || finish skipped manifest_invalid 1
image=$(manifest_value "$work/manifest" image)
digest=$(manifest_value "$work/manifest" digest)
target="$image:$tag@$digest"
valid_image "$target" || finish skipped manifest_invalid 1

# An image an own Compose file names for the app would replace the release every Compose call starts.
if own_app_image; then
  echo "This install's own Compose files name an image for the app, so no release can be installed. Remove that image line; APP_IMAGE in .env names the app's image." >&2
  finish skipped own_app_image 1
fi
# Pull while the app runs, and check what arrived before anything stops.
APP_IMAGE="$target" compose pull app || finish skipped pull_failed 1
remember_image "$(docker image inspect "$target" --format '{{.Id}}' 2>/dev/null || true)" "$image:$tag@$digest" "$tag"
if ! docker image inspect "$target" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -qxF "$image@$digest" \
  || [ "$(image_version "$target")" != "$tag" ]; then finish skipped digest_mismatch 1; fi
# Patch releases never change the database: the release workflow refuses them, and so does this check. The nightly
# channel's choice above already read the running image's migrations.
[ -n "$old" ] || old=$(migrations_of "$current") || old=
new=$(migrations_of "$target") || new=
if ! printf '%s\n' "$old" | grep -Eq "$hash" || ! printf '%s\n' "$new" | grep -Eq "$hash"; then finish skipped image_check_failed 1; fi
[ "$old" = "$new" ] || finish skipped migration_in_patch 1
[ "sha256:$new" = "$(manifest_value "$work/manifest" migrations)" ] || finish skipped manifest_invalid 1
host_status=0
host_download "$work/manifest" "https://github.com/$repository/releases/download/$tag" "$work" "$signing_key" || host_status=$?
[ "$host_status" -ne 2 ] || finish skipped manifest_unavailable 1
[ "$host_status" -eq 0 ] || finish skipped manifest_invalid 1
keep_release_key || finish skipped release_key_copy_failed 1
infra_status=0
infrastructure_plan "$work/manifest" || infra_status=$?
[ "$infra_status" -ne 2 ] || finish skipped pull_failed 1
[ "$infra_status" -eq 0 ] || finish skipped infrastructure_check_failed 1
updater_plan "$work/manifest"

history_install
swap_image "$target"
exit 0
