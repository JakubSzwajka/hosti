#!/usr/bin/env bash
set -euo pipefail

url="${1:?usage: scripts/wait-public-health.sh <url> <commit> [timeout-seconds] [interval-seconds]}"
commit="${2:?expected image commit}"
timeout="${3:-600}"
interval="${4:-10}"
expected="${commit:0:12}"
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
deadline=$((SECONDS + timeout))

while :; do
  code="$(curl --silent --show-error --max-time 10 --output "$body" --write-out '%{http_code}' "$url" 2>/dev/null || true)"
  if [[ "$code" == 200 ]] && jq --exit-status --arg commit "$expected" \
    '.status == "ok" and .commit == $commit' "$body" >/dev/null 2>&1; then
    printf 'public health HTTP 200, commit %s\n' "$expected"
    exit 0
  fi
  printf 'public health HTTP %s, want HTTP 200 with commit %s\n' "${code:-none}" "$expected"
  [[ "$SECONDS" -lt "$deadline" ]] || break
  sleep "$interval"
done

printf '%s never served commit %s with HTTP 200.\n' "$url" "$expected" >&2
exit 1
