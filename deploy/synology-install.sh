#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# PlainGym's install script for a Synology NAS (docs/install-nas.md, "Install with the script"). Fill in the values
# below, then run it once as root from DSM's Task Scheduler (a user-defined script). It works on any Docker host with
# Compose v2 as well.
#
# What it does, in this order: it checks this machine (root, amd64 or arm64, at least 900 MiB of free memory, Docker
# and Compose), downloads the release's signed manifest and checks its signature with the release key written below, then
# downloads the release's compose.yaml (or compose-files.zip, for a Compose older than 2.23.1) and checks it against the
# SHA-256 the manifest lists. Only then does it create the project folder, fill in your values and start the project.
# For a nightly prerelease it also writes UPDATE_CHANNEL=nightly to the project's .env, before that first start.
# Only root can read the compose.yaml (which can hold the tunnel's token) and .env it writes. It writes the setup link,
# the next steps and what it found to plaingym-setup.txt in the project folder, which File Station can open.
#
# Run again, it changes no file's content: with a compose.yaml in the project folder it downloads nothing, keeps
# every file and secret, starts the project only when it isn't running, and says what it found, leaving the setup link
# out once setup is complete. It makes compose.yaml and .env readable by their owner only where an earlier version
# left them open, and removes an empty staging folder a first run stopped at its very end left behind.
#
# First, before anything else: whether an editor saved this file with Windows line endings. Each line of this check
# ends in a comment, so it still runs when every line ends in a carriage return; nothing else here would.
if grep -q "$(printf '\r')" "$0" 2>/dev/null; then #
  printf 'Stopped: %s\n' "this script was saved with Windows line endings (CRLF), so it can't run. Nothing was changed. Download it again, fill in its values in DSM's Text Editor (from the Package Center) or an editor set to Unix line endings (LF), and run the task again." >&2; exit 1 #
fi #
#
# --- Fill in these values, between the quotes --------------------------------------------------------------------
#
# Your gym's address, such as "gym.example.org". In local test mode, leave it empty to use this NAS's own address.
GYM_HOSTNAME=""
# Your email address, for the certificate authority's notices (Let's Encrypt).
ACME_EMAIL=""
# How visitors reach the gym (docs/install-nas.md, "HTTPS"):
#   local        a test install on your own network only, at this NAS's address (start here to try it out)
#   tunnel       a Cloudflare Tunnel (recommended for the real gym): fill in TUNNEL_TOKEN too
#   proxy        behind DSM's own reverse proxy, which sends the gym's address to http://localhost:8080
#   certificate  the gym gets its own certificate; your router forwards ports 80 and 443 to the NAS
HTTPS_ROUTE="local"
# With the tunnel only: the tunnel's token from Cloudflare. Keep it private.
TUNNEL_TOKEN=""
# The project's folder, inside a shared folder. Container Manager makes the "docker" shared folder. The project is
# named after the folder's last part: keep it "plaingym", the name docs/install-nas.md uses for the project.
PROJECT_FOLDER="/volume1/docker/plaingym"
# Empty for the newest release. For testers only: a prerelease's version, such as "v1.2.0-nightly.3"; the gym then
# follows the nightly prereleases.
RELEASE=""
#
# --- Nothing to change below this line ----------------------------------------------------------------------------
#
# release-source-start: where releases come from and the keys that sign them, the same as deploy/release-signing.pem
# and deploy/prerelease-signing.pem (deploy/test/synology-install.mjs replaces these lines with its stand-ins).
release_site=https://github.com
release_repository=plaingym/plaingym
release_key=MCowBQYDK2VwAyEAp5kQwc/n2UKdqlsrEybmpy1ZOTAIICGhzAVZv/+BBHU=
prerelease_key=MCowBQYDK2VwAyEAUYTfKP3dctT0WHDk2HeQJIu8XLr1nLaV3E31NZzweC4=
# release-source-end
# Where this machine's OpenSSL can't check an Ed25519 signature (OpenSSL before 3.0, as on many NAS systems), the check
# runs in a throwaway container of the app's own Node.js base image, pinned by digest here (deploy/Dockerfile's
# NODE_IMAGE), with no network and the downloaded files read-only.
verifier_image=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

set -u
umask 022
# DSM's Task Scheduler runs with a short PATH; Container Manager puts docker in /usr/local/bin.
PATH="$PATH:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
# Only the project's files decide the project: none of these from the environment.
unset COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES APP_IMAGE UPDATER_IMAGE POSTGRES_IMAGE CADDY_IMAGE TUNNEL_IMAGE PUBLIC_ORIGIN UPDATE_CHANNEL 2>/dev/null || true

