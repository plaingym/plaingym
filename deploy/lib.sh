#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Shared host-side helpers. Do not enable shell tracing: .env contains secrets.
plaingym_shared_helpers_loaded() { :; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
valid_image() {
  printf '%s\n' "$1" | grep -Eq '^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(:v?[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?|@sha256:[a-f0-9]{64})$'
}
read_env() { # KEY [FILE] [UNIQUE]; the last value wins unless UNIQUE is true.
  # The installer writes unquoted single-line values. Never source a config file.
  awk -v key="$1" -v single="${3:-false}" 'index($0, key "=") == 1 { n++; sub(/^[^=]*=/, ""); value=$0 } END { if (single != "true" || n == 1) print value }' "${2:-$ROOT/.env}"
}
# env_install NEXT KEY...: make NEXT the install's .env, but only when it keeps every other line of .env unchanged and
# in order, so a write cut short (a full disk) can never replace .env and lose its secrets. On any mismatch or error
# NEXT is removed and .env stays as it was. Prints nothing.
env_install() {
  env_next=$1; shift
  env_keys=$(printf '%s|' "$@")
  env_keys="^(${env_keys%|})="
  # A failed read adds a different marker to each side, so two failures never match.
  if [ -s "$env_next" ] \
    && env_kept=$({ awk -v keys="$env_keys" '$0 !~ keys' "$ROOT/.env" || echo 'unreadable .env'; } | sha256sum) \
    && env_next_kept=$({ awk -v keys="$env_keys" '$0 !~ keys' "$env_next" || echo 'unreadable next .env'; } | sha256sum) \
    && [ "$env_kept" = "$env_next_kept" ] \
    && chmod 0600 "$env_next" \
    && mv "$env_next" "$ROOT/.env"; then
    return 0
  fi
  rm -f "$env_next"
  return 1
}
image_name_pattern='^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)+$'
version_pattern='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
# A nightly prerelease of next (deploy/README.md, "Prereleases"): vX.Y.0-nightly.N, which sorts above every vX.(Y-1).*
# release and below vX.Y.0. Only a manifest signed for the prerelease channel may carry one.
nightly_version_pattern='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.0-nightly\.([1-9][0-9]{0,5})$'
valid_image_name() { printf '%s\n' "$1" | grep -Eq "$image_name_pattern"; }
# The only PostgreSQL and Caddy images a release may name: major 18 on the default variant, and Caddy 2 on Alpine,
# each by digest (docs/update-reference.md, "PostgreSQL and Caddy images").
postgres_image_pattern='^postgres:18(\.[0-9]{1,3})?@sha256:[a-f0-9]{64}$'
caddy_image_pattern='^caddy:2\.[0-9]{1,3}\.[0-9]{1,3}-alpine@sha256:[a-f0-9]{64}$'
# The release's updater sidecar image (deploy/README.md, "The updater sidecar"), by its tag and digest.
updater_image_pattern='^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[a-f0-9]{64}$'
# The Cloudflare Tunnel image of the one-file Compose install's tunnel route (compose.nas.yaml), by its date tag
# (such as 2026.12.0) and digest.
tunnel_image_pattern='^cloudflare/cloudflared:[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}@sha256:[a-f0-9]{64}$'
compose_image() { # FILE SERVICE: the first image: value in SERVICE's block under services:, or nothing
  # Written for compose.yaml's own layout: two-space service names and four-space keys.
  awk -v service="$2" '
    /^[^ #]/ { services = ($0 ~ /^services:[[:space:]]*$/); inside = 0; next }
    services && /^  [^ #]/ { inside = ($0 ~ ("^  " service ":[[:space:]]*$")); next }
    inside && /^    image:/ {
      value = $0; sub(/^    image:[[:space:]]*/, "", value); sub(/[[:space:]]+$/, "", value)
      if (value ~ /^\047.*\047$/ || value ~ /^".*"$/) value = substr(value, 2, length(value) - 2)
      print value; exit
    }' "$1"
}
infrastructure_file() { # SERVICE...: the text of infrastructure-images.yaml for these services (postgres, caddy, tunnel)
  # Each service defaults to the image compose.yaml names, so the file changes nothing until .env names another. The
  # tunnel is listed only where compose.yaml has its service with an image: a service this file named alone would be a
  # new one, which every start of the project would run.
  infrastructure_tunnel=$(compose_image "$ROOT/compose.yaml" tunnel) || return 1
  infrastructure_header="PostgreSQL and Caddy run the images .env names (POSTGRES_IMAGE, CADDY_IMAGE)."
  if [ -n "$infrastructure_tunnel" ]; then
    for infrastructure_service do
      [ "$infrastructure_service" != tunnel ] \
        || infrastructure_header="PostgreSQL, Caddy and the tunnel run the images .env names (POSTGRES_IMAGE, CADDY_IMAGE, TUNNEL_IMAGE)."
    done
  fi
  printf '%s\n' "# Written by update.sh; don't edit. $infrastructure_header" 'services:'
  for infrastructure_service do
    case "$infrastructure_service" in
      postgres) infrastructure_variable=POSTGRES_IMAGE ;;
      caddy) infrastructure_variable=CADDY_IMAGE ;;
      tunnel) [ -n "$infrastructure_tunnel" ] || continue; infrastructure_variable=TUNNEL_IMAGE ;;
      *) return 1 ;;
    esac
    printf "  %s:\n    image: '\${%s:-%s}'\n" "$infrastructure_service" "$infrastructure_variable" \
      "$(compose_image "$ROOT/compose.yaml" "$infrastructure_service")" || return 1
  done
}
# The text of update-channel.yaml: the app reads the update channel .env names, as the current compose.yaml passes it.
# update.sh writes it for an install on the nightly channel whose compose.yaml predates that line (update_channel_plan).
update_channel_file() {
  printf '%s\n' "# Written by update.sh; don't edit. The app reads the update channel .env names (UPDATE_CHANNEL)." \
    'services:' '  app:' '    environment:' "      UPDATE_CHANNEL: '\${UPDATE_CHANNEL:-stable}'"
}
# --- Secret files (deploy/README.md, "Secret files") ----------------------------------------------------------------
# The six bootstrap secrets stay in .env, which the previous minor release reads after a rollback, and are also written
# as files in the secrets volume by the init service of compose.yaml (or of secret-files.yaml, for a compose.yaml from
# before it). Once the files are checked equal to .env, secret-files.yaml points the app at them; every Compose call
# these scripts make adds it (compose_exec), and it is never listed in COMPOSE_FILE, so an older release's scripts never
# load it. Only rotate-key.sh changes a secret, in .env and in its file.
secret_names='POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN'
secret_directory=/run/secrets/plaingym
# Whether .env holds every bootstrap secret, as an installer install's does. An install that keeps them elsewhere gets
# no files from these scripts.
secret_files_apply() {
  for secret_name in $secret_names; do [ -n "$(read_env "$secret_name")" ] || return 1; done
}
# The file name of a secret in the volume: its variable in lower case.
secret_file() { printf '%s/%s\n' "$secret_directory" "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"; }
# The init service's entrypoint, shared by secret_files_init and secret_files_text so an install whose compose.yaml
# already has an older init still gets this release's refusal mapping. An image from before the files has no init and
# exits 3; gym-app init's own refusal (exit 3) is mapped alone to 4, and any other failure (exit 4 included, so it is
# never mistaken for a refusal) exits non-zero other than 3 or 4. The setup link stays out of the output, and the
# status is the init's, never grep's.
# shellcheck disable=SC2016 # Compose and the container expand these, not this shell.
secret_files_init_entrypoint() {
  printf '%s\n' '    entrypoint:' '      - sh' '      - -c' '      - >-' \
    '        [ -f /app/deploy/secret-files.sh ] || exit 3;' \
    '        out=$$(gym-app init) || { status=$$?; [ "$$status" -ne 3 ] || exit 4; [ "$$status" -ne 4 ] || exit 1; exit "$$status"; };' \
    '        printf "%s\n" "$$out" | grep -v "^Setup link: " || true'
}
# The init service, exactly as compose.yaml defines it (deploy/test/update.sh compares the two). It runs as root to
# give each file its owner and mode, with no network; its profile keeps `docker compose up` from starting it.
# shellcheck disable=SC2016 # Compose and the container expand these, not this shell.
secret_files_init() {
  printf '%s\n' '  init:' '    image: ${APP_IMAGE:?set an explicit version or digest}' '    profiles: [init]' '    user: "0"' \
    '    network_mode: none' '    read_only: true' '    cap_drop: [ALL]' '    cap_add: [CHOWN, DAC_OVERRIDE]' \
    '    security_opt: [no-new-privileges:true]'
  secret_files_init_entrypoint
  printf '%s\n' '    environment:' '      GYM_HOSTNAME: ${GYM_HOSTNAME:?required}'
  for secret_name in $secret_names; do printf '      %s: ${%s:?required}\n' "$secret_name" "$secret_name"; done
  for secret_name in $secret_names; do printf '      %s_FILE: %s\n' "$secret_name" "$(secret_file "$secret_name")"; done
  printf '%s\n' '    volumes:' "      - secrets:$secret_directory"
}
# The text of secret-files.yaml: the app reads the five files it uses (never POSTGRES_PASSWORD's, which its user can't
# read), beside the .env values they equal. It always overrides the init service's entrypoint with this release's, so
# an install whose compose.yaml has an older init still reads refusals right; for a compose.yaml from before the files,
# it adds the whole init service and its volume.
secret_files_text() {
  printf '%s\n' "# Written by the host scripts; don't edit. The app reads its bootstrap secrets from the files the init wrote" \
    '# from .env, which keeps them too (deploy/README.md, "Secret files"). Delete it to have the app read .env alone.' 'services:'
  secret_files_own=false
  if grep -q '^  init:[[:space:]]*$' "$ROOT/compose.yaml"; then
    printf '%s\n' '  init:'
    secret_files_init_entrypoint
  else
    secret_files_own=true
    secret_files_init
  fi
  printf '%s\n' '  app:' '    environment:'
  for secret_name in $secret_names; do
    [ "$secret_name" = POSTGRES_PASSWORD ] || printf '      %s_FILE: %s\n' "$secret_name" "$(secret_file "$secret_name")"
  done
  printf '%s\n' '    volumes:' "      - secrets:$secret_directory:ro"
  [ "$secret_files_own" = false ] || printf '%s\n' 'volumes:' '  secrets:'
}
# secret_compose IMAGE ARGS...: Compose with the candidate secret-files.yaml (.secret-files.next) and IMAGE as the app's
# and the init's image, both confined to this call.
secret_compose() (
  secret_compose_image=$1
  shift
  # The exec replaces only this subshell, so the calling script can continue.
  compose_exec_with "$ROOT/.secret-files.next" "$secret_compose_image" --profile init "$@"
)
# The refusal marker: after the init refused, the SHA-256 of .env's six secret lines and the image it ran, so update.sh's
# hourly --patch expand step doesn't run the same refused check every hour (secret_files_refused). sha256sum on the host
# reads the lines through a pipe, never a command line, and the digest goes only to the marker (mode 0600).
secret_files_digest() { # IMAGE
  { awk -v names=" $secret_names " '{ key = $0; sub(/=.*/, "", key) } key != $0 && index(names, " " key " ")' "$ROOT/.env" \
      || echo 'unreadable .env'
    printf '%s\n' "$1"; } | sha256sum | cut -c1-64
}
# Whether the marker holds IMAGE's digest of .env as it is now: the init would refuse again, so a --patch run skips the check.
secret_files_refused() { # IMAGE
  [ -s "$ROOT/.secret-files.refused" ] || return 1
  secret_digest=$(secret_files_digest "$1") || return 1
  [ "${#secret_digest}" -eq 64 ] && [ "$(cat "$ROOT/.secret-files.refused" 2>/dev/null)" = "$secret_digest" ]
}
secret_files_mark_refused() { # IMAGE
  secret_digest=$(secret_files_digest "$1") || secret_digest=
  if [ "${#secret_digest}" -eq 64 ] && (umask 077 && printf '%s\n' "$secret_digest" > "$ROOT/.secret-files.refused") \
    && chmod 0600 "$ROOT/.secret-files.refused"; then return 0; fi
  rm -f "$ROOT/.secret-files.refused"
}
# secret_files_sync IMAGE: write the bootstrap secrets in .env as files through IMAGE's init, which keeps a file that
# exists and refuses one that differs from .env, then point the app at them (secret-files.yaml). Returns 0 once every
# file equals .env, and removes the refusal marker; 3 when nothing applies (.env lacks a secret, the app runs multi-gym,
# or IMAGE predates the files), which leaves secret-files.yaml as it was; 1 when the init refused (a file differs from
# .env, or can't be read or written), which writes the refusal marker; and 2 when the check couldn't run: the app's
# Compose settings can't be read, secret-files.yaml can't be written, or the init container didn't start or failed
# another way. Both 1 and 2 remove secret-files.yaml so the app reads .env alone, as before the files. The init's lines
# go to the output; it prints no value.
secret_files_sync() {
  secret_files_apply || return 3
  # A multi-gym app never holds the maintenance role, nor its file (deploy/README.md, "Which process holds the
  # maintenance role"); this directory's compose.yaml runs one gym, so only an install's own Compose files change it.
  # Settings that can't be read could be a multi-gym app's, so the app reads .env alone.
  if ! secret_app_config=$(compose config app 2>/dev/null); then
    rm -f "$ROOT/secret-files.yaml"
    echo "Could not read the app service's settings (docker compose config app), so the app reads its bootstrap secrets from .env alone." >&2
    return 2
  fi
  if printf '%s\n' "$secret_app_config" | grep -Eq '^[[:space:]]+TENANCY: ["'\'']?multi["'\'']?[[:space:]]*$'; then
    if [ -f "$ROOT/secret-files.yaml" ]; then
      rm -f "$ROOT/secret-files.yaml"
      echo 'The app runs TENANCY=multi, so it reads its bootstrap secrets from .env alone again.'
    fi
    return 3
  fi
  if ! secret_files_text > "$ROOT/.secret-files.next"; then
    rm -f "$ROOT/.secret-files.next" "$ROOT/secret-files.yaml"
    echo 'Could not write secret-files.yaml (is the disk full?), so the app reads its bootstrap secrets from .env alone.' >&2
    return 2
  fi
  secret_status=0
  secret_compose "$1" run --rm --no-deps -T init </dev/null || secret_status=$?
  case "$secret_status" in
    0)
      if mv -f "$ROOT/.secret-files.next" "$ROOT/secret-files.yaml"; then rm -f "$ROOT/.secret-files.refused"; return 0; fi
      rm -f "$ROOT/.secret-files.next" "$ROOT/secret-files.yaml"
      echo 'Could not write secret-files.yaml (is the disk full?), so the app reads its bootstrap secrets from .env alone.' >&2
      return 2 ;;
    3) rm -f "$ROOT/.secret-files.next"; return 3 ;;
    4)
      rm -f "$ROOT/.secret-files.next" "$ROOT/secret-files.yaml"
      secret_files_mark_refused "$1"
      echo 'The bootstrap secrets in .env could not be checked against their files (reason above), so the app reads them from .env alone, as it did before the files. See deploy/README.md, "Secret files".' >&2
      return 1 ;;
  esac
  rm -f "$ROOT/.secret-files.next" "$ROOT/secret-files.yaml"
  echo 'The init that checks the bootstrap secrets in .env against their files could not run (reason above), so the app reads them from .env alone, as it did before the files. See deploy/README.md, "Secret files".' >&2
  return 2
}
# secret_key_file KEY: replace APP_ENCRYPTION_KEY's file with KEY, written whole beside it and renamed into place with
# the init's owner and mode, then read back. rotate-key.sh calls it once .env names KEY. The key reaches the one-off
# container through its environment, never a command line, and the partial file is root's alone until its chown.
secret_key_file() {
  secret_files_text > "$ROOT/.secret-files.next" || { rm -f "$ROOT/.secret-files.next"; return 1; }
  secret_status=0
  export SECRET_FILES_KEY="$1"
  # shellcheck disable=SC2016 # Expanded in the container.
  secret_compose "$(read_env APP_IMAGE)" run --rm --no-deps -T --entrypoint sh -e SECRET_FILES_KEY init -c '
    set -eu
    umask 077
    file=$APP_ENCRYPTION_KEY_FILE
    printf %s "$SECRET_FILES_KEY" > "$file.rotate"
    chmod 0600 "$file.rotate"
    chown 1000:1000 "$file.rotate"
    sync "$file.rotate"
    mv -f "$file.rotate" "$file"
    sync "$(dirname "$file")"
    [ "$(cat "$file")" = "$SECRET_FILES_KEY" ]
  ' </dev/null || secret_status=$?
  unset SECRET_FILES_KEY
  rm -f "$ROOT/.secret-files.next"
  return "$secret_status"
}
valid_repository() {
  printf '%s\n' "$1" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || return 1
  # Dot-only path segments normalize outside the requested repository.
  ! printf '%s\n' "$1" | grep -Eq '(^|/)\.+(/|$)'
}
compose() (
  # The exec replaces only this subshell, so the calling script can continue.
  compose_exec "$@"
)
# The override file Compose loads by default while COMPOSE_FILE is unset: the first of its four names that exists, in
# Compose's order, as a bare name. Prints nothing when none exists. Compose loads only that one.
default_override_file() {
  for override_name in compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml; do
    if [ -e "$ROOT/$override_name" ]; then printf '%s\n' "$override_name"; return 0; fi
  done
}
# The install's own Compose files that exist, one per line in their COMPOSE_FILE order: the entries other than
# compose.yaml and the three files update.sh manages, or, with no COMPOSE_FILE value, the override file Compose loads by
# default (default_override_file). Unlike `docker compose`, a listed file that is gone is left out, so a stale entry
# can't stop an update or its rollback. OWN_COMPOSE_FILES=off lists none: a rollback's last try.
owner_compose_files() {
  [ "${OWN_COMPOSE_FILES:-on}" != off ] || return 0
  owner_listed=$(read_env COMPOSE_FILE)
  if [ -z "$owner_listed" ]; then
    owner_default=$(default_override_file)
    [ -z "$owner_default" ] || printf '%s\n' "$ROOT/$owner_default"
    return 0
  fi
  printf '%s\n' "$owner_listed" | awk -F: -v root="$ROOT" '{
    for (i = 1; i <= NF; i++) {
      path = $i; sub(/^\.\//, "", path)
      if (path == "") continue
      if (path !~ /^\//) path = root "/" path
      if (path == root "/compose.yaml" || path == root "/schema-compatibility.yaml" || path == root "/infrastructure-images.yaml" || path == root "/update-channel.yaml" || path == root "/secret-files.yaml") continue
      print path
    } }' | while IFS= read -r owner_path; do [ ! -e "$owner_path" ] || printf '%s\n' "$owner_path"; done
}
compose_exec() {
  compose_exec_with "$ROOT/secret-files.yaml" '' "$@"
}
# compose_exec_with SECRET_FILES IMAGE ARGS...: compose_exec with SECRET_FILES as the secret files' file when it exists
# (secret_compose passes its candidate), and IMAGE, when not empty, as APP_IMAGE for this one call.
compose_exec_with() {
  compose_secret_file=$1 compose_app_image=$2
  shift 2
  # Files listed later win: compose.yaml, the secret files' (secret_files_text), the install's own files, then the
  # schema guard, then the images and the update channel update.sh manages. Loading the owner's files keeps their
  # settings (a mount, a limit) through every update and rollback.
  if [ -f "$ROOT/update-channel.yaml" ]; then set -- -f "$ROOT/update-channel.yaml" "$@"; fi
  if [ -f "$ROOT/infrastructure-images.yaml" ]; then set -- -f "$ROOT/infrastructure-images.yaml" "$@"; fi
  if [ -f "$ROOT/schema-compatibility.yaml" ]; then
    set -- -f "$ROOT/schema-compatibility.yaml" "$@"
  fi
  # Prepended last first, so they keep their order. This runs just before exec, so IFS and noglob need no restoring.
  owner_files=$(owner_compose_files | awk '{ line[NR] = $0 } END { for (i = NR; i > 0; i--) print line[i] }')
  IFS='
'
  set -f
  for owner_file in $owner_files; do set -- -f "$owner_file" "$@"; done
  if [ -f "$compose_secret_file" ]; then set -- -f "$compose_secret_file" "$@"; fi
  set -- docker compose --project-directory "$ROOT" --env-file "$ROOT/.env" -f "$ROOT/compose.yaml" "$@"
  if [ -n "$compose_app_image" ]; then set -- env APP_IMAGE="$compose_app_image" "$@"; fi
  exec "$@"
}
# --- The updater sidecar's move to a release's image (deploy/README.md, "The updater sidecar") ------------------------
# An update that pinned a release's updater image in .env (UPDATER_IMAGE, update.sh's updater_plan) starts a container of
# the updater's current image when it ends (update.sh, updater_replace_start). That container takes the update lock,
# so it waits for the run to finish and for any other to end, and no run starts while it works, then runs
# updater_replace from this file. The record it leaves in .updater-replaced is printed to the updater's log by the next
# update.sh run (updater_replace_report), with the result of the run that started the move (RUN), whose log goes with
# the container the move replaces. While it recreates the updater, .updater-replacing names both images: when Docker or
# the host restarts then, Docker starts that container again, and it finishes the move: the updater on the new image
# that keeps running stays, else it goes back to the previous one.
updater_replaced_file=.updater-replaced
updater_replacing_file=.updater-replacing
updater_replace() { # CONTAINER RUN: the running updater it replaces, and the result of the run that started the move
  replace_run=${2:-}
  if [ -f "$ROOT/$updater_replacing_file" ]; then
    replace_new=; replace_previous=; replace_previous_id=
    IFS='	' read -r replace_new replace_previous replace_previous_id < "$ROOT/$updater_replacing_file" || true
    replace_run=$(sed -n '2{p;q;}' "$ROOT/$updater_replacing_file")
    if [ -z "$replace_new" ] || [ -z "$replace_previous" ]; then rm -f "$ROOT/$updater_replacing_file"; return 1; fi
    # Recreated, so the check below counts only the restarts from now on.
    set -- --force-recreate
  else
    replace_new=$(read_env UPDATER_IMAGE) || return 1
    # The running updater's image as Compose named it, and its ID. One that stopped, or that a start of the project
    # already replaced, is left alone: the project's next start runs the image .env names.
    replace_state=$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.Image}}' "$1" 2>/dev/null) || return 0
    case "$replace_state" in 'true '*) ;; *) return 0 ;; esac
    [ "$(compose ps -q updater 2>/dev/null | head -n 1)" = "$1" ] || return 0
    replace_previous=${replace_state#true }
    replace_previous_id=${replace_previous##* }
    replace_previous=${replace_previous% *}
    [ -n "$replace_new" ] && [ "$replace_new" != "$replace_previous" ] || return 0
    if ! { printf '%s\t%s\t%s\n%s\n' "$replace_new" "$replace_previous" "$replace_previous_id" "$replace_run" > "$ROOT/$updater_replacing_file.next" \
      && mv -f "$ROOT/$updater_replacing_file.next" "$ROOT/$updater_replacing_file"; }; then
      # Without the marker a restart would leave a half-done move, so nothing moves.
      rm -f "$ROOT/$updater_replacing_file.next" || true
      updater_replace_unwritten "$1"
      return 1
    fi
    set --
  fi
  if compose up -d --no-deps --pull never "$@" updater && updater_replace_settled "$replace_new"; then
    updater_replace_record moved "$replace_new" "$replace_previous" "$replace_previous_id"
    return 0
  fi
  # The previous image is on this host (this container runs it) and ran until now: .env names it again, and the updater
  # starts on it.
  echo "The updater's image $replace_new did not keep running; starting the updater on $replace_previous again." >&2
  for replace_try in 1 2; do
    if updater_replace_pin "$replace_previous" && compose up -d --no-deps --pull never updater \
      && updater_replace_settled "$replace_previous"; then
      updater_replace_record kept "$replace_new" "$replace_previous" -
      return 0
    fi
    [ "$replace_try" = 2 ] || sleep 10
  done
  updater_replace_record failed "$replace_new" "$replace_previous" -
  return 1
}
# The end of a move that couldn't write .updater-replacing (a full disk, say): the updater still runs its image, and .env
# names the new one. The record says so (its last field; update.sh, updater_replace_report). Where that can't be written
# either, the line goes straight to the updater's log, since this container's log goes with it.
updater_replace_unwritten() { # CONTAINER
  unwritten_message="The updater did not move to $replace_new, because the move could not write in the project folder; it stays on $replace_previous and moves with the project's next start. Check the disk's free space."
  echo "$unwritten_message" >&2
  updater_replace_record failed "$replace_new" "$replace_previous" unwritten && return 0
  rm -f "$ROOT/$updater_replaced_file.next" || true
  # shellcheck disable=SC2016 # The updater's container expands it.
  docker exec "$1" sh -c 'printf "%s\n" "$1" > /proc/1/fd/2' sh "$unwritten_message" || true
}
# Whether the project's updater runs IMAGE and keeps running, never restarted, for a while.
updater_replace_settled() { # IMAGE
  settled_container=$(compose ps -a -q updater 2>/dev/null | head -n 1)
  [ -n "$settled_container" ] || return 1
  sleep 20
  [ "$(compose ps -a -q updater 2>/dev/null | head -n 1)" = "$settled_container" ] || return 1
  [ "$(docker inspect --format '{{.State.Running}} {{.RestartCount}} {{.Config.Image}}' "$settled_container" 2>/dev/null)" = "true 0 $1" ]
}
# .env's UPDATER_IMAGE becomes IMAGE, with every other line kept, and .env goes back to the owner of compose.yaml.
updater_replace_pin() { # IMAGE
  awk -v image="$1" '/^UPDATER_IMAGE=/ { if (!found) print "UPDATER_IMAGE=" image; found = 1; next } { print }
    END { if (!found) print "UPDATER_IMAGE=" image }' "$ROOT/.env" > "$ROOT/.env.updater-replace" \
    || { rm -f "$ROOT/.env.updater-replace"; return 1; }
  env_install "$ROOT/.env.updater-replace" UPDATER_IMAGE || return 1
  replace_owner=$(stat -c %u:%g "$ROOT/compose.yaml" 2>/dev/null) || replace_owner=
  case "$replace_owner" in ''|0:*) ;; *) chown "$replace_owner" "$ROOT/.env" || true ;; esac
}
# The move's record, with the run's result on a second line (older updaters read only the first), and the end of the
# move: the marker goes only once the record is in place.
updater_replace_record() { # RESULT NEW PREVIOUS PREVIOUS_ID
  printf '%s\t%s\t%s\t%s\n%s\n' "$@" "$replace_run" > "$ROOT/$updater_replaced_file.next" \
    && mv -f "$ROOT/$updater_replaced_file.next" "$ROOT/$updater_replaced_file" && rm -f "$ROOT/$updater_replacing_file"
}
# A release version: vX.Y.Z without leading zeros or a suffix.
valid_version() {
  printf '%s\n' "$1" | grep -Eq "$version_pattern"
}
# A version a release or a nightly prerelease is published as.
valid_published_version() {
  valid_version "$1" || printf '%s\n' "$1" | grep -Eq "$nightly_version_pattern"
}
# The awk function behind version_order: a release X.Y.Z sorts as (X, Y, Z, 1, 0) and a nightly X.Y.0-nightly.N as
# (X, Y, 0, 0, N), both without their v; each number has at most six digits, so the zero-padded keys compare as strings.
version_key_awk='
    function key(version,   at, nightly, release, fields) {
      at = index(version, "-nightly.")
      if (at) { nightly = substr(version, at + 9) + 0; version = substr(version, 1, at - 1); release = 0 }
      else { nightly = 0; release = 1 }
      split(version, fields, ".")
      return sprintf("%07d.%07d.%07d.%d.%07d", fields[1], fields[2], fields[3], release, nightly)
    }'
