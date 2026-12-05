#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?}"
state_dir="${RELEASE_STATE_DIR:-$RUNNER_TEMP/release-state}"
umask 077
mkdir -p "$state_dir"
chmod 700 "$state_dir"
tmp="$(mktemp "$state_dir/context-names.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

hydrate_stack() {
  local directory="$1"
  local stack_name="$2"
  local program
  program="$(cat <<'JS'
import stack from "./alchemy.run.ts";
import { evalStack } from "alchemy/EvalStack";
import { State } from "alchemy/State/State";
import * as Effect from "effect/Effect";
const rows = await Effect.runPromise(evalStack(stack, s => Effect.gen(function* () {
  const state = yield* yield* State;
  const contexts = Object.values(s.resources).filter(resource => resource.Type === "Docker.Context");
  const result = [];
  for (const resource of contexts) {
    const saved = yield* state.get({ stack: process.env.ALCHEMY_STACK_NAME, stage: "prod", fqn: resource.FQN });
    const name = saved?.attr?.name ?? saved?.attr?.id;
    if (!name || saved?.props?.docker !== resource.Props.docker || !/^host=ssh:\/\/hetzner-manager$/.test(resource.Props.docker ?? "")) {
      throw new Error("context state is unavailable");
    }
    result.push([name, resource.Props.docker]);
  }
  if (result.length !== 1) throw new Error("unexpected context state");
  return result;
}), { stage: "prod" }));
for (const [name, endpoint] of rows) process.stdout.write(`${name}\t${endpoint}\n`);
JS
)"
  (
    cd "$directory"
    ALCHEMY_STACK_NAME="$stack_name" timeout -k 10 "${RELEASE_CONTEXT_TIMEOUT_SECONDS:-55}" bun -e "$program"
  ) >> "$tmp" 2>/dev/null || { printf '%s\n' 'Docker context hydration failed.' >&2; return 1; }
}

hydrate_stack alchemy/hosti hosti
hydrate_stack alchemy/landing hosti-landing
while IFS=$'\t' read -r name endpoint; do
  [[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && "$endpoint" == 'host=ssh://hetzner-manager' ]] || { printf '%s\n' 'Docker context hydration failed.' >&2; exit 1; }
  if docker context inspect "$name" > "$state_dir/context-inspect.json" 2>/dev/null; then
    actual="$(jq -er '.[0].Endpoints.docker.Host' "$state_dir/context-inspect.json" 2>/dev/null)" || { printf '%s\n' 'Docker context hydration failed.' >&2; exit 1; }
    [[ "$actual" == 'ssh://hetzner-manager' ]] || { printf '%s\n' 'Docker context hydration failed.' >&2; exit 1; }
  else
    docker context create "$name" --docker "$endpoint" >/dev/null 2>&1 || { printf '%s\n' 'Docker context hydration failed.' >&2; exit 1; }
  fi
done < "$tmp"
[[ -s "$tmp" ]] || { printf '%s\n' 'Docker context hydration failed.' >&2; exit 1; }
printf '%s\n' 'Docker contexts hydrated.'
