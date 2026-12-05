#!/usr/bin/env bash
set -euo pipefail
umask 077
base="${1:-${APP_URL:?}}"
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
health_file="$state/smoke-health.json"
code="$(curl --silent --show-error --max-time 10 --output "$health_file" --write-out '%{http_code}' "$base/api/health" 2>/dev/null)" || { printf 'Smoke health failed\n' >&2; exit 1; }
[[ "$code" == 200 && "$(jq -r '.status // ""' "$health_file")" == ok && "$(jq -r '.commit // ""' "$health_file")" == "${SHA12:?}" ]] || { printf 'Smoke health mismatch\n' >&2; exit 1; }
code="$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' "$base/login" 2>/dev/null)" || { printf 'Smoke page request failed\n' >&2; exit 1; }
[[ "$code" == 200 ]] || { printf 'Smoke page status failed\n' >&2; exit 1; }
code="$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' "$base/mcp" 2>/dev/null)" || { printf 'Smoke MCP request failed\n' >&2; exit 1; }
[[ "$code" == 401 ]] || { printf 'Smoke MCP authorization failed\n' >&2; exit 1; }
printf 'App smoke passed\n'
