import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const replicas = (count) =>
  `echo '[{"Spec":{"Mode":{"Replicated":{"Replicas":${count}}}}}]'; exit 0`;
const refused = (message) => `echo '[]'; echo '${message}' >&2; exit 1`;

const preflight = ({ legacy, running = "" }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-preflight-"));
  try {
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/usr/bin/env bash
case "$*" in
  *"service inspect legacy") ${legacy} ;;
  *ControlAvailable*) echo true ;;
  *NodeID*) echo node ;;
  *" ps "*) echo "${running}" ;;
  *"volume inspect hosti-data") echo '[{"Name":"hosti-data","Driver":"local"}]' ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    return spawnSync("bash", [path.join(root, "scripts/release-preflight.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RELEASE_STATE_DIR: path.join(dir, "state"),
        DOKPLOY_HOSTI_SERVICE: "legacy",
        HOSTI_NODE_ID: "node",
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("Release preflight of the legacy service", () => {
  it("passes when the service is absent or has no replicas", () => {
    for (const legacy of [refused("no such service: legacy"), replicas(0)]) {
      const result = preflight({ legacy });

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Release preflight passed/);
    }
  });

  it("refuses when the manager cannot answer", () => {
    for (const message of [
      "Cannot connect to the Docker daemon at ssh://manager. Is the docker daemon running?",
      "error during connect: ssh: Could not resolve hostname manager",
      "",
    ]) {
      const result = preflight({ legacy: refused(message) });

      assert.equal(result.status, 1, message);
      assert.match(result.stderr, /Legacy service preflight failed/);
    }
  });

  it("refuses when the service has replicas or its containers still run", () => {
    const active = preflight({ legacy: replicas(1) });
    assert.equal(active.status, 1);
    assert.match(active.stderr, /Legacy service still has replicas/);

    const orphaned = preflight({
      legacy: refused("no such service: legacy"),
      running: "container",
    });
    assert.equal(orphaned.status, 1);
    assert.match(orphaned.stderr, /Worker has running containers/);
  });
});
