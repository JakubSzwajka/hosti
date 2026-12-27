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
worker=ssh://hosti-worker
limit="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
containers="$(timeout "$limit" docker --host "$worker" ps -q --filter label=com.docker.swarm.service.name=hosti 2>/dev/null)" || { printf 'Smoke container lookup failed\n' >&2; exit 1; }
container="${containers%%$'\n'*}"
[[ -n "$container" ]] || { printf 'Smoke container not found\n' >&2; exit 1; }
ready="$(timeout "$limit" docker --host "$worker" exec "$container" node -e '
  fetch("http://localhost:3000/internal/deploy/ready", { redirect: "error" })
    .then(async (r) => process.stdout.write(r.status + " " + (await r.text())))
    .catch(() => process.exit(1));
' 2>/dev/null)" || { printf 'Smoke readiness request failed\n' >&2; exit 1; }
case "$ready" in
  # An older rollback or redeploy target may predate the hook; CI proves it in every new image.
  "404 "*) printf 'Readiness hook absent in this release; database check skipped\n' ;;
  "200 "*) jq -e '.ready == true and .writer == true' <<<"${ready#200 }" >/dev/null 2>&1 || { printf 'Smoke database is not ready for writes\n' >&2; exit 1; } ;;
  *) printf 'Smoke readiness status failed\n' >&2; exit 1 ;;
esac
printf 'App smoke passed\n'
