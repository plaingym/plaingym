#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# publish.sh: push tested per-architecture image archives as one multi-arch image, then write the release manifest,
# sign it, and check it the way installs do (deploy/README.md, "Releases"). The release workflow runs it against
# GHCR for a tag with --unsigned, and against a registry on the runner with a throwaway key for a dry run.
#
#   publish.sh --registry HOST[:PORT] --name OWNER/app --version VERSION --revision COMMIT --migrations DIR
#              --archive amd64=FILE [--archive arm64=FILE] --updater-archive amd64=FILE [--updater-archive arm64=FILE]
#              (--key PRIVATE.pem | --unsigned) --public-key PUBLIC.pem
#              --repository OWNER/REPO --out DIR --rollback-floor VERSION [--insecure] [--prerelease]
#
# Each archive is a `docker save` of an image labelled with the version and revision: --archive the app's, and
# --updater-archive the updater sidecar's (deploy/updater/Dockerfile), for the same architectures. The updater is pushed
# beside the app as OWNER/updater, with the same tags. The output directory gets
# the four assets of the GitHub release: release-manifest.txt, release-manifest.txt.sig, and from deploy-assets.sh the
# deploy archive the manifest lists with its SHA-256 (plaingym-deploy-VERSION.tar.gz) and the release's bootstrap.sh,
# and the folder nas/ with the one-file Compose install's assets (release/nas-assets.mjs: compose.yaml with the app's
# and the updater's images pinned by their pushed indexes' digests, and compose-files.zip), which the manifest lists
# with their SHA-256s too, as it names the updater's image (updater_image=).
# --unsigned, for a release only, writes everything but the signature: the release key never reaches CI, and the
# maintainer signs the manifest on their own machine (scripts/release/sign.mjs, `pnpm release:sign`).
#
# A release is vX.Y.Z. --prerelease publishes a nightly prerelease of next (deploy/README.md, "Prereleases"): a
# vX.Y.0-nightly.N version whose signed manifest says channel=prerelease. It refuses the release key
# (release-signing.pem), so installs that trust only that key refuse the prerelease; a release, in turn, refuses the
# prerelease key (prerelease-signing.pem). A dry run on a local test registry adds build metadata to either.
set -eu
umask 077
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# shellcheck source=deploy/lib.sh
. "$ROOT/lib.sh"
registry=
name=
version=
revision=
migrations=
key=
public=
out=
insecure=
archives=
updater_archives=
rollback_floor=
repository=
prerelease=
unsigned=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --insecure) insecure=--insecure; shift ;;
    --prerelease) prerelease=true; shift ;;
    --unsigned) unsigned=true; shift ;;
    --registry|--name|--version|--revision|--migrations|--archive|--updater-archive|--key|--public-key|--out|--rollback-floor|--repository)
      [ "$#" -ge 2 ] || fail "Missing value for $1"
      case "$1" in
        --registry) registry=$2 ;; --name) name=$2 ;; --version) version=$2 ;; --revision) revision=$2 ;;
        --migrations) migrations=$2 ;; --key) key=$2 ;; --public-key) public=$2 ;; --out) out=$2 ;;
        --archive) archives="$archives $2" ;;
        --updater-archive) updater_archives="$updater_archives $2" ;;
        --rollback-floor) rollback_floor=${2:+v${2#v}} ;;
        --repository) repository=$2 ;;
      esac
      shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
version_base=${version%%+*}
# A prerelease is a nightly, and only a prerelease may be one. Checked first, so neither key choice nor a dry run's
# build metadata can carry the other kind of version.
if [ -n "$prerelease" ]; then
  printf '%s\n' "v${version_base#v}" | grep -Eq "$nightly_version_pattern" || fail 'A prerelease is a vX.Y.0-nightly.N version.'
elif ! valid_version "v${version_base#v}"; then
  fail 'Use --version vX.Y.Z (or build metadata for a local dry run); give --prerelease for a vX.Y.0-nightly.N prerelease.'
fi
if [ "$version" != "v${version_base#v}" ]; then
  if [ "$insecure" != --insecure ] || ! printf '%s\n' "$registry" | grep -Eq '^localhost:[0-9]+$'; then fail 'Development releases may only use an insecure local test registry.'; fi
  printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-nightly\.[1-9][0-9]*)?\+[A-Za-z0-9.-]+$' || fail 'Use --version vX.Y.Z (or build metadata for a local dry run).'
