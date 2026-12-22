#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises host orchestration with a command fixture; smoke.mjs tests real Docker.
set -eu
umask 077
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
mkdir "$temporary/bin"
export PATH="$temporary/bin:$PATH"
export CALLS="$temporary/calls"
# No restart marker of the machine that runs this test is ever read (lib.sh, restart_required).
export RESTART_FILES_ROOT="$temporary/host"
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s IMAGE=%s\n' "$*" "${APP_IMAGE:-configured}" >> "$CALLS"
case "$*" in
  # The requested image is another one, with no release version label; its digest names the running one.
  'image inspect example:v1.0.1-local --format {{.Id}}') echo sha256:next; exit 0 ;;
  'image inspect '*) echo sha256:previous; exit 0 ;;
  *' ps --status running --services')
    [ "${FAIL_AT:-}" != compose ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
    [ "${APP_STATE:-running}" != running ] || echo app ;;
  *' pull app') [ "${FAIL_AT:-}" != pull ] ;;
  *' snapshot pre-upgrade')
    [ "${FAIL_AT:-}" != snapshot ] || { echo 'Backups are not set up: set them up in Settings → Integrations, then run the update again' >&2; exit 1; } ;;
  *'up -d '*)
    if [ "${APP_IMAGE:-}" != sha256:previous ]; then [ "${FAIL_AT:-}" != startup ]; fi ;;
  *' node /app/deploy/healthcheck.mjs') [ "${FAIL_AT:-}" != health ] ;;
esac
MOCK
chmod 0700 "$temporary/bin/docker"
[ "$(id -u)" -eq 0 ] || { echo 'Run this test as root in a disposable environment.' >&2; exit 1; }
make_install() {
  case_dir="$temporary/$1"
  mkdir "$case_dir"
  cp "$source_dir/update.sh" "$source_dir/lib.sh" "$case_dir/"
  : > "$case_dir/compose.yaml"
  printf 'APP_IMAGE=example:v1.0.0\nFAKE_SECRET=private-test-value\n' > "$case_dir/.env"
  : > "$CALLS"
}
# An image with no release version label has no signature to check: it installs only with --unsigned.
make_install unlabelled
before=$(sha256sum "$case_dir/.env")
if sh "$case_dir/update.sh" example:v1.0.1-local > "$temporary/output" 2>&1; then echo 'Installed an unlabelled image without --unsigned.' >&2; exit 1; fi
grep -q 'run ./update.sh --unsigned IMAGE' "$temporary/output"
[ "$before" = "$(sha256sum "$case_dir/.env")" ]
if grep -q ' stop app\| snapshot \|up -d' "$CALLS"; then echo 'Stopped or started something for a refused unlabelled image.' >&2; exit 1; fi
make_install success
sh "$case_dir/update.sh" --unsigned example:v1.0.1-local > "$temporary/output" 2>&1
grep -qx APP_IMAGE=example:v1.0.1-local "$case_dir/.env"
grep -qx FAKE_SECRET=private-test-value "$case_dir/.env"
[ "$(stat -c %a "$case_dir/.env")" = 600 ]
[ "$(grep -n ' pull app' "$CALLS" | cut -d: -f1)" -lt "$(grep -n ' stop app' "$CALLS" | cut -d: -f1)" ]
[ "$(grep -n ' stop app' "$CALLS" | cut -d: -f1)" -lt "$(grep -n ' snapshot pre-upgrade' "$CALLS" | cut -d: -f1)" ]
[ "$(grep -n ' snapshot pre-upgrade' "$CALLS" | cut -d: -f1)" -lt "$(grep -n ' up -d ' "$CALLS" | cut -d: -f1)" ]
if grep -q 'up -d .* IMAGE=sha256:previous' "$CALLS"; then exit 1; fi
# An image with no release version is no update System health can name, so nothing is recorded.
if grep -q 'gym-app auto-update record' "$CALLS"; then echo 'Recorded an update to an image with no release version.' >&2; exit 1; fi
# The running image asked for again, by its own pin or by another name for it (here its digest): resolved, then left alone.
repeat=0
for request in example:v1.0.0 "example@sha256:$(printf 'a%.0s' $(seq 64))"; do
  repeat=$((repeat + 1))
  make_install "repeat-$repeat"
  before=$(sha256sum "$case_dir/.env")
  sh "$case_dir/update.sh" "$request" > "$temporary/output" 2>&1
  grep -qx 'Already on the requested image.' "$temporary/output"
  [ "$before" = "$(sha256sum "$case_dir/.env")" ]
  if grep -q ' stop app\| snapshot \|up -d' "$CALLS"; then echo "Changed something for a repeated request: $request" >&2; exit 1; fi
  [ ! -e "$case_dir/version-history.tsv" ]
done
for stage in pull snapshot startup health; do
  make_install "$stage"
  if FAIL_AT="$stage" sh "$case_dir/update.sh" --unsigned example:v1.0.1-local >"$temporary/output" 2>&1; then
    echo "Expected $stage failure" >&2; exit 1
  fi
  grep -qx APP_IMAGE=example:v1.0.0 "$case_dir/.env"
  if grep -q private-test-value "$temporary/output"; then exit 1; fi
  if [ "$stage" = snapshot ]; then
    grep -q "set them up in Settings → Integrations" "$temporary/output"
    grep -q "Nothing was changed" "$temporary/output"
  fi
  if [ "$stage" != pull ]; then
    tail -n 1 "$CALLS" | grep 'up -d .* IMAGE=sha256:previous' >/dev/null
  else
    if grep -q ' stop app' "$CALLS"; then exit 1; fi
  fi
