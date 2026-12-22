import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gitVariables = new Set(
  execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n"),
);
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !gitVariables.has(name)),
);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-backup-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...gitEnv,
    GIT_AUTHOR_NAME: "Backup test",
    GIT_AUTHOR_EMAIL: "backup@example.invalid",
    GIT_COMMITTER_NAME: "Backup test",
    GIT_COMMITTER_EMAIL: "backup@example.invalid",
    RUNNER_TEMP: root,
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  fs.mkdirSync(path.join(root, "scripts"));
  for (const name of ["release-backup-if-needed.sh", "release-schema-paths.txt"]) {
    fs.copyFileSync(path.join(repo, "scripts", name), path.join(root, "scripts", name));
  }
  fs.writeFileSync(path.join(root, "scripts/release-backup.sh"), 'printf "backup-called\\n"\n');
  git("init", "--quiet");
  git(
    "add",
    "--",
    "scripts/release-backup-if-needed.sh",
    "scripts/release-schema-paths.txt",
    "scripts/release-backup.sh",
  );
  git("commit", "--quiet", "-m", "baseline");
  const live = git("rev-parse", "HEAD");
  const state = path.join(root, "release-state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "live_sha"), live);
  return {
    live,
    change(file) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.appendFileSync(path.join(root, file), ":\n");
      git("add", "--", file);
      git("commit", "--quiet", "-m", "change");
      return git("rev-parse", "HEAD");
    },
    run(extra = {}) {
      return spawnSync("bash", ["scripts/release-backup-if-needed.sh"], {
        cwd: root,
        env: { ...env, SHA: git("rev-parse", "HEAD"), ...extra },
        encoding: "utf8",
      });
    },
    forgetLive(value = "f".repeat(40)) {
      fs.writeFileSync(path.join(state, "live_sha"), value);
    },
  };
}

describe("pre-deploy backup policy", () => {
  for (const scenario of [
    {
      name: "auto without schema changes",
      file: "apps/web/src/app/page.tsx",
      effective: "never",
      reason: "no-schema-change",
    },
    {
      name: "auto with schema changes",
      file: "packages/catalog/schema.sql",
      effective: "always",
      reason: "schema-change",
    },
    {
      name: "always without schema changes",
      mode: "always",
      effective: "always",
      reason: "explicit",
    },
    {
      name: "never with schema changes",
      mode: "never",
      file: "packages/catalog/schema.sql",
      effective: "never",
      reason: "explicit",
    },
    {
      name: "auto with an unknown live commit",
      unknown: true,
      effective: "always",
      reason: "unknown-live-commit",
    },
    {
      name: "auto with a missing live commit",
      missing: true,
      effective: "always",
      reason: "unknown-live-commit",
    },
    {
      name: "never with an unknown live commit",
      mode: "never",
      unknown: true,
      effective: "never",
      reason: "explicit",
    },
    {
      name: "auto redeploy",
      extra: { REDEPLOY: "v1.2.3" },
      effective: "always",
      reason: "recovery-or-force",
    },
    {
      name: "auto destructive override",
      extra: { ALLOW_DESTRUCTIVE: "true" },
      effective: "always",
      reason: "recovery-or-force",
    },
    {
      name: "auto forced profile",
      extra: { RELEASE_PROFILE: "recovery" },
      effective: "always",
      reason: "recovery-or-force",
    },
    {
      name: "explicit never during recovery",
      mode: "never",
      extra: { REDEPLOY: "v1.2.3", ALLOW_DESTRUCTIVE: "true", RELEASE_PROFILE: "recovery" },
      effective: "never",
      reason: "explicit",
    },
    {
      name: "auto with an unknown release commit",
      extra: { SHA: "e".repeat(40) },
      effective: "always",
      reason: "unknown-release-commit",
    },
    ...[
      "packages/catalog/package.json",
      "pnpm-lock.yaml",
      "apps/web/Dockerfile",
      "alchemy/hosti/alchemy.run.ts",
      "apps/web/src/server/config.ts",
      "apps/web/src/server/runtime.ts",
      "packages/catalog/src/catalog/catalog.ts",
      "packages/catalog/src/writer/writer-core.ts",
      "packages/catalog/src/catalog/catalog-write-operations.ts",
      "apps/web/package.json",
      "apps/web/scripts/new-token.mjs",
      "packages/bundles/src/sharing/sharing.ts",
      "packages/identity/src/push-tokens/push-tokens.ts",
      "packages/identity/src/scopes/scopes.ts",
      ".env.schema",
      "docker-compose.yml",
      "alchemy/hosti/runtime.mjs",
      "scripts/release-backup.sh",
      "apps/web/next.config.ts",
      "pnpm-workspace.yaml",
      "packages/catalog/src/writer/writer-lease.ts",
      "packages/catalog/src/writer/writer.ts",
      "apps/web/src/server/node-writer-state.ts",
    ].map((file) => ({
      name: `auto with database-sensitive changes to ${file}`,
      file,
      effective: "always",
      reason: "schema-change",
    })),
  ]) {
    it(scenario.name, (t) => {
      const setup = fixture(t);
      if (scenario.file) {
        assert.ok(fs.statSync(path.join(repo, scenario.file)).isFile());
        setup.change(scenario.file);
      }
      if (scenario.unknown) setup.forgetLive();
      if (scenario.missing) setup.forgetLive("");
      const result = setup.run({ BACKUP_MODE: scenario.mode ?? "auto", ...scenario.extra });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        `Backup mode=${scenario.mode ?? "auto"} effective=${scenario.effective} reason=${scenario.reason}\n${scenario.effective === "always" ? "backup-called\n" : ""}`,
      );
    });
  }

  it("compares the whole release range rather than only the newest commit", (t) => {
    const setup = fixture(t);
    setup.change("packages/catalog/schema.sql");
    setup.change("apps/web/src/app/page.tsx");
    const result = setup.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /effective=always reason=schema-change\nbackup-called/);
  });

  it("rejects an invalid mode without logging the input", (t) => {
    const result = fixture(t).run({ BACKUP_MODE: "private-value" });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "Backup mode refused\n");
    assert.equal(result.stdout, "");
  });

  it("covers production schema and startup migration owners plus future migration files", (t) => {
    const files = execFileSync("git", ["ls-files", "packages/catalog"], {
      cwd: repo,
      env: gitEnv,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter((file) => !file.includes("/tests/") && /\.(sql|mjs|ts)$/.test(file))
      .filter((file) =>
        /CREATE TABLE|ALTER TABLE|yield\* openDatabaseAt\(/.test(
          fs.readFileSync(path.join(repo, file), "utf8"),
        ),
      );
    assert.ok(files.length > 0);
    for (const file of [...files, "packages/catalog/migrations/next.sql"]) {
      const setup = fixture(t);
      setup.change(file);
      const result = setup.run();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /effective=always reason=schema-change\nbackup-called/, file);
    }
  });
});
