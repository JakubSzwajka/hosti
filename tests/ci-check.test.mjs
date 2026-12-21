import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(root, "scripts/ci/check.mjs");
const turbo = path.join(root, "node_modules/turbo/bin/turbo");

const fixture = (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "hosti-ci-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const fixtureEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env: fixtureEnv });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
  };
  const commit = (files) => {
    git("add", "--", ...files);
    git("-c", "user.name=CI test", "-c", "user.email=ci@example.test", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const initial = {
    "package.json": JSON.stringify({ name: "scope-fixture", packageManager: "pnpm@12.5.1" }),
    "pnpm-workspace.yaml": 'packages: ["apps/*", "packages/*"]\n',
    "turbo.json": JSON.stringify({ tasks: { typecheck: {}, test: {} } }),
    "packages/shared/package.json": JSON.stringify({ name: "@fixture/shared", version: "1.0.0" }),
    "apps/web/package.json": JSON.stringify({
      name: "@fixture/web",
      version: "1.0.0",
      dependencies: { "@fixture/shared": "workspace:1.0.0" },
    }),
    "apps/cli/package.json": JSON.stringify({ name: "@fixture/cli", version: "1.0.0" }),
    "packages/shared/src/index.ts": "export const value = 1;\n",
    "docs/guide.md": "Guide\n",
  };
  for (const [file, content] of Object.entries(initial)) write(file, content);
  const base = commit(Object.keys(initial));
  const log = path.join(cwd, "calls.jsonl");
  write(
    "bin/pnpm",
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes(process.env.FAIL_COMMAND)) process.exit(7);
if (args[0] === "exec" && args[1] === "turbo" && args[2] === "ls") {
  const result = spawnSync(process.execPath, [${JSON.stringify(turbo)}, ...args.slice(2)], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
process.exit(0);
`,
  );
  chmodSync(path.join(cwd, "bin/pnpm"), 0o755);
  const run = (phase, env = {}) => {
    writeFileSync(log, "");
    const result = spawnSync(process.execPath, [script, phase, env.CHECK_BASE ?? base], {
      cwd,
      encoding: "utf8",
      env: { ...fixtureEnv, PATH: `${cwd}/bin:${fixtureEnv.PATH}`, CHECK_BASE: base, ...env },
    });
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { ...result, calls };
  };
  return { write, commit, run, base, cwd };
};

test("shared changes check dependents and test only the affected graph", (t) => {
  const repo = fixture(t);
  repo.write("packages/shared/src/index.ts", "export const value = 2;\n");
  repo.commit(["packages/shared/src/index.ts"]);
  const checked = repo.run("check");
  assert.equal(checked.status, 0, checked.stderr);
  const lint = checked.calls.find((args) => args[1] === "eslint");
  const biome = checked.calls.findIndex((args) => args[1] === "biome");
  assert.deepEqual(checked.calls[biome - 1], ["exec", "house-rules-comments"]);
  assert.ok(lint.includes("packages/shared"), JSON.stringify(checked.calls));
  assert.ok(lint.includes("apps/web"), JSON.stringify(checked.calls));
  assert.ok(!lint.includes("apps/cli"));
  assert.deepEqual(checked.calls.at(-2), [
    "exec",
    "turbo",
    "run",
    "typecheck",
    `--filter=...[${repo.base}]`,
  ]);
  const tested = repo.run("test");
  assert.equal(tested.status, 0, tested.stderr);
  assert.deepEqual(tested.calls, [
    ["exec", "node", "--test", "tests/**/*.test.mjs"],
    ["exec", "turbo", "run", "test", `--filter=...[${repo.base}]`],
  ]);
});

test("global inputs run the complete check, test and build commands", (t) => {
  const repo = fixture(t);
  for (const file of [
    "pnpm-lock.yaml",
    "eslint.config.mjs",
    ".github/workflows/ci.yml",
    "scripts/ci/check.mjs",
  ]) {
    repo.write(file, "changed\n");
    repo.commit([file]);
    for (const phase of ["check", "test", "build"]) {
      const result = repo.run(phase);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.calls, [[phase]]);
    }
  }
});

test("published skill changes run the web's dependent tests", (t) => {
  const repo = fixture(t);
  repo.write("skills/hosti-publish/SKILL.md", "Changed install command\n");
  repo.commit(["skills/hosti-publish/SKILL.md"]);
  const result = repo.run("test");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [["test"]]);
});

test("landing Markdown changes run root preview tests", (t) => {
  const repo = fixture(t);
  repo.write("landing/README.md", "Changed render command\n");
  repo.commit(["landing/README.md"]);
  const result = repo.run("test");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [["exec", "node", "--test", "tests/**/*.test.mjs"]]);
});

test("landing token changes lint all landing consumers", (t) => {
  const repo = fixture(t);
  repo.write("landing/styles/tokens.css", ":root {}\n");
  repo.commit(["landing/styles/tokens.css"]);
  const result = repo.run("check");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.find((args) => args[1] === "eslint").includes("landing"));
});

test("deleted Markdown checks unchanged inbound links", (t) => {
  const repo = fixture(t);
  rmSync(path.join(repo.cwd, "docs/guide.md"));
  repo.commit(["docs/guide.md"]);
  const result = repo.run("check");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.find((args) => args[1] === "eslint")?.includes("**/*.md"));
});

test("missing history and main runs fall back to complete validation", (t) => {
  const repo = fixture(t);
  for (const base of ["", "0123456789abcdef0123456789abcdef01234567"]) {
    for (const phase of ["check", "test", "build"]) {
      const result = repo.run(phase, { CHECK_BASE: base });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.calls, [[phase]]);
    }
  }
});

test("documentation changes lint live files without running source tests", (t) => {
  const repo = fixture(t);
  repo.write("docs/guide.md", "Updated guide\n");
  repo.commit(["docs/guide.md"]);
  const checked = repo.run("check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(checked.calls, [
    ["exec", "house-rules-comments"],
    ["exec", "biome", "ci", "--no-errors-on-unmatched", "--", "docs/guide.md"],
    ["exec", "eslint", "--no-warn-ignored", "--", "docs/guide.md", "**/*.md"],
  ]);
  assert.deepEqual(repo.run("test").calls, []);
});

test("deleted global inputs still force full validation", (t) => {
  const repo = fixture(t);
  rmSync(path.join(repo.cwd, "pnpm-workspace.yaml"));
  repo.commit(["pnpm-workspace.yaml"]);
  assert.deepEqual(repo.run("check").calls, [["check"]]);
  assert.deepEqual(repo.run("test").calls, [["test"]]);
});

test("web dependency changes build the affected web app", (t) => {
  const repo = fixture(t);
  repo.write("packages/shared/src/index.ts", "export const value = 2;\n");
  repo.commit(["packages/shared/src/index.ts"]);
  const result = repo.run("build");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.at(-1), ["build"]);
});

test("CLI-only changes skip the web build", (t) => {
  const repo = fixture(t);
  repo.write("apps/cli/src/index.ts", "export const cli = true;\n");
  repo.commit(["apps/cli/src/index.ts"]);
  const result = repo.run("build");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.match(result.stdout, /build skipped, web unaffected/u);
});

test("failed affected discovery runs full validation and builds", (t) => {
  const repo = fixture(t);
  repo.write("apps/cli/src/index.ts", "export const cli = true;\n");
  repo.commit(["apps/cli/src/index.ts"]);
  for (const phase of ["check", "build"]) {
    const result = repo.run(phase, { FAIL_COMMAND: "ls" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.at(-1), [phase]);
  }
});

test("a failed check command fails the CI entry point", (t) => {
  const repo = fixture(t);
  const result = repo.run("check", { CHECK_BASE: "", FAIL_COMMAND: "check" });
  assert.equal(result.status, 7);
});
