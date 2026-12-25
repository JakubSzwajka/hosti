#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
manager=ssh://hetzner-manager
worker=ssh://hosti-worker
service="${DOKPLOY_HOSTI_SERVICE:?}"
limit="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
control="$(timeout "$limit" docker --host "$manager" info --format '{{.Swarm.ControlAvailable}}' 2>/dev/null)" || { printf 'Manager preflight failed\n' >&2; exit 1; }
[[ "$control" == true ]] || { printf 'Manager control preflight failed\n' >&2; exit 1; }
if old="$(timeout "$limit" docker --host "$manager" service inspect "$service" 2>"$state/legacy-service.err")"; then
  replicas="$(jq -er '.[0].Spec.Mode.Replicated.Replicas | select(type == "number")' <<<"$old")" || { printf 'Legacy service replica state unavailable\n' >&2; exit 1; }
  [[ "$replicas" == 0 ]] || { printf 'Legacy service still has replicas\n' >&2; exit 1; }
elif grep -qiF "no such service: $service" "$state/legacy-service.err"; then
  printf 'Legacy service is absent\n'
else
  printf 'Legacy service preflight failed\n' >&2
  exit 1
fi
running="$(timeout "$limit" docker --host "$worker" ps -q --filter "label=com.docker.swarm.service.name=$service" 2>/dev/null)" || { printf 'Worker preflight failed\n' >&2; exit 1; }
[[ -z "$running" ]] || { printf 'Worker has running containers\n' >&2; exit 1; }
node="$(timeout "$limit" docker --host "$worker" info --format '{{.Swarm.NodeID}}' 2>/dev/null)" || { printf 'Node preflight failed\n' >&2; exit 1; }
[[ "$node" == "$HOSTI_NODE_ID" ]] || { printf 'Node identity preflight failed\n' >&2; exit 1; }
volume="$(timeout "$limit" docker --host "$worker" volume inspect hosti-data 2>/dev/null)" || { printf 'Required data volume is missing\n' >&2; exit 1; }
[[ "$(jq -r '.[0].Name // ""' <<<"$volume")" == hosti-data && "$(jq -r '.[0].Driver // ""' <<<"$volume")" == local ]] || { printf 'Data volume preflight failed\n' >&2; exit 1; }
printf 'Release preflight passed\n'
