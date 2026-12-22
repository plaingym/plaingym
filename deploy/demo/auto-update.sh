#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by update.sh; discovery and installation run under the install lock.
# shellcheck disable=SC2034,SC2154,SC2317,SC2329
demo_state() { read_env "$1" "$ROOT/auto-update.state"; }
demo_state_set() {
  { if [ -f "$ROOT/auto-update.state" ]; then awk -F= -v key="$1" '$1 != key' "$ROOT/auto-update.state"; fi
    printf '%s=%s\n' "$1" "$2"; } > "$ROOT/auto-update.state.next"
  mv "$ROOT/auto-update.state.next" "$ROOT/auto-update.state"
}
demo_auto_report() {
  printf 'Demo release update: %s; from=%s to=%s reason=%s at=%s\n' "$1" "${from_version:--}" "${tag:--}" "$2" "$(date -u +%FT%TZ)" > "$ROOT/auto-update.status.next"
  mv "$ROOT/auto-update.status.next" "$ROOT/auto-update.status"
  cat "$ROOT/auto-update.status"
}
demo_auto_finish() {
  if [ "$automatic" != true ]; then fail "Demo release update refused: $2"; fi
  demo_auto_report "$1" "$2"; exit 0
}
demo_refuse() {
  if [ "$automatic" = true ]; then demo_state_set "refused.$tag" "$1"; fi
  demo_auto_finish skipped "$1"
}

# GitHub prereleases are nightly vX.Y.0-nightly.N tags (before v1.0, plain v0.Y.Z ones); a nightly tag
# counts only when GitHub marks it prerelease. The signed channel must agree with GitHub's flag; the flag
# selects exactly one trust key, never a fallback key. Versions order as (X, Y, Z, 1, 0) for a release and
# (X, Y, 0, 0, N) for a nightly, so a nightly sorts above every vX.(Y-1).* release and below vX.Y.0.
demo_select_release() { # CURRENT RELEASES_JSON CHANNEL [EXPLICIT_TAG]
  python3 -c 'import json,re,sys
def parse(tag):
    if re.fullmatch(sys.argv[3],tag): return tuple(map(int,tag[1:].split(".")))+(1,0)
    nightly=re.fullmatch(sys.argv[6],tag)
    return (int(nightly.group(1)),int(nightly.group(2)),0,0,int(nightly.group(3))) if nightly else None
current=parse(sys.argv[1]) if sys.argv[1] else None
releases=json.load(open(sys.argv[2]))
requested=sys.argv[5]
if requested and isinstance(releases,dict): releases=[releases]
if not isinstance(releases,list) or any(not isinstance(r,dict) for r in releases): raise ValueError("Invalid release list")
choices={}
for release in releases:
    tag=release.get("tag_name")
    if release.get("draft") or not isinstance(tag,str): continue
    version=parse(tag)
    if version is None: continue
    kind="prerelease" if release.get("prerelease") else "stable"
    if version[3]==0 and kind!="prerelease": continue
    if requested:
        if tag!=requested: continue
    elif version[0]!=current[0] or version<=current or (sys.argv[4]=="stable" and kind!="stable"): continue
    if version in choices and choices[version][0]!=kind: raise ValueError("Conflicting release channels")
    choices[version]=(kind,tag)
if choices:
    version=(max if sys.argv[4]=="stable" else min)(choices)
    print(choices[version][1],choices[version][0])' "$1" "$2" "$version_pattern" "$3" "${4:-}" "$nightly_version_pattern"
}

demo_release_context() {
  repository=$(read_env RELEASE_REPOSITORY)
  repository=${repository:-plaingym/plaingym}
  valid_repository "$repository" || demo_auto_finish skipped invalid_repository
  work=$(mktemp -d "$ROOT/.demo-release.XXXXXXXX")
}

