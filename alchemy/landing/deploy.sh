#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")"

usage() {
  echo "usage: $0 plan|deploy|drift <vX.Y.Z> <host> [alchemy flags, e.g. --yes]" >&2
  exit 2
}

action="${1:-}"
case "$action" in
  plan | deploy | drift) ;;
  *) usage ;;
esac
[ "$#" -ge 3 ] || usage
version="$2"
host="$3"
shift 3

if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "refusing: version '$version' is not vX.Y.Z" >&2
  exit 2
fi
case "$host" in
  hosti.kubaszwajka.com | hosti-next.kubaszwajka.com) ;;
  *)
    echo "refusing: host '$host' is not hosti.kubaszwajka.com or hosti-next.kubaszwajka.com" >&2
    exit 2
    ;;
esac
for arg in "$@"; do
  case "$arg" in
    --stage | --stage=* | --profile | --profile=*)
      echo "refusing: $arg; the stage is always prod and the profile comes from ALCHEMY_PROFILE" >&2
      exit 2
      ;;
  esac
done

# Without CLOUDFLARE_ACCOUNT_ID, Alchemy ignores CLOUDFLARE_API_TOKEN and silently uses the profile login.
if [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "refusing: CLOUDFLARE_API_TOKEN is set but CLOUDFLARE_ACCOUNT_ID is not" >&2
  exit 2
fi

export LANDING_VERSION="$version"
export LANDING_HOST="$host"

[ -d node_modules ] || bun install --frozen-lockfile
exec bunx alchemy "$action" --stage prod "$@"