version_order() { # A B: prints -1, 0 or 1 as A sorts below, with or above B (releases and nightly prereleases)
  valid_published_version "$1" && valid_published_version "$2" || return 1
  awk -v a="${1#v}" -v b="${2#v}" "$version_key_awk"'
    BEGIN {
      left = key(a); right = key(b)
      if (left < right) print -1; else if (left > right) print 1; else print 0
    }'
}
version_at_least() { # VERSION FLOOR (releases and nightly prereleases)
  version_order_result=$(version_order "$1" "$2") || return 1
  [ "$version_order_result" -ge 0 ]
}
default_rollback_floor() { # Legacy format-1 manifests only; publishers must supply an explicit floor.
  base=${1#v}; base=${base%%+*}
  major=${base%%.*}; minor=${base#*.}; minor=${minor%%.*}
  if [ "$minor" -gt 0 ]; then printf 'v%s.%s.0\n' "$major" "$((minor - 1))"; else printf 'v%s.0.0\n' "$major"; fi
}
installed_version() {
  label=$(docker image inspect "$1" --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null) || return 1
  if valid_published_version "v${label#v}"; then printf 'v%s\n' "${label#v}"; else printf '%s\n' "$label"; fi
}
# An append-only local record: UTC time, version, immutable image ID, outcome, rollback floor, snapshot ID.
history_record() { # VERSION IMAGE_ID OUTCOME FLOOR SNAPSHOT
  printf '%s\n' "$1" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+([+.-][A-Za-z0-9.+-]+)?$' || return 0
  printf '%s\n' "$2" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 0
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "${4:--}" "$5" >> "$ROOT/version-history.tsv"
}
history_install() { # Called after a successful installation, and once for an existing install without history.
  [ ! -s "$ROOT/version-history.tsv" ] || return 0
  history_version=$(installed_version "$(read_env APP_IMAGE)") || return 0
  history_image_id=$(docker image inspect "$(read_env APP_IMAGE)" --format '{{.Id}}') || return 0
  history_floor=$history_version
  valid_published_version "$history_floor" || history_floor=-
  history_record "$history_version" "$history_image_id" install "$history_floor" -
}
schema_floor() { # The largest floor attempted, even if the newer image did not become healthy, unless the schema didn't change.
  [ -f "$ROOT/version-history.tsv" ] || return 0
  # Releases and, from an install on the nightly channel, nightly prereleases, in version_order's order.
  awk -F '\t' "$version_key_awk"'
    function newer(a,b) { return key(substr(a,2)) > key(substr(b,2)) }
    function raise(value) { if ((value ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/ || value ~ /^v[0-9]+\.[0-9]+\.0-nightly\.[1-9][0-9]*$/) && (floor == "" || newer(value,floor))) floor=value }
    $4 == "abandoned" { pending=""; next }
    $4 == "failed" && pending != "" { next }
    { raise(pending); pending="" }
    $4 == "starting" { pending=$5; next }
    { raise($5) }
    END { raise(pending); print floor }' "$ROOT/version-history.tsv"
}
guard_floor_snapshot() { # [FLOOR]: the active guard's restore point, optionally restricted to a floor
  if [ -f "$ROOT/schema-compatibility.yaml" ]; then
    guard_snapshot=$(awk -v floor="${1:-}" '
      $1 == "SCHEMA_ROLLBACK_FLOOR:" { gsub(/\047/, "", $2); matches=($2 != "" && (floor == "" || $2 == floor)) }
      $1 == "SCHEMA_SNAPSHOT:" && matches { gsub(/\047/, "", $2); print $2 }' "$ROOT/schema-compatibility.yaml")
    if [ -n "$guard_snapshot" ] && [ "$guard_snapshot" != - ]; then printf '%s\n' "$guard_snapshot"; fi
  fi
}
floor_snapshot() { # FLOOR: the snapshot from before the first attempt that kept this floor
  # A recovery may raise the floor again. Its guard keeps the original restore point after recovery succeeds,
  # while each history row still records the snapshot taken immediately before that particular attempt.
  guard_snapshot=$(guard_floor_snapshot "$1")
  if [ -n "$guard_snapshot" ]; then printf '%s\n' "$guard_snapshot"; return; fi
  awk -F '\t' -v floor="$1" '
    $4 == "abandoned" { if ($6 == found) found=""; next }
    found == "" && $4 == "starting" && $5 == floor && $6 != "-" { found=$6 }
    END { print found }' "$ROOT/version-history.tsv"
}
# The history as a stack of installed versions: a rollback unstacks down to the version it went back to, so the next one
# walks further back. `left` holds the versions a rollback left, until one is installed again. A `trimmed` row takes an
# old entry off the stack once its image is no longer kept (update.sh, prune_images).
# shellcheck disable=SC2016
history_stack='
  $4 ~ /^(install|update)$/ { n++; line[n]=$0; image[n]=$3; version[n]=$2; delete left[$2]; next }
  $4 == "rollback" { for (i=n;i>0;i--) if (image[i]==$3) break; if (i>0) while (n>i) { left[version[n]]=1; n-- } }
  $4 == "trimmed" { k=0; for (i=1;i<=n;i++) if (image[i]!=$3) { k++; line[k]=line[i]; image[k]=image[i]; version[k]=version[i] } n=k }
'
# How many stack entries keep their images after a patch update: the current image and the two before it.
# shellcheck disable=SC2034
rollback_depth=3
previous_version() { # CURRENT_IMAGE_ID: the history row a rollback goes back to
  [ -f "$ROOT/version-history.tsv" ] || return 0
  awk -F '\t' -v current="$1" "$history_stack"'END { while (n>0 && image[n]==current) n--; if (n>0) print line[n] }' "$ROOT/version-history.tsv"
}
declined_patch() { # TAG: whether the owner rolled back from this release or a newer patch of its minor
  [ -f "$ROOT/version-history.tsv" ] || return 1
  declined_versions=$(awk -F '\t' "$history_stack"'END { for (name in left) print name }' "$ROOT/version-history.tsv")
  for declined in $declined_versions; do
    case "$declined" in "${1%.*}".*) if version_at_least "$declined" "$1"; then return 0; fi ;; esac
  done
  return 1
}
schema_state() { # The migrations the database has applied, or nothing when it can't be read.
  # shellcheck disable=SC2016
  compose exec -T postgres sh -c 'psql -X -U postgres -d "$POSTGRES_DB" -qtAc "select count(*), max(created_at) from drizzle.__drizzle_migrations"' 2>/dev/null || true
}
keep_schema_guard() { # Before write_schema_guard: what restore_schema_guard puts back.
  rm -f "$ROOT/schema-compatibility.yaml.before"
  if [ -f "$ROOT/schema-compatibility.yaml" ]; then cp -p "$ROOT/schema-compatibility.yaml" "$ROOT/schema-compatibility.yaml.before"; fi
}
restore_schema_guard() { # The guard as keep_schema_guard found it, or none, with Compose's list of files to match.
  if [ -f "$ROOT/schema-compatibility.yaml.before" ]; then
    mv "$ROOT/schema-compatibility.yaml.before" "$ROOT/schema-compatibility.yaml"
    return
  fi
  listed=$(read_env COMPOSE_FILE)
  # The guard leaves the list wherever it is in it; every other entry stays, in order.
  composition=$(printf '%s\n' "$listed" | awk -F: '{ for (i = 1; i <= NF; i++) if ($i != "schema-compatibility.yaml") { out = out sep $i; sep = ":" } } END { print out }') || return 1
  # .env never got the guard (its rewrite failed, as on a full disk): only the guard file goes, .env stays as it is.
  if [ "$composition" = "$listed" ]; then
    rm -f "$ROOT/schema-compatibility.yaml"
    return
  fi
  # This runs during a rollback, where set -e is off: check every step, and keep the guard until .env is rewritten.
  awk '!/^COMPOSE_FILE=/' "$ROOT/.env" > "$ROOT/.env.guard-next" || { rm -f "$ROOT/.env.guard-next"; return 1; }
  if [ -n "$composition" ] && [ "$composition" != compose.yaml ]; then
    printf 'COMPOSE_FILE=%s\n' "$composition" >> "$ROOT/.env.guard-next" || { rm -f "$ROOT/.env.guard-next"; return 1; }
  fi
  env_install "$ROOT/.env.guard-next" COMPOSE_FILE || return 1
  rm -f "$ROOT/schema-compatibility.yaml"
}
write_schema_guard() { # FLOOR RELEASE SNAPSHOT [CHANNEL]; only verified values reach Compose, never shell source.
  # A nightly floor or release only from a manifest signed for the prerelease channel (CHANNEL prerelease).
  guard_valid=valid_version
  [ "${4:-}" != prerelease ] || guard_valid=valid_published_version
  if ! "$guard_valid" "$1" || ! "$guard_valid" "$2"; then fail 'Invalid schema compatibility state.'; fi
  printf '%s\n' "$3" | grep -Eq '^([a-f0-9-]{36}|-)$' || fail 'Invalid pre-upgrade snapshot identifier.'
  guard_floor=
  if [ -f "$ROOT/schema-compatibility.yaml" ]; then
    guard_floor=$(awk '$1 == "SCHEMA_ROLLBACK_FLOOR:" { gsub(/\047/, "", $2); print $2 }' "$ROOT/schema-compatibility.yaml")
  fi
  # Keep the snapshot from before this boundary, not a later patch's already-incompatible snapshot.
  if [ "$guard_floor" != "$1" ]; then
    printf "services:\n  app:\n    environment:\n      SCHEMA_ROLLBACK_FLOOR: '%s'\n      SCHEMA_RELEASE: '%s'\n      SCHEMA_SNAPSHOT: '%s'\n" "$1" "$2" "$3" > "$ROOT/schema-compatibility.yaml.next"
    mv "$ROOT/schema-compatibility.yaml.next" "$ROOT/schema-compatibility.yaml"
  fi
  # Ordinary `docker compose up` must retain the same guard as the updater's explicit -f arguments.
  composition=$(read_env COMPOSE_FILE)
  case ":$composition:" in
    *:schema-compatibility.yaml:*) ;;
    *)
      # Compose loads an override file by default only while COMPOSE_FILE is unset, so the first list names it: the
      # one Compose would load (default_override_file).
      if [ -z "$composition" ]; then
        composition=compose.yaml
        guard_override=$(default_override_file)
        [ -z "$guard_override" ] || composition="$composition:$guard_override"
      fi
      composition="$composition:schema-compatibility.yaml"
      { awk '!/^COMPOSE_FILE=/' "$ROOT/.env" > "$ROOT/.env.guard-next" \
        && printf 'COMPOSE_FILE=%s\n' "$composition" >> "$ROOT/.env.guard-next" \
        && env_install "$ROOT/.env.guard-next" COMPOSE_FILE; } \
        || { rm -f "$ROOT/.env.guard-next"; fail 'Could not rewrite .env. Nothing was changed.'; } ;;
  esac
}
# Release manifests (release-manifest.txt, deploy/README.md "Releases") are `key=value` lines,
# signed with Ed25519 over the file's exact bytes (release-manifest.txt.sig, 64 raw bytes).
manifest_verify() { # PUBLIC_KEY MANIFEST SIGNATURE
  [ "$(wc -c < "$3")" -eq 64 ] || return 1
  openssl pkeyutl -verify -pubin -inkey "$1" -rawin -in "$2" -sigfile "$3" >/dev/null 2>&1
}
# Bounded HTTPS downloads shared by the self-hosted and demo release updaters.
download() { # URL FILE [MAX_BYTES]
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 60 \
    --max-filesize "${3:-65536}" -H 'User-Agent: plaingym-update' "$1" -o "$2"
}
manifest_value() { # MANIFEST KEY; missing or repeated keys have no value.
  read_env "$2" "$1" true
}
# A verified manifest for VERSION whose fields update.sh relies on are well formed.
manifest_check() { # MANIFEST VERSION
  [ "$(wc -c < "$1")" -le 4096 ] || return 1
  # Every line is key=value without spaces or carriage returns, and no key repeats.
  awk '!/^[a-z0-9._\/-]+=[!-~]+$/ { bad = 1 } { sub(/=.*/, ""); if (seen[$0]++) bad = 1 } END { exit bad }' "$1" || return 1
  # A nightly prerelease's version (before any dry run's build metadata) and floor only with channel=prerelease.
  manifest_valid=valid_version
  [ "$(manifest_value "$1" channel)" != prerelease ] || manifest_valid=valid_published_version
  manifest_base=${2%%+*}
  case "$manifest_base" in *-nightly.*) "$manifest_valid" "v${manifest_base#v}" || return 1 ;; esac
  case "$(manifest_value "$1" format)" in
    plaingym-release-manifest/1) ;;
    plaingym-release-manifest/2)
      floor=$(manifest_value "$1" rollback_floor)
      "$manifest_valid" "$floor" || return 1
      version_at_least "v${manifest_base#v}" "$floor" || return 1 ;;
    *) return 1 ;;
  esac
  [ "$(manifest_value "$1" version)" = "$2" ] || return 1
  valid_image_name "$(manifest_value "$1" image)" || return 1
  manifest_value "$1" digest | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
  manifest_value "$1" revision | grep -Eq '^[a-f0-9]{40}$' || return 1
  manifest_value "$1" migrations | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
  # The PostgreSQL and Caddy images of the release's compose.yaml: both or neither (releases before they were listed).
  if grep -Eq '^(postgres|caddy)_image=' "$1"; then
    manifest_value "$1" postgres_image | grep -Eq "$postgres_image_pattern" || return 1
    manifest_value "$1" caddy_image | grep -Eq "$caddy_image_pattern" || return 1
  fi
  # The updater sidecar's image, tagged with this version (releases before the sidecar name none), which an update to
  # this release moves the sidecar to (update.sh, updater_plan).
  if grep -q '^updater_image=' "$1"; then
    manifest_value "$1" updater_image | grep -Eq "$updater_image_pattern" || return 1
    case "$(manifest_value "$1" updater_image)" in *":$(printf '%s' "$2" | tr '+' '_')@sha256:"*) ;; *) return 1 ;; esac
  fi
  # The Cloudflare Tunnel image the release's compose.nas.yaml pins (releases before it was listed name none), on its
  # own: it doesn't join the PostgreSQL and Caddy images' both-or-neither rule.
  if grep -q '^tunnel_image=' "$1"; then
    manifest_value "$1" tunnel_image | grep -Eq "$tunnel_image_pattern" || return 1
  fi
  if [ -n "$(manifest_value "$1" host_format)" ]; then
    [ "$(manifest_value "$1" host_format)" = 1 ] || return 1
    [ "$(manifest_value "$1" deploy_archive)" = "plaingym-deploy-$2.tar.gz" ] || return 1
    manifest_value "$1" deploy_archive_sha256 | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
    for host_file in $host_files; do
      manifest_value "$1" "host.$(printf '%s' "$host_file" | tr '[:upper:]' '[:lower:]')" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
    done
  elif grep -q '^host\.' "$1"; then return 1; fi
}
# Only these release-owned files may be installed. Configuration, secrets, state and local overrides stay outside it.
host_files='update.sh lib.sh rotate-key.sh restore.sh release-signing.pem systemd/plaingym-update.service systemd/plaingym-update.timer'
host_units='plaingym-update.service plaingym-update.timer'
host_units_dir() { printf '%s\n' "${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"; }
host_mode() { case "$1" in update.sh|rotate-key.sh|restore.sh|auto-update.sh|deploy-files.py|snapshots.py) echo 0700 ;; *) echo 0644 ;; esac; }
# Prepare only data from the already verified manifest; no script from the archive is sourced or executed.
# Returns 2 when the archive can't be downloaded, and 1 when it or a file fails a check.
host_download() { # MANIFEST BASE_URL WORK [TRUSTED_PUBLIC_KEY]
  [ -n "$(manifest_value "$1" host_format)" ] || return 0 # Releases predating host updates.
  download "$2/$(manifest_value "$1" deploy_archive)" "$3/host.tar.gz" 52428800 || return 2
  printf '%s  %s\n' "$(manifest_value "$1" deploy_archive_sha256 | sed 's/^sha256://')" "$3/host.tar.gz" | sha256sum -c - >/dev/null 2>&1 || return 1
  mkdir "$3/host" || return 1
  # Expand only the fixed allowlist, and decompress the archive once.
  host_manifest=$1; host_base=$2; host_archive=$3; host_public=${4:-${SCRIPTS:-$ROOT}/release-signing.pem}
  set --
  for host_file in $host_files; do set -- "$@" "deploy/$host_file"; done
  tar -xzf "$host_archive/host.tar.gz" -C "$host_archive/host" --no-same-owner -- "$@" || return 1
  set -- "$host_manifest" "$host_base" "$host_archive"
  for host_file in $host_files; do
    host_path="$3/host/deploy/$host_file"
    [ -f "$host_path" ] && [ ! -L "$host_path" ] || return 1
    host_hash=$(manifest_value "$1" "host.$(printf '%s' "$host_file" | tr '[:upper:]' '[:lower:]')")
    [ "sha256:$(sha256sum "$host_path" | cut -d' ' -f1)" = "$host_hash" ] || return 1
  done
  # Trust never transfers just because an archive names another key. Rotation is a separate, explicit host step.
  openssl pkey -pubin -in "$host_public" -outform DER -out "$3/trusted.der" || return 1
  openssl pkey -pubin -in "$3/host/deploy/release-signing.pem" -outform DER -out "$3/release.der" || return 1
  cmp -s "$3/trusted.der" "$3/release.der" || return 1
  # update.sh uses this prepared directory only after host_download succeeds.
  # shellcheck disable=SC2034
  host_source="$3/host/deploy"
}
host_capture() { # DESTINATION [FILES UNITS]: keep originals, including their absence.
  host_capture_files=${2-$host_files}; host_capture_units=${3-$host_units}
  mkdir -p "$1/files" "$1/units" || return 1
  for host_file in $host_capture_files; do
    if [ -e "$ROOT/$host_file" ]; then
      mkdir -p "$1/files/$(dirname "$host_file")" || return 1
      cp -p "$ROOT/$host_file" "$1/files/$host_file" || return 1
    fi
  done
  for host_unit in $host_capture_units; do
    [ ! -e "$(host_units_dir)/$host_unit" ] || cp -p "$(host_units_dir)/$host_unit" "$1/units/$host_unit" || return 1
  done
}
host_replace() { # SOURCE DEST MODE: rename within the destination filesystem; running shells retain the old inode.
  mkdir -p "$(dirname "$2")" || return 1
  install -m "$3" "$1" "$2.host-next" || return 1
  mv -f "$2.host-next" "$2"
}
host_restore() { # SNAPSHOT [FILES UNITS]: repeatable after an interrupted restoration.
  host_restore_files=${2-$host_files}; host_restore_units=${3-$host_units}
  for host_file in $host_restore_files; do
    # An explicit trust-key change made since a snapshot must never be undone by an image rollback.
    [ "$host_file" != release-signing.pem ] || continue
    if [ -f "$1/files/$host_file" ]; then
      host_replace "$1/files/$host_file" "$ROOT/$host_file" "$(host_mode "$host_file")" || return 1
    else rm -f "$ROOT/$host_file" || return 1; fi
  done
  for host_unit in $host_restore_units; do
    if [ -f "$1/units/$host_unit" ]; then
      host_replace "$1/units/$host_unit" "$(host_units_dir)/$host_unit" 0644 || return 1
    else rm -f "$(host_units_dir)/$host_unit" || return 1; fi
  done
  sync -f "$ROOT" "$(host_units_dir)" || return 1
  # The restored files stay in place even when systemd is unavailable; the journal retries the reload.
  systemctl daemon-reload
}
host_recover() { # [FILES UNITS]; the pin commits the transaction.
  host_recover_files=${1-$host_files}; host_recover_units=${2-$host_units}
  host_prefix=${HOST_JOURNAL_PREFIX:-.host}
  # These directories are never authoritative once their rename has completed (or before it starts).
  for host_leftover in "$ROOT/$host_prefix"-prepare.* "$ROOT/$host_prefix"-retired.* "$ROOT/$host_prefix"-history/*.next; do
    [ ! -d "$host_leftover" ] || rm -rf -- "$host_leftover" || return 1
  done
  [ -d "$ROOT/$host_prefix-update" ] || return 0
  [ -s "$ROOT/$host_prefix-update/target" ] && [ -d "$ROOT/$host_prefix-update/before/files" ] || return 1
  if [ "$(read_env APP_IMAGE)" != "$(cat "$ROOT/$host_prefix-update/target")" ]; then
    echo 'Restoring host files from the unfinished update.' >&2
    host_restore "$ROOT/$host_prefix-update/before" "$host_recover_files" "$host_recover_units" || return 1
  fi
  # Persist the pin (or restoration) before retiring the journal. A kill during recursive deletion must not
  # leave a half-deleted directory that the next invocation could mistake for a complete recovery snapshot.
  sync -f "$ROOT" "$(host_units_dir)" || return 1
  host_retired=$(mktemp -d "$ROOT/$host_prefix-retired.XXXXXX") || return 1
  mv "$ROOT/$host_prefix-update" "$host_retired/transaction" || return 1
  sync -f "$ROOT" || return 1
  rm -rf -- "$host_retired"
}
host_install_units() { # SOURCE JOURNAL [UNITS]; demo supplies its systemd quoting renderer.
  for host_unit in ${3-$host_units}; do
    sed "s#@ROOT@#$ROOT#g" "$1/systemd/$host_unit" > "$2/$host_unit" || return 1
    host_replace "$2/$host_unit" "$(host_units_dir)/$host_unit" 0644 || return 1
  done
  systemctl daemon-reload
}
host_apply() { # SOURCE TARGET_PIN PREVIOUS_IMAGE_ID [FILES UNITS]; empty ID skips history.
  host_apply_files=${4-$host_files}; host_apply_units=${5-$host_units}
  host_prefix=${HOST_JOURNAL_PREFIX:-.host}
  host_journal=$(mktemp -d "$ROOT/$host_prefix-prepare.XXXXXX") || return 1
  # An updater that updated itself (update.sh, self_update) kept the host files from before it did in host_before:
  # those are the generation this update replaces, so a failure or a later rollback puts them back.
  host_captured=true
  if [ -n "${host_before:-}" ]; then cp -Rp "$host_before" "$host_journal/before" || host_captured=false
  else host_capture "$host_journal/before" "$host_apply_files" "$host_apply_units" || host_captured=false; fi
  if [ "$host_captured" = false ] || ! printf '%s\n' "$2" > "$host_journal/target"; then
    rm -rf -- "$host_journal"; return 1
  fi
  # Keep the journal implementation that wrote this transaction, even if the refresh replaces lib.sh.
  if [ -n "${HOST_JOURNAL_HELPER:-}" ]; then
    cp "$HOST_JOURNAL_HELPER" "$host_journal/helper.sh" || { rm -rf -- "$host_journal"; return 1; }
  fi
  # Preserve the first copy for this image; a later rollback must not rewrite its original host generation.
  if [ -n "$3" ] && [ ! -d "$ROOT/$host_prefix-history/${3#sha256:}" ]; then
    if ! mkdir -p "$ROOT/$host_prefix-history" ||
      ! rm -rf -- "$ROOT/$host_prefix-history/${3#sha256:}.next" ||
      ! cp -Rp "$host_journal/before" "$ROOT/$host_prefix-history/${3#sha256:}.next" ||
      ! mv "$ROOT/$host_prefix-history/${3#sha256:}.next" "$ROOT/$host_prefix-history/${3#sha256:}"; then
      rm -rf -- "$host_journal" "$ROOT/$host_prefix-history/${3#sha256:}.next"; return 1
    fi
  fi
  mv "$host_journal" "$ROOT/$host_prefix-update" || { rm -rf -- "$host_journal"; return 1; }
  sync -f "$ROOT" || return 1
  if [ -d "$1/files" ]; then
    host_restore "$1" "$host_apply_files" "$host_apply_units" || return 1
  else
    for host_file in $host_apply_files; do
      host_replace "$1/$host_file" "$ROOT/$host_file" "$(host_mode "$host_file")" || return 1
    done
    host_install_units "$1" "$ROOT/$host_prefix-update" "$host_apply_units" || return 1
    sync -f "$ROOT" "$(host_units_dir)" || return 1
  fi
}
# --- Updating the updater (docs/update-reference.md, "How the updater updates itself") --------------------------------
# The release this lib.sh and its update.sh came with. A release's deploy archive fills in its version
# (release/deploy-assets.sh); in a checkout it stays empty, and update.sh (updater_own_version) falls back to the
# version of what it runs.
# shellcheck disable=SC2034
updater_version=
# The manifest formats and host_format this updater checks. A verified manifest with another one belongs to a release
# that only its own update.sh and lib.sh can take (update.sh, self_update), as does a version label that is no release
# or nightly prerelease this updater knows (valid_published_version).
manifest_understood() { # MANIFEST
  case "$(manifest_value "$1" format)" in plaingym-release-manifest/1|plaingym-release-manifest/2) ;; *) return 1 ;; esac
  case "$(manifest_value "$1" host_format)" in ''|1) ;; *) return 1 ;; esac
}
# The release tag of a version label with the shape every release keeps, vX.Y.Z with an optional - suffix, whether or
# not this updater understands the suffix. Prints nothing and fails for any other label, including one with + build
# metadata: that marks a development build (scripts/release/version.mjs), which no signed release names.
label_tag() { # LABEL
  printf 'v%s\n' "${1#v}" | grep -E '^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-[0-9A-Za-z.-]{1,64})?$'
}
# A version label as a message names it: only the characters a tag may hold, at most 64 of them.
shown_label() { # LABEL
  shown=$(printf '%s' "$1" | tr -cd 'A-Za-z0-9.+_-' | cut -c1-64)
  printf '%s\n' "${shown:-(unreadable)}"
}
# Whether version label A is newer than B as far as this updater can tell: a higher X.Y.Z, or the same X.Y.Z and
# version_order puts A above B. A label it can't order is never newer.
loosely_newer() { # A B
  newer_cores=$(printf '%s\n%s\n' "${1#v}" "${2#v}" | sed -nE 's/^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})([-+].*)?$/\1 \2 \3/p')
  [ "$(printf '%s\n' "$newer_cores" | grep -c .)" -eq 2 ] || return 1
  newer_order=$(printf '%s\n' "$newer_cores" | awk '{ key[NR] = sprintf("%07d.%07d.%07d", $1, $2, $3) }
    END { if (key[1] > key[2]) print 1; else if (key[1] < key[2]) print -1; else print 0 }')
  [ "$newer_order" -eq 0 ] || { [ "$newer_order" -eq 1 ]; return; }
  newer_order=$(version_order "v${1#v}" "v${2#v}") || return 1
  [ "$newer_order" -eq 1 ]
}
# TAG's update.sh and lib.sh, from its verified MANIFEST and the deploy archive it lists, in WORK/self/deploy. Reads
# only the manifest lines every release keeps for older updaters: version, deploy_archive, deploy_archive_sha256,
# host.update.sh and host.lib.sh. Returns 2 when the archive can't be downloaded, and 1 when a line or file fails a check.
self_update_prepare() { # MANIFEST BASE_URL WORK TAG
  awk '!/^[a-z0-9._\/-]+=[!-~]+$/ { bad = 1 } { sub(/=.*/, ""); if (seen[$0]++) bad = 1 } END { exit bad }' "$1" || return 1
  [ "$(manifest_value "$1" version)" = "$4" ] || return 1
  [ "$(manifest_value "$1" deploy_archive)" = "plaingym-deploy-$4.tar.gz" ] || return 1
  for self_key in deploy_archive_sha256 host.update.sh host.lib.sh; do
    manifest_value "$1" "$self_key" | grep -Eq '^sha256:[a-f0-9]{64}$' || return 1
  done
  # The nightly run may try several releases in one WORK: start from nothing an earlier attempt left.
  rm -rf -- "$3/self" "$3/self.tar.gz" || return 1
  download "$2/plaingym-deploy-$4.tar.gz" "$3/self.tar.gz" 52428800 || return 2
  printf '%s  %s\n' "$(manifest_value "$1" deploy_archive_sha256 | sed 's/^sha256://')" "$3/self.tar.gz" | sha256sum -c - >/dev/null 2>&1 || return 1
  mkdir "$3/self" || return 1
  tar -xzf "$3/self.tar.gz" -C "$3/self" --no-same-owner -- deploy/update.sh deploy/lib.sh || return 1
  for self_file in update.sh lib.sh; do
    [ -f "$3/self/deploy/$self_file" ] && [ ! -L "$3/self/deploy/$self_file" ] || return 1
    [ "sha256:$(sha256sum "$3/self/deploy/$self_file" | cut -d' ' -f1)" = "$(manifest_value "$1" "host.$self_file")" ] || return 1
  done
}
# Keep this install's host files, the app pin they belong to and TAG in .host-self-update, then install the update.sh
# and lib.sh self_update_prepare left in WORK. update.sh (self_settle) puts the kept pair back unless the update that
# follows changes the pin.
self_update_install() { # WORK TAG
  [ ! -e "$ROOT/.host-self-update" ] || return 1
  self_journal_dir=$(mktemp -d "$ROOT/.host-self-prepare.XXXXXX") || return 1
  if ! host_capture "$self_journal_dir/before" || ! read_env APP_IMAGE > "$self_journal_dir/pin" \
    || ! printf '%s\n' "$2" > "$self_journal_dir/label" || ! sync -f "$ROOT" \
    || ! mv "$self_journal_dir" "$ROOT/.host-self-update"; then
    rm -rf -- "$self_journal_dir"; return 1
  fi
  sync -f "$ROOT" || return 1
  host_replace "$1/self/deploy/lib.sh" "$ROOT/lib.sh" "$(host_mode lib.sh)" || return 1
  host_replace "$1/self/deploy/update.sh" "$ROOT/update.sh" "$(host_mode update.sh)" || return 1
  sync -f "$ROOT"
}
# The updater container's scripts and signing keys in its image, and where update.sh puts a newer release's update.sh and
# lib.sh for one run there, inside the container (PLAINGYM_INSTALL_ROOT; update.sh, self_update). Both are the container's
# own files: the project folder holds none of what it runs or checks with.
# shellcheck disable=SC2034
updater_image_scripts=/usr/share/plaingym-updater
updater_staged_scripts=${UPDATER_STAGED_SCRIPTS:-/run/plaingym-updater/self}
# The update.sh and lib.sh self_update_prepare left in WORK, with the keys beside the running update.sh: a release never
# brings its own key.
self_update_stage() { # WORK
  rm -rf -- "$updater_staged_scripts" || return 1
  mkdir -p "$updater_staged_scripts" || return 1
  install -m 0700 "$1/self/deploy/update.sh" "$updater_staged_scripts/update.sh" || return 1
  for self_file in "$1/self/deploy/lib.sh" "$SCRIPTS/release-signing.pem" "$SCRIPTS/prerelease-signing.pem"; do
    [ -f "$self_file" ] || continue
    install -m 0644 "$self_file" "$updater_staged_scripts/${self_file##*/}" || return 1
  done
}
valid_timezone() { printf '%s\n' "$1" | grep -Eq '^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)*$' && [ -f "/usr/share/zoneinfo/$1" ]; }
# in_window ZONE [START]: the hour in ZONE is within the three hours from START (0 to 21; default 2), which ends by midnight.
in_window() {
  window_from=${2:-2}; hour=$(TZ="$1" date +%H); hour=${hour#0}
  [ "$hour" -ge "$window_from" ] && [ "$hour" -lt $((window_from + 3)) ]
}
# --- Restarting the server for a security update (deploy/README.md, "Overnight restarts") -----------------------------
# Ubuntu installs security updates by itself and leaves a marker when one needs a restart, such as a new kernel. The
# nightly run (update.sh --patch, and the demo's update.sh --auto) restarts the server at its end, while it holds the
# update lock. server-restart.state keeps the night of the last restart (`restarted`) and of the last line about one
# that SERVER_RESTART holds back (`waiting`), each with its time. RESTART_FILES_ROOT is a test's stand-in for /.
restart_files=${RESTART_FILES_ROOT:-}
restart_required() { [ -e "$restart_files/var/run/reboot-required" ]; }
restart_packages() { # The packages that asked for the restart, for the journal
  restart_names=$(awk 'NF' "$restart_files/var/run/reboot-required.pkgs" 2>/dev/null | tr -cd 'A-Za-z0-9.+:~_\n-' | sort -u | tr '\n' ' ' | cut -c1-500) || restart_names=
  restart_names=${restart_names% }
  printf '%s\n' "${restart_names:-no package named}"
}
restart_remember() { # KEY ZONE: KEY is tonight's; fails when that can't be stored
  restart_state="$ROOT/server-restart.state"
  if { { [ ! -f "$restart_state" ] || awk -v key="$1" 'index($0, key "=") != 1' "$restart_state"; } \
      && printf '%s=%s %s\n' "$1" "$(TZ="$2" date +%F)" "$(date -u +%s)"; } > "$restart_state.next" \
    && [ -n "$(read_env "$1" "$restart_state.next")" ] && mv "$restart_state.next" "$restart_state" && sync -f "$ROOT"; then return 0; fi
  rm -f "$restart_state.next"
  return 1
}
# Whether KEY is already tonight's: the same date in ZONE, or less than 12 hours ago, so a change of timezone or window
# never makes two nights of one. A time further off in the future is a clock that was wrong, and doesn't count.
restart_tonight() { # KEY ZONE
  [ -f "$ROOT/server-restart.state" ] || return 1
  restart_record=$(read_env "$1" "$ROOT/server-restart.state")
  [ -n "$restart_record" ] || return 1
  [ "${restart_record% *}" != "$(TZ="$2" date +%F)" ] || return 0
  restart_at=${restart_record##* }
  case "$restart_at" in ''|*[!0-9]*) return 1 ;; esac
  restart_age=$(($(date -u +%s) - restart_at))
  [ "$restart_age" -gt -43200 ] && [ "$restart_age" -lt 43200 ]
}
restart_waits() { # REASON
  echo "The server needs a restart for a security update ($(restart_packages)), but $1. A later run in the nightly window tries again."
}
# Whether a package install runs or was left half done. apt, dpkg and unattended-upgrades hold fcntl locks, which
# flock(1) doesn't see, so /proc/locks is searched for the lock files' inodes; one on another disk with the same number
# only makes the restart wait. What can't be read counts as an install.
restart_packages_busy() {
  [ -r /proc/locks ] || return 0
  for restart_lock in lib/dpkg/lock-frontend lib/dpkg/lock cache/apt/archives/lock run/unattended-upgrades.lock; do
    restart_lock="$restart_files/var/$restart_lock"
    [ -e "$restart_lock" ] || continue
    restart_inode=$(stat -L -c %i "$restart_lock") || return 0
    ! awk -v inode="$restart_inode" '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9a-f]+:[0-9a-f]+:[0-9]+$/) { split($i, part, ":"); if (part[3] == inode) found = 1 } }
      END { exit !found }' /proc/locks || return 0
  done
  # dpkg's journal of an install that was cut short, then packages between two states.
  for restart_journal in "$restart_files"/var/lib/dpkg/updates/[0-9]*; do [ ! -e "$restart_journal" ] || return 0; done
  # shellcheck disable=SC2016 # dpkg-query's own format.
  restart_states=$(dpkg-query --admindir="$restart_files/var/lib/dpkg" -W -f='${db:Status-Status}\n') || return 0
  # Read to the end (no grep -q): under the demo's pipefail, a printf cut short would hide the match.
  printf '%s\n' "$restart_states" | grep -Ex 'half-installed|unpacked|half-configured|triggers-awaited|triggers-pending' >/dev/null
}
# Whether Docker starts with the server, and starts every container that runs now, those of other projects included.
restart_services_return() {
  systemctl is-enabled --quiet docker.service 2>/dev/null || systemctl is-enabled --quiet snap.docker.dockerd.service 2>/dev/null || return 1
  restart_containers=$(docker ps -q) || return 1
  for restart_container in $restart_containers; do
    case "$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$restart_container")" in always|unless-stopped) ;; *) return 1 ;; esac
  done
}
# Whether the server restarts now, as far as the host can tell; the caller adds what its own updates and app say. Says
# why when a restart waits: each run while something is in the way, once a night while SERVER_RESTART is not on.
restart_due() { # ZONE [WINDOW_START]
  restart_required && [ -n "$1" ] && in_window "$1" "${2:-2}" && ! restart_tonight restarted "$1" || return 1
  restart_setting=$(read_env SERVER_RESTART | tr '[:upper:]' '[:lower:]')
  case "$restart_setting" in
    ''|on) ;;
    *)
      ! restart_tonight waiting "$1" || return 1
      restart_held='SERVER_RESTART is off in .env'
      [ "$restart_setting" = off ] || restart_held='SERVER_RESTART in .env is neither on nor off'
      echo "A restart of the server is waiting: a security update needs it ($(restart_packages)), and $restart_held. Restart the server yourself (sudo reboot)."
      restart_remember waiting "$1" || true
      return 1 ;;
  esac
  if restart_packages_busy; then restart_waits 'a package install is running or unfinished'; return 1; fi
  if ! restart_services_return; then
    restart_waits "not everything that runs now would start again by itself (Docker must be enabled at boot, and each running container needs the restart policy unless-stopped or always)"
    return 1
  fi
}
restart_server() { # ZONE [WINDOW_START]: record the night first, so a marker that stays never restarts twice
  in_window "$1" "${2:-2}" || return 0
  if ! restart_remember restarted "$1"; then
    echo "The server needs a restart for a security update, but the night couldn't be recorded (is the disk full?), so it doesn't restart." >&2
    return 0
  fi
  echo "Restarting the server for a security update ($(restart_packages)). The app starts again by itself."
  systemctl reboot || echo 'The server did not restart; the next night tries again.' >&2
}
# The newest patch of VERSION's minor among TAGS (one per line), or nothing if VERSION is the newest.
newest_patch() { # VERSION TAGS
  printf '%s\n' "$2" | grep -E "$version_pattern" | awk -v current="$1" '
    function part(v, n,   p) { split(substr(v, 2), p, "."); return p[n] + 0 }
    part($0, 1) == part(current, 1) && part($0, 2) == part(current, 2) {
      if (part($0, 3) > best) { best = part($0, 3); tag = $0 }
    }
    BEGIN { best = part(current, 3) }
    END { if (tag != "") print tag }'
}
# --- Update channels (deploy/README.md, "Prereleases") ------------------------------------------------------
# A .env value as Compose passes it to the app, which trims it: a trailing CR (a CRLF .env), an inline comment after an
# unquoted value (from the first space followed by #, to the end of the line; Compose doesn't take a tab before # as
# one), surrounding spaces and tabs, and one pair of surrounding double or single quotes are left out. A value that
# starts with a quote ends at the next same quote: spaces, tabs, and a # with the rest of the line may follow it.
compose_env_value() { # KEY
  compose_env_raw=$(read_env "$1") || return 1
  printf '%s\n' "$compose_env_raw" | awk -v q="'" '{
    sub(/\r$/, "")
    quoted = $0
    sub(/^[ \t]+/, "", quoted)
    first = substr(quoted, 1, 1)
    if (first == "\"" || first == q) {
      quoted = substr(quoted, 2)
      closing = index(quoted, first)
      if (closing > 0 && substr(quoted, closing + 1) ~ /^[ \t]*(#.*)?$/) $0 = first substr(quoted, 1, closing)
    } else sub(/ #.*$/, "")
    gsub(/^[ \t]+|[ \t]+$/, "")
    first = substr($0, 1, 1)
    if (length($0) >= 2 && (first == "\"" || first == q) && substr($0, length($0), 1) == first) $0 = substr($0, 2, length($0) - 2)
    gsub(/^[ \t]+|[ \t]+$/, ""); print }'
}
# UPDATE_CHANNEL in .env: stable (also when the line is absent or empty) or nightly, read as Compose passes it to the
# app (compose_env_value). Any other value prints nothing and fails, so every update run refuses with
# invalid_update_channel and changes nothing.
update_channel() {
  update_channel_value=$(compose_env_value UPDATE_CHANNEL) || return 1
  case "$update_channel_value" in ''|stable) echo stable ;; nightly) echo nightly ;; *) return 1 ;; esac
}
# A nightly prerelease's version, before any dry run's build metadata.
nightly_version() { printf '%s\n' "${1%%+*}" | grep -Eq "$nightly_version_pattern"; }
# The one public key a version's manifest verifies with: a nightly prerelease's only with prerelease-signing.pem, a
# release's only with release-signing.pem. The keys are never tried in turn. They are beside update.sh (its SCRIPTS): in
# the install folder, or in the updater container's own files.
release_key_for() { # VERSION
  if nightly_version "$1"; then printf '%s\n' "${SCRIPTS:-$ROOT}/prerelease-signing.pem"; else printf '%s\n' "${SCRIPTS:-$ROOT}/release-signing.pem"; fi
}
# A verified manifest's channel fits the key that verified it: channel=prerelease for a nightly, no channel for a release.
manifest_channel_check() { # MANIFEST VERSION
  if nightly_version "$2"; then [ "$(manifest_value "$1" channel)" = prerelease ]; else ! grep -q '^channel=' "$1"; fi
}
# The non-draft releases in a page of GitHub's release list that an install on the nightly channel may take, one tag a
# line: a release (vX.Y.Z) GitHub doesn't mark prerelease, or a nightly (vX.Y.0-nightly.N) it does. Only each release's
# tag and two flags are read, in whatever order GitHub lists them; the signed manifest is what is trusted.
release_choices() { # RELEASES_JSON
  release_flags=$(grep -Eo '"(tag_name|draft|prerelease)"[[:space:]]*:[[:space:]]*("[^"]*"|true|false)' "$1" | awk '
    { at = index($0, ":"); name = substr($0, 1, at - 1); value = substr($0, at + 1); gsub(/[ \t"]/, "", name); gsub(/[ \t"]/, "", value)
      if (name in got) split("", got)
      got[name] = value
      if (("tag_name" in got) && ("draft" in got) && ("prerelease" in got)) {
        if (got["draft"] == "false") print got["tag_name"], got["prerelease"]
        split("", got)
      } }') || return 1
  printf '%s\n' "$release_flags" | sed -n 's/ false$//p' | grep -E "$version_pattern" || true
  printf '%s\n' "$release_flags" | sed -n 's/ true$//p' | grep -E "$nightly_version_pattern" || true
}
# The versions among VERSIONS (one per line) of VERSION's major that sort above it, newest first, each once.
newer_in_major() { # VERSION VERSIONS
  printf '%s\n' "$2" | awk -v current="${1#v}" "$version_key_awk"'
    BEGIN { split(current, mine, "."); floor = key(current) }
    /^v[0-9]/ { version = substr($0, 2); split(version, parts, ".")
      if (parts[1] == mine[1] && key(version) > floor && !seen[version]++) print key(version), $0 }' | sort -r | cut -d' ' -f2
}
# Whether an IPv4 or IPv6 address is inside one of the ranges in a list such as
# cloudflare-ranges.txt (one CIDR per line, # comments). Written for mawk: no hex helpers.
in_cloudflare_ranges() {
  awk -v address="$1" '
    function hex(text,   i, digit, value) {
      value = 0; text = tolower(text)
      if (text == "" || length(text) > 4) invalid = 1
      for (i = 1; i <= length(text); i++) {
        digit = index("0123456789abcdef", substr(text, i, 1)) - 1
        if (digit < 0) invalid = 1
        value = value * 16 + digit
      }
      return value
    }
    function expand6(text, out,   n, halves, left, right, a, b, i, k) {
      n = split(text, halves, "::"); if (n > 2) return 0
      a = halves[1] == "" ? 0 : split(halves[1], left, ":")
      b = (n == 2 && halves[2] != "") ? split(halves[2], right, ":") : 0
      if ((n == 1 && a != 8) || (n == 2 && a + b > 7)) return 0
      k = 0
      for (i = 1; i <= a; i++) out[++k] = hex(left[i])
      for (i = 0; i < 8 - a - b; i++) out[++k] = 0
      for (i = 1; i <= b; i++) out[++k] = hex(right[i])
      return 1
    }
    function expand4(text, out,   parts, i) {
      if (split(text, parts, ".") != 4) return 0
      for (i = 1; i <= 4; i++) {
        if (parts[i] !~ /^[0-9]+$/ || parts[i] + 0 > 255) return 0
        out[i] = parts[i] + 0
      }
      return 1
    }
    # Compare the first `prefix` bits of two addresses held as units of `width` bits.
    function within(a, b, width, prefix,   i, full, rest, scale) {
      full = int(prefix / width); rest = prefix % width
      for (i = 1; i <= full; i++) if (a[i] != b[i]) return 0
      if (rest == 0) return 1
      scale = 2 ^ (width - rest)
      return int(a[full + 1] / scale) == int(b[full + 1] / scale)
    }
    # Anything that is not a plain address (an embedded IPv4 in IPv6, stray characters) matches no range.
    BEGIN { family = index(address, ":") ? 6 : 4; invalid = 0; if (!(family == 6 ? expand6(address, mine) : expand4(address, mine)) || invalid) exit 1 }
    /^[[:space:]]*(#|$)/ { next }
    {
      split($1, range, "/"); if ((index(range[1], ":") ? 6 : 4) != family) next
      delete network
      if (!(family == 6 ? expand6(range[1], network) : expand4(range[1], network))) next
      if (within(mine, network, family == 6 ? 16 : 8, range[2] + 0)) { found = 1; exit }
    }
    END { exit found ? 0 : 1 }' "$2"
}
# Every address the hostname resolves to must belong to this server, so the
# certificate and the private setup link work. Runs before any host change.
# Addresses in CLOUDFLARE_RANGES (when set) are Cloudflare's proxy in front of this
# server: they pass, and dns_proxied=true tells the installer to trust the proxy. The
# installer then proves the name reaches this server through it before printing the
# setup link (install.sh, the origin check).
valid_public_address() { # ADDRESS FAMILY: canonical public unicast, without trusting a proxy's response body.
  python3 -c '
import ipaddress, sys
try:
    text, family = sys.argv[1], int(sys.argv[2])
    address = ipaddress.ip_address(text)
    if address.version != family or str(address) != text or "%" in text:
        sys.exit(1)
    # Python before 3.13 labels most of this special-purpose /24 global; retain only its public anycast pair.
    if family == 4 and address in ipaddress.ip_network("192.0.0.0/24") and text not in ("192.0.0.9", "192.0.0.10"):
        sys.exit(1)
    # is_global also passes IPv6 outside global unicast (fec0::/10, 64:ff9b::/96), which is never a public address here.
    if family == 6 and address not in ipaddress.ip_network("2000::/3"):
        sys.exit(1)
    sys.exit(not address.is_global or address.is_multicast)
except ValueError:
    sys.exit(1)
' "$1" "$2"
}

# Prefer the zone's own DNS response code to an unrelated name's availability.
dns_response_code() { # HOSTNAME
  if command -v dig >/dev/null 2>&1; then
    for record_type in A AAAA; do
      response=$(dig +time=5 +tries=1 "$1" "$record_type" 2>/dev/null) || { echo FAILED; return; }
      code=$(printf '%s\n' "$response" | sed -n 's/.*status: \([A-Z]*\),.*/\1/p')
      case "$code" in NOERROR|NXDOMAIN) ;; *) echo FAILED; return ;; esac
      # getent failed: address records from a second resolver mean disagreement, not a missing record.
      # A CNAME alone (a dangling one answers NXDOMAIN) still leaves the name without an address.
      answers=$(printf '%s\n' "$response" | awk -v type="$record_type" '/^;; ANSWER SECTION:/ { section = 1; next } /^$/ { section = 0 } section && $4 == type { count++ } END { print count + 0 }')
      [ "$answers" = 0 ] || { echo FAILED; return; }
    done
    echo "$code"
  elif command -v resolvectl >/dev/null 2>&1; then
    if response=$(LC_ALL=C resolvectl query "$1" 2>&1); then echo FAILED
    else
      # If the local service is unavailable, leave classification to the getent probe below.
      case "$response" in
        *"'$1' not found"*) echo NXDOMAIN ;;
        *"'$1' does not have any RR"*) echo NOERROR ;;
        *'Unit dbus-org.freedesktop.resolve1.service not found'*|*'Failed to connect to bus'*|*'Could not activate remote peer'*|*'Connection refused'*) ;;
        *) echo FAILED ;;
      esac
    fi
  fi
}

