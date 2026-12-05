#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
: "${BUMP:?}"
: "${SHA:?}"

if [[ -n "${REDEPLOY:-}" ]]; then
  [[ "$REDEPLOY" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { printf 'Redeploy must name vX.Y.Z.\n' >&2; exit 1; }
  deploy_sha="$(git rev-parse -q --verify "refs/tags/${REDEPLOY}^{commit}")" || { printf 'Redeploy tag does not exist.\n' >&2; exit 1; }
  git merge-base --is-ancestor "$deploy_sha" "$SHA" || { printf 'Redeploy tag is not on main.\n' >&2; exit 1; }
  printf 'version=%s\nsha=%s\nsha12=%s\n' "$REDEPLOY" "$deploy_sha" "${deploy_sha:0:12}" >> "$GITHUB_OUTPUT"
  exit 0
fi

case "$BUMP" in
  patch|minor|major) ;;
  *) printf 'Bump must be patch, minor or major.\n' >&2; exit 1 ;;
esac
previous="$(git tag --merged "$SHA" --list 'v[0-9]*.[0-9]*.[0-9]*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
IFS=. read -r major minor patch <<<"${previous:-v0.0.0}"
major="${major#v}"
case "$BUMP" in
  major) next="v$((major + 1)).0.0" ;;
  minor) next="v${major}.$((minor + 1)).0" ;;
  patch) next="v${major}.${minor}.$((patch + 1))" ;;
esac
if git show-ref --verify --quiet "refs/tags/$next"; then
  printf 'Selected release version already exists.\n' >&2
  exit 1
fi
printf 'version=%s\nsha=%s\nsha12=%s\n' "$next" "$SHA" "${SHA:0:12}" >> "$GITHUB_OUTPUT"
