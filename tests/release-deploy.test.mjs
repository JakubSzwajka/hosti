import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gate = path.join(root, "scripts/release-plan-gate.sh");
const repo = "ghcr.io/jakubszwajka/hosti";
const oldSha = "a".repeat(40);
const nextSha = "b".repeat(40);
const digestOf = (text) => createHash("sha256").update(text).digest("hex");
const appDigest = digestOf("app-manifest");
const landingDigest = digestOf("landing-manifest");
const runtime = {
  HOSTI_SECRET: "fixture-secret-value",
  HOSTI_PUBLIC_URL: "https://hosti-private.kubaszwajka.com",
  HOSTI_OWNER_PASSWORD_HASH: `scrypt:16384:8:1:${"s".repeat(22)}:${"k".repeat(43)}`,
  CLERK_ISSUER: "https://issuer.fixture.invalid",
  HOSTI_OWNER_CLERK_USER_ID: "fixture-clerk-user",
  HOSTI_MCP_URL: "https://mcp.fixture.invalid/mcp",
  HOSTI_MCP_DELETE_CLIENT_IDS: "",
};
const liveImages = {
  "tag-digest": `${repo}:prod-sha-${oldSha.slice(0, 12)}@sha256:${appDigest}`,
  "digest-only": `${repo}@sha256:${appDigest}`,
  version: `${repo}:v0.1.0`,
  mismatch: `${repo}:v0.2.0`,
};
const prefixed = (lines) =>
  `${lines.map((line, index) => `[19:23:31.${String(100 + index)}] ${line}`).join("\n")}\n`;

