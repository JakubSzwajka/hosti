#!/usr/bin/env bash
set -euo pipefail
umask 077
action="${1:?expected plan or deploy}"
stack="${2:-alchemy/hosti}"
case "$action" in
  plan) limit="${RELEASE_ALCHEMY_PLAN_TIMEOUT_SECONDS:-120}" ;;
  deploy) limit="${RELEASE_ALCHEMY_DEPLOY_TIMEOUT_SECONDS:-300}" ;;
  *) printf 'Alchemy action refused\n' >&2; exit 1 ;;
esac
[[ "$limit" =~ ^[1-9][0-9]*$ ]] || { printf 'Alchemy timeout refused\n' >&2; exit 1; }
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
log="$state/alchemy-${action}.log"
extra=(--no-input)
[[ "$action" != deploy ]] || extra+=(--yes)
case "$stack" in
  alchemy/hosti)
    image="${HOSTI_IMAGE:-${IMAGE:?}}"
    run() { (cd alchemy/hosti && HOSTI_IMAGE="$image" HOSTI_NODE_ID="${HOSTI_NODE_ID:?}" HOSTI_RUNTIME_ENV="${HOSTI_RUNTIME_ENV:?}" NO_COLOR=1 CI=true timeout -k 20 "$limit" node run-alchemy.mjs "$action" "${extra[@]}"); }
    ;;
  alchemy/landing)
    : "${LANDING_VERSION:?}" "${LANDING_HOST:?}"
    run() { (cd alchemy/landing && NO_COLOR=1 CI=true timeout -k 20 "$limit" bun run alchemy "$action" --stage prod "${extra[@]}"); }
    ;;
  *) printf 'Alchemy stack refused\n' >&2; exit 1 ;;
esac
if ! run >"$log" 2>&1; then
  printf 'Alchemy %s failed; private output withheld\n' "$action" >&2
  exit 1
fi
if [[ "$action" == plan ]]; then
  bash scripts/release-plan-gate.sh "$log" "$stack"
else
  printf 'Alchemy deploy command completed\n'
fi