demo_release_list() { # RUNNING_VERSION
  # Read release pages until a short page (end of history) or the 10-page safety cap on both channels.
  # At the cap without the running tag, skip rather than choosing from a partial history.
  local page_length reached
  page=1
  printf '[]\n' > "$work/releases.json"
  while :; do
    url="https://api.github.com/repos/$repository/releases?per_page=100"
    [ "$page" -eq 1 ] || url="$url&page=$page"
    download "$url" "$work/page.json" 5000000 || demo_auto_finish skipped release_list_unavailable
    page_summary=$(python3 -c 'import json,sys
page_path,path,running=sys.argv[1:]
page=json.load(open(page_path))
if not isinstance(page,list) or any(not isinstance(r,dict) for r in page): raise ValueError("Invalid release list")
releases=json.load(open(path))+page
with open(path,"w") as output: json.dump(releases,output)
reached=any(not release.get("draft") and release.get("tag_name")==running for release in releases)
print(len(page),int(reached))' "$work/page.json" "$work/releases.json" "$1") || demo_auto_finish skipped release_list_invalid
    IFS=' ' read -r page_length reached < <(printf '%s\n' "$page_summary")
    if [ "$page_length" -lt 100 ]; then
      break
    fi
    if [ "$page" -ge 10 ]; then
      [ "$reached" -eq 1 ] && break
      demo_auto_finish skipped running_release_not_listed
    fi
    page=$((page + 1))
  done
}
# Whether this nightly run ends with a restart of the server for a security update (base-lib.sh, restart_due), as a
# gym's does. Needs the install lock. The demo takes no backups and has no restore; a seed that a restart cuts short is
# discarded and seeded again.
demo_restart_due() {
  if [ "$now" = true ] || [ -z "${zone:-}" ]; then return 1; fi
  restart_due "$zone" || return 1
  if [ -e "$ROOT/.demo-update.inflight" ] || [ -d "$ROOT/.demo-deploy-update" ]; then restart_waits 'an update is unfinished'; return 1; fi
}
demo_restart_only() { # An hourly run with no update to do: updates are off, or the night's run is done
  if [ "$now" = false ] && restart_required; then
    exec 9>"$ROOT/.install.lock"
    if flock -n 9 && demo_restart_due; then restart_server "$zone"; fi
  fi
  exit 0
}
demo_auto_schedule() {
  touch "$ROOT/auto-update.state"
  auto_update=$(read_env DEMO_AUTO_UPDATE)
  zone=$(read_env DEMO_UPDATE_TIMEZONE)
  zone=${zone:-America/New_York}
  if ! valid_timezone "$zone"; then
    [ "$auto_update" != off ] || exit 0
    demo_auto_finish skipped invalid_timezone
  fi
  [ "$auto_update" != off ] || demo_restart_only
  if [ "$now" = false ]; then
    in_window "$zone" || exit 0
    night=$(TZ="$zone" date +%F)
    [ "$(demo_state night)" != "$night" ] || demo_restart_only
    # A timezone change cannot cause two nights within six hours.
    last=$(demo_state night_at)
    if [[ "$last" =~ ^[0-9]+$ ]] && [ $(($(date -u +%s) - last)) -lt 21600 ]; then demo_restart_only; fi
  fi
  demo_state_set night "$(TZ="$zone" date +%F)"
  demo_state_set night_at "$(date -u +%s)"
}
demo_migrations_of() { # IMAGE: a digest of the migrations the image applies when it starts, as migrations_of in update.sh
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint sh "$1" \
    -c 'cd /app/migrations && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum' | awk '{ print $1 }'
}
demo_identity_valid() {
  [[ "$running_revision" =~ ^[a-f0-9]{40}$ ]] && [[ "$running_migrations" =~ ^sha256:[a-f0-9]{64}$ ]]
}
# Sets running_revision and running_migrations for $from_version from its signed manifest, or, when that manifest
# can't be downloaded (the nightly's GitHub release was pruned), from the running image: its revision label and the
# migrations it holds. Returns 1 when neither is available and 2 when the manifest downloads but fails verification,
# which the image never replaces. A successful read is remembered for $from_version, so a later call in the same run
# returns it again without downloading or inspecting anything; a failed read is not, so the next call reads again.
# Callers run it in an || list, where set -e doesn't apply, so each step returns.
demo_running_identity() {
  local running="$work/running-$from_version"
  if [ "${running_identity_version:-}" = "$from_version" ]; then return 0; fi
  running_identity_version='' running_revision='' running_migrations=''
  mkdir -p "$running" || return 1
  if download "https://github.com/$repository/releases/download/$from_version/release-manifest.txt" "$running/manifest" \
    && download "https://github.com/$repository/releases/download/$from_version/release-manifest.txt.sig" "$running/manifest.sig"; then
    manifest_verify "$ROOT/prerelease-signing.pem" "$running/manifest" "$running/manifest.sig" || return 2
    # manifest_check sets globals (the floor among them), so it runs in a subshell.
    (manifest_check "$running/manifest" "$from_version") || return 2
    [ "$(manifest_value "$running/manifest" channel)" = prerelease ] || return 2
    running_revision=$(manifest_value "$running/manifest" revision) || return 2
    running_migrations=$(manifest_value "$running/manifest" migrations) || return 2
    demo_identity_valid || return 2
    running_identity_version=$from_version
    return 0
  fi
  # The pin's digest names the running image; its revision label and the migrations it holds describe the code that runs.
  [[ "$current" =~ @sha256:[a-f0-9]{64}$ ]] || return 1
  running_revision=$(docker image inspect "$current" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}') || return 1
  running_migrations=sha256:$(demo_migrations_of "$current") || return 1
  demo_identity_valid || return 1
  running_identity_version=$from_version
}
# Prints GitHub's status for the commit comparison BASE...HEAD, which is "ahead" or "identical" exactly when BASE is
# an ancestor of HEAD or equal to it. Returns 1 when the comparison can't be downloaded and 2 when it is invalid.
demo_compare() { # BASE HEAD
  local comparison="$work/compare-$1-$2.json"
  download "https://api.github.com/repos/$repository/compare/$1...$2?per_page=1" "$comparison" 20000000 || return 1
  python3 -c 'import json,sys
status=json.load(open(sys.argv[1])).get("status")
if not isinstance(status,str): raise ValueError("Invalid comparison")
print(status)' "$comparison" || return 2
}
# A nightly built from a commit after a release's can still sort below that release, so an automatic update from a
# nightly to a release takes it only when the two have the same signed migrations or the release's commit contains
# the nightly's; otherwise the release's older code would run on a database the nightly's migrations changed. Such a
# release sets release_older, and the run passes over it.
demo_check_release_not_older() {
  local identity_status=0 compare_result=0 compare_status
  [ -f "$ROOT/prerelease-signing.pem" ] || demo_auto_finish skipped no_prerelease_key
  demo_running_identity || identity_status=$?
  [ "$identity_status" -ne 1 ] || demo_auto_finish skipped running_manifest_unavailable
  [ "$identity_status" -eq 0 ] || demo_auto_finish skipped running_manifest_invalid
  [ "$running_migrations" != "$(manifest_value "$release_work/manifest" migrations)" ] || return 0
  compare_status=$(demo_compare "$running_revision" "$(manifest_value "$release_work/manifest" revision)") || compare_result=$?
  [ "$compare_result" -ne 1 ] || demo_auto_finish skipped release_compare_unavailable
  [ "$compare_result" -eq 0 ] || demo_auto_finish skipped release_compare_invalid
  case "$compare_status" in ahead|identical) ;; *) release_older=true ;; esac
  return 0
}
# From a nightly, a rollback floor that sorts above it still holds when the floor is a release whose signed commit
# the running nightly's commit contains: that code is at least the release's, so it can restart on the database
# the target migrates. Returns 0 only then, and never exits. Otherwise it returns the reason it stopped: 1 when the
# running version isn't a nightly, the floor isn't a release, or the nightly's commit doesn't contain the floor's; 2
# without release-signing.pem; 4 when the floor's signed manifest can't be downloaded and 5 when it fails verification;
# 3 without prerelease-signing.pem; 6 and 7 when the running identity is unavailable or invalid (demo_running_identity
# returning 1 or 2); 8 and 9 when the comparison is unavailable or invalid (demo_compare returning 1 or 2).
demo_floor_contained() {
  local floor_work="$work/floor-$floor" floor_revision compare_status identity_status=0 compare_result=0
  [[ "$from_version" =~ $nightly_version_pattern ]] || return 1
  [[ "$floor" =~ $version_pattern ]] || return 1
  [ -f "$ROOT/release-signing.pem" ] || return 2
  mkdir -p "$floor_work" || return 4
  download "https://github.com/$repository/releases/download/$floor/release-manifest.txt" "$floor_work/manifest" || return 4
  download "https://github.com/$repository/releases/download/$floor/release-manifest.txt.sig" "$floor_work/manifest.sig" || return 4
  manifest_verify "$ROOT/release-signing.pem" "$floor_work/manifest" "$floor_work/manifest.sig" || return 5
  (manifest_check "$floor_work/manifest" "$floor") || return 5
  [ -z "$(manifest_value "$floor_work/manifest" channel)" ] || return 5
  floor_revision=$(manifest_value "$floor_work/manifest" revision) || return 5
  [[ "$floor_revision" =~ ^[a-f0-9]{40}$ ]] || return 5
  [ -f "$ROOT/prerelease-signing.pem" ] || return 3
  demo_running_identity || identity_status=$?
  [ "$identity_status" -ne 1 ] || return 6
  [ "$identity_status" -eq 0 ] || return 7
  compare_status=$(demo_compare "$floor_revision" "$running_revision") || compare_result=$?
  [ "$compare_result" -ne 1 ] || return 8
  [ "$compare_result" -eq 0 ] || return 9
  case "$compare_status" in ahead|identical) return 0 ;; *) return 1 ;; esac
}
demo_pass_over() { # TAG: leaves it out of the rest of this run's selection
  python3 -c 'import json,sys
path,tag=sys.argv[1:]
releases=[release for release in json.load(open(path)) if release.get("tag_name")!=tag]
with open(path,"w") as output: json.dump(releases,output)' "$work/releases.json" "$1" || demo_auto_finish skipped release_list_invalid
}

