#!/usr/bin/env bash
set -euo pipefail

: "${SHA:?}"
: "${GH_REPO:?}"
: "${GH_TOKEN:?}"
: "${GITHUB_OUTPUT:?}"

runs="$(gh api "repos/${GH_REPO}/actions/runs?head_sha=${SHA}&event=push&per_page=100")" || { printf 'Could not verify CI for target.\n' >&2; exit 1; }
run="$(jq -ec '[.workflow_runs[] | select(.name == "CI" and .event == "push" and .head_branch == "main")] | sort_by(.created_at) | last // empty' <<<"$runs")" || { printf 'Could not read CI result for target.\n' >&2; exit 1; }
[[ -n "$run" ]] || { printf 'No main push CI run exists for target.\n' >&2; exit 1; }
[[ "$(jq -r '.head_sha' <<<"$run")" == "$SHA" ]] || { printf 'Latest main push CI does not match target.\n' >&2; exit 1; }
[[ "$(jq -r '.status' <<<"$run")" == completed && "$(jq -r '.conclusion' <<<"$run")" == success ]] || { printf 'Latest main push CI is not successful.\n' >&2; exit 1; }
printf 'ci=success\n' >> "$GITHUB_OUTPUT"
