#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# The updater sidecar (deploy/README.md, "The updater sidecar"): the one-file Compose install's update path. It runs the
# installer's updater, update.sh, on the project folder Compose started it from, on a schedule: `update.sh --patch`
# every hour (the nightly patch run, which acts once a night in the window the owner picks in Settings → Updates) and
# `update.sh --request` every few minutes (Update now: a version an owner confirmed there). Both ask the app through
# `gym-app auto-update check` in its container, as the installer's timer does; this container listens on nothing.
#
#   plaingym-updater [run]           the schedule, the container's command
#   plaingym-updater patch [--now]   one nightly run now (--now: outside the night's window too)
#   plaingym-updater request         one check for Update now, now
#
# update.sh, lib.sh and the release signing keys are this image's own. The project folder, mounted at /install, holds
# only what they work on: compose.yaml, the .env whose APP_IMAGE pins the app's image (compose.yaml reads it, so every
# start of the project keeps the installed version), and update.sh's state. A script or key in the folder, such as the
# ones an earlier release's updater kept there, is never run or trusted. The folder is reached at its path on the host
# too, so the paths Compose gives Docker (the zip's config files) are the host's. compose.yaml and .env decide what runs
# on the host as root, so a folder that its group or others can write in gets a warning, here and on the Health page.
#
# This container moves with the releases too: an update to a newer release pins that release's updater image in .env
# (UPDATER_IMAGE) with the app's, and once its run has ended a short-lived container of this image replaces this one
# with the project's updater service on the new image, or keeps this image when the new one doesn't keep running
# (update.sh, updater_plan; lib.sh, updater_replace). Docker starts that container again if Docker or the host restarts
# during the move, and it finishes the move first; the moved updater's first run prints how the move ended, after the
# result of the run before it, whose log went with the container the move replaced.
set -eu
umask 077
mount=/install
scripts=/usr/share/plaingym-updater
request_seconds=${UPDATER_REQUEST_SECONDS:-300}
patch_seconds=${UPDATER_PATCH_SECONDS:-3600}
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
case "$request_seconds:$patch_seconds" in
  *[!0-9:]*|:*|*:|0*|*:0*) log 'UPDATER_REQUEST_SECONDS and UPDATER_PATCH_SECONDS are whole numbers of seconds.' >&2; exit 2 ;;
esac
ROOT=$mount
# shellcheck source=deploy/lib.sh
. "$scripts/lib.sh"

# This container's ID, from the hostname file Docker mounts into it (the hostname itself can be set to anything).
self_id() {
  self=$(sed -n 's#^.*/containers/\([0-9a-f]\{64\}\)/hostname .*$#\1#p' /proc/self/mountinfo | head -n 1)
  [ -n "$self" ] || self=$(hostname)
  printf '%s\n' "$self"
}

