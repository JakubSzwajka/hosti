#!/usr/bin/env bash
set -euo pipefail

mode="${BACKUP_MODE:-auto}"
case "$mode" in
  auto|always|never) ;;
  *) printf 'Backup mode refused\n' >&2; exit 1 ;;
esac
effective="$mode"
reason=explicit
if [[ "$mode" == auto ]]; then
  effective=always
  state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
  live=""
  [[ ! -s "$state/live_sha" ]] || live="$(<"$state/live_sha")"
  if [[ -n "${REDEPLOY:-}" || "${ALLOW_DESTRUCTIVE:-false}" == true || "${RELEASE_PROFILE:-auto}" != auto ]]; then
    reason=recovery-or-force
  elif [[ ! "$live" =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "$live^{commit}" 2>/dev/null; then
    reason=unknown-live-commit
  elif [[ ! "${SHA:-}" =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "$SHA^{commit}" 2>/dev/null; then
    reason=unknown-release-commit
  else
    mapfile -t paths < scripts/release-schema-paths.txt
    (( ${#paths[@]} > 0 )) || { printf 'Schema paths unavailable\n' >&2; exit 1; }
    status=0
    git diff --quiet --no-ext-diff --no-renames "$live" "$SHA" -- "${paths[@]}" 2>/dev/null || status=$?
    case "$status" in
      0) effective=never; reason=no-schema-change ;;
      1) reason=schema-change ;;
      *) reason=unknown-diff ;;
    esac
  fi
fi
printf 'Backup mode=%s effective=%s reason=%s\n' "$mode" "$effective" "$reason"
if [[ "$effective" == always ]]; then
  bash scripts/release-backup.sh
fi
