import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");

const run = (script, rootDir, home, bin, extraEnv = {}) =>
  spawnSync("bash", [script], {
    cwd: rootDir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      ALCHEMY_HOME: join(home, ".alchemy"),
      XDG_CONFIG_HOME: join(home, ".config"),
      DOCKER_CONFIG: join(home, ".docker"),
      RUNNER_TEMP: join(home, "runner"),
      RELEASE_STATE_DIR: join(home, "release-state"),
      HOSTI_RUNTIME_ENV: JSON.stringify({
        HOSTI_SECRET: "fixture-secret-value",
        HOSTI_PUBLIC_URL: "https://fixture.invalid",
        HOSTI_OWNER_PASSWORD_HASH: "fixture-hash",
        CLERK_ISSUER: "https://fixture.invalid",
        HOSTI_OWNER_CLERK_USER_ID: "fixture-user",
        HOSTI_MCP_URL: "https://fixture.invalid/mcp",
        HOSTI_MCP_DELETE_CLIENT_IDS: "",
      }),
      HOSTI_IMAGE: "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab",
      HOSTI_NODE_ID: "fixture-node-id",
      LANDING_VERSION: "v1.2.3",
      LANDING_HOST: "hosti.kubaszwajka.com",
      LANDING_IMAGE: "ghcr.io/jakubszwajka/hosti:landing-v1.2.3",
      ...extraEnv,
    },
  });

const fixtureStack = (destination, source) => {
  mkdirSync(destination, { recursive: true });
  cpSync(join(source, "alchemy.run.ts"), join(destination, "alchemy.run.ts"));
  if (existsSync(join(source, "runtime.mjs"))) {
    cpSync(join(source, "runtime.mjs"), join(destination, "runtime.mjs"));
  }
  symlinkSync(join(source, "node_modules"), join(destination, "node_modules"), "dir");
  const file = join(destination, "alchemy.run.ts");
  let content = readFileSync(file, "utf8");
  content = content.replace(
    'import * as Cloudflare from "@alchemy.run/cloudflare";',
    'import * as Cloudflare from "@alchemy.run/cloudflare";\nimport { State } from "alchemy/State/State";\nimport { makeLocalState } from "alchemy/State/LocalState";\nimport * as Interaction from "alchemy/Interaction";\nconst fixtureState = () => Layer.succeed(State, Effect.gen(function* () {\n  const local = yield* makeLocalState();\n  return { ...local, get: (request) => Effect.gen(function* () {\n    if (process.env.FIXTURE_STATE_FAILURE === request.stack) yield* Effect.fail(new Error("fixture-private-state-error"));\n    const interaction = yield* Interaction.Interaction;\n    yield* interaction.output.info("fixture interaction output");\n    yield* Effect.logInfo("fixture effect log");\n    return { attr: { name: request.stack === "hosti" ? "persisted-app-context-7f3a" : "persisted-landing-context-92bd" }, props: { docker: "host=ssh://hetzner-manager" } };\n  }) };\n}));',
  );
  content = content.replace(
    /const state = Layer\.unwrap\([\s\S]*?\n\);/,
    "const state = fixtureState();",
  );
  writeFileSync(file, content);
};

test("cold state hydration requires Interaction and keeps context rows on stdout", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "hosti-context-hydration-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const fixtureRoot = join(temp, "checkout");
  const home = join(temp, "home");
  const bin = join(temp, "bin");
  mkdirSync(fixtureRoot, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  fixtureStack(join(fixtureRoot, "alchemy/hosti"), join(root, "alchemy/hosti"));
  fixtureStack(join(fixtureRoot, "alchemy/landing"), join(root, "alchemy/landing"));
  const created = join(temp, "docker-contexts.json");
  writeFileSync(created, "{}");
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env node
const fs = require('node:fs');
const file = ${JSON.stringify(created)};
const contexts = JSON.parse(fs.readFileSync(file, 'utf8'));
const [operation, name, ...args] = process.argv.slice(2);
if (operation !== 'context') process.exit(90);
if (name === 'inspect') {
  const key = args[0];
  if (!contexts[key]) process.exit(1);
  process.stdout.write(JSON.stringify([{ Endpoints: { docker: { Host: contexts[key] } } }]));
} else if (name === 'create') {
  if (fs.existsSync(${JSON.stringify(join(temp, "fail-create"))})) {
    console.error('fixture-private-error');
    process.exit(1);
  }
  const context = args[0];
  const endpoint = args.find((item) => item.startsWith('host='));
  contexts[context] = endpoint.slice('host='.length);
  fs.writeFileSync(file, JSON.stringify(contexts));
} else process.exit(91);
`,
    { mode: 0o700 },
  );
  chmodSync(join(bin, "docker"), 0o700);
  mkdirSync(join(home, "runner"), { recursive: true });
  const currentScript = join(temp, "deploy-contexts.sh");
  cpSync(join(root, "scripts/deploy-contexts.sh"), currentScript);

  const after = run(currentScript, fixtureRoot, home, bin);
  assert.equal(after.status, 0, after.stderr);
  assert.equal(after.stdout, "Docker contexts hydrated.\n");
  assert.doesNotMatch(after.stdout + after.stderr, /fixture interaction output|fixture effect log/);
  assert.doesNotMatch(after.stdout + after.stderr, /fixture-secret-value/);
  assert.deepEqual(JSON.parse(readFileSync(created, "utf8")), {
    "persisted-app-context-7f3a": "ssh://hetzner-manager",
    "persisted-landing-context-92bd": "ssh://hetzner-manager",
  });
  assert.equal(existsSync(join(home, "release-state/context-inspect.json")), true);
  writeFileSync(created, "{}");
  const stateFailure = run(currentScript, fixtureRoot, home, bin, {
    FIXTURE_STATE_FAILURE: "hosti",
  });
  assert.notEqual(stateFailure.status, 0);
  assert.equal(stateFailure.stderr, "read-app-state failed.\n");
  assert.doesNotMatch(
    stateFailure.stdout + stateFailure.stderr,
    /fixture-private-state-error|fixture-secret-value/,
  );
  writeFileSync(join(temp, "fail-create"), "1");
  const failure = run(currentScript, fixtureRoot, home, bin);
  assert.notEqual(failure.status, 0);
  assert.equal(failure.stderr, "create-context failed.\n");
  assert.doesNotMatch(
    failure.stdout + failure.stderr,
    /fixture-private-error|fixture-secret-value/,
  );
});
