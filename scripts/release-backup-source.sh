#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'Backup source verification failed\n' >&2; exit 1; }
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
[[ ! -L "$state" ]] || fail
mkdir -p "$state"
chmod 700 "$state"
rm -f "$state/live_image" "$state/live_sha"
limit="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
image="$(timeout "$limit" docker --host ssh://hetzner-manager service inspect hosti --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null)" || fail
[[ "$image" =~ ^ghcr\.io/jakubszwajka/hosti:(prod-sha-[0-9a-f]{12}|v[0-9]+\.[0-9]+\.[0-9]+)(@sha256:[0-9a-f]{64})?$ || "$image" =~ ^ghcr\.io/jakubszwajka/hosti@sha256:[0-9a-f]{64}$ ]] || fail
config="$(timeout "$limit" docker --host ssh://hosti-worker image inspect "$image" 2>/dev/null)" || fail
commit="$(jq -er '.[0].Config.Env | map(select(startswith("APP_COMMIT="))) | if length == 1 then .[0] | split("=")[1] | select(test("^[0-9a-f]{40}$")) else error("commit") end' <<<"$config" 2>/dev/null)" || fail
printf '%s\n' "$image" > "$state/live_image"
printf '%s\n' "$commit" > "$state/live_sha"
printf 'Backup source verified\n'
