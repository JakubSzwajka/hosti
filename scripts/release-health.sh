#!/usr/bin/env bash
set -euo pipefail
umask 077
sha="${1:-${SHA:?}}"
expected="${sha:0:12}"
service=hosti
timeout="${HEALTH_TIMEOUT_SECONDS:-300}"
interval="${HEALTH_INTERVAL_SECONDS:-5}"
stable="${HEALTH_STABLE_SECONDS:-60}"
[[ "$timeout" =~ ^[0-9]+$ && "$interval" =~ ^[0-9]+$ && "$stable" =~ ^[0-9]+$ && "$stable" -ge 60 ]] || { printf 'Health timing refused\n' >&2; exit 1; }
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
body_file="$state/health.json"
: >"$body_file"
started=$SECONDS
task=""
until (( SECONDS - started >= timeout )); do
  code="$(curl --silent --show-error --max-time 10 --output "$body_file" --write-out '%{http_code}' "$APP_URL/api/health" 2>/dev/null || true)"
  body="$(<"$body_file")"
  if [[ "$code" == 200 && "$(jq -r '.status // ""' <<<"$body" 2>/dev/null)" == ok && "$(jq -r '.commit // ""' <<<"$body" 2>/dev/null)" == "$expected" ]]; then
    task="$(timeout "${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}" docker --host ssh://hetzner-manager service ps --no-trunc --filter desired-state=running --format '{{.ID}}|{{.CurrentState}}' "$service" 2>/dev/null | awk -F'|' '$2 ~ /^Running/ {print $1; exit}')"
    [[ -n "$task" ]] && break
  fi
  sleep "$interval"
done
[[ -n "$task" ]] || { printf 'Target health was not reached\n' >&2; exit 1; }
stable_start=$SECONDS
while (( SECONDS - stable_start < stable )); do
  code="$(curl --silent --show-error --max-time 10 --output "$body_file" --write-out '%{http_code}' "$APP_URL/api/health" 2>/dev/null || true)"
  body="$(<"$body_file")"
  current="$(timeout "${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}" docker --host ssh://hetzner-manager service ps --no-trunc --filter desired-state=running --format '{{.ID}}|{{.CurrentState}}' "$service" 2>/dev/null | awk -F'|' '$2 ~ /^Running/ {print $1; exit}')"
  [[ "$current" == "$task" && "$code" == 200 && "$(jq -r '.status // ""' <<<"$body" 2>/dev/null)" == ok && "$(jq -r '.commit // ""' <<<"$body" 2>/dev/null)" == "$expected" ]] || { printf 'Health or running task changed during stability window\n' >&2; exit 1; }
  sleep "$interval"
done
printf 'Health passed; same task remained running for %s seconds\n' "$stable"
