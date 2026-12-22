import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = createRequire(import.meta.url)(path.join(repo, ".dependency-cruiser.cjs"));
const RULE = "tests-do-not-import-package-internals";
const TEST_VISIBLE_MODULES = ["packages/identity/src/agent-connections/agent-connections.ts"];
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;
const NOT_A_CANDIDATE =
  /\/src\/(?:.*\/)?(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$|\/src\/adapters\//u;
const RE_EXPORT =
  /export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*["'](\.{1,2}\/[^"']+)["']/gu;

const privateRule = config.forbidden.find((rule) => rule.name === RULE);
const listedPattern = /^\^packages\/\(\?:(.*)\)\$$/u.exec(privateRule?.to?.path ?? "");
const listed = (listedPattern?.[1] ?? "")
  .split("|")
  .filter(Boolean)
  .map((entry) => `packages/${entry.replaceAll("[.]", ".")}`);

const packageSources = (pkg) =>
  fs
    .readdirSync(path.join(repo, "packages", pkg, "src"), { recursive: true })
    .map((file) => `packages/${pkg}/src/${file.split(path.sep).join("/")}`)
    .filter((file) => fs.statSync(path.join(repo, file)).isFile() && SOURCE_FILE.test(file));

function resolveSpecifier(from, specifier) {
  const base = path.posix.join(path.posix.dirname(from), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.jsx`,
  ];
  if (base.endsWith(".js")) candidates.push(`${base.slice(0, -3)}.ts`);
  candidates.push(`${base}/index.ts`);
  const found = candidates.find((file) => fs.existsSync(path.join(repo, file)));
  assert.ok(found, `${from} re-exports ${specifier}, which does not resolve`);
  return found;
}

function publicModules(pkg) {
  const seen = new Set();
  const queue = [`packages/${pkg}/src/index.ts`];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !fs.existsSync(path.join(repo, file))) continue;
    seen.add(file);
    for (const [, specifier] of fs.readFileSync(path.join(repo, file), "utf8").matchAll(RE_EXPORT))
      queue.push(resolveSpecifier(file, specifier));
  }
  return seen;
}

const packages = fs
  .readdirSync(path.join(repo, "packages"), { withFileTypes: true })
  .filter(
    (entry) => entry.isDirectory() && fs.existsSync(path.join(repo, "packages", entry.name, "src")),
  )
  .map((entry) => entry.name);

const unexported = packages.flatMap((pkg) => {
  const exported = publicModules(pkg);
  return packageSources(pkg).filter(
    (file) => !exported.has(file) && !NOT_A_CANDIDATE.test(file) && !DECLARATION_FILE.test(file),
  );
});

test(`${RULE} lists its modules in the shape this test reads`, () => {
  assert.ok(privateRule, `.dependency-cruiser.cjs has no ${RULE} rule`);
  assert.equal(privateRule.severity, "error");
  assert.ok(listedPattern, `${RULE} to.path is not ^packages/(?:…)$: ${privateRule.to.path}`);
  assert.ok(listed.length > 0);
});

test("every package module that src/index.ts does not re-export is classified", () => {
  const missing = unexported.filter(
    (file) => !listed.includes(file) && !TEST_VISIBLE_MODULES.includes(file),
  );
  assert.deepEqual(
    missing,
    [],
    `Add these modules to PACKAGE_PRIVATE_MODULES in .dependency-cruiser.cjs, or to TEST_VISIBLE_MODULES in ${path.relative(repo, fileURLToPath(import.meta.url))} if tests must import them directly`,
  );
});

test("every package-private module exists and the rule matches it", () => {
  const pattern = new RegExp(privateRule.to.path, "u");
  for (const file of listed) {
    assert.ok(fs.existsSync(path.join(repo, file)), `${file} is listed but does not exist`);
    assert.ok(pattern.test(file), `${RULE} does not match ${file}`);
    assert.ok(!TEST_VISIBLE_MODULES.includes(file), `${file} is both private and test-visible`);
  }
});

test("every test-visible module exists and is not re-exported by its package", () => {
  for (const file of TEST_VISIBLE_MODULES) {
    assert.ok(fs.existsSync(path.join(repo, file)), `${file} is listed but does not exist`);
    assert.ok(unexported.includes(file), `${file} is public; remove it from TEST_VISIBLE_MODULES`);
  }
});