done
for app_state in stopped restarting; do
  make_install "app_$app_state"
  if APP_STATE="$app_state" sh "$case_dir/update.sh" --unsigned example:v1.0.1-local >"$temporary/output" 2>&1; then
    echo "Accepted an ordinary update with app $app_state and no recovery record." >&2; exit 1
  fi
  grep -q 'The app must be running before an update' "$temporary/output"
  grep -qx APP_IMAGE=example:v1.0.0 "$case_dir/.env"
  if grep -q 'stop app\|snapshot pre-upgrade\|up -d' "$CALLS"; then exit 1; fi
done
make_install compose-error
if FAIL_AT=compose sh "$case_dir/update.sh" --unsigned example:v1.0.1-local >"$temporary/output" 2>&1; then exit 1; fi
grep -q 'Cannot connect to the Docker daemon' "$temporary/output"
grep -q 'Could not check whether the app is running' "$temporary/output"
if grep -q 'The app must be running' "$temporary/output"; then exit 1; fi
if grep -q 'stop app\|snapshot pre-upgrade\|up -d' "$CALLS"; then exit 1; fi

make_install locked
touch "$case_dir/.rotate-key.inflight"
for arguments in '--unsigned example:v1.0.1-local' '--patch --now'; do
  status=0
  # shellcheck disable=SC2086
  sh "$case_dir/update.sh" $arguments > "$temporary/output" 2>&1 || status=$?
  # A requested update fails; the nightly patch run exits cleanly.
  case $arguments in --patch*) [ "$status" -eq 0 ] ;; *) [ "$status" -eq 1 ] ;; esac
  grep -q 'Key rotation is unfinished; update skipped' "$temporary/output"
  grep -qx APP_IMAGE=example:v1.0.0 "$case_dir/.env"
  [ -f "$case_dir/.rotate-key.inflight" ]
  [ ! -s "$CALLS" ]
done
rm "$case_dir/.rotate-key.inflight"
if flock "$case_dir/.update.lock" sh "$case_dir/update.sh" --unsigned example:v1.0.1-local > "$temporary/output" 2>&1; then exit 1; fi
grep -qxF 'An update, key rotation or installer run is running.' "$temporary/output"
[ ! -s "$CALLS" ]
if sh "$case_dir/update.sh" example:latest >/dev/null 2>&1; then exit 1; fi
if sh "$case_dir/update.sh" --unsigned example:latest >/dev/null 2>&1; then exit 1; fi
# Automatic patch updates have their own test (patch.sh); here only malformed arguments are refused.
for arguments in '' '--now' 'example:v1.0.1 example:v1.0.2' '--patch extra' '--unsigned' '--unsigned --patch' '--unsigned a b' \
  '--patch --unsigned' '--rollback --unsigned'; do
  # shellcheck disable=SC2086
  if sh "$case_dir/update.sh" $arguments > "$temporary/output" 2>&1; then echo "Accepted: $arguments" >&2; exit 1; fi
  case $arguments in --unsigned*) grep -q '^Usage: ./update.sh \[--unsigned\] IMAGE' "$temporary/output" ;; esac
done
[ ! -s "$CALLS" ]

in_lib() { # ROOT FUNCTION ARGS...: a lib.sh function for the install at ROOT, in a subshell
  (
    export ROOT="$1"; shift
    # shellcheck source=deploy/lib.sh
    . "$source_dir/lib.sh"
    "$@"
  )
}
# A nightly prerelease's version and floor (vX.Y.0-nightly.N) pass manifest_check only in a manifest signed for the
# prerelease channel; a release's manifest passes with or without it, as before.
manifest_case() { # VERSION FLOOR CHANNEL
  { printf 'format=plaingym-release-manifest/2\nversion=%s\nimage=ghcr.io/example/app\ndigest=sha256:%s\nrollback_floor=%s\n' \
      "$1" "$(printf 'a%.0s' $(seq 64))" "$2"
    [ -z "$3" ] || printf 'channel=%s\n' "$3"
    printf 'revision=%s\nmigrations=sha256:%s\n' "$(printf 'c%.0s' $(seq 40))" "$(printf 'd%.0s' $(seq 64))"; } > "$temporary/manifest.txt"
  in_lib "$temporary" manifest_check "$temporary/manifest.txt" "$1"
}
manifest_case v1.2.0-nightly.1 v1.2.0-nightly.1 prerelease
manifest_case v1.2.0-nightly.2 v1.1.3 prerelease
manifest_case v1.2.3 v1.2.0 ''
manifest_case v1.2.3 v1.2.0 prerelease
refuse_manifest() { if manifest_case "$@"; then echo "manifest_check accepted: $*" >&2; exit 1; fi; }
refuse_manifest v1.2.0-nightly.1 v1.2.0-nightly.1 ''
refuse_manifest v1.2.0-nightly.1 v1.1.3 ''
refuse_manifest v1.2.0 v1.2.0-nightly.1 ''
refuse_manifest v1.2.0-nightly.1 v1.2.0 prerelease
refuse_manifest v1.2.1-nightly.1 v1.2.0 prerelease
refuse_manifest v1.2.0-beta.1 v1.2.0 prerelease
# The schema guard takes a nightly floor and release only for the prerelease channel.
make_install nightly-guard
in_lib "$case_dir" write_schema_guard v1.2.0-nightly.1 v1.2.0-nightly.2 - prerelease
grep -qx "      SCHEMA_ROLLBACK_FLOOR: 'v1.2.0-nightly.1'" "$case_dir/schema-compatibility.yaml"
grep -qx "      SCHEMA_RELEASE: 'v1.2.0-nightly.2'" "$case_dir/schema-compatibility.yaml"
rm "$case_dir/schema-compatibility.yaml"
if in_lib "$case_dir" write_schema_guard v1.2.0-nightly.1 v1.2.0-nightly.2 - 2> "$temporary/output"; then
  echo 'Wrote a nightly schema guard without the prerelease channel.' >&2; exit 1
