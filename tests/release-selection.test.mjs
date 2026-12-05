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

const fixtureEnv = (env = {}) =>
  Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(([key]) => !key.startsWith("GIT_")),
  );

const command = (cwd, script, env = {}) =>
  exec("bash", [path.join(root, "scripts", script)], { cwd, env: fixtureEnv(env) });

const git = (cwd, ...args) => exec("git", args, { cwd, env: fixtureEnv() });

const fixture = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-release-selection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remote.git");
  const repo = path.join(dir, "repo");
  await git(dir, "init", "--bare", "--initial-branch=main", remote);
  await git(dir, "init", "--initial-branch=main", repo);
  await git(repo, "config", "user.name", "Release test");
  await git(repo, "config", "user.email", "release@example.invalid");
  fs.writeFileSync(path.join(repo, "app.txt"), "first\n");
  await git(repo, "add", "app.txt");
  await git(repo, "commit", "-m", "initial");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "origin", "main");
  const sha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  return { dir, repo, sha, remote };
};

const event = (dir, body) => {
  const file = path.join(dir, "event.json");
  if (body.workflow_run && !body.workflow_run.head_repository)
    body.workflow_run.head_repository = { full_name: "owner/repo" };
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
};

const baseEnv = (fixture, eventPath, outputPath, extra = {}) => ({
  GITHUB_OUTPUT: outputPath,
  GITHUB_EVENT_NAME: "workflow_run",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: fixture.sha,
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_EVENT_PATH: eventPath,
  ...extra,
});

