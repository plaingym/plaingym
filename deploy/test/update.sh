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
  *' config --images app') echo "${APP_IMAGE:-}" ;;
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
echo 'PASS: coordinated snapshot, pull before capture, publication, startup/health failures, rollback, lock, version pinning, unlabelled images only with --unsigned, nightly manifests and schema guards only on the prerelease channel, and which key and channel take each release.'