fi
grep -q 'Invalid schema compatibility state' "$temporary/output"
[ ! -e "$case_dir/schema-compatibility.yaml" ]

# --- Update channels: the key each manifest verifies with, and which installs take nightly prereleases -----------
# Images are labelled with their tag's version (TARGET_LABEL for a request by digest alone); each version's signed
# manifest and deploy archive are served from its own fixture directory, signed with the release key (release.pem)
# or the prerelease key (prerelease.pem).
FIXTURES="$temporary/channel"
DIGEST="sha256:$(printf 'd%.0s' $(seq 64))"
export FIXTURES DIGEST
mkdir "$FIXTURES"
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s IMAGE=%s\n' "$*" "${APP_IMAGE:-configured}" >> "$CALLS"
tag_of() { tag=${1##*:v}; printf '%s\n' "${tag%%@*}"; }
case "$*" in
  "image inspect "*" --format {{.Id}}") case "$3" in *@sha256:*) echo "sha256:$(printf 'b%.0s' $(seq 64))" ;; *) echo "sha256:$(printf 'a%.0s' $(seq 64))" ;; esac ;;
  'image inspect '*'org.opencontainers.image.version'*) case "$3" in *@sha256:*) echo "${TARGET_LABEL:-$(tag_of "$3")}" ;; *) tag_of "$3" ;; esac ;;
  'image inspect '*RepoDigests*) echo "ghcr.io/example/app@$DIGEST" ;;
  *' ps --status running --services') echo app ;;
  *' exec -T postgres '*) echo '20|1000' ;;
  *' config --images app') printf '%s\n' postgres:18 "${APP_IMAGE:-}" ;;
esac
MOCK
cat > "$temporary/bin/curl" <<'MOCK'
#!/bin/sh
url= output=
while [ "$#" -gt 0 ]; do case "$1" in -o) output=$2; shift 2 ;; https://*) url=$1; shift ;; *) shift ;; esac; done
printf 'curl %s\n' "$url" >> "$CALLS"
case "$url" in https://github.com/example/app/releases/download/*) file="$FIXTURES/${url#https://github.com/example/app/releases/download/}" ;; *) exit 22 ;; esac
[ -f "$file" ] || exit 22
cp "$file" "$output"
MOCK
cat > "$temporary/bin/systemctl" <<'MOCK'
#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$CALLS"
MOCK
chmod 0700 "$temporary/bin/docker" "$temporary/bin/curl" "$temporary/bin/systemctl"
for key in release prerelease; do
  openssl genpkey -algorithm ed25519 -out "$FIXTURES/$key.pem" 2>/dev/null
  openssl pkey -in "$FIXTURES/$key.pem" -pubout -out "$FIXTURES/$key-public.pem"
