#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: scripts/public-health-image-smoke.sh <image> <commit>}"
commit="${2:?expected image commit}"
container="hosti-public-health-$$"
work="$(mktemp -d)"
scripts="$(cd "$(dirname "$0")" && pwd)"

cleanup() {
  docker rm -fv "$container" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

docker run --detach --name "$container" "$image" >/dev/null
address="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container")"
[[ -n "$address" && "$address" != 127.* && "$address" != ::1 ]]
origin="http://$address:3000"

bash "$scripts/wait-public-health.sh" "$origin/api/health" "$commit" 30 1
curl --fail --silent --show-error --max-time 10 --dump-header "$work/headers" \
  "$origin/api/health" > "$work/health.json"
jq --exit-status --arg commit "${commit:0:12}" \
  '. == {status: "ok", commit: $commit}' "$work/health.json" >/dev/null
grep -iq '^cache-control: no-store' "$work/headers"
printf 'ok  public health exposes only status and image commit, with no-store\n'
wrong_commit=000000000000
[[ "${commit:0:12}" != "$wrong_commit" ]] || wrong_commit=111111111111
if bash "$scripts/wait-public-health.sh" "$origin/api/health" "$wrong_commit" 0 > "$work/wrong-commit.log" 2>&1; then
  printf 'public health wait accepted the wrong commit\n' >&2
  exit 1
fi
printf 'ok  release health wait rejects the wrong image commit\n'

expect_status() {
  local method="$1" path="$2" expected="$3"
  shift 3
  local code
  code="$(curl --silent --show-error --max-time 10 --output "$work/response" \
    --write-out '%{http_code}' --request "$method" "$@" "$origin$path")"
  [[ "$code" == "$expected" ]] || {
    printf '%s %s: HTTP %s, expected %s\n' "$method" "$path" "$code" "$expected" >&2
    exit 1
  }
  printf 'ok  public %s %s -> %s\n' "$method" "$path" "$code"
}

for spoof in plain spoofed; do
  headers=()
  if [[ "$spoof" == spoofed ]]; then
    headers=(-H 'Host: localhost:3000' -H 'X-Forwarded-For: 127.0.0.1' \
      -H 'X-Hosti-Private-Channel: forged')
  fi
  for path in /internal/deploy/ready /internal/deploy/smoke; do
    expect_status GET "$path" 404 "${headers[@]}"
  done
  for path in /internal/deploy/fence/on /internal/deploy/fence/off; do
    expect_status POST "$path" 404 "${headers[@]}" \
      -H 'Content-Type: application/json' -H 'X-Small-App-Epoch: public-proof' \
      --data '{"epoch":"public-proof"}'
  done
done

for path in /api/v1/whoami /api/v1/bundles /api/v1/bundles/public-proof \
  /api/v1/bundles/public-proof/revisions/current/archive; do
  expect_status GET "$path" 401
done
expect_status DELETE /api/v1/bundles/public-proof 401
for path in /api/v1/bundles/public-proof/revisions /api/v1/bundles/public-proof/prune \
  /api/v1/bundles/public-proof/sharing/rotate; do
  expect_status POST "$path" 401
done
expect_status PUT /api/v1/bundles/public-proof/sharing 401
expect_status POST /api/v1/agent-authorizations 400 -H 'Content-Type: application/json' --data '{}'

printf 'public health image smoke passed\n'
