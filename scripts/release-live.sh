#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
docker_timeout="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
registry_timeout="${RELEASE_REGISTRY_TIMEOUT_SECONDS:-60}"
repo=ghcr.io/jakubszwajka/hosti
ref_pattern='^ghcr\.io/jakubszwajka/hosti(:(prod-sha-[0-9a-f]{12}|v[0-9]+\.[0-9]+\.[0-9]+))?(@sha256:([0-9a-f]{64}))?$'
rm -f "$state/live_image" "$state/live_sha" "$state/target" "$state/target_sha" "$state/target_image" "$state/target_digest"
service_json="$(timeout "$docker_timeout" docker --host ssh://hetzner-manager service inspect hosti 2>/dev/null)" || { printf 'Live service verification failed\n' >&2; exit 1; }
image="$(jq -er '.[0].Spec.TaskTemplate.ContainerSpec.Image' <<<"$service_json" 2>/dev/null)" || { printf 'Live service verification failed\n' >&2; exit 1; }
[[ "$(jq -r '.[0].Spec.Labels["managed-by"] // ""' <<<"$service_json")" == alchemy && "$(jq -r '.[0].Spec.Labels.stack // ""' <<<"$service_json")" == hosti ]] || { printf 'Live service ownership check failed\n' >&2; exit 1; }
[[ "$image" =~ $ref_pattern ]] || { printf 'Live image reference refused\n' >&2; exit 1; }
live_tag="${BASH_REMATCH[2]}"
live_digest="${BASH_REMATCH[4]}"
[[ -n "$live_tag" || -n "$live_digest" ]] || { printf 'Live image reference refused\n' >&2; exit 1; }
recovery_baseline() {
  [[ -n "${REDEPLOY:-}" ]] || return 1
  local config commit
  config="$(timeout "$docker_timeout" docker --host ssh://hosti-worker image inspect "$image" 2>/dev/null)" || return 1
  commit="$(jq -er '.[0].Config.Env | map(select(startswith("APP_COMMIT="))) | if length == 1 then .[0] | split("=")[1] | select(test("^[0-9a-f]{40}$")) else error("commit") end' <<<"$config" 2>/dev/null)" || return 1
  printf '%s\n' "$image" >"$state/live_image"
  printf '%s\n' "$commit" >"$state/live_sha"
  printf 'Captured backup source only; automatic rollback target is unavailable\n'
  exit 0
}
refuse() {
  recovery_baseline || { printf '%s\n' "$1" >&2; exit 1; }
}
manifest_digest() {
  local raw="$state/manifest.raw"
  timeout "$registry_timeout" docker buildx imagetools inspect --raw "$1" >"$raw" 2>/dev/null || return 1
  [[ -s "$raw" ]] || return 1
  sha256sum "$raw" | awk '{print $1}'
}
health_file="$state/live-health.json"
health_status="$(curl --silent --show-error --connect-timeout 5 --max-time 10 --output "$health_file" --write-out '%{http_code}' "$APP_URL/api/health" 2>/dev/null)" || refuse 'Live health verification failed'
[[ "$health_status" == 200 ]] || refuse 'Live health verification failed'
[[ "$(jq -r '.status // ""' "$health_file" 2>/dev/null)" == ok ]] || refuse 'Live health verification failed'
sha="$(jq -er '.commit | select(test("^[0-9a-f]{12}$"))' "$health_file" 2>/dev/null)" || refuse 'Live health verification failed'
full_sha="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | while IFS= read -r tag; do commit="$(git rev-parse "$tag^{commit}" 2>/dev/null)"; [[ "${commit:0:12}" == "$sha" ]] && { printf '%s' "$commit"; break; }; done; true)"
[[ "$full_sha" =~ ^[0-9a-f]{40}$ ]] || refuse 'No verified live rollback release'
git merge-base --is-ancestor "$full_sha" origin/main 2>/dev/null || refuse 'Live rollback tag is not on main'
version="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | while IFS= read -r tag; do [[ "$(git rev-parse "$tag^{commit}" 2>/dev/null)" == "$full_sha" ]] && { printf '%s' "$tag"; break; }; done; true)"
[[ -n "$version" ]] || refuse 'No verified live rollback release'
case "$live_tag" in
  "") ;;
  prod-sha-*) [[ "$live_tag" == "prod-sha-${full_sha:0:12}" ]] || refuse 'Live immutable image tag does not match health commit' ;;
  *) [[ "$live_tag" == "$version" ]] || refuse 'Live version tag does not match health commit' ;;
esac
rollback_image="$repo:prod-sha-${full_sha:0:12}"
rollback_digest="$(manifest_digest "$rollback_image")" || refuse 'Rollback image verification failed'
if [[ -z "$live_digest" ]]; then
  live_digest="$(manifest_digest "$image")" || refuse 'Live image digest verification failed'
fi
[[ "$live_digest" == "$rollback_digest" ]] || refuse 'Rollback image digest does not match live image'
printf '%s\n' "$image" >"$state/live_image"
printf '%s\n' "$full_sha" >"$state/live_sha"
printf '%s\n' "$version" >"$state/target"
printf '%s\n' "$full_sha" >"$state/target_sha"
printf '%s\n' "$rollback_image" >"$state/target_image"
printf 'sha256:%s\n' "$rollback_digest" >"$state/target_digest"
printf 'Verified live rollback target %s\n' "$version"
