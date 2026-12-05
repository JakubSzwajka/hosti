import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execFile);

const command = (cwd, script, env = {}) =>
  exec("bash", [path.join(root, "scripts", script)], { cwd, env: { ...process.env, ...env } });

const fixture = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-release-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo: dir, sha: "1".repeat(40) };
};

const registry = (data) => {
  const bin = path.join(data.dir, "bin");
  fs.mkdirSync(bin);
  const state = path.join(data.dir, "registry.json");
  const repo = "ghcr.io/owner/hosti";
  const app = `${repo}:prod-sha-${data.sha.slice(0, 12)}`;
  const landing = `${repo}:landing-prod-sha-${data.sha.slice(0, 12)}`;
  const appDigest = `sha256:${"a".repeat(64)}`;
  const landingDigest = `sha256:${"b".repeat(64)}`;
  fs.writeFileSync(
    state,
    JSON.stringify({ images: { [app]: appDigest, [landing]: landingDigest }, calls: [] }),
  );
  const docker = path.join(bin, "docker");
  fs.writeFileSync(
    docker,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.REGISTRY_STATE, "utf8"));
state.calls.push(args);
const save = () => fs.writeFileSync(process.env.REGISTRY_STATE, JSON.stringify(state));
save();
if (args.slice(0, 2).join(" ") !== "buildx imagetools") process.exit(90);
if (args[2] === "inspect") {
  const ref = args.at(-1);
  const digest = state.images[ref];
  if (!digest) process.exit(9);
  process.stdout.write(JSON.stringify({ digest }));
} else if (args[2] === "create") {
  const ref = args[args.indexOf("--tag") + 1];
  const source = args.at(-1);
  const pinned = source.split("@")[1];
  const digest = pinned && Object.values(state.images).includes(pinned) ? pinned : state.images[source];
  if (!digest || ref === process.env.FAIL_RETAG) process.exit(9);
  state.images[ref] = args.includes("--prefer-index=false") ? digest : "sha256:" + "c".repeat(64);
  if (ref === process.env.CORRUPT_ALIAS) state.images[ref] = "sha256:" + "d".repeat(64);
  save();
} else process.exit(91);
`,
  );
  fs.chmodSync(docker, 0o755);
  return {
    repo,
    app,
    landing,
    appDigest,
    landingDigest,
    read: () => JSON.parse(fs.readFileSync(state, "utf8")),
    write: (value) => fs.writeFileSync(state, JSON.stringify(value)),
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      REGISTRY_STATE: state,
      VERSION: "v1.2.3",
      SHA: data.sha,
      SHA12: data.sha.slice(0, 12),
      IMAGE: app,
      LANDING_IMAGE: landing,
    },
  };
};

describe("release image promotion", () => {
  it("selects dry-run images without registry reads or writes", async (t) => {
    const data = fixture(t);
    const images = registry(data);
    const before = images.read();
    await command(data.repo, "release-image.sh", { ...images.env, DRY_RUN: "true" });
    assert.deepEqual(images.read(), before);
  });

  it("retags app, latest and landing with exactly the immutable source digests and no build", async (t) => {
    const data = fixture(t);
    const images = registry(data);
    await command(data.repo, "release-image.sh", images.env);
    const result = images.read();
    assert.equal(result.images[`${images.repo}:v1.2.3`], images.appDigest);
    assert.equal(result.images[`${images.repo}:latest`], images.appDigest);
    assert.equal(result.images[`${images.repo}:landing-v1.2.3`], images.landingDigest);
    assert.equal(result.calls.filter((args) => args[2] === "create").length, 3);
    assert.ok(result.calls.every((args) => args.slice(0, 2).join(" ") === "buildx imagetools"));
  });

  it("checks both immutable images before writing any release tags", async (t) => {
    const data = fixture(t);
    const images = registry(data);
    const initial = images.read();
    delete initial.images[images.landing];
    images.write(initial);
    await assert.rejects(command(data.repo, "release-image.sh", images.env));
    assert.equal(images.read().calls.filter((args) => args[2] === "create").length, 0);
  });

  it("stops before latest and GitHub release when landing retag fails", async (t) => {
    const data = fixture(t);
    const images = registry(data);
    const marker = path.join(data.dir, "release-created");
    await assert.rejects(
      exec(
        "bash",
        [
          "-e",
          "-c",
          `bash "${path.join(root, "scripts/release-image.sh")}" && touch "$RELEASE_MARKER"`,
        ],
        {
          env: {
            ...process.env,
            ...images.env,
            RELEASE_MARKER: marker,
            FAIL_RETAG: `${images.repo}:landing-v1.2.3`,
          },
        },
      ),
    );
    assert.equal(images.read().images[`${images.repo}:latest`], undefined);
    assert.equal(fs.existsSync(marker), false);
  });

  for (const alias of ["v1.2.3", "landing-v1.2.3", "latest"]) {
    it(`refuses a ${alias} alias whose digest differs from its immutable source`, async (t) => {
      const data = fixture(t);
      const images = registry(data);
      const marker = path.join(data.dir, "release-created");
      await assert.rejects(
        exec(
          "bash",
          [
            "-e",
            "-c",
            `bash "${path.join(root, "scripts/release-image.sh")}" && touch "$RELEASE_MARKER"`,
          ],
          {
            env: {
              ...process.env,
              ...images.env,
              RELEASE_MARKER: marker,
              CORRUPT_ALIAS: `${images.repo}:${alias}`,
            },
          },
        ),
      );
      assert.equal(fs.existsSync(marker), false);
    });
  }

  it("verifies the actual landing recovery alias without retagging", async (t) => {
    const data = fixture(t);
    const images = registry(data);
    const env = {
      ...images.env,
      REDEPLOY: "v1.2.3",
      LANDING_IMAGE: `${images.repo}:landing-v1.2.3`,
    };
    for (const status of ["missing", "mismatch", "matching", "missing-source"]) {
      const state = images.read();
      state.calls = [];
      state.images[images.landing] = images.landingDigest;
      delete state.images[env.LANDING_IMAGE];
      if (status !== "missing")
        state.images[env.LANDING_IMAGE] =
          status === "mismatch" ? images.appDigest : images.landingDigest;
      if (status === "missing-source") delete state.images[images.landing];
      images.write(state);
      if (status === "matching") await command(data.repo, "release-image.sh", env);
      else await assert.rejects(command(data.repo, "release-image.sh", env));
      assert.ok(images.read().calls.every((args) => args[2] === "inspect"));
    }
  });
});
