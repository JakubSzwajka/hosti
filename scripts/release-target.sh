#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
: "${GITHUB_EVENT_NAME:?}"
: "${GITHUB_REF:?}"
: "${GITHUB_SHA:?}"

if [[ "$GITHUB_REF" != refs/heads/main ]]; then
  printf 'Release selection requires main.\n' >&2
  exit 1
fi

git fetch --quiet --tags origin +refs/heads/main:refs/remotes/origin/main
main_sha="$(git rev-parse 'refs/remotes/origin/main^{commit}')"
case "$GITHUB_EVENT_NAME" in
  workflow_run)
    : "${GITHUB_EVENT_PATH:?}"
    event_sha="$(jq -er '.workflow_run.head_sha' "$GITHUB_EVENT_PATH")"
    [[ "$(jq -er '.workflow_run.event' "$GITHUB_EVENT_PATH")" == push ]] || { printf 'Release requires a push CI run.\n' >&2; exit 1; }
    [[ "$(jq -er '.workflow_run.head_branch' "$GITHUB_EVENT_PATH")" == main ]] || { printf 'Release requires CI on main.\n' >&2; exit 1; }
    [[ "$(jq -er '.workflow_run.head_repository.full_name' "$GITHUB_EVENT_PATH")" == "$GITHUB_REPOSITORY" ]] || { printf 'Release requires CI from this repository.\n' >&2; exit 1; }
    [[ "$(jq -er '.workflow_run.conclusion' "$GITHUB_EVENT_PATH")" == success ]] || { printf 'Release requires successful CI.\n' >&2; exit 1; }
    [[ "$event_sha" == "$main_sha" ]] || { printf 'CI is stale; main has moved.\n' >&2; exit 1; }
    ;;
  workflow_dispatch)
    [[ "$GITHUB_SHA" == "$main_sha" ]] || { printf 'Dispatch target is not current main.\n' >&2; exit 1; }
    ;;
  *)
    printf 'Unsupported release event.\n' >&2
    exit 1
    ;;
esac

sha="$main_sha"
printf 'redeploy=%s\ndry_run=%s\nallow_destructive=%s\nsha=%s\ncontroller_sha=%s\n' "${REDEPLOY:-}" "${DRY_RUN:-false}" "${ALLOW_DESTRUCTIVE:-false}" "$sha" "$sha" >> "$GITHUB_OUTPUT"
if [[ -z "${REDEPLOY:-}" ]]; then
  if git tag --points-at "$sha" --list 'v[0-9]*.[0-9]*.[0-9]*' | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
    printf 'skip=true\nreason=release-exists\n' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  previous="$(git tag --merged "$sha" --list 'v[0-9]*.[0-9]*.[0-9]*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
  if [[ -n "$previous" ]]; then
    changed="$(git diff --name-only "$previous" "$sha")"
    if ! grep -Ev '^(docs/|[^/]+\.md$|$)' <<<"$changed" >/dev/null; then
      printf 'skip=true\nreason=docs-only\n' >> "$GITHUB_OUTPUT"
      exit 0
    fi
  fi
fi
printf 'skip=false\nsha12=%s\n' "${sha:0:12}" >> "$GITHUB_OUTPUT"