const runGate = (contents, allow = "false") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-plan-"));
  try {
    const plan = path.join(dir, "plan.log");
    fs.writeFileSync(plan, contents, { mode: 0o600 });
    return spawnSync("bash", [gate, plan], {
      encoding: "utf8",
      env: { ...process.env, ALLOW_DESTRUCTIVE: allow },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const lifecycleFixture = (scenario = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-release-stubs-"));
  const work = path.join(dir, "work");
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  const calls = path.join(dir, "calls");
  for (const directory of [
    bin,
    state,
    path.join(dir, "home"),
    path.join(work, "alchemy/hosti"),
    path.join(work, "alchemy/landing"),
    path.join(work, "apps/web/scripts"),
  ]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  fs.cpSync(path.join(root, "scripts"), path.join(work, "scripts"), { recursive: true });
  for (const file of [
    "alchemy/hosti/run-alchemy.mjs",
    "alchemy/hosti/runtime.mjs",
    "apps/web/scripts/env-check.mjs",
  ]) {
    fs.copyFileSync(path.join(root, file), path.join(work, file));
  }
  const live = liveImages[scenario.live ?? "tag-digest"];
  const writeExecutable = (name, contents) =>
    fs.writeFileSync(path.join(bin, name), contents, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "bash-env"), `sleep() { SECONDS=$((SECONDS + \${1:-1})); }\n`);
  const common = `const fs = require("node:fs");
const state = ${JSON.stringify(state)};
const log = (value) => fs.appendFileSync(${JSON.stringify(calls)}, value + "\\n");
const read = (name, fallback) => fs.existsSync(state + "/" + name) ? fs.readFileSync(state + "/" + name, "utf8") : fallback;
const scenario = ${JSON.stringify(scenario)};
const appImage = () => read("app-image", ${JSON.stringify(live)});
const oldApp = (image) => image.includes("prod-sha-${oldSha.slice(0, 12)}") || image.includes(${JSON.stringify(appDigest)}) || image.endsWith(":v0.1.0");
const block = (step) => {
  if (scenario.blockAt !== step || fs.existsSync(state + "/blocked")) return;
  fs.writeFileSync(state + "/blocked", step);
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(state + "/unblock") && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};
`;
  writeExecutable(
    "git",
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "tag" && args[1] === "--list") console.log(${JSON.stringify(scenario.live === "no-tag" ? "" : "v0.1.0\nv0.9.1")});
else if (args[0] === "rev-parse") console.log(${JSON.stringify(oldSha)});
else if (args[0] === "merge-base") process.exit(${scenario.live === "off-main" ? 1 : 0});
else if (args[0] === "cat-file") process.exit(0);
else if (args[0] === "diff") process.exit(${scenario.schemaChanged === false ? 0 : 1});
else process.exit(2);
`,
  );
  writeExecutable(
    "docker",
    `#!/usr/bin/env node
${common}
const args = process.argv.slice(2);
const has = (value) => args.includes(value);
if (has("service") && has("inspect")) {
  const service = args.at(-1);
  log("docker-service-inspect " + service);
  if (service === "legacy") console.log(JSON.stringify([{Spec:{Mode:{Replicated:{Replicas:scenario.preflightFails ? 1 : 0}}}}]));
  else if (service === "hosti") console.log(JSON.stringify([{Spec:{TaskTemplate:{ContainerSpec:{Image:appImage()}},Labels:{"managed-by":"alchemy",stack:"hosti"}}}]));
  else if (service === "hosti-landing") console.log(JSON.stringify([{Spec:{TaskTemplate:{ContainerSpec:{Image:read("landing-image", ${JSON.stringify(`${repo}:landing-v0.9.1@sha256:${landingDigest}`)})}},Labels:{"managed-by":"alchemy",stack:"hosti-landing"}}}]));
  else process.exit(2);
} else if (has("info")) console.log(has("{{.Swarm.ControlAvailable}}") ? (scenario.managerControl ?? "true") : "fixture-node-id");
else if (has("volume") && has("inspect")) console.log(JSON.stringify([{Name:"hosti-data",Driver:scenario.volumeDriver ?? "local"}]));
else if (has("ps")) { if (has("--format")) console.log((oldApp(appImage()) ? "task-old" : "task-new") + "|Running 1 second ago"); else if (has("label=com.docker.swarm.service.name=hosti")) console.log("fixture-container"); }
else if (has("exec")) {
  const old = oldApp(appImage());
  log("readiness " + args[args.indexOf("exec") + 1] + (old ? " old" : " new"));
  if (old && scenario.oldHookMissing) process.stdout.write("404 <!doctype html>");
  else if (!old && scenario.databaseFails) process.stdout.write("500 Internal Server Error");
  else process.stdout.write("200 " + JSON.stringify({ready:old || !scenario.databaseClosed,writer:old || !(scenario.databaseClosed || scenario.readerOnly),schema:"4",epoch:null}));
}
else if (has("imagetools") && has("inspect")) {
  const ref = args.at(-1);
  log("docker-manifest " + ref);
  process.stdout.write(ref.includes(":landing-") ? (scenario.landingAliasMismatch ? "other-manifest" : "landing-manifest") : scenario.live === "mismatch" ? "other-manifest" : "app-manifest");
} else if (has("image") && has("inspect")) { log("docker-image-inspect " + args.at(-1)); console.log(JSON.stringify([{Config:{Env:["APP_COMMIT=${oldSha}"]}}])); }
else if (has("run")) {
  log("backup-copy " + args[args.indexOf("--entrypoint") + 2]);
  block("backup");
  if (scenario.backupFails) process.exit(1);
  process.stdout.write("sqlite-backup-bytes");
} else process.exit(2);
`,
  );
  writeExecutable(
    "curl",
    `#!/usr/bin/env node
${common}
const args = process.argv.slice(2);
const url = args.at(-1) || "";
if (url.endsWith("/loki/api/v1/push")) { process.stdout.write("204"); process.exit(0); }
if (args.includes("--upload-file")) { log("backup-upload"); process.exit(0); }
if (args.includes("--head")) { fs.writeFileSync(args[args.indexOf("--output") + 1], "Content-Length: 19\\r\\n"); process.exit(0); }
let body = "";
let code = "200";
const deployed = fs.existsSync(state + "/app-image");
if (url.endsWith("/api/health")) {
  if (!deployed && scenario.liveHealth === "transport") process.exit(7);
  if (fs.existsSync(state + "/app-down")) code = "502";
  else if (!deployed && scenario.liveHealth === "status") code = "503";
  else body = JSON.stringify({status:"ok",commit:oldApp(appImage()) ? (!deployed && scenario.liveHealth === "mismatch" ? "cccccccccccc" : ${JSON.stringify(oldSha.slice(0, 12))}) : scenario.appHealthFails ? "cccccccccccc" : ${JSON.stringify(nextSha.slice(0, 12))}});
} else if (url.endsWith("/healthz")) {
  const version = read("landing-version", "v0.9.1");
  if (version === "v0.9.1" && !fs.existsSync(state + "/landing-image") && scenario.landingHealth === "down") code = "503";
  else body = JSON.stringify({status:"ok",commit:version === "v0.1.1" ? (scenario.landingHealthFails ? "cccccccccccc" : ${JSON.stringify(nextSha.slice(0, 12))}) : scenario.landingHealth === "mismatch" ? "cccccccccccc" : ${JSON.stringify(oldSha.slice(0, 12))}});
} else code = url.endsWith("/mcp") ? "401" : "200";
const output = args.indexOf("--output");
if (output >= 0) fs.writeFileSync(args[output + 1], body);
if (args.includes("--write-out")) process.stdout.write(code);
else process.stdout.write(body);
`,
  );
  writeExecutable(
    "age",
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const output = args[args.indexOf("--output") + 1];
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => fs.writeFileSync(output, Buffer.concat(chunks)));
`,
  );
  writeExecutable(
    "bun",
    `#!/usr/bin/env node
${common}
const args = process.argv.slice(2);
if (args[0] !== "run" || args[1] !== "alchemy" || !args.includes("--no-input") || args[args.indexOf("--stage") + 1] !== "prod") process.exit(2);
const action = args[2];
const stack = process.cwd().endsWith("/landing") ? "landing" : "app";
const rows = stack === "landing" ? ["hosti-landing", "hetzner-manager"] : ["hosti", "hosti-hetzner-manager"];
const stamp = (line) => "[12:34:56.789] " + line;
if (action === "plan") {
  console.log(stamp("WARN: [hosti] private-plan-marker"));
  console.log(stamp("INFO: Plan: 1 to update"));
  console.log(stamp("INFO: [" + rows[0] + "] update"));
  console.log(stamp("INFO: [" + rows[1] + "] noop"));
  log(stack + "-plan");
} else if (action === "deploy" && args.includes("--yes")) {
  if (stack === "app") {
    const image = process.env.HOSTI_IMAGE;
    const failing = scenario.appDeployFails && !fs.existsSync(state + "/app-failed");
    const sticky = failing || (scenario.providerEarlyReturn && read("stored", "") === "updating" && image === read("stored-old", ""));
    log("app-deploy " + image);
    if (scenario.blockAt === "app") { fs.writeFileSync(state + "/app-image", image); block("app"); }
    if (fs.existsSync(state + "/pause.pid")) fs.copyFileSync(state + "/pause.pid", ${JSON.stringify(path.join(dir, "monitor.pid"))});
    if (scenario.outageMs && !fs.existsSync(state + "/app-image")) {
      fs.writeFileSync(state + "/app-down", "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, scenario.outageMs);
      fs.rmSync(state + "/app-down");
    }
    if (failing) {
      fs.writeFileSync(state + "/stored-old", scenario.storedOld ?? appImage());
      fs.writeFileSync(state + "/stored", "updating");
      fs.writeFileSync(state + "/app-failed", "1");
      fs.writeFileSync(state + "/app-image", image);
      process.exit(1);
    }
    if (!sticky || !scenario.providerEarlyReturn) fs.writeFileSync(state + "/app-image", image);
    fs.writeFileSync(state + "/stored", "updated");
  } else {
    const version = process.env.LANDING_VERSION;
    const image = process.env.LANDING_IMAGE || "default";
    fs.writeFileSync(state + "/landing-version", version);
    fs.writeFileSync(state + "/landing-image", image === "default" ? ${JSON.stringify(repo)} + ":landing-" + version : image);
    log((version === "v0.1.1" ? "landing-deploy " : "landing-rollback ") + version + " " + image);
    if (version === "v0.1.1") block("landing");
    if (scenario.landingDeployFails && version === "v0.1.1") process.exit(1);
  }
} else process.exit(2);
`,
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: path.join(dir, "home"),
    BASH_ENV: path.join(dir, "bash-env"),
    RUNNER_TEMP: dir,
    RELEASE_STATE_DIR: state,
    DOKPLOY_HOSTI_SERVICE: "legacy",
    HOSTI_NODE_ID: "fixture-node-id",
    HOSTI_RUNTIME_ENV: JSON.stringify(runtime),
    APP_URL: "https://app.fixture.invalid",
    LANDING_URL: "https://landing.fixture.invalid",
    VERSION: "v0.1.1",
    SHA: nextSha,
    SHA12: nextSha.slice(0, 12),
    IMAGE: `${repo}:prod-sha-${nextSha.slice(0, 12)}`,
    LANDING_IMAGE: `${repo}:landing-v0.1.1`,
    RELEASE_PROFILE: "auto",
    REDEPLOY: scenario.redeploy ?? "",
    BACKUP_HEARTBEAT_URL: "http://loki.example:3100/loki/api/v1/push",
    BACKUP_AGE_RECIPIENT: "age1fixturekey",
    BACKUP_S3_ENDPOINT: "https://s3.fixture.invalid",
    BACKUP_S3_BUCKET: "fixture-bucket",
    BACKUP_S3_ACCESS_KEY_ID: "fixture-access",
    BACKUP_S3_SECRET_ACCESS_KEY: "fixture-secret",
    HEALTH_TIMEOUT_SECONDS: "15",
    HEALTH_INTERVAL_SECONDS: "5",
    HEALTH_STABLE_SECONDS: "60",
    LANDING_HEALTH_TIMEOUT_SECONDS: "0",
    PAUSE_INTERVAL_SECONDS: "0.05",
    ...scenario.env,
  };
  const script = (name) => path.join(work, "scripts", name);
  return {
    state,
    run: (name, extra = {}) =>
      new Promise((resolve) => {
        const child = execFile(
          "bash",
          [script(name)],
          { cwd: work, env: { ...env, ...extra }, timeout: 30000 },
          (error, stdout, stderr) =>
            resolve({ status: error ? error.code : 0, stdout, stderr, output: stdout + stderr }),
        );
        child.stdin.end();
      }),
    start: (name) =>
      spawn("bash", [script(name)], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] }),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []),
    files: () =>
      Object.fromEntries(
        fs
          .readdirSync(state)
          .map((name) => [
            name,
            fs.statSync(path.join(state, name)).isFile()
              ? fs.readFileSync(path.join(state, name), "utf8").trim()
              : "",
          ]),
      ),
    monitorPid: () =>
      fs.existsSync(path.join(dir, "monitor.pid"))
        ? Number(fs.readFileSync(path.join(dir, "monitor.pid"), "utf8"))
        : 0,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
};