describe("release target selection", () => {
  it("selects only the current main SHA from successful main push CI", async (t) => {
    const data = await fixture(t);
    const eventPath = event(data.dir, {
      workflow_run: {
        head_sha: data.sha,
        event: "push",
        head_branch: "main",
        conclusion: "success",
      },
    });
    const output = path.join(data.dir, "output");
    await command(data.repo, "release-target.sh", baseEnv(data, eventPath, output));
    const result = fs.readFileSync(output, "utf8");
    assert.match(result, new RegExp(`sha=${data.sha}`));
    assert.match(result, new RegExp(`sha12=${data.sha.slice(0, 12)}`));
    assert.match(result, /skip=false/);
  });

  it("rejects stale workflow runs and unsuccessful or non-push CI without exposing event data", async (t) => {
    const data = await fixture(t);
    const cases = [
      { head_sha: "a".repeat(40), event: "push", head_branch: "main", conclusion: "success" },
      { head_sha: data.sha, event: "pull_request", head_branch: "main", conclusion: "success" },
      { head_sha: data.sha, event: "push", head_branch: "main", conclusion: "failure" },
      {
        head_sha: data.sha,
        event: "push",
        head_branch: "main",
        conclusion: "success",
        head_repository: { full_name: "fork/repo" },
      },
    ];
    for (const payload of cases) {
      const output = path.join(data.dir, `output-${Math.random()}`);
      const eventPath = event(data.dir, { workflow_run: payload });
      await assert.rejects(
        command(data.repo, "release-target.sh", baseEnv(data, eventPath, output)),
        (error) => {
          assert.doesNotMatch(error.stderr, /secret|token|hostname/i);
          return error.code === 1;
        },
      );
    }
  });

  it("skips a docs-only target and a target that already has an app release tag", async (t) => {
    const data = await fixture(t);
    await git(data.repo, "tag", "v0.1.0", data.sha);
    await git(data.repo, "push", "origin", "v0.1.0");
    fs.mkdirSync(path.join(data.repo, "docs"));
    fs.writeFileSync(path.join(data.repo, "docs", "release.md"), "docs\n");
    await git(data.repo, "add", "docs/release.md");
    await git(data.repo, "commit", "-m", "docs");
    await git(data.repo, "push", "origin", "main");
    const sha = (await git(data.repo, "rev-parse", "HEAD")).stdout.trim();
    const dataNow = { ...data, sha };
    const eventPath = event(data.dir, {
      workflow_run: { head_sha: sha, event: "push", head_branch: "main", conclusion: "success" },
    });
    const output = path.join(data.dir, "output");
    await command(data.repo, "release-target.sh", baseEnv(dataNow, eventPath, output));
    assert.match(fs.readFileSync(output, "utf8"), /skip=true\nreason=docs-only/);
    fs.writeFileSync(path.join(data.repo, "app.txt"), "second\n");
    await git(data.repo, "add", "app.txt");
    await git(data.repo, "commit", "-m", "app change");
    await git(data.repo, "push", "origin", "main");
    const releaseSha = (await git(data.repo, "rev-parse", "HEAD")).stdout.trim();
    await git(data.repo, "tag", "v1.0.0", releaseSha);
    await git(data.repo, "push", "origin", "v1.0.0");
    const releaseEvent = event(data.dir, {
      workflow_run: {
        head_sha: releaseSha,
        event: "push",
        head_branch: "main",
        conclusion: "success",
      },
    });
    await command(
      data.repo,
      "release-target.sh",
      baseEnv({ ...data, sha: releaseSha }, releaseEvent, output),
    );
    assert.match(fs.readFileSync(output, "utf8"), /skip=true\nreason=release-exists/);
  });

  for (const recovery of [false, true]) {
    it(
      recovery
        ? "allows explicit recovery on a docs-only main tip"
        : "releases accumulated code changes followed by a docs tip",
      async (t) => {
        const data = await fixture(t);
        await git(data.repo, "tag", "v0.1.0", data.sha);
        await git(data.repo, "push", "origin", "v0.1.0");
        if (!recovery) {
          fs.writeFileSync(path.join(data.repo, "app.txt"), "unreleased code\n");
          await git(data.repo, "add", "app.txt");
          await git(data.repo, "commit", "-m", "code");
        }
        fs.writeFileSync(path.join(data.repo, "README.md"), "docs tip\n");
        await git(data.repo, "add", "README.md");
        await git(data.repo, "commit", "-m", "docs");
        await git(data.repo, "push", "origin", "main");
        const sha = (await git(data.repo, "rev-parse", "HEAD")).stdout.trim();
        const output = path.join(data.dir, "output");
        const eventPath = event(data.dir, {
          workflow_run: {
            head_sha: sha,
            event: "push",
            head_branch: "main",
            conclusion: "success",
          },
        });
        await command(
          data.repo,
          "release-target.sh",
          baseEnv(
            { ...data, sha },
            eventPath,
            output,
            recovery ? { GITHUB_EVENT_NAME: "workflow_dispatch", REDEPLOY: "v0.1.0" } : {},
          ),
        );
        assert.match(fs.readFileSync(output, "utf8"), /skip=false/);
      },
    );
  }

  it("requires the newest main push CI to finish successfully for the selected SHA", async (t) => {
    const data = await fixture(t);
    const bin = path.join(data.dir, "bin");
    fs.mkdirSync(bin);
    const gh = path.join(bin, "gh");
    fs.writeFileSync(gh, `#!/usr/bin/env bash\nprintf '%s' "$GH_RUNS"\n`);
    fs.chmodSync(gh, 0o755);
    const output = path.join(data.dir, "ci-output");
    const good = JSON.stringify({
      workflow_runs: [
        {
          name: "CI",
          event: "push",
          head_branch: "main",
          head_sha: data.sha,
          created_at: "2026-01-01",
          status: "completed",
          conclusion: "success",
        },
      ],
    });
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GH_RUNS: good,
      SHA: data.sha,
      GH_REPO: "owner/repo",
      GH_TOKEN: "stub",
      GITHUB_OUTPUT: output,
    };
    await command(data.repo, "release-ci-gate.sh", env);
    assert.match(fs.readFileSync(output, "utf8"), /ci=success/);
    env.GH_RUNS = good.replace('"conclusion":"success"', '"conclusion":"failure"');
    await assert.rejects(command(data.repo, "release-ci-gate.sh", env), { code: 1 });
    const older = JSON.parse(good).workflow_runs[0];
    for (const conclusion of ["failure", null]) {
      const newer = { ...older, created_at: "2026-01-02", conclusion };
      env.GH_RUNS = JSON.stringify({ workflow_runs: [newer, older] });
      await assert.rejects(command(data.repo, "release-ci-gate.sh", env), { code: 1 });
    }
  });

  it("increments reachable app tags and validates manual redeploy tags", async (t) => {
    const data = await fixture(t);
    await git(data.repo, "tag", "v1.4.2", data.sha);
    const output = path.join(data.dir, "version-output");
    await command(data.repo, "release-version.sh", {
      GITHUB_OUTPUT: output,
      BUMP: "minor",
      SHA: data.sha,
    });
    assert.match(fs.readFileSync(output, "utf8"), /version=v1\.5\.0/);
    const redeployOutput = path.join(data.dir, "redeploy-output");
    await command(data.repo, "release-version.sh", {
      GITHUB_OUTPUT: redeployOutput,
      BUMP: "patch",
      SHA: data.sha,
      REDEPLOY: "v1.4.2",
    });
    assert.match(fs.readFileSync(redeployOutput, "utf8"), new RegExp(`sha=${data.sha}`));
  });
});