demo_prepare_release() {
  release_older=false
  release_work="$work/$tag"
  mkdir "$release_work"
  signing_key="$ROOT/release-signing.pem"
  missing_key=no_signing_key
  if [ "$release_kind" = prerelease ]; then
    signing_key="$ROOT/prerelease-signing.pem"
    missing_key=no_prerelease_key
  fi
  [ -f "$signing_key" ] || demo_auto_finish skipped "$missing_key"
  base="https://github.com/$repository/releases/download/$tag"
  { download "$base/release-manifest.txt" "$release_work/manifest" && download "$base/release-manifest.txt.sig" "$release_work/manifest.sig"; } || demo_auto_finish skipped manifest_unavailable
  manifest_verify "$signing_key" "$release_work/manifest" "$release_work/manifest.sig" || demo_refuse signature_invalid
  manifest_check "$release_work/manifest" "$tag" || demo_refuse manifest_invalid
  signed_channel=$(manifest_value "$release_work/manifest" channel)
  case "$release_kind:$signed_channel" in stable:|prerelease:prerelease) ;; *) demo_refuse channel_mismatch ;; esac
  # As self-hosted: a failed update must be able to restart the running release on the migrated database.
  floor=$(manifest_value "$release_work/manifest" rollback_floor)
  [ -n "$floor" ] || floor=$(default_rollback_floor "$tag")
  if [ "$automatic" = true ]; then
    if ! version_at_least "$from_version" "$floor"; then
      floor_status=0
      demo_floor_contained || floor_status=$?
      case "$floor_status" in
        0) ;;
        2) demo_auto_finish skipped no_signing_key ;;
        3) demo_auto_finish skipped no_prerelease_key ;;
        4) demo_auto_finish skipped floor_manifest_unavailable ;;
        5) demo_auto_finish skipped floor_manifest_invalid ;;
        6) demo_auto_finish skipped running_manifest_unavailable ;;
        7) demo_auto_finish skipped running_manifest_invalid ;;
        8) demo_auto_finish skipped release_compare_unavailable ;;
        9) demo_auto_finish skipped release_compare_invalid ;;
        *) demo_auto_finish skipped rollback_floor_above_running ;;
      esac
    fi
    if [[ "$from_version" =~ $nightly_version_pattern ]] && ! [[ "$tag" =~ $nightly_version_pattern ]]; then
      demo_check_release_not_older
      # A release older than the running nightly is passed over before any download for it or pull.
      [ "$release_older" = false ] || return 0
    fi
  fi
  image=$(manifest_value "$release_work/manifest" image)
  digest=$(manifest_value "$release_work/manifest" digest)
  target="$image:$tag@$digest"
  if [ -n "${requested_image:-}" ]; then
    [ "$requested_image" = "$image:$tag" ] || demo_refuse image_mismatch
  fi
  # host_download verifies the signed archive hash, host-file digests and unchanged trust key.
  [ "$(manifest_value "$release_work/manifest" host_format)" = 1 ] || demo_refuse deploy_archive_missing
  host_status=0
  host_download "$release_work/manifest" "$base" "$release_work" "$signing_key" || host_status=$?
  [ "$host_status" -ne 2 ] || demo_auto_finish skipped deploy_archive_unavailable
  [ "$host_status" -eq 0 ] || demo_refuse deploy_archive_invalid
  local_args=()
  [ "$(read_env DEMO_LOCAL_TEST)" != true ] || local_args=(--local)
  python3 "$ROOT/deploy-files.py" prepare "$release_work/host.tar.gz" "$release_work/deploy" "${local_args[@]}" || demo_refuse deploy_archive_invalid
  cmp -s "$ROOT/caddy.Dockerfile" "$release_work/deploy/caddy.Dockerfile" || demo_refuse caddy_image_required
  # Check what Compose would actually run, including both overlays. Its rendered
  # environment contains credentials, so it stays in this private temporary directory.
  APP_IMAGE="$target" CADDY_IMAGE="$(read_env CADDY_IMAGE)" docker compose --project-directory "$ROOT" --env-file "$ROOT/.env" \
    -f "$release_work/deploy/compose.yaml" -f "$release_work/deploy/demo.compose.yaml" config --format json > "$release_work/compose.json" || demo_refuse deploy_config_invalid
  config_status=0
  python3 -c 'import json,sys; services=json.load(open(sys.argv[1])).get("services",{}); sys.exit(2 if services.get("caddy",{}).get("image")!=sys.argv[3] else int(any(services.get(name,{}).get("image")!=sys.argv[2] for name in ("app","migrate"))))' \
    "$release_work/compose.json" "$target" "$(read_env CADDY_IMAGE)" || config_status=$?
  [ "$config_status" -ne 2 ] || demo_refuse caddy_image_required
  [ "$config_status" -eq 0 ] || demo_refuse deploy_image_mismatch
  docker pull "$target" >/dev/null || demo_auto_finish skipped pull_failed
  docker image inspect "$target" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -qxF "$image@$digest" || demo_refuse digest_mismatch
  [ "$(installed_version "$target" || true)" = "$tag" ] || demo_refuse label_mismatch
  deploy_source=
  deploy_changed=$(python3 "$ROOT/deploy-files.py" changed "$ROOT" "$release_work/deploy") || demo_refuse deploy_archive_invalid
  if [ "$deploy_changed" = yes ]; then deploy_source="$release_work/deploy"; fi
}