const runLifecycle = async (scenario = {}) => {
  const fixture = lifecycleFixture(scenario);
  try {
    const result = await fixture.run(scenario.entry ?? "release-deploy.sh");
    if (scenario.recover) result.recovery = await fixture.run("release-recover.sh");
    result.calls = fixture.calls();
    result.state = fixture.files();
    result.monitorPid = fixture.monitorPid();
    return result;
  } finally {
    fixture.cleanup();
  }
};

const interruptLifecycle = async (blockAt, signal) => {
  const fixture = lifecycleFixture({ blockAt });
  try {
    const controller = fixture.start("release-deploy.sh");
    let output = "";
    for (const stream of [controller.stdout, controller.stderr])
      stream.on("data", (chunk) => {
        output += chunk;
      });
    const closed = once(controller, "close");
    const blocked = path.join(fixture.state, "blocked");
    for (let waited = 0; !fs.existsSync(blocked) && waited < 20000; waited += 20) await delay(20);
    assert.ok(fs.existsSync(blocked), output);
    controller.kill(signal);
    const callsBeforeOverlap = fixture.calls();
    const overlapping = await fixture.run("release-recover.sh", {
      RELEASE_RECOVERY_LOCK_SECONDS: "1",
    });
    const callsAfterOverlap = fixture.calls();
    fs.writeFileSync(path.join(fixture.state, "unblock"), "");
    const [exit] = await closed;
    const interrupted = fixture.calls();
    const recoveries = [
      await fixture.run("release-recover.sh"),
      await fixture.run("release-recover.sh"),
    ];
    return {
      exit,
      output,
      overlapping,
      overlapCalls: [callsBeforeOverlap, callsAfterOverlap],
      interrupted,
      recoveries,
      calls: fixture.calls(),
      state: fixture.files(),
    };
  } finally {
    fixture.cleanup();
  }
};
const appDeploys = (calls) => calls.filter((call) => call.startsWith("app-deploy"));