fi
registry_tag=$(printf '%s' "$version" | tr '+' '_')
[ -n "$rollback_floor" ] || fail 'Give --rollback-floor explicitly (deploy/release/rollback-floor.txt records the release decision).'
# Only a prerelease's floor may be a nightly, as manifest_check accepts it only with channel=prerelease.
floor_valid=valid_version
[ -z "$prerelease" ] || floor_valid=valid_published_version
if ! "$floor_valid" "$rollback_floor" || ! version_at_least "v${version_base#v}" "$rollback_floor"; then fail 'Invalid --rollback-floor.'; fi
printf '%s\n' "$revision" | grep -Eq '^[a-f0-9]{40}$' || fail 'Use --revision with a full commit SHA.'
# Only a release is left unsigned for its maintainer; a prerelease is always signed here.
if [ -n "$unsigned" ]; then
  [ -z "$prerelease" ] || fail 'A prerelease is always signed: give --key, not --unsigned.'
  [ -z "$key" ] || fail 'Give --key or --unsigned, not both.'
elif [ ! -e "$key" ]; then
  fail "Missing --key: $key"
fi
for path in "$migrations" "$public"; do [ -e "$path" ] || fail "Missing --migrations or --public-key: $path"; done
if [ -z "$out" ] || [ -z "$archives" ]; then fail 'Give --out and at least one --archive.'; fi
# The updater runs wherever the app does: one updater archive for each app archive's architecture.
architectures() { for entry in $1; do printf '%s\n' "${entry%%=*}"; done | LC_ALL=C sort; }
[ "$(architectures "$updater_archives")" = "$(architectures "$archives")" ] || fail 'Give one --updater-archive for each --archive architecture.'
image="$registry/$name"
valid_image_name "$image" || fail "Invalid image name: $image"
updater_image="${image%/*}/updater"
valid_repository "$repository" || fail "Use --repository OWNER/REPO, the repository whose release gets the assets."
# The release and prerelease keys are never interchangeable: compare the committed public keys' bodies.
key_body() { sed '/^-----/d' "$1" | tr -d '\r\n'; }
if [ -n "$prerelease" ]; then
  [ -f "$ROOT/release-signing.pem" ] || fail "Missing $ROOT/release-signing.pem, which a prerelease must not be signed with."
  [ "$(key_body "$public")" != "$(key_body "$ROOT/release-signing.pem")" ] || fail 'A prerelease is never signed with the release key (release-signing.pem).'
elif [ -f "$ROOT/prerelease-signing.pem" ] && [ "$(key_body "$public")" = "$(key_body "$ROOT/prerelease-signing.pem")" ]; then
  fail 'A release is never signed with the prerelease key (prerelease-signing.pem); give --prerelease for a prerelease.'
fi
mkdir -p "$out"
# The install assets come first, so a revision they can't be built from stops the release before any push.
sh "$ROOT/release/deploy-assets.sh" --revision "$revision" --version "$version" --repository "$repository" --public-key "$public" --out "$out"
# The one-file Compose install's assets (release/nas-assets.mjs) pin the app's and the updater's images by their index
# digests, known only once they are pushed: built here with stand-in digests, so a source they can't be built from
# stops the release here too.
nas_assets() { # APP_INDEX UPDATER_INDEX DIR
  node "$ROOT/release/nas-assets.mjs" --revision "$revision" --pin "APP_IMAGE=$image:$registry_tag@$1" \
    --pin "UPDATER_IMAGE=$updater_image:$registry_tag@$2" --out "$3"
}
rm -rf -- "$out/nas-check"
nas_assets "sha256:$(printf '%064d' 0)" "sha256:$(printf '%064d' 0)" "$out/nas-check" > /dev/null || fail "$revision's Compose install assets can't be built."
rm -rf -- "$out/nas-check"
deploy_archive="plaingym-deploy-$version.tar.gz"
deploy_sha256=$(sha256sum "$out/$deploy_archive" | cut -d' ' -f1)
label() { docker image inspect "$1" --format "{{index .Config.Labels \"org.opencontainers.image.$2\"}}"; }

# Runs a push command and prints its output once it succeeds. A registry sometimes refuses a layer it was just sent
# ("unknown blob"), and stopping there leaves the images already pushed without a release, so it tries three times.
push() { # COMMAND...
  for delay in 10 30 ''; do
    if push_output=$("$@"); then printf '%s\n' "$push_output"; return 0; fi
    [ -n "$delay" ] || return 1
    echo "The push failed; trying again in $delay seconds." >&2
    sleep "$delay"
  done
}
# Pushes each archive as IMAGE:TAG-ARCH, then one index over exactly those images as IMAGE:TAG, which installs pull by
# its digest: sets index to that digest and platforms to the per-architecture digests, and writes DIR/INDEX_FILE.
push_image() { # IMAGE ARCHIVES INDEX_FILE
  refs=
  platforms=
  for entry in $2; do
    arch=${entry%%=*}
    file=${entry#*=}
    case "$arch" in amd64|arm64) ;; *) fail "Unknown architecture: $arch" ;; esac
    loaded=$(docker load -i "$file" | sed -n 's/^Loaded image: //p' | tail -n 1)
    [ -n "$loaded" ] || fail "$file holds no tagged image."
    [ "$(docker image inspect "$loaded" --format '{{.Os}}/{{.Architecture}}')" = "linux/$arch" ] || fail "$file is not a linux/$arch image."
    [ "$(label "$loaded" version | sed 's/^v//')" = "${version#v}" ] || fail "$file is not labelled $version."
    [ "$(label "$loaded" revision)" = "$revision" ] || fail "$file was not built from $revision."
    docker tag "$loaded" "$1:$registry_tag-$arch"
    pushed=$(push docker push "$1:$registry_tag-$arch" | sed -n 's/.*digest: \(sha256:[a-f0-9]\{64\}\).*/\1/p' | tail -n 1)
    [ -n "$pushed" ] || fail "Pushing $arch returned no digest."
    refs="$refs $1@$pushed"
    platforms="${platforms}digest.linux/$arch=$pushed
