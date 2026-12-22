import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const phase = process.argv[2];
if (!["check", "test", "build"].includes(phase))
  throw new Error("usage: node scripts/ci/check.mjs <check|test|build> [base-sha]");

const base = process.argv[3];
const diff = base
  ? spawnSync("git", ["diff", "--no-renames", "--name-only", "-z", `${base}...HEAD`], {
      encoding: "utf8",
    })
  : null;
const changed = diff?.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null;
const workspace = /^(apps|packages)\/[^/]+\//u;
const documentation = (file) => /^docs\/.*\.md$/u.test(file);
const filesOnly = (file) => documentation(file) || file.startsWith("landing/");
let full = changed === null || changed.some((file) => !workspace.test(file) && !filesOnly(file));
const workspacesChanged = changed?.some((file) => workspace.test(file)) ?? false;
const sourceChanged = changed?.some((file) => !documentation(file)) ?? true;
const filter = `--filter=...[${base}]`;
const affectedPaths = changed?.some((file) => file.startsWith("landing/")) ? ["landing"] : [];
if (!full && workspacesChanged && phase !== "test") {
  const result = spawnSync("pnpm", ["exec", "turbo", "ls", filter, "--output=json"], {
    encoding: "utf8",
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
  });
  try {
    if (result.status !== 0) throw new Error("affected workspace lookup failed");
    affectedPaths.push(...JSON.parse(result.stdout).packages.items.map((item) => item.path));
  } catch {
    full = true;
  }
}

const run = (...args) => {
  console.log(`ci: pnpm ${args.join(" ")}`);
  const result = spawnSync("pnpm", args, {
    stdio: "inherit",
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

console.log(`ci: ${phase}, scope ${full ? "full" : "affected"}`);
if (full) {
  run(phase);
} else if (phase === "check") {
  const files = [
    ...affectedPaths.filter((dir) => existsSync(dir)),
    ...changed.filter(
      (file) => existsSync(file) && !affectedPaths.some((dir) => file.startsWith(`${dir}/`)),
    ),
  ];
  if (files.length > 0) {
    run("exec", "house-rules-comments");
    run("exec", "biome", "ci", "--no-errors-on-unmatched", "--", ...files);
  }
  if (changed.length > 0) run("exec", "eslint", "--no-warn-ignored", "--", ...files, "**/*.md");
  if (workspacesChanged) {
    run("pins");
    run("env:check");
    run("exec", "turbo", "run", "typecheck", filter);
    run("check:deps");
  }
} else if (phase === "build") {
  if (affectedPaths.includes("apps/web")) run("build");
  else console.log("ci: build skipped, web unaffected");
} else if (sourceChanged) {
  run("exec", "node", "--test", "tests/**/*.test.mjs");
  if (workspacesChanged) run("exec", "turbo", "run", "test", filter);
}