done
publish_release() { # VERSION KEY [CHANNEL] [FLOOR]: VERSION's signed manifest and deploy archive, whose release-signing.pem is KEY's
  release_dir="$FIXTURES/$1"
  rm -rf "$release_dir"; mkdir -p "$release_dir/host/deploy/systemd"
  for file in update.sh lib.sh rotate-key.sh restore.sh; do cp "$source_dir/$file" "$release_dir/host/deploy/"; done
  printf '# The %s generation\n' "$1" >> "$release_dir/host/deploy/update.sh"
  cp "$source_dir/systemd/plaingym-update.service" "$source_dir/systemd/plaingym-update.timer" "$release_dir/host/deploy/systemd/"
  cp "$FIXTURES/$2-public.pem" "$release_dir/host/deploy/release-signing.pem"
  tar -czf "$release_dir/plaingym-deploy-$1.tar.gz" -C "$release_dir/host" deploy
  {
    printf 'format=plaingym-release-manifest/2\nversion=%s\nimage=ghcr.io/example/app\ndigest=%s\nrollback_floor=%s\n' "$1" "$DIGEST" "${4:-$1}"
    [ -z "${3:-}" ] || printf 'channel=%s\n' "$3"
    printf 'revision=%s\nmigrations=sha256:%s\n' "$(printf '1%.0s' $(seq 40))" "$(printf 'c%.0s' $(seq 64))"
    printf 'host_format=1\ndeploy_archive=plaingym-deploy-%s.tar.gz\ndeploy_archive_sha256=sha256:%s\n' "$1" "$(sha256sum "$release_dir/plaingym-deploy-$1.tar.gz" | cut -d' ' -f1)"
    for file in update.sh lib.sh rotate-key.sh restore.sh release-signing.pem systemd/plaingym-update.service systemd/plaingym-update.timer; do
      printf 'host.%s=sha256:%s\n' "$file" "$(sha256sum "$release_dir/host/deploy/$file" | cut -d' ' -f1)"
    done
  } > "$release_dir/release-manifest.txt"
  openssl pkeyutl -sign -inkey "$FIXTURES/$2.pem" -rawin -in "$release_dir/release-manifest.txt" -out "$release_dir/release-manifest.txt.sig"
}
channel_install() { # NAME [CHANNEL]: an install on v1.1.0 with the release key; on the nightly channel the prerelease key too
  case_dir="$temporary/$1"
  mkdir -p "$case_dir/units"
  export SYSTEMD_UNIT_DIR="$case_dir/units"
  cp "$source_dir/update.sh" "$source_dir/lib.sh" "$case_dir/"
  : > "$case_dir/compose.yaml"
  cp "$FIXTURES/release-public.pem" "$case_dir/release-signing.pem"
  printf 'APP_IMAGE=ghcr.io/example/app:v1.1.0\nRELEASE_REPOSITORY=example/app\nFAKE_SECRET=private-test-value\n' > "$case_dir/.env"
  [ -z "${2:-}" ] || printf 'UPDATE_CHANNEL=%s\n' "$2" >> "$case_dir/.env"
  [ "${2:-}" != nightly ] || cp "$FIXTURES/prerelease-public.pem" "$case_dir/prerelease-signing.pem"
  : > "$CALLS"
}
nightly="ghcr.io/example/app:v1.2.0-nightly.1@$DIGEST" release="ghcr.io/example/app:v1.1.1@$DIGEST"
installs() { # IMAGE: update.sh installs it, pinned by its signed digest, and both installed keys stay as they were
  sh "$case_dir/update.sh" "$1" > "$temporary/output" 2>&1 || { echo "Refused $1:" >&2; cat "$temporary/output" >&2; exit 1; }
  grep -qx "APP_IMAGE=$1" "$case_dir/.env"
  cmp -s "$FIXTURES/release-public.pem" "$case_dir/release-signing.pem" || { echo "The release key changed with $1." >&2; exit 1; }
  if [ -e "$case_dir/prerelease-signing.pem" ]; then cmp -s "$FIXTURES/prerelease-public.pem" "$case_dir/prerelease-signing.pem"; fi
}
refuses() { # MESSAGE IMAGE [NAME=VALUE]: update.sh refuses IMAGE with MESSAGE, before stopping anything, and .env stays
  refused_message=$1 refused_image=$2; shift 2
  env_before=$(sha256sum "$case_dir/.env")
  if env "$@" sh "$case_dir/update.sh" "$refused_image" > "$temporary/output" 2>&1; then echo "Installed $refused_image" >&2; exit 1; fi
  grep -qF "$refused_message" "$temporary/output" || { echo "Expected \"$refused_message\" for $refused_image:" >&2; cat "$temporary/output" >&2; exit 1; }
  [ "$env_before" = "$(sha256sum "$case_dir/.env")" ]
  if grep -q ' stop app\| snapshot \|up -d' "$CALLS"; then echo "Stopped or started something for $refused_image." >&2; exit 1; fi
  cmp -s "$FIXTURES/release-public.pem" "$case_dir/release-signing.pem"
}
# A stable install refuses a nightly prerelease whichever key signed its manifest, by tag or by digest alone, before
# reading the manifest; and a release's manifest that claims the prerelease channel.
for key in prerelease release; do
  publish_release v1.2.0-nightly.1 "$key" prerelease
  channel_install "stable-nightly-$key"
  refuses 'Nightly prereleases need UPDATE_CHANNEL=nightly.' "$nightly"
  [ ! -s "$CALLS" ]
  refuses 'Nightly prereleases need UPDATE_CHANNEL=nightly.' "ghcr.io/example/app@$DIGEST" TARGET_LABEL=1.2.0-nightly.1
  if grep -q '^curl' "$CALLS"; then echo 'A stable install read a nightly manifest.' >&2; exit 1; fi
  [ ! -e "$case_dir/prerelease-signing.pem" ]
done
publish_release v1.1.1 release prerelease
channel_install stable-claimed-channel
refuses 'Invalid signed release manifest.' "$release"
# A stable install's release update is unchanged.
publish_release v1.1.1 release
channel_install stable-release
installs "$release"
[ ! -e "$case_dir/prerelease-signing.pem" ]
# A nightly install takes a nightly signed with the prerelease key and a release signed with the release key, never the
# other way round. The nightly's deploy archive carries the prerelease key in release-signing.pem's place, yet both
# installed keys stay as they were while its other host files install.
publish_release v1.2.0-nightly.1 prerelease prerelease
channel_install nightly-takes-nightly nightly
installs "$nightly"
grep -qx '# The v1.2.0-nightly.1 generation' "$case_dir/update.sh"
grep -qx "      SCHEMA_RELEASE: 'v1.2.0-nightly.1'" "$case_dir/schema-compatibility.yaml"
grep -qx "      SCHEMA_ROLLBACK_FLOOR: 'v1.2.0-nightly.1'" "$case_dir/schema-compatibility.yaml"
# Leaving the channel: back on stable, the next stable minor installs by hand over the nightly, and the nightly floor
# this install recorded stays the schema guard's floor even though the release names a lower one.
awk '!/^UPDATE_CHANNEL=/' "$case_dir/.env" > "$case_dir/.env.next"
printf 'UPDATE_CHANNEL=stable\n' >> "$case_dir/.env.next"
mv "$case_dir/.env.next" "$case_dir/.env"
publish_release v1.2.0 release '' v1.0.0
: > "$CALLS"
# By tag, so the fixture gives it another image ID than the running nightly's; it is pinned by its signed digest.
sh "$case_dir/update.sh" ghcr.io/example/app:v1.2.0 > "$temporary/output" 2>&1 || { echo 'Refused the next stable minor after leaving the nightly channel:' >&2; cat "$temporary/output" >&2; exit 1; }
grep -qx "APP_IMAGE=ghcr.io/example/app:v1.2.0@$DIGEST" "$case_dir/.env"
cmp -s "$FIXTURES/release-public.pem" "$case_dir/release-signing.pem"
cmp -s "$FIXTURES/prerelease-public.pem" "$case_dir/prerelease-signing.pem"
grep -qx "      SCHEMA_ROLLBACK_FLOOR: 'v1.2.0-nightly.1'" "$case_dir/schema-compatibility.yaml"
# A nightly whose signed floor is a release still writes the guard: the channel, not the floor, lets its release be a
# nightly, and the app reads both in release order.
publish_release v1.2.0-nightly.2 prerelease prerelease v1.1.0
channel_install nightly-release-floor nightly
installs "ghcr.io/example/app:v1.2.0-nightly.2@$DIGEST"
grep -qx "      SCHEMA_ROLLBACK_FLOOR: 'v1.1.0'" "$case_dir/schema-compatibility.yaml"
grep -qx "      SCHEMA_RELEASE: 'v1.2.0-nightly.2'" "$case_dir/schema-compatibility.yaml"
channel_install nightly-takes-release nightly
installs "$release"
publish_release v1.2.0-nightly.1 release prerelease
channel_install nightly-release-key nightly
refuses 'Invalid signed release manifest.' "$nightly"
publish_release v1.1.1 prerelease
channel_install nightly-prerelease-key nightly
refuses 'Invalid signed release manifest.' "$release"
# Without the prerelease key a nightly install refuses nightlies, and never tries the release key instead.
publish_release v1.2.0-nightly.1 prerelease prerelease
channel_install nightly-missing-key nightly
rm "$case_dir/prerelease-signing.pem"
refuses 'Install the prerelease signing public key' "$nightly"
# The channel reads as Compose passes it to the app: a trailing space, surrounding quotes, a CRLF line or an inline
# comment after an unquoted value, or after a closing quote, is nightly.
publish_release v1.2.0-nightly.1 prerelease prerelease
for channel_value in 'nightly ' '"nightly"' "'nightly'" "$(printf ' nightly\t\r')" 'nightly # trying' \
  "$(printf 'nightly\t #x')" '"nightly" # x' "'nightly' # x" "$(printf '"nightly"\t#x\r')"; do
  channel_install nightly-written nightly
  awk '!/^UPDATE_CHANNEL=/' "$case_dir/.env" > "$case_dir/.env.next"
  printf 'UPDATE_CHANNEL=%s\n' "$channel_value" >> "$case_dir/.env.next"
  mv "$case_dir/.env.next" "$case_dir/.env"
  installs "$nightly"
  rm -rf "$case_dir"