# Sets ROOT to the project folder's path on the host and COMPOSE_PROJECT_NAME to the project, from this container's
# own Compose label and mount, puts the app's pin in place, and returns 1 (after saying why) when nothing can run yet.
prepare() {
  inspected=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}|{{range .Mounts}}{{if eq .Destination "/install"}}{{.Source}}{{end}}{{end}}' "$(self_id)") \
    || { log 'Docker did not answer through /var/run/docker.sock; check that compose.yaml mounts it.'; return 1; }
  project=${inspected%%|*}
  host=${inspected#*|}
  printf '%s\n' "$project" | grep -Eq '^[a-z0-9][a-z0-9_-]*$' \
    || { log 'This container was not started as a Compose service; start it with the project, from its compose.yaml.'; return 1; }
  case "$host" in
    /*) ;;
    *) log 'The project folder is not mounted at /install; start this container from the release'"'"'s compose.yaml.'; return 1 ;;
  esac
  case "$host" in *:*) log "The project folder's path $host has a colon, which Compose's file lists can't hold; move the project to another folder."; return 1 ;; esac
  if [ "$host" != "$mount" ]; then
    if [ -L "$host" ]; then
      [ "$(readlink "$host")" = "$mount" ] || { log "$host is another link in this container."; return 1; }
    elif [ -e "$host" ]; then
      log "The project folder's path $host is a path of this container's own; move the project to another folder."; return 1
    elif ! { mkdir -p "$(dirname "$host")" && ln -s "$mount" "$host"; }; then
      log "Could not reach the project folder as $host."; return 1
    fi
  fi
  ROOT=$host
  COMPOSE_PROJECT_NAME=$project
  export COMPOSE_PROJECT_NAME
  [ -f "$ROOT/compose.yaml" ] || { log 'The project folder has no compose.yaml. Save the release'"'"'s compose.yaml there under that name.'; return 1; }
  # The installed version can only be kept where compose.yaml takes the app's image from APP_IMAGE.
  # shellcheck disable=SC2016 # compose.yaml's own text, which Compose expands.
  case "$(compose_image "$ROOT/compose.yaml" app)" in
    '${APP_IMAGE:'*) ;;
    *) log 'compose.yaml names the app'"'"'s image itself, so an update could not keep the version it installs. Use the compose.yaml of a release.'; return 1 ;;
  esac
  pin_app || return 1
  share_files
  check_folder
}

# Whether the group or others can write in the project folder, or change its compose.yaml, its .env, a Compose file
# update.sh keeps there or one of the install's own, in UPDATER_FOLDER (loose or closed), which update.sh gives the app
# for the Health page. The log says so once, and again after a change. It stops nothing: an update that waits leaves the
# gym without its fixes.
UPDATER_FOLDER=
loose_path() { # "MODE PATH" of the first of them that the group or others can write to, or nothing.
  { printf '%s\n' "$ROOT/." "$ROOT/compose.yaml" "$ROOT/.env" "$ROOT/schema-compatibility.yaml" \
      "$ROOT/infrastructure-images.yaml" "$ROOT/update-channel.yaml" "$ROOT/secret-files.yaml"
    owner_compose_files; } | while IFS= read -r folder_path; do
    folder_mode=$(stat -L -c %a "$folder_path" 2>/dev/null) || continue
    case "$folder_mode" in *[2367]?|*?[2367]) printf '%s %s\n' "$folder_mode" "${folder_path%/.}"; break ;; esac
  done
}
folder_loose=
check_folder() {
  folder_before=$UPDATER_FOLDER folder_loose_before=$folder_loose
  folder_loose=$(loose_path)
  UPDATER_FOLDER=closed
  [ -z "$folder_loose" ] || UPDATER_FOLDER=loose
  export UPDATER_FOLDER
  [ "$UPDATER_FOLDER $folder_loose" != "$folder_before $folder_loose_before" ] || return 0
  if [ "$UPDATER_FOLDER" = loose ]; then
    log "Warning: accounts other than the owner can write to ${folder_loose#* } (mode ${folder_loose%% *}). The project folder's Compose files and .env decide what runs on this server as root: let only administrators change them (docs/install-nas.md, \"Who can change the project folder\"). Updates go on."
  elif [ -n "$folder_before" ]; then
    log 'Only the owner can write in the project folder now.'
  fi
}

# The first time, .env gets the image compose.yaml names when .env names none (the release's), which is the one this
# start of the project runs; from then on update.sh changes it, and every start of the project reads it. The other lines
# of an .env the owner keeps stay as they are. A release's compose.yaml is never pinned from the app's container: right
# after the owner put a newer release's compose.yaml in place and started the project, the only app container may still
# be the old, stopped one.
pin_app() {
  [ ! -f "$ROOT/.env" ] || [ -z "$(read_env APP_IMAGE)" ] || return 0
  pin=$(compose_image "$ROOT/compose.yaml" app)
  # shellcheck disable=SC2016 # compose.yaml's own text, which Compose expands.
  case "$pin" in
    '${APP_IMAGE:-'*'}') pin=${pin#'${APP_IMAGE:-'}; pin=${pin%'}'} ;;
    # A compose.yaml that names no image of its own (the repository's, which needs APP_IMAGE set): the image of the app
    # this start runs, once it runs.
    *)
      app=$(docker ps --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" --filter label=com.docker.compose.service=app --filter status=running --format '{{.ID}}' | head -n 1)
      [ -n "$app" ] || { log 'Waiting for the app to run, to pin its image.'; return 1; }
      pin=$(docker inspect --format '{{.Config.Image}}' "$app") || return 1 ;;
  esac
  valid_image "$pin" || { log "The app's image $pin names no version or digest; the updater does nothing until it does."; return 1; }
  # Given to compose.yaml's owner before it replaces .env, so that owner's Compose never meets a .env it can't read.
  owner=$(folder_owner)
  if ! { { if [ -f "$ROOT/.env" ]; then awk 'index($0, "APP_IMAGE=") != 1' "$ROOT/.env"; fi; printf 'APP_IMAGE=%s\n' "$pin"; } > "$ROOT/.env.updater-next" \
    && chmod 0600 "$ROOT/.env.updater-next" && { [ -z "$owner" ] || chown "$owner" "$ROOT/.env.updater-next"; } \
    && mv "$ROOT/.env.updater-next" "$ROOT/.env"; }; then
    rm -f "$ROOT/.env.updater-next"; log 'Could not write .env in the project folder.'; return 1
  fi
  log "Pinned the app's image in .env: $pin."
}

# Compose reads .env and the files its COMPOSE_FILE names at every start of the project, on a plain Docker host also as
# the folder's owner without sudo. This container and update.sh write them as root, so each goes back to compose.yaml's
# owner with its mode kept (600 for .env). A folder whose compose.yaml root owns stays as it is.
folder_owner() { # The uid:gid of compose.yaml, or nothing when root owns it.
  owner=$(stat -c %u:%g "$ROOT/compose.yaml" 2>/dev/null) || return 0
  case "$owner" in ''|0:*) ;; *) printf '%s\n' "$owner" ;; esac
}
share_files() {
  owner=$(folder_owner)
  [ -n "$owner" ] || return 0
  { echo .env; read_env COMPOSE_FILE 2>/dev/null | tr ':' '\n'; } | while IFS= read -r file; do
    case "$file" in ''|.|..|*/*) continue ;; esac
    { [ -f "$ROOT/$file" ] && [ ! -L "$ROOT/$file" ] && [ "$(stat -c %u "$ROOT/$file")" = 0 ]; } || continue
    chown -h "$owner" "$ROOT/$file" || log "Could not give $file back to the owner of the project folder's compose.yaml."
  done
}