report_name=plaingym-setup.txt
# The one line a first run of a nightly prerelease writes to the project's .env.
channel_line='UPDATE_CHANNEL=nightly'
stable_pattern='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
nightly_pattern='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.0-nightly\.([1-9][0-9]{0,5})$'
work=
say() { printf '%s\n' "$*"; }
# A refusal before the project folder exists changes nothing, so it only prints: Task Scheduler's result shows it.
fail() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
# Lines from Docker or the containers, without a tunnel token (the installed file's, or the one above with the tunnel)
# in case one ever repeats it. With another way in, a value left in TUNNEL_TOKEN is no token: a placeholder such as
# "token" would otherwise hide the setup link's line. An installed file whose way in can't be read counts as the
# tunnel when the values above say so. grep reads the tokens from a file only its owner may read, removed right after:
# on its command line, another user of this machine could see them in the process list. printf is the shell's own.
# Where that file can't be written, no line is shown.
installed_token=
filtered() {
  top_token=
  case "$route" in
    tunnel) top_token=$TUNNEL_TOKEN ;;
    unknown) [ "$HTTPS_ROUTE" != tunnel ] || top_token=$TUNNEL_TOKEN ;;
  esac
  if [ -z "$top_token$installed_token" ]; then cat; return; fi
  patterns="$work/tokens"
  if ( umask 077 && : > "$patterns" ) && chmod 600 "$patterns" \
    && printf '%s\n%s\n' "${top_token:-$installed_token}" "${installed_token:-$top_token}" > "$patterns"; then
    grep -vF -f "$patterns" || true
  else
    cat > /dev/null
    say 'Log lines are left out here: the temporary folder could not be written (is the system partition full?).'
  fi
  rm -f -- "$patterns"
}
# The last N lines of a service's log, leaving out every line with a token: for a failure's report.
last_lines() { # SERVICE N
  cid=$(container_of "$1")
  [ -z "$cid" ] || docker logs "$cid" 2>&1 | filtered | grep -v 'token=' | tail -n "$2"
}

# version_at_least A B: whether version A (x.y.z) is B or later.
version_at_least() {
  awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 0 }'
}
first_version() { grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1; }

compose() {
  if [ "$compose_kind" = plugin ]; then docker compose "$@"; else docker-compose "$@"; fi
}
# Run from the project folder without -f so Compose reads .env's COMPOSE_FILE (such as infrastructure-images.yaml
# written by an update, and any file the owner listed) as a plain `docker compose` there does; without one, Compose
# loads compose.yaml and its default override file, if there is one.
in_project() { ( cd -- "$folder" && compose --project-directory . -p "$project" "$@" ); }
# The project's container for a service, stopped or not.
container_of() {
  docker ps -aq --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1" | head -n 1
}
status_of() {
  cid=$(container_of "$1")
  if [ -n "$cid" ]; then
    docker inspect -f '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}{{if eq .State.Status "exited"}} (exit {{.State.ExitCode}}){{end}}' "$cid" 2>/dev/null
  else echo 'not created'; fi
}

# fetch URL FILE MAX_BYTES WHAT: one bounded HTTPS download. Before curl 8.4, --max-filesize stops only a download
# whose length the server announces, so curl writes through head: at most one byte over the cap ever reaches the
# temporary folder (on DSM's small system partition), even from a response that never ends, and curl stops at the
# next write. A download over the cap, or one that can't be written here, stops the script with its own message; a
# failed download returns 1, with what went wrong in curl.log.
fetch() {
  rm -f -- "$work/curl.status"
  if ! { curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 300 \
      --max-filesize "$3" -H 'User-Agent: plaingym-synology-install' -o - "$1" 2>"$work/curl.log"
      echo "$?" > "$work/curl.status"; } | head -c "$(($3 + 1))" 2>"$work/head.log" > "$2"; then
    unsaved=$(head -n 1 "$work/head.log" 2>/dev/null)
    fail "Could not save the download of $4 in $work${unsaved:+ ($unsaved)}; is the NAS's system partition full? Nothing was changed."
  fi
  fetched=$(cat "$work/curl.status" 2>/dev/null)
  # Over the cap first, whatever curl's status (63: curl stopped at --max-filesize itself).
  if [ "$(wc -c < "$2")" -gt "$3" ] || [ "$fetched" = 63 ]; then
    fail "The download of $4 went past $3 bytes, more than the release's file is, so this script stopped it there. Nothing was changed. Run the task again later; if it stops here again, ask for help with this line."
  fi
  [ "$fetched" = 0 ]
}
# verify_manifest: whether the manifest's signature verifies with signing.pem; status 2 when the check couldn't run.
verify_manifest() {
  if command -v openssl >/dev/null 2>&1 && openssl pkeyutl -help 2>&1 | grep -q -- '-rawin'; then
    verifier="this machine's OpenSSL"
    openssl pkeyutl -verify -pubin -inkey "$work/signing.pem" -rawin -in "$work/release-manifest.txt" \
      -sigfile "$work/release-manifest.txt.sig" >/dev/null 2>&1
    return
  fi
  verifier="Node.js in a container of $verifier_image (this machine's OpenSSL can't check Ed25519)"
  had_image=false
  if docker image inspect "$verifier_image" >/dev/null 2>&1; then had_image=true; fi
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 32 --memory 256m \
    -v "$work:/verify:ro" --entrypoint node "$verifier_image" -e 'const fs = require("fs"), crypto = require("crypto");
      const read = (name) => fs.readFileSync("/verify/" + name);
      process.exit(crypto.verify(null, read("release-manifest.txt"), crypto.createPublicKey(read("signing.pem")), read("release-manifest.txt.sig")) ? 0 : 3);' \
    > "$work/verify.log" 2>&1
  verified=$?
  # Leave no image behind that this check pulled.
  [ "$had_image" = true ] || docker image rm "$verifier_image" >/dev/null 2>&1 || true
  case "$verified" in 0) return 0 ;; 3) return 1 ;; *) return 2 ;; esac
}
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | cut -c1-64
  else openssl dgst -sha256 -r < "$1" | cut -c1-64; fi
}
# value KEY: a manifest field, or nothing when it is missing or repeated. The manifest is read as data, never run.
value() { awk -v key="$1" 'index($0, key "=") == 1 { n++; sub(/^[^=]*=/, ""); found = $0 } END { if (n == 1) print found }' "$work/release-manifest.txt"; }

