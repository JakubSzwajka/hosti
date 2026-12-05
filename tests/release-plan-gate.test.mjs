import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const gate = fileURLToPath(new URL("../scripts/release-plan-gate.sh", import.meta.url));
const actions = ["noop", "create", "update", "adopted", "replace", "delete", "orphaned"];

function runGate(stack, names, changed, action, approval) {
  const directory = mkdtempSync(join(tmpdir(), "hosti-plan-gate-"));
  try {
    const summary = action === "noop" ? "no changes" : `1 to ${action}`;
    const rows = names.map((name) => `[${name}] ${name === changed ? action : "noop"}`);
    const plan = join(directory, "plan.log");
    writeFileSync(
      plan,
      [
        "[12:34:56.789] DEBUG: PRIVATE_PLAN_MARKER",
        ...[`Plan: ${summary}`, ...rows].map((line) => `[12:34:56.789] INFO: ${line}`),
      ].join("\n"),
      { mode: 0o600 },
    );
    const env = { ...process.env };
    delete env.ALLOW_DESTRUCTIVE;
    if (approval !== undefined) env.ALLOW_DESTRUCTIVE = approval;
    const result = spawnSync("bash", [gate, plan, stack], { encoding: "utf8", env });
    return { ...result, expected: `Plan: ${summary}\n${rows.join("\n")}\n` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [stack, names] of [
  ["alchemy/hosti", ["hosti", "hosti-hetzner-manager"]],
  ["alchemy/landing", ["hosti-landing", "hetzner-manager"]],
]) {
  for (const changed of names) {
    for (const action of actions) {
      test(`${stack} gates ${action} on ${changed} with the stack approval policy`, () => {
        const needsApproval =
          stack === "alchemy/hosti"
            ? !["update", "noop"].includes(action)
            : ["replace", "delete", "orphaned"].includes(action);
        for (const approval of [undefined, "false", "true"]) {
          const result = runGate(stack, names, changed, action, approval);
          const accepted = !needsApproval || approval === "true";
          assert.equal(result.status, accepted ? 0 : 1, `approval=${approval}: ${result.stderr}`);
          assert.equal(result.stdout, accepted ? result.expected : "");
          assert.equal(result.stderr, accepted ? "" : "Plan requires destructive approval\n");
          assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_PLAN_MARKER/);
        }
      });
    }
  }
}
