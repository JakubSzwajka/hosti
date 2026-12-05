#!/usr/bin/env bash
set -euo pipefail

: "${VERSION:?}"
: "${SHA:?}"
: "${SHA12:?}"
: "${IMAGE:?}"
: "${LANDING_IMAGE:?}"

[[ "$SHA" =~ ^[0-9a-f]{40}$ && "$SHA12" == "${SHA:0:12}" ]] || { printf 'Invalid release commit selection.\n' >&2; exit 1; }
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { printf 'Invalid release version.\n' >&2; exit 1; }
if [[ "${DRY_RUN:-false}" == true ]]; then
  printf 'Dry run passed; no images changed\n'
  exit 0
fi

fail() {
  printf 'Release image verification failed\n' >&2
  exit 1
}

digest() {
  local result
  result="$(docker buildx imagetools inspect --format '{{json .Manifest}}' "$1" 2>/dev/null | jq -er '.digest' 2>/dev/null)" || fail
  [[ "$result" =~ ^sha256:[0-9a-f]{64}$ ]] || fail
  printf '%s' "$result"
}

verify_alias() {
  [[ "$(digest "$1")" == "$2" ]] || fail
}

retag() {
  docker buildx imagetools create --prefer-index=false --tag "$1" "$2@$3" >/dev/null 2>&1 || fail
  verify_alias "$1" "$3"
}

app_source="${IMAGE%:*}:prod-sha-${SHA12}"
landing_source="${LANDING_IMAGE%:*}:landing-prod-sha-${SHA12}"
app_digest="$(digest "$app_source")"
landing_digest="$(digest "$landing_source")"
landing_alias="${LANDING_IMAGE%:*}:landing-${VERSION}"
if [[ -n "${REDEPLOY:-}" ]]; then
  [[ "$REDEPLOY" == "$VERSION" && "$LANDING_IMAGE" == "$landing_alias" ]] || fail
  verify_alias "$LANDING_IMAGE" "$landing_digest"
  printf 'Recovery images verified\n'
  exit 0
fi
retag "${IMAGE%:*}:${VERSION}" "$app_source" "$app_digest"
retag "$landing_alias" "$landing_source" "$landing_digest"
retag "${IMAGE%:*}:latest" "$app_source" "$app_digest"