check_dns() {
  # Read by install.sh after the call.
  # shellcheck disable=SC2034
  dns_proxied=false
  dns_retry="If you recently added or changed the record, cached answers can remain until their TTL expires, which can take an hour or more; retry the installer after that. Nothing was changed."
  dns_status=0
  case "$1" in
    # RFC 6761 names resolve locally (test guests map them in /etc/hosts).
    *.localhost) resolved=$(getent ahosts "$1") || dns_status=$? ;;
    # Ask DNS directly: /etc/hosts may map the server's own name to 127.0.1.1.
    *) resolved=$(getent -s dns ahosts "$1") || dns_status=$? ;;
  esac
  resolved=$(printf '%s\n' "$resolved" | awk '{print $1}' | sort -u)
  if [ "$dns_status" -ne 0 ] || [ -z "$resolved" ]; then
    response_code=$(dns_response_code "$1")
    case "$response_code" in
      NXDOMAIN|NOERROR) missing=true ;;
      '')
        # getent alone cannot distinguish a missing record from a resolver failure.
        # This fallback name has both A and AAAA records, including on IPv6-only hosts.
        missing=false
        if getent -s dns ahosts api64.ipify.org >/dev/null 2>&1; then missing=true; fi ;;
      *) missing=false ;;
    esac
    if [ "$missing" = true ]; then
      fail "$1 does not resolve yet. Check that its A record points at this server. $dns_retry"
    fi
    fail "This server could not query DNS for $1. Check the server's DNS resolver and network connectivity, then retry the installer. Nothing was changed."
  fi
  own=$(ip -o address show | awk '{sub(/\/.*/, "", $4); print $4}')
  public4_state=unchecked
  public6_state=unchecked
  dns_problems=''
  own6=''
  # A name needs no AAAA record (deploy/README.md, "IPv4 and IPv6"), so the way out of a bad one is always to remove it.
  # Where it is the name's only address, removing it alone would take the site offline, so the A record comes first.
  case "$resolved" in
    *.*) remove6='Remove the AAAA record.' ;;
    *) remove6='First add an A record that points at this server. Remove the AAAA record.' ;;
  esac
  for address in $resolved; do
    case "$address" in
      *:*) fix=$remove6 ;;
      *) fix="Point it at this server's public IP." ;;
    esac
    case "$address" in
      127.*|::1) case "$1" in *.localhost) continue ;; esac
        dns_problems="$dns_problems
