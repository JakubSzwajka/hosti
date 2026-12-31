#!/usr/bin/env bash
set +x
set -euo pipefail

fail() { printf '%s\n' 'Encrypted backup failed.' >&2; exit 1; }
[[ "${DRY_RUN:-false}" != true ]] || { printf '%s\n' 'Backup skipped for dry run.'; exit 0; }
: "${RUNNER_TEMP:?}" "${BACKUP_AGE_RECIPIENT:?}" "${BACKUP_S3_ENDPOINT:?}" "${BACKUP_S3_BUCKET:?}" "${BACKUP_S3_ACCESS_KEY_ID:?}" "${BACKUP_S3_SECRET_ACCESS_KEY:?}"
command -v docker >/dev/null 2>&1 || fail
command -v age >/dev/null 2>&1 || fail
command -v curl >/dev/null 2>&1 || fail
state_dir="${RELEASE_STATE_DIR:-$RUNNER_TEMP/release-state}"
image_file="$state_dir/live_image"
sha_file="$state_dir/live_sha"
[[ -f "$image_file" && -f "$sha_file" ]] || fail
image="$(<"$image_file")"
sha="$(<"$sha_file")"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail
[[ "$image" =~ ^ghcr\.io/jakubszwajka/hosti:(prod-sha-[0-9a-f]{12}|v[0-9]+\.[0-9]+\.[0-9]+)(@sha256:[0-9a-f]{64})?$ || "$image" =~ ^ghcr\.io/jakubszwajka/hosti@sha256:[0-9a-f]{64}$ ]] || fail
[[ "$BACKUP_AGE_RECIPIENT" =~ ^age1[0-9a-z]+$ ]] || fail
[[ "$BACKUP_S3_BUCKET" =~ ^[a-z0-9][a-z0-9.-]*$ ]] || fail
[[ "$BACKUP_S3_ENDPOINT" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || fail
endpoint_host="${BACKUP_S3_ENDPOINT#https://}"
endpoint_host="${endpoint_host%%:*}"
region="${BACKUP_S3_REGION:-us-east-1}"
[[ "$endpoint_host" == *.r2.cloudflarestorage.com && -z "${BACKUP_S3_REGION:-}" ]] && region=auto
[[ "$region" =~ ^[a-z0-9-]+$ ]] || fail
umask 077
mkdir -p "$state_dir"
chmod 700 "$state_dir"
dir="$(mktemp -d "$state_dir/backup.XXXXXX")" || fail
trap 'rm -rf "$dir"' EXIT
limit="${RELEASE_DOCKER_TIMEOUT_SECONDS:-30}"
timeout "$limit" docker --host ssh://hosti-worker volume inspect hosti-data >/dev/null 2>&1 || fail
timeout "$limit" docker --host ssh://hosti-worker image inspect "$image" > "$dir/image.json" 2>/dev/null || fail
remote_image_sha="$(jq -er '.[0].Config.Env | map(select(startswith("APP_COMMIT="))) | if length == 1 then .[0] | split("=")[1] else error("commit") end' "$dir/image.json" 2>/dev/null)" || fail
[[ "$remote_image_sha" == "$sha" ]] || fail
node_code='import { DatabaseSync, backup } from "node:sqlite"; import { readFileSync } from "node:fs"; const source = new DatabaseSync("/data/hosti.db", { readOnly: true }); await backup(source, "/tmp/hosti.db"); source.close(); const copy = new DatabaseSync("/tmp/hosti.db", { readOnly: true }); const result = copy.prepare("PRAGMA integrity_check").get(); copy.close(); if (result.integrity_check !== "ok") process.exit(2); process.stdout.write(readFileSync("/tmp/hosti.db"));'
if ! timeout -k 10 "${BACKUP_COPY_TIMEOUT_SECONDS:-300}" docker --host ssh://hosti-worker run --rm --pull never --log-driver none --network none --mount type=volume,source=hosti-data,target=/data,readonly --entrypoint node "$image" --input-type=module -e "$node_code" 2>/dev/null | age --recipient "$BACKUP_AGE_RECIPIENT" --output "$dir/backup.db.age" 2>/dev/null; then
  fail
fi
[[ -s "$dir/backup.db.age" ]] || fail
escape_config() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}
{
  printf 'user = "%s:%s"\n' "$(escape_config "$BACKUP_S3_ACCESS_KEY_ID")" "$(escape_config "$BACKUP_S3_SECRET_ACCESS_KEY")"
  printf 'aws-sigv4 = "aws:amz:%s:s3"\n' "$region"
} > "$dir/curl.conf"
key="hosti/$(date -u +%Y%m%dT%H%M%SZ)-${sha:0:12}.db.age"
url="${BACKUP_S3_ENDPOINT}/${BACKUP_S3_BUCKET}/${key}"
curl --disable --config "$dir/curl.conf" --fail --silent --show-error --connect-timeout 15 --max-time 600 --upload-file "$dir/backup.db.age" --output /dev/null "$url" 2>/dev/null || fail
curl --disable --config "$dir/curl.conf" --fail --silent --show-error --connect-timeout 15 --max-time 60 --head --output "$dir/head" "$url" 2>/dev/null || fail
remote_size="$(awk 'tolower($1) == "content-length:" {gsub("\r", "", $2); size=$2} END {print size}' "$dir/head")"
local_size="$(stat -c %s "$dir/backup.db.age")"
[[ "$remote_size" =~ ^[0-9]+$ && "$remote_size" == "$local_size" ]] || fail
printf '%s\n' 'Encrypted backup uploaded and verified.'
send_heartbeat() {
  [[ "${BACKUP_HEARTBEAT_URL:-}" =~ ^http://[a-zA-Z0-9.-]+:(3100|3101)/loki/api/v1/push$ ]] || return 1
  local payload status auth=()
  if [[ "${BASH_REMATCH[1]}" == 3101 ]]; then
    [[ "${BACKUP_HEARTBEAT_AUTH:-}" =~ ^[a-z-]+:[A-Za-z0-9_-]+$ ]] || return 1
    printf 'user = "%s"\n' "$BACKUP_HEARTBEAT_AUTH" > "$dir/heartbeat.conf" || return 1
    auth=(--config "$dir/heartbeat.conf")
  fi
  payload="$(jq -cn --arg ts "$(date -u +%s%N)" --arg line "backup succeeded" \
    '{streams:[{stream:{job:"backup-heartbeat",app:"hosti"},values:[[$ts,$line]]}]}')" || return 1
  status="$(printf '%s' "$payload" | curl --disable "${auth[@]}" --silent --noproxy '*' \
    --connect-timeout 5 --max-time 15 --retry 3 --retry-max-time 60 --retry-all-errors --fail \
    --header 'Content-Type: application/json' --data-binary @- --output /dev/null \
    --write-out '%{http_code}' "$BACKUP_HEARTBEAT_URL" 2>/dev/null)" || return 1
  [[ "$status" == 204 ]]
}
if send_heartbeat; then
  printf '%s\n' 'Backup heartbeat accepted.'
elif [[ "${BACKUP_HEARTBEAT_REQUIRED:-false}" == true ]]; then
  printf '%s\n' 'Backup heartbeat failed after verified upload.' >&2
  exit 1
else
  printf '%s\n' 'Warning: backup verified, but heartbeat delivery failed; continuing release.' >&2
fi