demo_explicit_release() {
  requested_image=$1
  tag=${1##*:}
  demo_release_context
  download "https://api.github.com/repos/$repository/releases/tags/$tag" "$work/release.json" 5000000 || demo_auto_finish skipped release_unavailable_or_unpublished
  selection=$(demo_select_release '' "$work/release.json" prerelease "$tag") || demo_auto_finish skipped release_list_invalid
  [ -n "$selection" ] || demo_auto_finish skipped release_not_published
  tag=${selection% *}; release_kind=${selection##* }
  demo_prepare_release
  demo_apply_update "$target" "$deploy_source"
}

demo_auto_run() {
  from_version=$(installed_version "$current" || true)
  valid_published_version "$from_version" && [ "$from_version" != v0.0.0 ] || demo_auto_finish skipped version_unknown
  channel=$(read_env DEMO_RELEASE_CHANNEL); channel=${channel:-prerelease}
  case "$channel" in stable|prerelease) ;; *) demo_auto_finish skipped invalid_release_channel ;; esac
  demo_release_context
  demo_release_list "$from_version"
  local protect_snapshot='' snapshot_pruner="$work/snapshots.py"
  updated=false passed_over=''
  while :; do
    selection=$(demo_select_release "$from_version" "$work/releases.json" "$channel") || demo_auto_finish skipped release_list_invalid
    if [ -z "$selection" ]; then
      [ "$updated" = true ] && return 0
      [ -z "$passed_over" ] || { tag=$passed_over; demo_auto_finish skipped release_older_than_running; }
      demo_auto_finish up_to_date -
    fi
    tag=${selection% *}; release_kind=${selection##* }
    refused=$(demo_state "refused.$tag")
    [ -z "$refused" ] || demo_auto_finish skipped "previously_refused_$refused"
    failures=$(demo_state "attempts.$tag"); failures=${failures:-0}
    [ "$failures" -lt 2 ] || demo_auto_finish skipped repeated_failure
    demo_prepare_release
    # A release older than the running nightly records no attempt or refusal; the next candidate follows. When none
    # installs, the first one passed over is reported, the release the channel would have taken.
    if [ "$release_older" = true ]; then
      [ -n "$passed_over" ] || passed_over=$tag
      demo_pass_over "$tag"
      continue
    fi
    if [ "$now" = false ] && ! in_window "$zone"; then
      [ "$updated" = false ] || return 0
      demo_auto_finish skipped window_closed
    fi
    # A stopped demo uses no attempt. Count before stopping, including killed updaters.
    compose ps --status running --services | grep -qx app || demo_auto_finish skipped app_not_running
    # A release archive can replace the installed helper with an older CLI mid-run.
    if [ "$updated" = false ]; then cp "$ROOT/snapshots.py" "$snapshot_pruner"; fi
    demo_state_set "attempts.$tag" "$((failures + 1))"
    auto_attempt=true
    demo_apply_update "$target" "$deploy_source"
    if [ "$updated" = false ]; then protect_snapshot=$snapshot; fi
    demo_auto_report updated -
    auto_attempt=false
    updated=true
    [ "$channel" != stable ] || return 0
    [ "$now" = true ] || in_window "$zone" || return 0
    current=$(read_env APP_IMAGE)
    from_version=$tag
  done
}
