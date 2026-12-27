import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { looseSpecs } from "../scripts/rules/pins.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: repo });
const APP_CSS = "apps/web/src/app/_styles/grid.css";
const LANDING_CSS = "landing/styles/landing.css";

const BAD = [
  ["repo/comment-discipline", "apps/web/src/server/x.ts", "// A top-level note.\nlet a = 1;\n"],
  ["repo/no-broken-relative-links", "README.md", "[gone](./no-such-file.md)\n"],
  ["repo/design-no-raw-color", APP_CSS, ".a {\n  color: #123456;\n}\n"],
  ["repo/design-no-raw-color", LANDING_CSS, ".a {\n  color: #123456;\n}\n"],
  ["repo/design-no-unknown-token", APP_CSS, ".a {\n  color: var(--no-such-token);\n}\n"],
  ["repo/design-no-unknown-token", LANDING_CSS, ".a {\n  color: var(--no-such-token);\n}\n"],
  ["repo/design-scale-value", APP_CSS, ".a {\n  border-radius: 7px;\n}\n"],
  ["repo/design-no-raw-color-literal", "apps/web/src/server/x.ts", 'export const a = "#123456";\n'],
];

const ALLOWED = [
  ["apps/web/src/server/x.ts", "export function f() {\n  // Why.\n  return 1;\n}\n"],
  ["apps/web/src/server/serving/respond.ts", 'export const a = "#123456";\n'],
  [APP_CSS, ".a {\n  color: rgba(43, 49, 51, 0.24);\n  border-radius: 6px;\n}\n"],
  [LANDING_CSS, ".a {\n  height: var(--bar);\n}\n"],
];

const rulesFor = async (filePath, code) => {
  const [result] = await eslint.lintText(code, { filePath: path.join(repo, filePath) });
  return result.messages.map(({ ruleId }) => ruleId);
};

test("each local ESLint rule refuses a bad example", async () => {
  for (const [rule, file, code] of BAD) assert.deepEqual(await rulesFor(file, code), [rule], file);
});

test("the named exceptions still pass", async () => {
  for (const [file, code] of ALLOWED) assert.deepEqual(await rulesFor(file, code), [], file);
});

test("pins refuses ranges, tags and loose workspace specs", () => {
  const dependencies = { a: "^1.0.0", b: "latest", c: "workspace:*", d: "1.0.0" };
  assert.deepEqual(looseSpecs({ dependencies, packageManager: "pnpm@12" }), [
    "dependencies.a: ^1.0.0",
    "dependencies.b: latest",
    "dependencies.c: workspace:*",
    "packageManager: pnpm@12",
  ]);
});

test("comments refuses a stacked comment in a shell script", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "local-rules-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  const script = path.join(repo, "scripts/rules/comments.mjs");
  const run = () => spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
  execFileSync("git", ["init", "--quiet"], { cwd, env });
  mkdirSync(path.join(cwd, "bin"));
  writeFileSync(path.join(cwd, "bin/a.sh"), "#!/bin/sh\nset -e\n# Why.\necho a\n");
  assert.equal(run().status, 0);
  writeFileSync(path.join(cwd, "bin/a.sh"), "#!/bin/sh\nset -e\n# One.\n# Two.\necho a\n");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^bin\/a\.sh:3: Rework this comment/u);
});

test("no tool config or lockfile names the House Rules package", () => {
  for (const file of [
    ".dependency-cruiser.cjs",
    "biome.json",
    "eslint.config.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
  ])
    assert.doesNotMatch(readFileSync(path.join(repo, file), "utf8"), /house-rules/u, file);
});
