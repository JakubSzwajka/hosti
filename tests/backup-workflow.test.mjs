import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const workflow = read(".github/workflows/backup.yml");
const release = read(".github/workflows/release-create.yml");
const steps = workflow.split("\n      - ").slice(1);
const releaseSteps = release.split("\n      - ").slice(1);
const secrets = (step) =>
  [...step.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]).sort();
const stepFor = (operation, candidates = steps) => {
  const step = candidates.find((candidate) => candidate.includes(operation));
  assert.ok(step, operation);
  return step;
};

describe("nightly SQLite backup workflow", () => {
  it("runs daily or manually on main in prod without sharing release concurrency", () => {
    const cron = workflow.match(/cron: "(\d+) (\d+) \* \* \*"/);
    assert.ok(cron);
    assert.ok(Number(cron[1]) < 60 && Number(cron[2]) < 24);
    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /environment: prod/);
    assert.match(workflow, /runs-on: ubuntu-24\.04/);
    assert.match(workflow, /permissions:\n {2}contents: read/);
    const group = workflow.match(/^ {2}group: (.+)$/m)?.[1];
    assert.ok(group);
    assert.notEqual(group, release.match(/^ {2}group: (.+)$/m)?.[1]);
    assert.match(workflow, /cancel-in-progress: false/);
  });

  it("hydrates the same private transport and contexts before capturing the source and backing up", () => {
    const operations = [
      "bun install --frozen-lockfile",
      "bash scripts/release-install-age.sh",
      "tailscale/github-action@",
      "bash scripts/release-connect.sh",
      "bash scripts/deploy-contexts.sh",
      "bash scripts/release-backup-source.sh",
      "bash scripts/release-backup.sh",
    ];
    const positions = operations.map((operation) => workflow.indexOf(operation));
    assert.ok(positions.every((position) => position >= 0));
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
    for (const action of ["actions/checkout@", "oven-sh/setup-bun@", "tailscale/github-action@"]) {
      const value = new RegExp(`${action}([0-9a-f]{40})`);
      assert.equal(
        stepFor(action).match(value)?.[1],
        stepFor(action, releaseSteps).match(value)?.[1],
      );
    }
    assert.match(stepFor("tailscale/github-action@"), /tags: tag:ci-deploy/);
    for (const directory of ["alchemy/hosti", "alchemy/landing"]) {
      assert.ok(
        steps.some(
          (step) =>
            step.includes(`working-directory: ${directory}`) &&
            step.includes("bun install --frozen-lockfile"),
        ),
      );
    }
    const contexts = stepFor("bash scripts/deploy-contexts.sh");
    assert.match(contexts, /HOSTI_IMAGE: ghcr\.io\/jakubszwajka\/hosti:latest/);
    assert.match(contexts, /LANDING_VERSION: v0\.0\.0/);
    assert.match(contexts, /LANDING_HOST: hosti\.kubaszwajka\.com/);
    assert.equal(
      stepFor("name: Install age"),
      "name: Install age\n        timeout-minutes: 4\n        run: bash scripts/release-install-age.sh",
    );
    assert.doesNotMatch(workflow, /apt-get/);
  });

  it("scopes credentials to their existing operations and runs no deploy commands", () => {
    assert.doesNotMatch(workflow.slice(0, workflow.indexOf("    steps:")), /secrets\./);
    const shared = [
      "tailscale/github-action@",
      "bash scripts/release-connect.sh",
      "bash scripts/deploy-contexts.sh",
    ];
    for (const operation of shared) {
      assert.deepEqual(
        secrets(stepFor(operation)),
        secrets(stepFor(operation, releaseSteps)),
        operation,
      );
    }
    const backupSecrets = secrets(
      stepFor("exec bash scripts/release-deploy.sh", releaseSteps),
    ).filter((name) => name.startsWith("BACKUP_"));
    assert.deepEqual(secrets(stepFor("bash scripts/release-backup.sh")), backupSecrets);
    const permittedRuns = new Set([
      "bun install --frozen-lockfile",
      "bash scripts/release-install-age.sh",
      "bash scripts/release-connect.sh",
      "bash scripts/deploy-contexts.sh",
      "bash scripts/release-backup-source.sh",
      "bash scripts/release-backup.sh",
    ]);
    for (const step of steps) {
      const operation = step.match(/^ {8}run: (.+)$/m)?.[1];
      if (operation) {
        assert.ok(permittedRuns.has(operation), operation);
      }
      if (
        !shared.some((operation) => step.includes(operation)) &&
        !step.includes("bash scripts/release-backup.sh")
      ) {
        assert.deepEqual(secrets(step), []);
      }
      assert.match(step, /^ {8}timeout-minutes: [1-9][0-9]*$/m);
    }
  });
});
