#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
lock_wait="${RELEASE_RECOVERY_LOCK_SECONDS:-300}"
[[ "$lock_wait" =~ ^[0-9]+$ ]] || { printf 'Recovery timing refused\n' >&2; exit 1; }
if [[ "${DRY_RUN:-false}" == true || ! -e "$state" ]]; then
  printf 'No release mutation started; recovery not needed\n'
  exit 0
fi
[[ -d "$state" && ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
chmod 700 "$state"
known() { [[ ! -s "$state/$1" ]] || printf '%s' "$(<"$state/$1")"; }
mark() { printf '%s\n' "$1" >"$state/phase.next"; mv -f "$state/phase.next" "$state/phase"; }
manual() {
  local version="$1"
  [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || version='<live vX.Y.Z>'
  printf 'Manual recovery: gh workflow run release-create.yml -f redeploy=%s\n' "$version" >&2
}
bash scripts/release-pause.sh stop >/dev/null 2>&1 || true
exec 9>"$state/deploy.lock"
if ! flock -w "$lock_wait" 9; then
  printf 'Release lock still held; recovery skipped to avoid concurrent changes\n' >&2
  manual "$(known target)"
  exit 1
fi
case "$(known phase)" in
  "") printf 'Release stopped before production changes; recovery not needed\n' ;;
  settled) printf 'Release already settled its outcome; recovery not repeated\n' ;;
  app-passed) printf 'App passed its gates and landing was unchanged; no rollback needed\n' ;;
  app)
    if [[ ! -s "$state/target_image" ]]; then
      printf 'Interrupted app change has no verified rollback target\n' >&2
      manual ""
      exit 1
    fi
    if ! bash scripts/release-rollback.sh app; then
      printf 'Interrupted app rollback failed; private output withheld\n' >&2
      manual "$(known target)"
      exit 1
    fi
    mark settled
    printf 'Interrupted app change rolled back to %s\n' "$(known target)"
    ;;
  landing)
    if [[ ! -s "$state/landing_previous" ]] || ! bash scripts/release-rollback.sh landing; then
      printf 'Interrupted landing rollback failed; app remains deployed\n' >&2
      manual "${VERSION:-}"
      exit 1
    fi
    mark settled
    printf 'Interrupted landing change rolled back; app remains deployed\n'
    ;;
  *) printf 'Release phase refused\n' >&2; exit 1 ;;
esac