done
# A channel the updater doesn't know changes nothing, however it is written.
channel_install weekly weekly
refuses invalid_update_channel "$release"
[ ! -s "$CALLS" ]
# A # before the closing quote is part of a quoted value, and a # with no space just before it is part of an unquoted
# one (Compose passes nightly<TAB>#x to the app whole, which then follows stable releases).
for channel_value in nightlyx '"nightly' 'night ly' "'nightly\"" '"nightly # x"' "'nightly # x'" 'nightly#x' \
  "$(printf 'nightly\t#x')" '"nightly"x' "\"nightly' # x"; do
  channel_install nightly-misspelt
  printf 'UPDATE_CHANNEL=%s\n' "$channel_value" >> "$case_dir/.env"
  refuses invalid_update_channel "$release"
  [ ! -s "$CALLS" ]
  rm -rf "$case_dir"
done

# --- Secret files (deploy/README.md, "Secret files") ------------------------------------------------------------------
# The init block update.sh, install.sh and rotate-key.sh add for a compose.yaml from before it is compose.yaml's own.
awk '/^  init:/ { inside = 1 } inside && /^[^ ]/ { exit } inside' "$source_dir/compose.yaml" > "$temporary/compose-init"
in_lib "$temporary" secret_files_init > "$temporary/lib-init"
diff "$temporary/compose-init" "$temporary/lib-init" || { echo "lib.sh's init differs from compose.yaml's." >&2; exit 1; }
# The init emulated on the case's own volume, as gym-app init does it: every value checked against its file before any
# file is written; a refusal exits 3, any other failure exits its own status, and the effective Compose entrypoint from
# compose.yaml overridden by .secret-files.next runs it.
cat > "$temporary/bin/gym-app" <<'MOCK'
#!/bin/sh
set -eu
[ "${1:-}" = init ] || exit 99
names='POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN'
env_value() { awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$INSTALL/.env"; }
volume_file() { printf '%s/.volume/%s\n' "$INSTALL" "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"; }
if [ "${GYM_APP_INIT_STATUS:-0}" -ne 0 ]; then
  [ -z "${GYM_APP_INIT_STDERR:-}" ] || printf '%s\n' "$GYM_APP_INIT_STDERR" >&2
  exit "$GYM_APP_INIT_STATUS"
fi
for name in $names; do
  if [ -f "$(volume_file "$name")" ] && [ "$(cat "$(volume_file "$name")")" != "$(env_value "$name")" ]; then
    echo "$name is set and differs from the file ${name}_FILE names; remove one of the two. Refusing to start." >&2
    exit 3
  fi
done
mkdir -p "$INSTALL/.volume"
for name in $names; do
  if [ -f "$(volume_file "$name")" ]; then echo "kept ${name}_FILE"
  else printf '%s' "$(env_value "$name")" > "$(volume_file "$name")"; echo "seeded ${name}_FILE"; fi
done
printf 'Setup link: https://gym.example.com/setup#token=%s\n' "$(env_value SETUP_TOKEN)"
MOCK
chmod 0700 "$temporary/bin/gym-app"
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s IMAGE=%s\n' "$*" "${APP_IMAGE:-configured}" >> "$CALLS"
names='POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN'
env_value() { awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$INSTALL/.env"; }
volume_file() { printf '%s/.volume/%s\n' "$INSTALL" "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"; }
init_entrypoint() {
  entrypoint=
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -f ] && [ "$#" -ge 2 ]; then
      candidate=$(awk '
        /^  init:[[:space:]]*$/ { in_init = 1; next }
        in_init && (/^  [^ ]/ || /^[^ ]/) { in_init = 0; in_ep = 0; in_cmd = 0 }
        in_init && /^    entrypoint:[[:space:]]*$/ { in_ep = 1; next }
        in_ep && /^    [^ ]/ { in_ep = 0; in_cmd = 0 }
        in_ep && /^      - >-[[:space:]]*$/ { in_cmd = 1; next }
        in_cmd && /^        / {
          line = $0; sub(/^        /, "", line)
          out = (out == "" ? line : out " " line)
          next
        }
        in_cmd { in_cmd = 0 }
        END { if (out != "") { gsub(/\$\$/, "$", out); print out } }
      ' "$2")
      [ -z "$candidate" ] || entrypoint=$candidate
      shift 2
    else
      shift
    fi
  done
  [ -n "$entrypoint" ] || { echo 'The init service has no entrypoint.' >&2; exit 96; }
  marker="$INSTALL/lib.sh"
  [ "${INIT_OLD_IMAGE:-false}" != true ] || marker="$INSTALL/.no-secret-files-sh"
  printf '%s\n' "$entrypoint" | awk -v m="$marker" '
    { i = index($0, "/app/deploy/secret-files.sh"); if (i) $0 = substr($0, 1, i - 1) m substr($0, i + length("/app/deploy/secret-files.sh")); print }
  '
}
case "$*" in
  'image inspect example:v1.0.1-local --format {{.Id}}') echo sha256:next ;;
  'image inspect '*) echo sha256:previous ;;
  *' ps --status running --services') echo app ;;
  *' exec -T app gym-app auto-update check') echo 'setup=false' ;;
  *' config app') [ "${CONFIG_STATUS:-0}" -eq 0 ] || exit "$CONFIG_STATUS"; printf '    environment:\n      TENANCY: %s\n' "${APP_TENANCY:-single}" ;;
  *' --profile init run --rm --no-deps -T init')
    case "$*" in *"-f $INSTALL/.secret-files.next "*) [ -f "$INSTALL/.secret-files.next" ] ;; *) exit 97 ;; esac
    [ "${INIT_STATUS:-0}" -eq 0 ] || exit "$INIT_STATUS"
    entrypoint=$(init_entrypoint "$@")
    exec sh -c "$entrypoint" ;;
  *'up -d '*)
    case "$*" in
      *"-f $INSTALL/secret-files.yaml "*)
        for name in $names; do [ "$(cat "$(volume_file "$name")")" = "$(env_value "$name")" ] || { echo "$name differs from its file" >&2; exit 1; }; done ;;
    esac ;;
