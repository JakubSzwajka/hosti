#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
phase="${1:-deploy}"
repo=ghcr.io/jakubszwajka/hosti
docker_timeout="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
registry_timeout="${RELEASE_REGISTRY_TIMEOUT_SECONDS:-60}"
health_timeout="${LANDING_HEALTH_TIMEOUT_SECONDS:-120}"
manifest_digest() {
  local raw="$state/landing-manifest.raw"
  timeout "$registry_timeout" docker buildx imagetools inspect --raw "$1" >"$raw" 2>/dev/null || return 1
  [[ -s "$raw" ]] || return 1
  sha256sum "$raw" | awk '{print $1}'
}
unverified() {
  if [[ -n "${REDEPLOY:-}" ]]; then
    printf 'Landing rollback target unavailable (%s); recovery continues without landing rollback\n' "$1"
    exit 0
  fi
  printf 'Landing rollback target unavailable (%s); release stopped before app changes\n' "$1" >&2
  exit 1
}
capture() {
  rm -f "$state/landing_previous" "$state/landing_previous_sha" "$state/landing_previous_image" "$state/landing_previous_digest"
  local service image version digest health commit full_sha alias_digest
  service="$(timeout "$docker_timeout" docker --host ssh://hetzner-manager service inspect hosti-landing 2>/dev/null)" || unverified 'service unavailable'
  image="$(jq -er '.[0].Spec.TaskTemplate.ContainerSpec.Image' <<<"$service" 2>/dev/null)" || unverified 'image unavailable'
  [[ "$(jq -r '.[0].Spec.Labels["managed-by"] // ""' <<<"$service")" == alchemy && "$(jq -r '.[0].Spec.Labels.stack // ""' <<<"$service")" == hosti-landing ]] || unverified 'ownership mismatch'
  [[ "$image" =~ ^ghcr\.io/jakubszwajka/hosti(:landing-(v[0-9]+\.[0-9]+\.[0-9]+))?(@sha256:([0-9a-f]{64}))?$ ]] || unverified 'image reference refused'
  version="${BASH_REMATCH[2]}"
  digest="${BASH_REMATCH[4]}"
  [[ -n "$version" || -n "$digest" ]] || unverified 'image reference refused'
  commit=""
  health="$state/landing-previous-health.json"
  if [[ "$(curl --silent --connect-timeout 5 --max-time 10 --output "$health" --write-out '%{http_code}' "$LANDING_URL/healthz" 2>/dev/null || true)" == 200 ]]; then
    commit="$(jq -er '.commit | select(test("^[0-9a-f]{12}$"))' "$health" 2>/dev/null || true)"
  fi
  if [[ -z "$version" ]]; then
    [[ -n "$commit" ]] || unverified 'version unavailable'
    version="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | while IFS= read -r tag; do [[ "$(git rev-parse "$tag^{commit}" 2>/dev/null)" == "$commit"* ]] && { printf '%s' "$tag"; break; }; done; true)"
    [[ -n "$version" ]] || unverified 'version unavailable'
  fi
  full_sha="$(git rev-parse "$version^{commit}" 2>/dev/null)" || unverified 'version tag unavailable'
  [[ "$full_sha" =~ ^[0-9a-f]{40}$ ]] || unverified 'version tag unavailable'
  git merge-base --is-ancestor "$full_sha" origin/main 2>/dev/null || unverified 'version tag is not on main'
  [[ -z "$commit" || "$commit" == "${full_sha:0:12}" ]] || unverified 'health commit does not match image tag'
  alias_digest="$(manifest_digest "$repo:landing-$version")" || unverified 'version image unavailable'
  if [[ -z "$digest" ]]; then
    digest="$(manifest_digest "$image")" || unverified 'live digest unavailable'
  fi
  [[ "$digest" == "$alias_digest" ]] || unverified 'live digest does not match version image'
  printf '%s\n' "$version" >"$state/landing_previous"
  printf '%s\n' "$full_sha" >"$state/landing_previous_sha"
  printf '%s\n' "$image" >"$state/landing_previous_image"
  printf 'sha256:%s\n' "$digest" >"$state/landing_previous_digest"
  if [[ -n "$commit" ]]; then
    printf 'Verified landing rollback target %s\n' "$version"
  else
    printf 'Verified landing rollback target %s by image digest; previous landing health unavailable\n' "$version"
  fi
}
rollback() {
  if [[ ! -s "$state/landing_previous" ]]; then
    printf 'Landing rollback target unavailable\n' >&2
    return 1
  fi
  bash scripts/release-rollback.sh landing || return 1
}
deploy() {
  export LANDING_VERSION="${VERSION:?}" LANDING_HOST=hosti.kubaszwajka.com
  if [[ -n "${LANDING_IMAGE:-}" ]]; then
    [[ "$LANDING_IMAGE" == "$repo:landing-$VERSION" ]] || { printf 'Landing image input refused\n' >&2; exit 1; }
    export LANDING_IMAGE
  fi
  bash scripts/release-alchemy.sh plan alchemy/landing
  printf 'landing\n' >"$state/phase.next"
  mv -f "$state/phase.next" "$state/phase"
  if ! bash scripts/release-alchemy.sh deploy alchemy/landing; then
    rollback || true
    printf 'Landing deploy failed; app remains deployed\n' >&2
    exit 1
  fi
  if ! bash scripts/wait-public-health.sh "$LANDING_URL/healthz" "${SHA:?}" "$health_timeout" 5 >/dev/null 2>&1; then
    rollback || true
    printf 'Landing verification failed; app remains deployed\n' >&2
    exit 1
  fi
  printf 'Landing deploy verified\n'
}
case "$phase" in
  capture) capture ;;
  deploy) deploy ;;
  *) printf 'Landing phase refused\n' >&2; exit 1 ;;
esac
