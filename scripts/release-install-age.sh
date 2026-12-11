#!/usr/bin/env bash
set -euo pipefail

version="v1.4.0"
archive="age-${version}-linux-amd64.tar.gz"
url="https://github.com/FiloSottile/age/releases/download/${version}/${archive}"
digest="63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd"
attempts=4

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "Pinned age install supports only Linux x86_64." >&2
  exit 1
fi

if [[ -z "${RUNNER_TEMP:-}" ]]; then
  echo "RUNNER_TEMP must be set." >&2
  exit 1
fi

work_dir="$(mktemp -d "$RUNNER_TEMP/age-download.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT

downloaded=false
for ((attempt = 1; attempt <= attempts; attempt++)); do
  if curl --disable --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 45 --output "$work_dir/$archive" "$url" 2>/dev/null; then
    downloaded=true
    break
  fi
  if ((attempt < attempts)); then
    echo "age download attempt $attempt failed, retrying." >&2
    sleep $((attempt * 2))
  fi
done

if [[ "$downloaded" != true ]]; then
  echo "age download failed after $attempts attempts." >&2
  exit 1
fi

if ! (cd "$work_dir" && printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status); then
  echo "age checksum mismatch." >&2
  exit 1
fi

tar -xzf "$work_dir/$archive" -C "$work_dir" age/age age/age-keygen

bin_dir="$RUNNER_TEMP/age-bin"
mkdir -p "$bin_dir"
install -m 0755 "$work_dir/age/age" "$work_dir/age/age-keygen" "$bin_dir/"

if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$bin_dir" >>"$GITHUB_PATH"
fi

"$bin_dir/age" --version
echo "Pinned age installed."
