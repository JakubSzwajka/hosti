#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
kind="${1:-app}"
repo=ghcr.io/jakubszwajka/hosti
case "$kind" in
  app)
    stack=alchemy/hosti
    service=hosti
    tagged="$(<"$state/target_image")"
    live="$(<"$state/live_image")"
    digest="$(<"$state/target_digest")"
    previous_sha="$(<"$state/target_sha")"
    [[ "$tagged" =~ ^ghcr\.io/jakubszwajka/hosti:prod-sha-[0-9a-f]{12}$ ]] || { printf 'Verified app rollback image unavailable\n' >&2; exit 1; }
    ;;
  landing)
    stack=alchemy/landing
    service=hosti-landing
    version="$(<"$state/landing_previous")"
    live="$(<"$state/landing_previous_image")"
    digest="$(<"$state/landing_previous_digest")"
    previous_sha="$(<"$state/landing_previous_sha")"
    [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { printf 'Verified landing rollback image unavailable\n' >&2; exit 1; }
    tagged="$repo:landing-$version"
    export LANDING_VERSION="$version" LANDING_HOST=hosti.kubaszwajka.com
    ;;
  *) printf 'Rollback kind refused\n' >&2; exit 1 ;;
esac
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ && "$previous_sha" =~ ^[0-9a-f]{40}$ ]] || { printf 'Verified %s rollback image unavailable\n' "$kind" >&2; exit 1; }
if [[ "$live" == "$repo@$digest" ]]; then
  spellings=("$tagged@$digest" "$repo@$digest")
else
  spellings=("$repo@$digest" "$tagged@$digest")
fi
restored=false
for reference in "${spellings[@]}"; do
  if [[ "$kind" == app ]]; then
    export HOSTI_IMAGE="$reference"
  else
    export LANDING_IMAGE="$reference"
  fi
  bash scripts/release-alchemy.sh plan "$stack" >/dev/null 2>&1 || { printf '%s rollback plan failed; private output withheld\n' "${kind^}" >&2; continue; }
  bash scripts/release-alchemy.sh deploy "$stack" >/dev/null 2>&1 || printf '%s rollback deploy reported failure; checking live image\n' "${kind^}" >&2
  current="$(timeout "${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}" docker --host ssh://hetzner-manager service inspect "$service" 2>/dev/null | jq -r '.[0].Spec.TaskTemplate.ContainerSpec.Image // ""' 2>/dev/null || true)"
  if [[ "$current" == *"@$digest" ]]; then
    restored=true
    break
  fi
  printf '%s rollback image not active; trying digest-equivalent reference\n' "${kind^}" >&2
done
[[ "$restored" == true ]] || { printf '%s rollback deploy failed; private output withheld\n' "${kind^}" >&2; exit 1; }
if [[ "$kind" == app ]]; then
  if ! bash scripts/release-health.sh "$previous_sha" || ! SHA12="${previous_sha:0:12}" bash scripts/release-smoke.sh "$APP_URL"; then
    printf 'App rollback verification failed\n' >&2
    exit 1
  fi
else
  bash scripts/wait-public-health.sh "$LANDING_URL/healthz" "$previous_sha" "${LANDING_HEALTH_TIMEOUT_SECONDS:-120}" 5 >/dev/null 2>&1 || { printf 'Landing rollback verification failed\n' >&2; exit 1; }
fi
printf '%s rollback verified\n' "${kind^}"
