#!/usr/bin/env bash
set -euo pipefail
umask 077
state="${RELEASE_STATE_DIR:-${RUNNER_TEMP:?}/release-state}"
mkdir -p "$state"
chmod 700 "$state"
[[ ! -L "$state" ]] || { printf 'Release state refused\n' >&2; exit 1; }
samples="$state/pause.samples"
pid_file="$state/pause.pid"
interval="${PAUSE_INTERVAL_SECONDS:-1}"
limit="${PAUSE_MAX_SECONDS:-3000}"
[[ "$interval" =~ ^[0-9]+(\.[0-9]+)?$ && "$limit" =~ ^[1-9][0-9]*$ ]] || { printf 'Pause timing refused\n' >&2; exit 1; }
now_ms() { date +%s%3N; }
sample() {
  local body="$state/pause-health.json" code commit
  code="$(curl --silent --connect-timeout 2 --max-time 3 --output "$body" --write-out '%{http_code}' "$APP_URL/api/health" 2>/dev/null || true)"
  commit=-
  if [[ "$code" == 200 && "$(jq -r '.status // ""' "$body" 2>/dev/null)" == ok ]]; then
    commit="$(jq -r '.commit // "-"' "$body" 2>/dev/null || printf -- -)"
    [[ "$commit" =~ ^[0-9a-f]{12}$ ]] || commit=-
    printf '%s up %s\n' "$(now_ms)" "$commit"
  else
    printf '%s down -\n' "$(now_ms)"
  fi
}
monitor() {
  local parent="$1" deadline=$((SECONDS + limit))
  while (( SECONDS < deadline )) && kill -0 "$parent" 2>/dev/null; do
    sample >>"$samples"
    command sleep "$interval"
  done
}
start() {
  stop >/dev/null 2>&1 || true
  : >"$samples"
  monitor "${PAUSE_PARENT_PID:-$PPID}" </dev/null >/dev/null 2>&1 &
  printf '%s\n' "$!" >"$pid_file"
  printf 'Public health sampling started every %ss\n' "$interval"
}
stop() {
  [[ -s "$pid_file" ]] || return 0
  local pid
  pid="$(<"$pid_file")"
  rm -f "$pid_file"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 0
  kill "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || return 0
    command sleep 0.2
  done
  kill -9 "$pid" 2>/dev/null || true
}
report() {
  local expected="${1:0:12}"
  [[ "$expected" =~ ^[0-9a-f]{12}$ && -s "$samples" ]] || { printf 'Public health pause not measured\n'; return 0; }
  awk -v expected="$expected" -v interval="$interval" '
    NF != 3 || $1 !~ /^[0-9]+$/ || ($2 != "up" && $2 != "down") { next }
    { total++; last_state = $2; last_commit = $3 }
    $2 == "down" { failed++; if (down_start == "") down_start = $1 }
    $2 == "up" && down_start != "" { pause += $1 - down_start; runs++; down_start = "" }
    END {
      if (last_state != "up" || last_commit != expected) { printf "Public health pause not measured: final sample was not expected health (%d samples, %d failed, every %ss)\n", total, failed, interval; exit }
      if (failed == 0) { printf "No public health outage observed in %d samples every %ss; shorter outages may be missed\n", total, interval; exit }
      printf "Observed public health pause: %.1fs across %d interval(s), %d of %d samples failed, sampled every %ss\n", pause / 1000, runs, failed, total, interval
    }
  ' "$samples"
}
case "${1:-}" in
  start) start ;;
  stop) stop ;;
  report) report "${2:?expected commit}" ;;
  *) printf 'Pause action refused\n' >&2; exit 1 ;;
esac