const summary = (result) =>
  `exit=${result.status} out=${JSON.stringify(result.output)} calls=${JSON.stringify(result.calls)}`;
const leaks =
  /fixture-secret|fixture-password|fixture-clerk|fixture-node-id|private-plan-marker|SECRET_MARKER/;

describe("Alchemy release plan gate", () => {
  it("accepts actual non-TTY Alchemy plan lines and prints only sanitized rows", () => {
    const result = runGate(
      `${prefixed([
        "WARN: [hosti] SECRET_MARKER warning payload",
        "INFO: Plan · prod",
        "INFO: Plan: 1 to update",
        "INFO: [hosti] update",
        "INFO: [hosti-hetzner-manager] noop",
        "DEBUG: SECRET_MARKER debug payload",
      ])}  attribute: SECRET_MARKER\n`,
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Plan: 1 to update\n[hosti] update\n[hosti-hetzner-manager] noop\n",
    );
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET_MARKER|19:23|INFO|WARN/);
  });

  it("accepts an actual no-change plan", () => {
    const result = runGate(
      prefixed([
        "INFO: Plan: no changes",
        "INFO: [hosti/hosti] noop",
        "INFO: [hosti/hosti-hetzner-manager] noop",
      ]),
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Plan: no changes\n/);
  });

  it("refuses destructive, unknown and malformed plans without printing their contents", () => {
    for (const [plan, allow] of [
      [
        prefixed([
          "INFO: Plan: 1 to delete",
          "INFO: [hosti] delete SECRET_MARKER",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "true",
      ],
      [
        prefixed([
          "INFO: Plan: 1 to destroy",
          "INFO: [hosti] destroy",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "true",
      ],
      [
        prefixed([
          "INFO: Plan: no changes",
          "INFO: [SECRET_MARKER] update",
          "INFO: [hosti] noop",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "true",
      ],
      [
        prefixed([
          "INFO: Plan: no changes",
          "INFO: [hosti] update",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "false",
      ],
      [
        prefixed([
          "INFO: Plan: 1 to update, 1 binding changes",
          "INFO: [hosti] update",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "false",
      ],
      [
        prefixed([
          "INFO: Plan: no changes",
          "INFO: [hosti] noop",
          "INFO: [hosti-hetzner-manager] noop",
          "ERROR: SECRET_MARKER",
        ]),
        "false",
      ],
      [
        prefixed([
          "INFO (#4) Plan: no changes",
          "INFO (#4) [hosti] noop",
          "INFO (#4) [hosti-hetzner-manager] noop",
        ]),
        "false",
      ],
      ["Plan: no changes\n[hosti] noop\n[hosti-hetzner-manager] noop\n", "false"],
      [
        prefixed([
          "INFO: Plan: no changes",
          "INFO: [hosti] noop",
          "INFO: [hosti-hetzner-manager] noop",
        ]),
        "maybe",
      ],
    ]) {
      const result = runGate(plan, allow);

      assert.equal(result.status, 1, plan);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /SECRET_MARKER|destroy|binding/);
    }
  });

  it("requires explicit approval before a replacement or deletion plan passes", () => {
    for (const action of ["replace", "delete"]) {
      const plan = prefixed([
        `INFO: Plan: 1 to ${action}`,
        `INFO: [hosti] ${action}`,
        "INFO: [hosti-hetzner-manager] noop",
      ]);

      const refused = runGate(plan);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /destructive approval/);
      assert.equal(runGate(plan, "true").status, 0);
    }
  });
});

describe("Alchemy release lifecycle", { concurrency: 3 }, () => {
  it("returns from dry run before production preflight or secret requirements", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-dry-run-"));
    try {
      const result = spawnSync("bash", [path.join(root, "scripts/release-deploy.sh")], {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, DRY_RUN: "true", RELEASE_STATE_DIR: dir },
      });

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no production checks or mutations/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses preflight without manager control, local volume driver or legacy zero replicas", async () => {
    assert.equal((await runLifecycle({ entry: "release-preflight.sh" })).status, 0);
    for (const [scenario, message] of [
      [{ managerControl: "false" }, /Manager control preflight failed/],
      [{ volumeDriver: "nfs" }, /Data volume preflight failed/],
      [{ preflightFails: true }, /Legacy service still has replicas/],
    ]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 1, JSON.stringify(scenario));
      assert.match(result.stderr, message);
      assert.ok(
        !result.calls.some((call) => call.startsWith("app-deploy") || call === "backup-upload"),
        JSON.stringify(scenario),
      );
    }
  });

  it("runs gates in order from a digest-pinned live service through the actual app entry", async () => {
    const result = await runLifecycle();

    assert.equal(result.status, 0, summary(result));
    const calls = result.calls;
    const order = [
      "docker-service-inspect hosti-landing",
      "backup-upload",
      "app-plan",
      `app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`,
      "landing-plan",
      "landing-deploy v0.1.1 ghcr.io/jakubszwajka/hosti:landing-v0.1.1",
    ];
    for (let index = 1; index < order.length; index += 1) {
      assert.ok(
        calls.indexOf(order[index - 1]) < calls.indexOf(order[index]),
        `${order[index - 1]} before ${order[index]}: ${summary(result)}`,
      );
    }
    assert.match(result.stdout, /Verified live rollback target v0\.1\.0/);
    assert.match(result.stdout, /Plan: 1 to update\n\[hosti\] update/);
    assert.equal(result.state.live_image, liveImages["tag-digest"]);
    assert.equal(result.state.target_digest, `sha256:${appDigest}`);
    assert.ok(calls.includes(`backup-copy ${liveImages["tag-digest"]}`));
    assert.match(result.stdout, /Release passed app and landing gates/);
    assert.doesNotMatch(result.output, leaks);
  });

  it("deploys without a backup for non-schema changes or an explicit never override", async () => {
    for (const scenario of [
      { schemaChanged: false },
      { backupFails: true, env: { BACKUP_MODE: "never" } },
    ]) {
      const result = await runLifecycle(scenario);
      assert.equal(result.status, 0, summary(result));
      assert.ok(!result.calls.includes("backup-upload"));
      assert.ok(!result.calls.some((call) => call.startsWith("backup-copy")));
      assert.match(result.stdout, /Release passed app and landing gates/);
    }
  });

  it("verifies bare digest and version tagged live images as rollback targets", async () => {
    for (const live of ["digest-only", "version"]) {
      const result = await runLifecycle({ live });

      assert.equal(result.status, 0, `${live}: ${summary(result)}`);
      assert.equal(result.state.target_digest, `sha256:${appDigest}`);
      assert.equal(result.state.live_image, liveImages[live]);
    }
  });

  it("refuses automatic release without a verified live target before backup or deploy", async () => {
    for (const scenario of [
      { live: "mismatch" },
      { liveHealth: "mismatch" },
      { liveHealth: "status" },
      { liveHealth: "transport" },
      { live: "no-tag" },
      { live: "off-main" },
    ]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 1, JSON.stringify(scenario));
      assert.ok(
        !result.calls.some((call) => call.startsWith("app-deploy") || call === "backup-upload"),
        JSON.stringify(scenario),
      );
      assert.doesNotMatch(result.output, leaks);
    }
  });

  it("captures a recovery backup from the full live reference when health is unreachable", async () => {
    for (const scenario of [
      { live: "digest-only", liveHealth: "transport", redeploy: "v0.1.1" },
      { live: "tag-digest", liveHealth: "mismatch", redeploy: "v0.1.1" },
    ]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 0, `${JSON.stringify(scenario)} ${summary(result)}`);
      assert.match(
        result.stdout,
        /Captured backup source only; automatic rollback target is unavailable/,
      );
      assert.equal(result.state.live_image, liveImages[scenario.live]);
      assert.equal(result.state.live_sha, oldSha);
      assert.equal(result.state.target_image, undefined);
      assert.ok(result.calls.includes(`backup-copy ${liveImages[scenario.live]}`));
      assert.ok(
        result.calls.indexOf("backup-upload") <
          result.calls.findIndex((call) => call.startsWith("app-deploy")),
      );
    }
  });

  it("does not deploy when the pre-deploy backup fails", async () => {
    const result = await runLifecycle({ backupFails: true });

    assert.equal(result.status, 1);
    assert.ok(!result.calls.some((call) => call.startsWith("app-deploy")));
    assert.doesNotMatch(result.output, leaks);
  });

  it("refuses before app changes when the release budget cannot cover deploy and rollback", async () => {
    const result = await runLifecycle({ env: { RELEASE_BUDGET_SECONDS: "600" } });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /budget cannot cover app deploy and rollback; no changes made/);
    assert.ok(!result.calls.some((call) => call.startsWith("app-deploy")));
  });

  it("refuses a malformed owner password hash before app changes", async () => {
    const malformed = { ...runtime, HOSTI_OWNER_PASSWORD_HASH: "not-a-scrypt-hash" };
    const result = await runLifecycle({ env: { HOSTI_RUNTIME_ENV: JSON.stringify(malformed) } });
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /Alchemy plan failed/);
    assert.ok(!result.calls.some((call) => call.startsWith("app-deploy ")));
  });

  it("rolls a failed app update back through the same stack with a digest-equivalent reference", async () => {
    for (const [live, rollback] of [
      ["tag-digest", `${repo}@sha256:${appDigest}`],
      ["digest-only", `${repo}:prod-sha-${oldSha.slice(0, 12)}@sha256:${appDigest}`],
    ]) {
      const result = await runLifecycle({ live, appDeployFails: true, providerEarlyReturn: true });

      assert.equal(result.status, 1);
      assert.deepEqual(
        result.calls.filter((call) => call.startsWith("app-deploy")),
        [`app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`, `app-deploy ${rollback}`],
        live,
      );
      assert.match(result.stdout, /App rollback verified/);
      assert.match(
        result.stderr,
        /Manual recovery: gh workflow run release-create.yml -f redeploy=v0.1.0/,
      );
    }
  });

  it("retries the other digest spelling when the provider skips an unchanged rollback reference", async () => {
    const first = `${repo}@sha256:${appDigest}`;
    const result = await runLifecycle({
      appDeployFails: true,
      providerEarlyReturn: true,
      storedOld: first,
    });

    assert.equal(result.status, 1);
    assert.deepEqual(
      result.calls.filter((call) => call.startsWith("app-deploy")),
      [
        `app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`,
        `app-deploy ${first}`,
        `app-deploy ${repo}:prod-sha-${oldSha.slice(0, 12)}@sha256:${appDigest}`,
      ],
    );
    assert.match(
      result.stderr,
      /App rollback image not active; trying digest-equivalent reference/,
    );
    assert.match(result.stdout, /App rollback verified/);
  });

  it("rolls back app after failed health and leaves landing untouched", async () => {
    const result = await runLifecycle({ appHealthFails: true, recover: true });

    assert.equal(result.status, 1);
    assert.equal(result.calls.filter((call) => call.startsWith("app-deploy")).length, 2);
    assert.ok(!result.calls.some((call) => call.startsWith("landing-deploy")));
    assert.match(result.stdout, /Observed public health pause|No public health outage observed/);
    assert.equal(result.recovery.status, 0, result.recovery.output);
    assert.match(result.recovery.stdout, /recovery not repeated/);
  });

  it("rolls back app when the running container cannot open its database for writes", async () => {
    for (const scenario of [
      { databaseClosed: true },
      { readerOnly: true },
      { databaseFails: true },
      { databaseClosed: true, oldHookMissing: true },
    ]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 1, `${JSON.stringify(scenario)} ${summary(result)}`);
      assert.equal(appDeploys(result.calls).length, 2);
      assert.ok(result.calls.includes("readiness fixture-container new"));
      assert.ok(result.calls.includes("readiness fixture-container old"));
      assert.ok(!result.calls.some((call) => call.startsWith("landing-deploy")));
      assert.match(result.stdout, /App rollback verified/);
    }
  });

  it("stops at the next step boundary when cancelled before production changes", async () => {
    const result = await interruptLifecycle("backup", "SIGINT");

    assert.equal(result.exit, 130, result.output);
    assert.match(result.output, /Release interrupted/);
    assert.deepEqual(appDeploys(result.calls), []);
    assert.ok(!result.calls.some((call) => call.startsWith("app-plan")));
    assert.equal(result.state.phase, undefined);
    for (const recovery of result.recoveries) {
      assert.equal(recovery.status, 0, recovery.output);
      assert.match(recovery.stdout, /before production changes; recovery not needed/);
    }
  });

  it("rolls an interrupted app change back once, after the controller releases the lock", async () => {
    const result = await interruptLifecycle("app", "SIGTERM");

    assert.equal(result.exit, 143, result.output);
    assert.equal(result.overlapping.status, 1);
    assert.match(result.overlapping.stderr, /Release lock still held/);
    assert.deepEqual(result.overlapCalls[1], result.overlapCalls[0]);
    assert.deepEqual(appDeploys(result.interrupted), [
      `app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`,
    ]);
    assert.ok(!result.interrupted.some((call) => call.startsWith("landing")));
    const [first, repeat] = result.recoveries;
    assert.equal(first.status, 0, first.output);
    assert.match(
      first.stdout,
      /App rollback verified\nInterrupted app change rolled back to v0\.1\.0/,
    );
    assert.deepEqual(appDeploys(result.calls), [
      `app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`,
      `app-deploy ${repo}@sha256:${appDigest}`,
    ]);
    assert.equal(repeat.status, 0, repeat.output);
    assert.match(repeat.stdout, /recovery not repeated/);
    assert.doesNotMatch(
      result.output + first.output + repeat.output + result.overlapping.output,
      leaks,
    );
  });

  it("rolls back only landing when interrupted after the app passed", async () => {
    const result = await interruptLifecycle("landing", "SIGTERM");

    assert.equal(result.exit, 143, result.output);
    assert.equal(result.state.phase, "settled");
    const [first, repeat] = result.recoveries;
    assert.equal(first.status, 0, first.output);
    assert.match(
      first.stdout,
      /Landing rollback verified\nInterrupted landing change rolled back; app remains deployed/,
    );
    assert.deepEqual(appDeploys(result.calls), [
      `app-deploy ${repo}:prod-sha-${nextSha.slice(0, 12)}`,
    ]);
    assert.ok(result.calls.includes(`landing-rollback v0.9.1 ${repo}@sha256:${landingDigest}`));
    assert.match(repeat.stdout, /recovery not repeated/);
  });

  it("rolls only landing back to its verified previous digest after landing failures", async () => {
    for (const scenario of [{ landingDeployFails: true }, { landingHealthFails: true }]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 1, JSON.stringify(scenario));
      assert.equal(result.calls.filter((call) => call.startsWith("app-deploy")).length, 1);
      assert.ok(
        result.calls.includes(`landing-rollback v0.9.1 ${repo}@sha256:${landingDigest}`),
        summary(result),
      );
      assert.match(result.stdout, /Landing rollback verified/);
      assert.match(result.stderr, /app remains deployed/);
    }
  });

  it("repairs a landing whose previous health is down using digest verification", async () => {
    const result = await runLifecycle({ landingHealth: "down" });

    assert.equal(result.status, 0, summary(result));
    assert.match(
      result.stdout,
      /Verified landing rollback target v0\.9\.1 by image digest; previous landing health unavailable/,
    );
    assert.ok(result.calls.includes(`landing-deploy v0.1.1 ${repo}:landing-v0.1.1`));
  });

  it("stops before app changes when the previous landing cannot be verified", async () => {
    for (const scenario of [{ landingHealth: "mismatch" }, { landingAliasMismatch: true }]) {
      const result = await runLifecycle(scenario);

      assert.equal(result.status, 1, JSON.stringify(scenario));
      assert.match(
        result.stderr,
        /Landing rollback target unavailable .*release stopped before app changes/,
      );
      assert.ok(
        !result.calls.some((call) => call.startsWith("app-deploy") || call === "backup-upload"),
      );
    }
    const recovery = await runLifecycle({ landingHealth: "mismatch", redeploy: "v0.1.1" });
    assert.equal(recovery.status, 0, summary(recovery));
    assert.match(recovery.stdout, /recovery continues without landing rollback/);
  });

  it("keeps release scripts executable and syntactically valid", () => {
    for (const name of [
      "deploy-contexts.sh",
      "release-alchemy.sh",
      "release-backup.sh",
      "release-connect.sh",
      "release-deploy.sh",
      "release-health.sh",
      "release-landing.sh",
      "release-live.sh",
      "release-pause.sh",
      "release-plan-gate.sh",
      "release-preflight.sh",
      "release-recover.sh",
      "release-rollback.sh",
      "release-smoke.sh",
      "release-steps.sh",
    ]) {
      const file = path.join(root, "scripts", name);
      assert.ok(fs.statSync(file).mode & 0o111, `${name} is executable`);
      execFileSync("bash", ["-n", file]);
    }
  });
});

describe("Alchemy release health pause", () => {
  it("measures sampled public health pause apart from rollout and stops the monitor", async () => {
    const result = await runLifecycle({ outageMs: 1200 });

    assert.equal(result.status, 0, summary(result));
    const pause = result.stdout.match(
      /Observed public health pause: ([0-9.]+)s across 1 interval\(s\), \d+ of \d+ samples failed, sampled every 0\.05s/,
    );
    assert.ok(pause, result.stdout);
    assert.ok(Number(pause[1]) >= 0.9 && Number(pause[1]) < 5, pause[1]);
    assert.match(
      result.stdout,
      /Seconds from app deploy start to target health, 60s stability window and smoke: \d+/,
    );
    assert.ok(result.monitorPid > 0);
    assert.throws(() => process.kill(result.monitorPid, 0));
  });
});