$1 resolves to a loopback address ($address). $fix $dns_retry"
        continue ;;
    esac
    if [ -n "${CLOUDFLARE_RANGES:-}" ] && in_cloudflare_ranges "$address" "$CLOUDFLARE_RANGES"; then
      # shellcheck disable=SC2034
      dns_proxied=true
      continue
    fi
    if ! printf '%s\n' "$own" | grep -qxF "$address"; then
      # Only consult the matching public-address service after a local miss,
      # once per family. This also covers providers that NAT the public address.
      case "$address" in
        *:*) state=$public6_state; family=6; url=https://api6.ipify.org ;;
        *) state=$public4_state; family=4; url=https://api.ipify.org ;;
      esac
      if [ "$state" = unchecked ]; then
        state=failed
        if command -v curl >/dev/null 2>&1 &&
          public=$(curl --fail --silent --max-time 5 --proto '=https' "$url") &&
          valid_public_address "$public" "$family"; then
          own="$own
$public"
          state=confirmed
        fi
        case "$family" in 4) public4_state=$state ;; 6) public6_state=$state ;; esac
      fi
    fi
    # On one of the server's interfaces, or its public address behind NAT.
    if printf '%s\n' "$own" | grep -qxF "$address"; then
      case "$address" in *:*) own6="$own6 $address" ;; esac
      continue
    fi
    if [ "$state" = failed ]; then
      [ "$family" = 6 ] || fix='Check that curl is installed and outbound HTTPS works with no filtering proxy or captive portal in the way.'
      dns_problems="$dns_problems
$1 resolves to $address, which is not assigned to this server's network interfaces. The public-address lookup failed for IPv$family, so the installer could not confirm this server's public address. $fix Then retry the installer. Nothing was changed."
    else
      [ "$family" = 6 ] || fix="Point the record here, DNS only or through Cloudflare's proxy; other proxies aren't supported."
      dns_problems="$dns_problems
$1 resolves to $address, which is not this server. $fix $dns_retry"
    fi
  done
  [ -z "$dns_problems" ] || fail "$dns_problems"
  # Not a refusal: a re-run on an install whose name has such a record still works.
  if [ -n "$own6" ]; then
    printf '%s\n' "Warning: $1 has an AAAA record that points at this server (${own6# }). The app can't tell visitors who arrive over IPv6 apart: they all share one sign-in limit, and waivers they sign record the same address. $remove6 An A record is all the name needs." >&2
  fi
}