# This NAS's own private IPv4 address on its network, for local test mode.
own_address() {
  for address in $( { ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'; hostname -I 2>/dev/null; } | tr ' ' '\n'); do
    if private_address "$address"; then say "$address"; return 0; fi
  done
  return 1
}
private_address() {
  printf '%s\n' "$1" | grep -Eq '^(10\.[0-9]{1,3}|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}$'
}

# A value of the installed compose.yaml's lines that this script fills in.
installed_value() { sed -n "s/^$1: &$2 \"\\(.*\\)\"\$/\\1/p" "$folder/compose.yaml" | head -n 1; }
installed_route() { sed -n 's/^x-https: \[&https_route \([a-z]*\),.*/\1/p' "$folder/compose.yaml" | head -n 1; }
# The release the project runs: the updater sidecar's pin in .env, which its updates change, else compose.yaml's own.
installed_release() {
  pinned_release=$(sed -n 's/^APP_IMAGE=.*\/app:\(v[^@]*\)@sha256:.*/\1/p' "$folder/.env" 2>/dev/null | tail -n 1)
  if [ -n "$pinned_release" ]; then printf '%s\n' "$pinned_release"
  else sed -n 's/^ *image: .*\/app:\(v[^@]*\)@sha256:.*/\1/p' "$folder/compose.yaml" | head -n 1; fi
}

# The setup-link container's last useful line: the link, setup finished, or what to fix. Once this run has started the
# project, only from what the container logged since then (link_since), never an earlier start's line.
link_since=
link_line() {
  cid=$(container_of setup-link)
  [ -n "$cid" ] || return 0
  if [ -n "$link_since" ]; then docker logs --since "$link_since" "$cid" 2>&1; else docker logs "$cid" 2>&1; fi \
    | filtered | grep -E '^(Setup link: https://[^ ]+$|Not yet: |.* setup is complete: sign in at )' | tail -n 1
}

# Whether the running app says that setup is complete: its setup status, asked inside its container with no token,
# answers 404 from then on, as the setup-link service reads it.
setup_complete() {
  cid=$(container_of app)
  [ -n "$cid" ] || return 1
  docker exec "$cid" node -e 'fetch("http://127.0.0.1:3000/api/setup", { signal: AbortSignal.timeout(10000) })
    .then((answer) => process.exit(answer.status === 404 ? 0 : 1), () => process.exit(1));' >/dev/null 2>&1
}

# A project file only its owner may read: the mode is set while the file is still empty, so its content is never open
# to others, also where a shared folder's own permissions (DSM's) would give the new file a wider mode than the umask.
write_private() { # FROM TO
  ( umask 077 && : > "$2" ) && chmod 600 "$2" && cat "$1" > "$2"
}
# A file's mode as ls writes it, with the mark of an access list (DSM's) after it.
# shellcheck disable=SC2012 # find shows no such mark, and the project folder's name holds only plain characters.
mode_of() { ls -ldL "$1" | cut -c1-11; }
# The same for an installed project's files, which an earlier version of this script left readable by everyone.
make_private() {
  for file in compose.yaml .env; do
    [ -f "$folder/$file" ] || continue
    mode_before=$(mode_of "$folder/$file")
    if ! chmod 600 "$folder/$file"; then note "Could not make $folder/$file readable by its owner only."
    elif [ "$(mode_of "$folder/$file")" != "$mode_before" ]; then
      note "Others on this machine could read $folder/$file; now only its owner can."
    fi
  done
}

# The report: printed, and written to plaingym-setup.txt in the project folder. The setup link is its only secret, and
# it is left out once setup is complete (the setup-link container's log still holds the line from its last start).
write_report() { # HEADLINE
  link=$(link_line)
  case "$link" in
    'Setup link: '*) if setup_complete; then link="setup is complete: sign in at https://${hostname_found:-unknown}/login"; fi ;;
  esac
  {
    say "PlainGym on this NAS: $1"
    say "Written $(date -u '+%Y-%m-%d %H:%M UTC') by synology-install.sh."
    say ''
    case "$link" in
      'Setup link: '*)
        say "$link"
        say ''
        say 'Next steps:'
        say '1. Open the setup link above in a browser and create the owner account. The link is private: until the owner'
        say '   account exists, whoever has it can create it or restore a backup, so share it with no one. Each start of the'
        say '   project prints it again until setup is complete.'
        if [ "$route" = local ]; then
          say '   Open it from a computer on the same network as this NAS. The browser warns once that it does not know the'
          say '   certificate: accept it for this address. This is a test install: it takes no real payment and sends'
          say '   members no email or text. docs/install-nas.md, "Leaving local test mode", keeps what you set up.'
        fi
        say '2. In the setup wizard, when it shows the backup private key, download it and keep it somewhere off this NAS.'
        say '3. Set up backups to a storage bucket somewhere other than this NAS.' ;;
      *'setup is complete'*)
        say "${link#* reaches this install, and its }"
        say ''
        say 'Next steps: sign in at the address above. Setup is done, so there is no setup link any more.' ;;
      'Not yet: '*)
        say 'The setup link is not ready yet: the gym'"'"'s address does not reach this NAS. The last check said:'
        say "$link"
        say ''
        say 'Next steps: fix what it says (docs/install-nas.md, "HTTPS"), then run this script again; it changes nothing'
        say 'that exists and writes the link here once the address works. Do not delete the project or its volumes.' ;;
      *)
        say 'No setup link yet. Run this script again in a few minutes; it changes nothing that exists.'
        case "$(status_of setup-link)" in
          exited*'(exit 0)') ;;
          exited*) say 'The setup-link container stopped with an error; its last lines:'; last_lines setup-link 3 ;;
        esac ;;
    esac
    say ''
    say 'Updates: the project'"'"'s updater container keeps the gym up to date, so this script never updates it.'
    say 'Nightly patches install themselves once backups are set up: a backup snapshot first, and back to the version'
    say 'before if the new one does not start. Settings > Updates in the gym'"'"'s admin picks their nightly window and'
    say 'offers newer releases with Update now (docs/install-nas.md, "Updates").'
    say ''
    say '--- What this script found. When you ask for help, paste from this line on (it holds no secret). ---'
    say "Release: ${release_found:-unknown}"
    say "Install file: ${asset_found:-unknown}"
    say "Way in: $route"
    say "Address: https://${hostname_found:-unknown}"
    say "Project: $project in $folder"
    say "Architecture: $architecture (uname -m: $machine)"
    say "Kernel: $(uname -r)"
    [ -z "$model" ] || say "Model: $model"
    [ -z "$dsm" ] || say "DSM: $dsm"
    say "Memory available: ${memory} MiB"
    say "Docker: $docker_version"
    say "Compose: $compose_version ($compose_kind)"
    say "OpenSSL: $openssl_version"
    [ -z "$verifier" ] || say "Signature checked with: $verifier"
    for service in init postgres app caddy setup-link tunnel; do
      [ "$service" != tunnel ] || [ "$route" = tunnel ] || continue
      say "Container $service: $(status_of "$service")"
    done
    case "$(status_of caddy)" in running*) say 'Caddy started: yes' ;; *) say 'Caddy started: no' ;; esac
    printf '%s' "$notes"
  } > "$work/report.txt"
  cat "$work/report.txt"
  if cp "$work/report.txt" "$folder/$report_name.new" && mv -f "$folder/$report_name.new" "$folder/$report_name"; then
    say ''
    say "Also written to $folder/$report_name (open it from File Station)."
  else
    say "Could not write $folder/$report_name." >&2
  fi
}
notes=
verifier=
note() { notes="$notes$*
"; }

# Waits for the setup-link container to print the link (or what to fix), at most ten minutes and three after the
# first "Not yet".
wait_for_link() {
  waited=0; advised=
  while [ "$waited" -lt 600 ]; do
    case "$(link_line)" in
      'Setup link: '*|*'setup is complete'*) return 0 ;;
      'Not yet: '*) [ -n "$advised" ] || advised=$waited; [ $((waited - advised)) -lt 180 ] || return 0 ;;
    esac
    case "$(status_of setup-link)" in exited*'(exit 0)'|'not created') [ "$waited" -lt 60 ] || return 0 ;; exited*) return 0 ;; esac
    sleep 5; waited=$((waited + 5))
  done
}