# This image's update.sh, told which folder is the install (update.sh, PLAINGYM_INSTALL_ROOT), in the background, so a
# stop signal reaches it and its exit handler puts the app back.
child=
stop() {
  trap - TERM INT
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  exit 143
}
trap stop TERM INT
run_update() { # ARGS
  PLAINGYM_INSTALL_ROOT=$ROOT sh "$scripts/update.sh" "$@" &
  child=$!
  status=0
  wait "$child" || status=$?
  child=
  share_files
  return "$status"
}
pause() { # SECONDS
  sleep "$1" &
  child=$!
  wait "$child" || true
  child=
}

case "${1:-run}:$#" in
  run:0|run:1)
    log "The updater checks for Update now every $request_seconds seconds and runs the nightly patch check every $patch_seconds seconds."
    # A run that finds the update lock taken (another run, or the move of this updater to a release's image, which holds
    # it until the moved updater keeps running) exits with this status, so the nightly run is tried again at the next
    # check for Update now, not a whole patch interval later.
    busy=75
    UPDATE_BUSY_STATUS=$busy
    export UPDATE_BUSY_STATUS
    next_patch=0
    while :; do
      if prepare; then
        # The first run also finishes one an earlier container left halfway (update.sh's recovery).
        if [ "$(date +%s)" -ge "$next_patch" ]; then
          patch_status=0
          run_update --patch || patch_status=$?
          [ "$patch_status" = "$busy" ] || next_patch=$(($(date +%s) + patch_seconds))
        fi
        run_update --request || true
        pause "$request_seconds"
      else
        pause 60
      fi
    done ;;
  patch:1) prepare && run_update --patch ;;
  patch:2) [ "$2" = --now ] || { echo 'Usage: plaingym-updater [run] | patch [--now] | request' >&2; exit 2; }; prepare && run_update --patch --now ;;
  request:1) prepare && run_update --request ;;
  *) echo 'Usage: plaingym-updater [run] | patch [--now] | request' >&2; exit 2 ;;
esac
