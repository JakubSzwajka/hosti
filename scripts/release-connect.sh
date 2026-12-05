#!/usr/bin/env bash
set -euo pipefail

: "${DEPLOY_SSH_KEY:?}" "${DEPLOY_KNOWN_HOSTS:?}" "${DEPLOY_MANAGER_SSH:?}" "${DEPLOY_WORKER_SSH:?}" "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}"

valid_target() {
  [[ "$1" =~ ^[a-zA-Z0-9_-]+@[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]]
}
valid_target "$DEPLOY_MANAGER_SSH" || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
valid_target "$DEPLOY_WORKER_SSH" || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
umask 077
dir="$RUNNER_TEMP/release-ssh"
[[ ! -e "$dir" ]] || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
mkdir -m 700 "$dir"
mkdir -m 700 "$dir/bin"
printf '%s\n' "$DEPLOY_SSH_KEY" > "$dir/key"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$dir/known_hosts"
ssh-keygen -y -P '' -f "$dir/key" >/dev/null 2>&1 || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
manager_host="${DEPLOY_MANAGER_SSH#*@}"
worker_host="${DEPLOY_WORKER_SSH#*@}"
ssh-keygen -F "$manager_host" -f "$dir/known_hosts" >/dev/null 2>&1 || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
ssh-keygen -F "$worker_host" -f "$dir/known_hosts" >/dev/null 2>&1 || { printf '%s\n' 'SSH setup failed.' >&2; exit 1; }
{
  printf 'Host *\n  IdentityFile %s/key\n  UserKnownHostsFile %s/known_hosts\n' "$dir" "$dir"
  printf '  StrictHostKeyChecking yes\n  IdentitiesOnly yes\n  BatchMode yes\n  ConnectTimeout 15\n  LogLevel ERROR\n'
  printf 'Host hetzner-manager\n  HostName %s\n  User %s\n  HostKeyAlias %s\n' "$manager_host" "${DEPLOY_MANAGER_SSH%@*}" "$manager_host"
  printf 'Host hosti-worker\n  HostName %s\n  User %s\n  HostKeyAlias %s\n' "$worker_host" "${DEPLOY_WORKER_SSH%@*}" "$worker_host"
} > "$dir/config"
ssh_bin="$(command -v ssh)"
printf '#!/usr/bin/env bash\nexec %q -F %q "$@"\n' "$ssh_bin" "$dir/config" > "$dir/bin/ssh"
chmod 700 "$dir/bin/ssh"
printf '%s\n' "$dir/bin" >> "$GITHUB_PATH"
printf 'PATH=%s/bin:%s\n' "$dir" "$PATH" >> "${GITHUB_ENV:?}"
printf '%s\n' 'SSH transport configured.'
