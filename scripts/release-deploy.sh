#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
if [[ "${DRY_RUN:-false}" == true ]]; then
  printf 'Dry run passed; no production checks or mutations performed\n'
  exit 0
fi
exec 9>"$state/deploy.lock"
flock -n 9 || { printf 'Release already running\n' >&2; exit 1; }
if ! bash scripts/release-steps.sh; then
  printf 'Release failed; private command output withheld\n' >&2
  exit 1
fi
