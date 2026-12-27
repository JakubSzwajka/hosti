#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
budget="${RELEASE_BUDGET_SECONDS:-2880}"
docker_limit="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
plan_limit="${RELEASE_ALCHEMY_PLAN_TIMEOUT_SECONDS:-120}"
deploy_limit="${RELEASE_ALCHEMY_DEPLOY_TIMEOUT_SECONDS:-300}"
health_limit="${HEALTH_TIMEOUT_SECONDS:-300}"
health_interval="${HEALTH_INTERVAL_SECONDS:-5}"
stable="${HEALTH_STABLE_SECONDS:-60}"
landing_limit="${LANDING_HEALTH_TIMEOUT_SECONDS:-120}"
for value in "$budget" "$docker_limit" "$plan_limit" "$deploy_limit" "$health_limit" "$health_interval" "$stable" "$landing_limit"; do
  [[ "$value" =~ ^[0-9]+$ ]] || { printf 'Release timing refused\n' >&2; exit 1; }
done
deadline=$(($(date +%s) + budget))
alchemy_attempt=$((plan_limit + deploy_limit + 40 + docker_limit))
health_worst=$((health_limit + stable + 2 * (10 + docker_limit + health_interval)))
smoke_worst=$((30 + 2 * docker_limit))
landing_wait=$((landing_limit + 15))
app_rollback=$((2 * alchemy_attempt + health_worst + smoke_worst))
landing_reserve=$((plan_limit + deploy_limit + 40 + landing_wait + 2 * alchemy_attempt + landing_wait))
app_reserve=$((deploy_limit + 20 + health_worst + smoke_worst + (app_rollback > landing_reserve ? app_rollback : landing_reserve)))
remaining() { printf '%s' $((deadline - $(date +%s))); }
mark() { printf '%s\n' "$1" >"$state/phase.next"; mv -f "$state/phase.next" "$state/phase"; }
finish() {
  local status=$?
  bash scripts/release-pause.sh stop >/dev/null 2>&1 || true
  (( status == 0 )) || printf 'Release failed; private command output withheld\n' >&2
}
interrupted() {
  printf 'Release interrupted; the recovery step decides any rollback\n' >&2
  exit "$1"
}
trap finish EXIT
trap 'interrupted 130' INT
trap 'interrupted 143' TERM
bash scripts/release-preflight.sh
if [[ "${RELEASE_PROFILE:-auto}" == auto ]]; then
  bash scripts/release-live.sh
fi
if [[ "${REDEPLOY:-}" == "" ]]; then
  [[ -s "$state/target_image" && -s "$state/target_digest" && -s "$state/live_image" && -s "$state/live_sha" ]] || { printf 'Verified live rollback target required\n' >&2; exit 1; }
fi
bash scripts/release-landing.sh capture
bash scripts/release-backup-if-needed.sh
bash scripts/release-alchemy.sh plan alchemy/hosti
bash scripts/release-preflight.sh
(( $(remaining) >= app_reserve )) || { printf 'Release budget cannot cover app deploy and rollback; no changes made\n' >&2; exit 1; }
PAUSE_PARENT_PID=$$ bash scripts/release-pause.sh start
deploy_started=$SECONDS
app_failed() {
  if [[ -s "$state/target_image" ]]; then
    if bash scripts/release-rollback.sh app; then
      bash scripts/release-pause.sh stop
      bash scripts/release-pause.sh report "$(<"$state/target_sha")"
    else
      bash scripts/release-pause.sh stop
      printf 'App rollback failed; private output withheld\n' >&2
    fi
    printf 'Manual recovery: gh workflow run release-create.yml -f redeploy=%s\n' "$(<"$state/target")" >&2
  else
    printf 'No verified app rollback target; manual recovery required\n' >&2
  fi
  mark settled
  exit 1
}
mark app
bash scripts/release-alchemy.sh deploy alchemy/hosti || app_failed
if ! bash scripts/release-health.sh "$SHA" || ! bash scripts/release-smoke.sh "$APP_URL"; then
  app_failed
fi
mark app-passed
bash scripts/release-pause.sh stop
bash scripts/release-pause.sh report "$SHA"
printf 'Seconds from app deploy start to target health, %ss stability window and smoke: %s\n' "$stable" "$((SECONDS - deploy_started))"
(( $(remaining) >= landing_reserve )) || { printf 'Release budget cannot cover landing deploy and rollback; app remains deployed, landing unchanged\n' >&2; exit 1; }
if ! bash scripts/release-landing.sh deploy; then
  mark settled
  exit 1
fi
mark settled
printf 'Release passed app and landing gates\n'