main() {
  # --- Check this machine; nothing changes until every check and the signature have passed. ------------------
  [ "$(id -u)" -eq 0 ] || fail 'Run this script as root (in Task Scheduler, the task'"'"'s user is root).'
  machine=$(uname -m)
  case "$machine" in
    x86_64|amd64) architecture=amd64 ;;
    aarch64|arm64) architecture=arm64 ;;
    *) fail "This NAS's processor ($machine) is neither amd64 (Intel or AMD) nor arm64; PlainGym runs only on those." ;;
  esac
  model=$(cat /proc/sys/kernel/syno_hw_version 2>/dev/null || true)
  dsm=
  if [ -r /etc.defaults/VERSION ]; then
    dsm=$(awk -F= '{ gsub(/"/, "", $2) } $1 == "productversion" { v = $2 } $1 == "buildnumber" { b = $2 } $1 == "smallfixnumber" { s = $2 }
      END { if (v != "") printf "%s-%s%s", v, b, (s != "" && s != "0" ? " Update " s : "") }' /etc.defaults/VERSION)
  fi
  # MemAvailable, or on a kernel without it what is free or cached.
  memory=$(awk '/^MemAvailable:/ { a = $2; has = 1 } /^(MemFree|Buffers|Cached):/ { f += $2 }
    END { print int((has ? a : f) / 1024) }' /proc/meminfo 2>/dev/null)
  memory=${memory:-0}
  command -v docker >/dev/null 2>&1 || fail 'Docker is not installed. Install Container Manager from the Package Center, then run this script again.'
  docker_version=$(docker version --format '{{.Server.Version}}' 2>/dev/null) \
    || fail 'Docker does not answer. Open Container Manager once so it starts, then run this script again.'
  version_at_least "$(say "$docker_version" | first_version)" 20.10.0 \
    || fail "Docker $docker_version is too old; update Container Manager to its newest version."
  if docker compose version >/dev/null 2>&1; then compose_kind=plugin
  elif command -v docker-compose >/dev/null 2>&1; then compose_kind=standalone
  else fail 'Docker Compose is missing. Update Container Manager to its newest version.'; fi
  compose_version=$(compose version 2>/dev/null | head -n 1 | first_version)
  version_at_least "${compose_version:-0.0.0}" 2.0.0 \
    || fail "Docker Compose ${compose_version:-of an unknown version} is too old: this needs Compose 2 or later. Update Container Manager."
  if version_at_least "$compose_version" 2.23.1; then asset=compose.yaml; else asset=compose-files.zip; fi
  command -v curl >/dev/null 2>&1 || fail 'curl is missing on this machine.'
  openssl_version=$(openssl version 2>/dev/null | head -n 1)
  openssl_version=${openssl_version:-none}

  # --- Check the values at the top. ------------------------------------------------------------------------------
  route=$HTTPS_ROUTE
  case "$route" in local|tunnel|proxy|certificate) ;; *) fail "HTTPS_ROUTE is \"$route\": choose local, tunnel, proxy or certificate." ;; esac
  case "$PROJECT_FOLDER" in
    /*) ;; *) fail 'PROJECT_FOLDER must be a full path, such as "/volume1/docker/plaingym".' ;;
  esac
  folder=${PROJECT_FOLDER%/}
  { printf '%s\n' "$folder" | grep -Eq '^(/[A-Za-z0-9._-]+)+$' && ! printf '%s\n' "$folder" | grep -Eq '/\.\.?(/|$)'; } \
    || fail "PROJECT_FOLDER \"$PROJECT_FOLDER\" may hold only letters, digits, dots, dashes and underscores between its slashes."
  [ -d "${folder%/*}" ] || fail "${folder%/*} does not exist. Create the shared folder in DSM (Container Manager makes \"docker\"), or change PROJECT_FOLDER."
  project=$(basename "$folder" | tr '[:upper:].' '[:lower:]_' | tr -cd 'a-z0-9_-')
  printf '%s\n' "$project" | grep -Eq '^[a-z0-9]' || fail "The folder name $(basename "$folder") needs a letter or digit first."

  # --- A second run: report what exists and change nothing. ------------------------------------------------------
  if [ -f "$folder/compose.yaml" ]; then
    work=$(mktemp -d) || fail 'Could not make a temporary folder.'
    trap 'rm -rf -- "$work"' EXIT
    trap 'exit 130' HUP INT TERM
    say "Found $folder/compose.yaml: PlainGym is installed there. This script keeps every file as it is, readable by its owner only where it can hold a secret."
    make_private
    say 'It does not update the gym either: once backups are set up, nightly patches install themselves, and Settings > Updates offers newer releases.'
    installed_token=$(installed_value x-tunnel-token tunnel_token)
    # A line never filled in still reads "${TUNNEL_TOKEN:-}": that is no token.
    case "$installed_token" in \$*) installed_token= ;; esac
    route=$(installed_route); route=${route:-unknown}
    hostname_found=$(installed_value x-gym-hostname gym_hostname)
    release_found=$(installed_release)
    if [ -f "$folder/Caddyfile" ]; then asset_found='compose-files.zip (found its files beside compose.yaml)'; else asset_found='compose.yaml (found)'; fi
    [ "$route" = "$HTTPS_ROUTE" ] || note "The values at the top say HTTPS_ROUTE=$HTTPS_ROUTE, but the installed file uses $route. To change the way in, follow docs/install-nas.md, \"Leaving local test mode\"; this script never changes an installed file."
    # A first run writes the address in lower case.
    wanted=$(printf '%s' "$GYM_HOSTNAME" | tr '[:upper:]' '[:lower:]')
    [ -z "$wanted" ] || [ "$wanted" = "$hostname_found" ] || [ "$wanted:8443" = "$hostname_found" ] \
      || note "The values at the top name $GYM_HOSTNAME, but the installed file names $hostname_found; the file is left as it is."
    if [ "$route" = tunnel ] && [ -z "$installed_token" ]; then note 'The installed file uses the tunnel but holds no tunnel token.'; fi
    # A first run stopped after moving compose.yaml into place but before removing its staging folder leaves it with
    # at most an empty postgres folder: rmdir removes only empty folders, so a file in it keeps the folder as it is.
    staging="$folder/.install-staging"
    if [ -d "$staging" ]; then
      rmdir -- "$staging/postgres" 2>/dev/null || true
      if rmdir -- "$staging" 2>/dev/null; then note "Removed the empty $staging folder an earlier first run left behind."
      else note "$staging still holds files, so this script left them there."; fi
    fi
    start_failed=
    case "$(status_of app)" in
      running*) say 'The project is running; nothing was started.' ;;
      *)
        say 'The project is not running: starting it with the files it has.'
        link_since=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
        if in_project up -d > "$work/up.log" 2>&1; then note 'This run started the project, which was not running.'
        else
          start_failed=1
          filtered < "$work/up.log" | tail -n 20 >&2
          case "$(status_of init)" in
            exited*'(exit 0)') ;;
            exited*) note 'The init container stopped with an error; its last lines:'; note "$(last_lines init 5)" ;;
          esac
          note 'Starting the project failed: see the lines above, or the init container'"'"'s log in Container Manager.'
        fi
        wait_for_link ;;
    esac
    if [ -n "$start_failed" ]; then
      write_report 'already installed, but the project did not start'
      exit 1
    fi
    write_report 'already installed'
    exit 0
  fi
  # A first run writes its files to this staging folder and moves them into place once all are written, compose.yaml
  # last. A staging folder found here is an earlier first run's that stopped before its compose.yaml was in place
  # (the task stopped, the disk full): this run removes it and writes the files again, and a Caddyfile or postgres
  # folder beside it is that run's, which this run replaces, as is an .env holding only the line it wrote for a
  # nightly. Any other .env is another install's.
  staging="$folder/.install-staging"
  own_env=
  if [ -d "$staging" ] && [ -f "$folder/.env" ] && [ "$(cat "$folder/.env")" = "$channel_line" ]; then own_env=1; fi
  if { [ -e "$folder/.env" ] && [ -z "$own_env" ]; } || { [ ! -d "$staging" ] && { [ -e "$folder/Caddyfile" ] || [ -e "$folder/postgres" ]; }; }; then
    fail "$folder holds files of another install but no compose.yaml. Choose an empty folder for PROJECT_FOLDER."
  fi
  if [ "$memory" -lt 900 ]; then
    fail "This NAS has $memory MiB of memory free; the gym needs at least 900 MiB free, and about 1.1 GB is recommended (docs/install-nas.md, \"What you need first\"). Stop other packages or containers, or add memory."
  fi

  hostname_found=$GYM_HOSTNAME
  if [ "$route" = local ]; then
    if [ -z "$hostname_found" ]; then
      hostname_found=$(own_address) || fail 'Could not find this NAS'"'"'s own address on your network. Fill in GYM_HOSTNAME with it (the one you open DSM with), such as "192.168.1.20".'
    fi
    case "$hostname_found" in *:*) ;; *) hostname_found="$hostname_found:8443" ;; esac
    { private_address "${hostname_found%:8443}" && [ "${hostname_found##*:}" = 8443 ]; } \
      || fail "In local test mode, GYM_HOSTNAME is this NAS's own address on your network, such as \"192.168.1.20\", not \"$GYM_HOSTNAME\". For a name such as gym.example.org, choose tunnel, proxy or certificate as HTTPS_ROUTE."
  else
    hostname_found=$(printf '%s' "$hostname_found" | tr '[:upper:]' '[:lower:]')
    printf '%s\n' "$hostname_found" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$' \
      || fail "GYM_HOSTNAME must be your gym's address, such as \"gym.example.org\" (now \"$GYM_HOSTNAME\")."
  fi
  printf '%s\n' "$ACME_EMAIL" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' \
    || fail 'Fill in ACME_EMAIL with your email address, such as "owner@example.org".'
  if [ "$route" = tunnel ]; then
    printf '%s\n' "$TUNNEL_TOKEN" | grep -Eq '^[A-Za-z0-9+/=_.-]{32,}$' \
      || fail 'With the tunnel, fill in TUNNEL_TOKEN with the token Cloudflare shows for the tunnel (docs/install-nas.md, "Through a Cloudflare Tunnel").'
  elif [ -n "$TUNNEL_TOKEN" ]; then
    note "TUNNEL_TOKEN is filled in, but HTTPS_ROUTE is $route, so the file leaves it out."
  fi
  if [ -n "$RELEASE" ]; then
    printf '%s\n' "$RELEASE" | grep -Eq "$stable_pattern|$nightly_pattern" \
      || fail "RELEASE is \"$RELEASE\": leave it empty for the newest release, or give a version such as v1.2.0-nightly.3."
  fi

  # --- Download the signed manifest and check it. --------------------------------------------------------------
  work=$(mktemp -d) || fail 'Could not make a temporary folder.'
  trap 'rm -rf -- "$work"' EXIT
  trap 'exit 130' HUP INT TERM
  releases="$release_site/$release_repository/releases"
  if [ -z "$RELEASE" ]; then
    fetch "$releases/latest/download/release-manifest.txt" "$work/release-manifest.txt" 4096 "the newest release's manifest" \
      || fail "Could not download the newest release's manifest from $releases ($(head -n 1 "$work/curl.log")). Check the NAS's internet connection. Nothing was changed."
    version=$(value version)
    printf '%s\n' "$version" | grep -Eq "$stable_pattern" || fail 'The newest release names no version this script knows. Nothing was changed.'
  else
    version=$RELEASE
    fetch "$releases/download/$version/release-manifest.txt" "$work/release-manifest.txt" 4096 "the $version manifest" \
      || fail "Could not download the $version manifest ($(head -n 1 "$work/curl.log")). Check RELEASE and the internet connection. Nothing was changed."
  fi
  fetch "$releases/download/$version/release-manifest.txt.sig" "$work/release-manifest.txt.sig" 64 "the $version manifest's signature" \
    || fail "Could not download the $version manifest's signature ($(head -n 1 "$work/curl.log")). Nothing was changed."
  # The installer's check (bootstrap.sh, manifest_verify in lib.sh): a 64-byte Ed25519 signature of the manifest's
  # exact bytes, with the one key for the version's kind. A nightly prerelease's only with the prerelease key, and the
  # keys are never tried in turn.
  if printf '%s\n' "$version" | grep -Eq "$nightly_pattern"; then key=$prerelease_key; kind=prerelease; else key=$release_key; kind=release; fi
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$key" > "$work/signing.pem"
  [ "$(wc -c < "$work/release-manifest.txt.sig")" -eq 64 ] \
    || fail "The $version release manifest's signature is not 64 bytes. Nothing was changed."
  verify_manifest
  case $? in
    0) ;;
    1) fail "The $version release manifest does not verify with the $kind signing key in this script. Nothing was changed." ;;
    *) fail "Could not run the signature check in a container of $verifier_image ($(tail -n 1 "$work/verify.log")). Check the NAS's internet connection. Nothing was changed." ;;
  esac
  # Every line key=value with no spaces, no key twice, and the fields this script relies on well formed.
  { awk '!/^[a-z0-9._\/-]+=[!-~]+$/ { bad = 1 } { sub(/=.*/, ""); if (seen[$0]++) bad = 1 } END { exit bad }' "$work/release-manifest.txt" \
    && [ "$(value format)" = plaingym-release-manifest/2 ] && [ "$(value version)" = "$version" ]; } \
    || fail "The signed manifest is not the $version release's. Nothing was changed."
  if [ "$kind" = prerelease ]; then [ "$(value channel)" = prerelease ]; else ! grep -q '^channel=' "$work/release-manifest.txt"; fi \
    || fail "The signed manifest's channel does not fit $version. Nothing was changed."
  value "digest.linux/$architecture" | grep -Eq '^sha256:[a-f0-9]{64}$' \
    || fail "The $version release has no $architecture image. Nothing was changed."
  expected=$(value "nas.$asset")
  printf '%s\n' "$expected" | grep -Eq '^sha256:[a-f0-9]{64}$' \
    || fail "$(if [ -z "$RELEASE" ]; then printf 'No published release has the one-file Compose install yet (the newest, %s, has no %s). A tester can set RELEASE near the top of this script to a nightly prerelease such as v1.4.0-nightly.N, from the releases page. Nothing was changed.' "$version" "$asset"; else printf 'The %s release has no %s; it is older than the one-file Compose install. Nothing was changed.' "$version" "$asset"; fi)"

  # --- Download the install file and check it against the manifest. --------------------------------------------
  fetch "$releases/download/$version/$asset" "$work/$asset" 1048576 "$asset" \
    || fail "Could not download $asset ($(head -n 1 "$work/curl.log")). Nothing was changed."
  [ "sha256:$(sha256_of "$work/$asset")" = "$expected" ] \
    || fail "$asset does not match the SHA-256 in the signed manifest. Nothing was changed."
  release_found="$version ($kind)"
  mkdir "$work/files"
  if [ "$asset" = compose.yaml ]; then
    cp "$work/$asset" "$work/files/compose.yaml"
    asset_found='compose.yaml (one file)'
  else
    # The zip is the checked bytes; an unpacker only copies its three files out.
    if command -v unzip >/dev/null 2>&1; then unzip -q "$work/$asset" -d "$work/files"
    elif command -v 7z >/dev/null 2>&1; then 7z x -y -bd "-o$work/files" "$work/$asset" >/dev/null
    elif command -v python3 >/dev/null 2>&1; then python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$work/$asset" "$work/files"
    else fail 'Nothing on this NAS unpacks a zip (unzip, 7z or python3). Nothing was changed.'; fi \
      || fail "Could not unpack $asset. Nothing was changed."
    for file in compose.yaml Caddyfile postgres/01-roles.sh; do
      [ -f "$work/files/$file" ] || fail "$asset lacks $file. Nothing was changed."
    done
    asset_found="compose-files.zip (Compose $compose_version is older than 2.23.1)"
  fi

  # --- Fill in the values, the way an owner edits the file. -----------------------------------------------------
  FILL_HOSTNAME=$hostname_found FILL_EMAIL=$ACME_EMAIL FILL_ROUTE=$route FILL_TOKEN=$TUNNEL_TOKEN \
    awk '
      function line(key, anchor, text) { return key ": &" anchor " \"" text "\"" }
      /^x-gym-hostname: &gym_hostname ".*"$/ { print line("x-gym-hostname", "gym_hostname", ENVIRON["FILL_HOSTNAME"]); next }
      /^x-acme-email: &acme_email ".*"$/ { print line("x-acme-email", "acme_email", ENVIRON["FILL_EMAIL"]); next }
      /^x-tunnel-token: &tunnel_token ".*"$/ {
        if (ENVIRON["FILL_ROUTE"] == "tunnel") print line("x-tunnel-token", "tunnel_token", ENVIRON["FILL_TOKEN"]); else print; next }
      /^#?x-https: / { sub(/^#/, ""); if (index($0, "&https_route " ENVIRON["FILL_ROUTE"] ",") == 0) $0 = "#" $0; print; next }
      { print }' "$work/files/compose.yaml" > "$work/files/compose.filled" \
    || fail 'Could not fill in compose.yaml. Nothing was changed.'
  { [ "$(grep -c '^x-https: ' "$work/files/compose.filled")" -eq 1 ] \
    && grep -q "^x-https: \[&https_route $route," "$work/files/compose.filled" \
    && grep -qxF "x-gym-hostname: &gym_hostname \"$hostname_found\"" "$work/files/compose.filled" \
    && grep -qxF "x-acme-email: &acme_email \"$ACME_EMAIL\"" "$work/files/compose.filled"; } \
    || fail "The release's compose.yaml does not have the lines this script fills in. Nothing was changed."
  mv "$work/files/compose.filled" "$work/files/compose.yaml"
  # A nightly prerelease follows the nightly channel from its first start: without the line, its updater would wait
  # for a stable release. A release gets no .env from this script.
  names=compose.yaml
  if [ "$kind" = prerelease ]; then
    printf '%s\n' "$channel_line" > "$work/files/.env" || fail 'Could not write the update channel. Nothing was changed.'
    names=".env $names"
  fi

  # --- Create the project folder and start the project. ---------------------------------------------------------
  mkdir -p "$folder" || fail "Could not create $folder."
  for volume in secrets pgdata; do
    if docker volume inspect "${project}_$volume" >/dev/null 2>&1; then
      note "Found the volume ${project}_$volume of an earlier install; the project keeps it and its secrets."
    fi
  done
  # Every file is written to the staging folder first (an earlier run's removed, with the zip's files that run had
  # already moved into place), then moved into place: compose.yaml last, since its presence is what a second run finds.
  if [ -d "$staging" ]; then
    # An .env still here is that run's own (checked above): this run writes it again only for a nightly. The staging
    # folder goes last, so a run stopped here still leaves it as the sign that the rest are its own.
    rm -f -- "$folder/.env" "$folder/Caddyfile" "$folder/postgres/01-roles.sh"
    rmdir -- "$folder/postgres" 2>/dev/null || true
    rm -rf -- "$staging"
  fi
  if [ "$asset" = compose-files.zip ]; then names="Caddyfile postgres/01-roles.sh $names"; fi
  # The Caddyfile and 01-roles.sh hold no secret, and their containers read them.
  ( mkdir -p "$staging/postgres" && for file in $names; do
      case "$file" in
        compose.yaml|.env) write_private "$work/files/$file" "$staging/$file" || exit 1 ;;
        *) cp "$work/files/$file" "$staging/$file" || exit 1 ;;
      esac
    done ) \
    || { rm -rf -- "$staging"; fail "Could not write the files to $folder, readable by root only (is the volume full, or an external disk that keeps no file permissions?). Fix it, or choose a folder on the NAS's own volume, and run this script again."; }
  ( for file in $names; do
      if [ "$file" = postgres/01-roles.sh ]; then mkdir -p "$folder/postgres" || exit 1; fi
      mv -f "$staging/$file" "$folder/$file" || exit 1
    done && rm -rf -- "$staging" ) \
    || fail "Could not move the files into place in $folder. Run this script again; it writes them again."
  [ "$kind" != prerelease ] \
    || note "RELEASE is a nightly prerelease, so this run wrote $channel_line to $folder/.env: the gym takes newer nightlies as well as releases."
  say "Checked $version's signature and $asset; starting the project $project in $folder (the first start downloads the images and takes a few minutes)."
  # Containers an earlier install of the same project name left keep their logs: read only this start's.
  link_since=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  if in_project up -d > "$work/up.log" 2>&1; then
    say 'The project started. Waiting for the setup link.'
    wait_for_link
    write_report 'installed'
  else
    filtered < "$work/up.log" | tail -n 20 >&2
    case "$(status_of init)" in
      exited*'(exit 0)') ;;
      exited*) note 'The init container stopped with an error; its last lines:'; note "$(last_lines init 5)" ;;
    esac
    note 'Starting the project failed: see the lines above. Fix what they say, then run this script again; it keeps the files.'
    write_report 'the project did not start'
    exit 1
  fi
}
main "$@"