esac
MOCK
files_install() { # NAME [files]: an installer install on example:v1.0.0 whose .env holds every bootstrap secret; with
  # files, its compose.yaml defines the init (one installed by this release), else it predates it
  make_install "$1"
  export INSTALL="$case_dir"
  [ "${2:-}" != files ] || cp "$source_dir/compose.yaml" "$case_dir/compose.yaml"
  printf 'GYM_HOSTNAME=gym.example.com\nPOSTGRES_PASSWORD=%s\nAPP_PASSWORD=%s\nMAINTENANCE_PASSWORD=%s\nAPP_ENCRYPTION_KEY=%s\nAUTH_SECRET=%s\nSETUP_TOKEN=%s\n' \
    private-postgres-password private-app-password private-maintenance-password private-encryption-key private-auth-secret \
    private-setup-token >> "$case_dir/.env"
}
# Each file holds its .env value, the app's Compose files point it at them, and no value reached a command or the output.
files_adopted() {
  for name in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN; do
    [ "$(cat "$case_dir/.volume/$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')")" = "$(env_of "$name")" ]
  done
  grep -qx '      APP_ENCRYPTION_KEY_FILE: /run/secrets/plaingym/app_encryption_key' "$case_dir/secret-files.yaml"
  grep -qx '      - secrets:/run/secrets/plaingym:ro' "$case_dir/secret-files.yaml"
  # PostgreSQL's own password file is never the app's.
  if awk '/^  app:/ { app = 1 } app' "$case_dir/secret-files.yaml" | grep -q POSTGRES_PASSWORD_FILE; then echo 'The app reads POSTGRES_PASSWORD_FILE.' >&2; exit 1; fi
  grep -q -- "-f $case_dir/secret-files.yaml up -d " "$CALLS"
}
no_secret() { if grep -q private- "$CALLS" "$temporary/output"; then echo 'A secret reached a command line or the output.' >&2; exit 1; fi; }
env_of() { awk -v key="$1" 'index($0, key "=") == 1 { value = substr($0, length(key) + 2) } END { print value }' "$case_dir/.env"; }
secret_lines() { grep -E '^(POSTGRES_PASSWORD|APP_PASSWORD|MAINTENANCE_PASSWORD|APP_ENCRYPTION_KEY|AUTH_SECRET|SETUP_TOKEN)=' "$case_dir/.env" || true; }
updated() { # NAME=VALUE...: update.sh moves the case's install to example:v1.0.1-local; .env keeps every secret
  secrets_before=$(secret_lines)
  env "$@" sh "$case_dir/update.sh" --unsigned example:v1.0.1-local > "$temporary/output" 2>&1 \
    || { echo 'The update failed:' >&2; cat "$temporary/output" >&2; exit 1; }
  grep -qx APP_IMAGE=example:v1.0.1-local "$case_dir/.env"
  [ "$(secret_lines)" = "$secrets_before" ]
  [ ! -e "$case_dir/.secret-files.next" ]
  no_secret
}
# The expand step: an install an older updater moved here gets the files from .env through the running image's init,
# then the target's own init checks them before anything stops. Its compose.yaml predates the init, so secret-files.yaml
# brings the init and its volume.
files_install expand
updated
[ "$(grep -c ' -T init IMAGE=' "$CALLS")" -eq 2 ]
grep ' -T init IMAGE=' "$CALLS" | head -n 1 | grep -q ' IMAGE=example:v1.0.0$'
grep ' -T init IMAGE=' "$CALLS" | tail -n 1 | grep -q ' IMAGE=example:v1.0.1-local$'
[ "$(grep -n ' -T init IMAGE=' "$CALLS" | tail -n 1 | cut -d: -f1)" -lt "$(grep -n ' stop app' "$CALLS" | cut -d: -f1)" ]
files_adopted
grep -qx '  init:' "$case_dir/secret-files.yaml"
grep -qx '  secrets:' "$case_dir/secret-files.yaml"
# Its own compose.yaml's init: secret-files.yaml overrides only its entrypoint and points the app at the files.
files_install current files
updated
files_adopted
grep -qx '  init:' "$case_dir/secret-files.yaml"
grep -qx '    entrypoint:' "$case_dir/secret-files.yaml"
if grep -q -e '^    image:' -e '^volumes:' "$case_dir/secret-files.yaml"; then echo 'secret-files.yaml repeats compose.yaml.' >&2; exit 1; fi
# A file that differs from .env (a key an older rotate-key.sh changed in .env alone): the update goes on, and the app
# reads .env alone, without the warning naming a value.
files_install differs files
mkdir "$case_dir/.volume"
printf '%s' private-other-secret > "$case_dir/.volume/auth_secret"
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated
[ ! -e "$case_dir/secret-files.yaml" ]
grep -q 'AUTH_SECRET is set and differs from the file AUTH_SECRET_FILE names' "$temporary/output"
grep -qF 'could not be checked against their files (reason above), so the app reads them from .env alone' "$temporary/output"
if grep -q 'secret-files.yaml up -d ' "$CALLS"; then echo 'Started the app on files that differ from .env.' >&2; exit 1; fi
[ "$(cat "$case_dir/.volume/auth_secret")" = private-other-secret ]
# The refusal is remembered beside .env: a digest of the secrets' lines and the image, mode 0600, never a value.
[ "$(stat -c %a "$case_dir/.secret-files.refused")" = 600 ]
grep -Eqx '[0-9a-f]{64}' "$case_dir/.secret-files.refused"
if grep -q private- "$case_dir/.secret-files.refused"; then echo 'The refusal marker holds a secret.' >&2; exit 1; fi
refused_digest=$(cat "$case_dir/.secret-files.refused")
if grep -qF "$refused_digest" "$CALLS" "$temporary/output"; then echo 'The digest reached a command line or the output.' >&2; exit 1; fi
# The hourly --patch run honours the marker: no init and no warning while .env and the image are unchanged.
patch_run() {
  : > "$CALLS"
  env "$@" sh "$case_dir/update.sh" --patch > "$temporary/output" 2>&1 \
    || { echo 'The patch run failed:' >&2; cat "$temporary/output" >&2; exit 1; }
  grep -qx 'The gym is not set up yet; nothing to update.' "$temporary/output"
  no_secret
}
manual_run() {
  : > "$CALLS"
  sh "$case_dir/update.sh" --unsigned example:v1.0.1-local > "$temporary/output" 2>&1 \
    || { echo 'The manual run failed:' >&2; cat "$temporary/output" >&2; exit 1; }
  grep -qx 'Already on the requested image.' "$temporary/output"
  no_secret
}
patch_run
if grep -q ' -T init' "$CALLS"; then echo 'Ran the init again on a --patch run for a refused check.' >&2; exit 1; fi
if grep -q -e 'could not be checked' -e 'differs from the file' "$temporary/output"; then echo 'Repeated the refusal warning.' >&2; exit 1; fi
[ "$(cat "$case_dir/.secret-files.refused")" = "$refused_digest" ]
# A manual run ignores the marker and checks again: while the cause stays, it warns and keeps the marker; once the cause
# is fixed without changing .env or the image, a --patch run still skips, and a manual run adopts the files and clears it.
manual_run
grep -q ' -T init' "$CALLS"
grep -q 'AUTH_SECRET is set and differs from the file AUTH_SECRET_FILE names' "$temporary/output"
[ ! -e "$case_dir/secret-files.yaml" ]
[ "$(cat "$case_dir/.secret-files.refused")" = "$refused_digest" ]
printf '%s' "$(env_of AUTH_SECRET)" > "$case_dir/.volume/auth_secret"
patch_run
if grep -q ' -T init' "$CALLS"; then echo 'A --patch run ignored the refusal marker.' >&2; exit 1; fi
[ ! -e "$case_dir/secret-files.yaml" ]
manual_run
grep -q ' -T init' "$CALLS"
[ -f "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
# A changed .env makes the hourly --patch run check again: here its value now equals the file, so the files are adopted
# and the marker goes.
rm "$case_dir/secret-files.yaml"
printf '%s' private-other-secret > "$case_dir/.volume/auth_secret"
patch_run
[ -f "$case_dir/.secret-files.refused" ]
awk 'index($0, "AUTH_SECRET=") == 1 { print "AUTH_SECRET=private-other-secret"; next } { print }' "$case_dir/.env" > "$case_dir/.env.edited"
mv "$case_dir/.env.edited" "$case_dir/.env"
patch_run
grep -q ' -T init' "$CALLS"
[ -f "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
# After a sync that succeeded, every later run checks again: deleting secret-files.yaml has the next --patch run run the init.
rm "$case_dir/secret-files.yaml"
patch_run
grep -q ' -T init' "$CALLS"
[ -f "$case_dir/secret-files.yaml" ]
# A file the init may not write is a refusal (exit 3), as a differing one is: the marker is written, and the next --patch
# run leaves the init alone.
files_install init-permission files
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
unwritable="The init can't write the file AUTH_SECRET_FILE names: /run/secrets/plaingym/auth_secret"
updated GYM_APP_INIT_STATUS=3 GYM_APP_INIT_STDERR="$unwritable (EACCES). Refusing to start"
[ ! -e "$case_dir/secret-files.yaml" ]
[ -s "$case_dir/.secret-files.refused" ]
grep -qF "$unwritable (EACCES). Refusing to start" "$temporary/output"
grep -qF 'could not be checked against their files (reason above)' "$temporary/output"
patch_run
if grep -q ' -T init' "$CALLS"; then echo 'Ran the init again on a --patch run after a permission refusal.' >&2; exit 1; fi
# A non-refusal failure from gym-app init (a full disk, EIO, or Node's own exit 1 or 4) isn't mapped to refusal 4: no
# marker is written, so the next --patch run tries again once the cause clears.
files_install init-non-refusal files
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated GYM_APP_INIT_STATUS=1 GYM_APP_INIT_STDERR="$unwritable (ENOSPC). Run the init again once that clears"
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
grep -qF "$unwritable (ENOSPC). Run the init again once that clears" "$temporary/output"
grep -qF 'checks the bootstrap secrets in .env against their files could not run (reason above)' "$temporary/output"
if grep -qF 'could not be checked' "$temporary/output"; then echo 'Treated a non-refusal init failure as a refusal.' >&2; exit 1; fi
if grep -q 'secret-files.yaml up -d ' "$CALLS"; then echo 'Started the app on files after a non-refusal failure.' >&2; exit 1; fi
patch_run GYM_APP_INIT_STATUS=4 GYM_APP_INIT_STDERR='Node internal evaluation failure'
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
grep -qF 'checks the bootstrap secrets in .env against their files could not run (reason above)' "$temporary/output"
patch_run
grep -q ' -T init' "$CALLS"
[ -f "$case_dir/secret-files.yaml" ]
# An install whose compose.yaml keeps the older init (without exit 4): secret-files.yaml overrides its entrypoint with
# lib.sh's, so a refusal still exits 4, writes the marker and removes secret-files.yaml.
files_install older-init files
# shellcheck disable=SC2016 # Literal Compose text, not shell expansion.
awk 'index($0, "out=$$(gym-app init)") { print "        out=$$(gym-app init) || exit;"; next } { print }' "$case_dir/compose.yaml" > "$case_dir/compose.yaml.old"
mv "$case_dir/compose.yaml.old" "$case_dir/compose.yaml"
# shellcheck disable=SC2016 # Literal Compose text, not shell expansion.
grep -qF 'out=$$(gym-app init) || exit;' "$case_dir/compose.yaml"
mkdir "$case_dir/.volume"
printf '%s' private-other-secret > "$case_dir/.volume/auth_secret"
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated
[ ! -e "$case_dir/secret-files.yaml" ]
[ -s "$case_dir/.secret-files.refused" ]
grep -qF 'could not be checked against their files (reason above)' "$temporary/output"
printf '%s' "$(env_of AUTH_SECRET)" > "$case_dir/.volume/auth_secret"
manual_run
[ -f "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
grep -qx '    entrypoint:' "$case_dir/secret-files.yaml"
# An init that can't run at all (a Compose or volume error) isn't a refusal: no marker, so the next run tries again.
files_install init-fails files
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated INIT_STATUS=1
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.secret-files.refused" ]
grep -qF 'checks the bootstrap secrets in .env against their files could not run (reason above)' "$temporary/output"
if grep -q 'secret-files.yaml up -d ' "$CALLS"; then echo 'Started the app on files the init could not check.' >&2; exit 1; fi
# An image from before the files changes nothing; nor does an install whose .env lacks them, nor a multi-gym app, which
# stops reading the files.
files_install old-image files
updated INIT_OLD_IMAGE=true
[ ! -e "$case_dir/secret-files.yaml" ]
[ ! -e "$case_dir/.volume" ]
[ ! -e "$case_dir/.secret-files.refused" ]
make_install no-secrets
export INSTALL="$case_dir"
updated
if grep -q -e ' config app' -e ' -T init' "$CALLS"; then echo 'Ran the init for an install without the secrets in .env.' >&2; exit 1; fi
files_install multi-gym files
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated APP_TENANCY=multi
[ ! -e "$case_dir/secret-files.yaml" ]
grep -q 'TENANCY=multi, so it reads its bootstrap secrets from .env alone again' "$temporary/output"
if grep -q ' -T init' "$CALLS"; then echo 'Ran the init for a multi-gym app.' >&2; exit 1; fi
# Settings that can't be read could be a multi-gym app's: no init, and the app reads .env alone.
files_install unreadable files
in_lib "$case_dir" secret_files_text > "$case_dir/secret-files.yaml"
updated CONFIG_STATUS=1
[ ! -e "$case_dir/secret-files.yaml" ]
grep -qF "Could not read the app service's settings" "$temporary/output"
if grep -q ' -T init' "$CALLS"; then echo 'Ran the init without reading the app service.' >&2; exit 1; fi
echo 'PASS: coordinated snapshot, pull before capture, publication, startup/health failures, rollback, lock, version pinning, unlabelled images only with --unsigned, nightly manifests and schema guards only on the prerelease channel, and which key and channel take each release; secret files from .env, checked before anything stops.'