"
  done
  # shellcheck disable=SC2086
  docker manifest create $insecure "$1:$registry_tag" $refs >/dev/null
  index=$(push docker manifest push $insecure --purge "$1:$registry_tag" | grep -Eo 'sha256:[a-f0-9]{64}' | tail -n 1)
  [ -n "$index" ] || fail "Pushing the multi-arch index of $1 returned no digest."
  docker manifest inspect $insecure "$1@$index" > "$out/$3"
  for entry in $2; do
    grep -q "\"architecture\": \"${entry%%=*}\"" "$out/$3" || fail "The pushed index of $1 lacks ${entry%%=*}."
  done
}
push_image "$updater_image" "$updater_archives" updater-index.json
updater_index=$index
push_image "$image" "$archives" index.json

# The Compose install's assets, each image pinned by digest, for the release to publish from DIR/nas; the manifest lists
# each one's SHA-256 (nas.NAME=sha256:HEX).
rm -rf -- "$out/nas"
nas_assets "$index" "$updater_index" "$out/nas" > "$out/nas-digests.txt" || fail "The Compose install assets can't be built."
grep -Eq '^nas\.' "$out/nas-digests.txt" || fail 'The Compose install assets are missing.'
# The same digest of the migrations update.sh --patch compares between images (/app/migrations in the image).
migrations_hash=$(cd "$migrations" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)
manifest="$out/release-manifest.txt"
{
  printf 'format=plaingym-release-manifest/2\nversion=%s\nimage=%s\ndigest=%s\nrollback_floor=%s\n' "$version" "$image" "$index" "$rollback_floor"
  [ -z "$prerelease" ] || printf 'channel=prerelease\n'
  printf '%s' "$platforms"
  printf 'deploy_archive=%s\ndeploy_archive_sha256=sha256:%s\n' "$deploy_archive" "$deploy_sha256"
  cat "$out/host-digests.txt"
  cat "$out/infrastructure-images.txt"
  printf 'updater_image=%s:%s@%s\n' "$updater_image" "$registry_tag" "$updater_index"
  cat "$out/nas-digests.txt"
  printf 'revision=%s\nmigrations=sha256:%s\nreleased=%s\n' "$revision" "$migrations_hash" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$manifest"
rm -f "$manifest.sig"
if [ -z "$unsigned" ]; then
  openssl pkeyutl -sign -inkey "$key" -rawin -in "$manifest" -out "$manifest.sig"
  manifest_verify "$public" "$manifest" "$manifest.sig" || fail 'The signed manifest does not verify with the public key.'
  if [ -n "$prerelease" ] && manifest_verify "$ROOT/release-signing.pem" "$manifest" "$manifest.sig"; then fail 'The prerelease manifest verifies with the release key.'; fi
fi
manifest_check "$manifest" "$version" || fail 'The manifest is malformed.'
[ "$(manifest_value "$manifest" deploy_archive_sha256)" = "sha256:$(sha256sum "$out/$deploy_archive" | cut -d' ' -f1)" ] || fail 'The manifest does not list the deploy archive it was written for.'
# Every Compose install asset, and only those, with its SHA-256.
nas_listed=0
for nas_file in "$out/nas"/*; do
  nas_name=${nas_file##*/}
  [ "$(manifest_value "$manifest" "nas.$nas_name")" = "sha256:$(sha256sum "$nas_file" | cut -d' ' -f1)" ] || fail "The manifest does not list $nas_name."
  nas_listed=$((nas_listed + 1))
done
[ "$(grep -c '^nas\.' "$manifest")" -eq "$nas_listed" ] || fail 'The manifest lists Compose install assets that were not built.'
chmod 0644 "$manifest"
[ -n "$unsigned" ] || chmod 0644 "$manifest.sig"
cat "$manifest"
