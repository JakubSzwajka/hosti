import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

test("runtime environment requires nonempty values except optional delete client IDs", async (t) => {
  process.env.HOSTI_IMAGE = "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab";
  process.env.HOSTI_NODE_ID = "fixture-node-id";
  const { envNames, runtimeEnvironment } = await import("./runtime.mjs");
  const runtime = Object.fromEntries(envNames.map((name) => [name, "fixture-value"]));
  for (const name of [
    "HOSTI_SECRET",
    "HOSTI_PUBLIC_URL",
    "HOSTI_OWNER_PASSWORD_HASH",
    "CLERK_ISSUER",
    "HOSTI_OWNER_CLERK_USER_ID",
    "HOSTI_MCP_URL",
  ]) {
    await t.test(`rejects empty ${name}`, () => {
      assert.throws(() => runtimeEnvironment(JSON.stringify({ ...runtime, [name]: "" })), {
        message: `Missing ${name}`,
      });
    });
  }
  await t.test("accepts empty optional delete client IDs", () => {
    const optionalEmpty = { ...runtime, HOSTI_MCP_DELETE_CLIENT_IDS: "" };
    assert.deepEqual(runtimeEnvironment(JSON.stringify(optionalEmpty)), optionalEmpty);
  });
  await t.test("treats HOSTI_HOST_BUNDLES as optional: missing or empty adds nothing", () => {
    assert.deepEqual(runtimeEnvironment(JSON.stringify(runtime)), runtime);
    const empty = { ...runtime, HOSTI_HOST_BUNDLES: "" };
    assert.deepEqual(runtimeEnvironment(JSON.stringify(empty)), runtime);
    const set = { ...runtime, HOSTI_HOST_BUNDLES: "wiki.example.com=team-wiki" };
    assert.deepEqual(runtimeEnvironment(JSON.stringify(set)), set);
  });
  await t.test("still rejects unknown keys and non-string values", () => {
    for (const extra of [{ HOSTI_UNKNOWN: "x" }, { HOSTI_HOST_BUNDLES: 1 }]) {
      assert.throws(() => runtimeEnvironment(JSON.stringify({ ...runtime, ...extra })), {
        message: "Invalid HOSTI_RUNTIME_ENV",
      });
    }
    const { HOSTI_SECRET: _secret, ...missing } = runtime;
    assert.throws(() => runtimeEnvironment(JSON.stringify(missing)), {
      message: "Invalid HOSTI_RUNTIME_ENV",
    });
  });
});

const compileStack = (runtime, home) =>
  spawnSync(
    "bun",
    [
      "-e",
      `
    import stack from './alchemy.run.ts';
    import {evalStack} from 'alchemy/EvalStack';
    import * as Effect from 'effect/Effect';
    import * as Redacted from 'effect/Redacted';
    await Effect.runPromise(evalStack(stack, s => Effect.sync(() => {
      console.log(JSON.stringify(Object.values(s.resources).map(r => ({type:r.Type, props:{...r.Props,
        ...(r.Type === 'Docker.Service' ? {environment:Object.fromEntries(Object.entries(r.Props.environment).map(([k,v])=>[k,Redacted.value(v)]))} : {})
      }}))));
    }), {stage:'prod'}));
  `,
    ],
    {
      cwd: new URL(".", import.meta.url),
      env: {
        ...process.env,
        HOME: home,
        HOSTI_RUNTIME_ENV: JSON.stringify(runtime),
        HOSTI_IMAGE: "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab",
        HOSTI_NODE_ID: "fixture-node-id",
      },
      encoding: "utf8",
    },
  );

const productionRuntime = {
  HOSTI_SECRET: "fixture-secret",
  HOSTI_PUBLIC_URL: "https://hosti-private.kubaszwajka.com",
  HOSTI_OWNER_PASSWORD_HASH: "fixture-hash",
  CLERK_ISSUER: "https://fixture.invalid",
  HOSTI_OWNER_CLERK_USER_ID: "fixture-user",
  HOSTI_MCP_URL: "https://fixture.invalid/mcp",
  HOSTI_MCP_DELETE_CLIENT_IDS: "",
};

test("compiled stack preserves the single-writer runtime and external volume contract", (t) => {
  const home = mkdtempSync(`${tmpdir()}/hosti-stack-`);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = productionRuntime;
  const result = compileStack(runtime, home);
  assert.equal(result.status, 0, result.stderr);
  const resources = JSON.parse(result.stdout);
  assert.deepEqual(resources.map((r) => r.type).sort(), ["Docker.Context", "Docker.Service"]);
  assert.equal(resources[0].props.docker, "host=ssh://hetzner-manager");
  const service = resources.find((r) => r.type === "Docker.Service").props;
  assert.equal(service.name, "hosti");
  assert.equal(service.image, "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab");
  assert.deepEqual(service.volumes, [{ hostPath: "hosti-data", containerPath: "/data" }]);
  assert.deepEqual(service.placement.constraints, ["node.id==fixture-node-id"]);
  assert.deepEqual(service.networks, ["dokploy-network"]);
  assert.equal(service.replicas, 1);
  assert.deepEqual(service.environment, runtime);
  for (const policy of [service.updateConfig, service.rollbackConfig]) {
    assert.equal(policy.order, "stop-first");
    assert.equal(policy.parallelism, 1);
    assert.equal(policy.failureAction, "pause");
  }
  assert.deepEqual(service.restartPolicy, { condition: "any", delay: "5s", maxAttempts: 0 });
  assert.equal(service.stopGracePeriod, "10s");
  assert.deepEqual(service.healthcheck, {
    cmd: [
      "CMD-SHELL",
      `node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`,
    ],
    interval: "10s",
    timeout: "5s",
    startPeriod: "20s",
    retries: 10,
  });
  assert.equal(service.labels["traefik.http.services.hosti-alch.loadbalancer.server.port"], "3000");
  for (const router of ["hosti-alch-web", "hosti-alch-websecure"]) {
    assert.equal(
      service.labels[`traefik.http.routers.${router}.rule`],
      "Host(`hosti-private.kubaszwajka.com`)",
    );
    assert.equal(service.labels[`traefik.http.routers.${router}.priority`], "100");
  }
  assert.equal(
    service.labels["traefik.http.routers.hosti-alch-websecure.tls.certresolver"],
    "letsencrypt",
  );
});

test("compiled stack passes HOSTI_HOST_BUNDLES into the container environment only when set", (t) => {
  const home = mkdtempSync(`${tmpdir()}/hosti-stack-bundles-`);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [value, expected] of [
    [undefined, productionRuntime],
    ["", productionRuntime],
    [
      "docs.example.com=docs-site",
      { ...productionRuntime, HOSTI_HOST_BUNDLES: "docs.example.com=docs-site" },
    ],
  ]) {
    const runtime =
      value === undefined ? productionRuntime : { ...productionRuntime, HOSTI_HOST_BUNDLES: value };
    const result = compileStack(runtime, home);
    assert.equal(result.status, 0, result.stderr);
    const service = JSON.parse(result.stdout).find((r) => r.type === "Docker.Service").props;
    assert.deepEqual(service.environment, expected);
    const routers = Object.keys(service.labels).filter((label) => label.endsWith(".rule"));
    assert.deepEqual(
      routers.map((label) => service.labels[label]),
      ["Host(`hosti-private.kubaszwajka.com`)", "Host(`hosti-private.kubaszwajka.com`)"],
    );
  }
});

test("evalStack State lookup reads through the StateService without deploying resources", async (t) => {
  const home = mkdtempSync(`${tmpdir()}/hosti-state-read-`);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  process.env.HOSTI_IMAGE = "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab";
  process.env.HOSTI_NODE_ID = "fixture-node-id";
  process.env.HOSTI_RUNTIME_ENV = JSON.stringify({
    HOSTI_SECRET: "fixture-secret",
    HOSTI_PUBLIC_URL: "https://fixture.invalid",
    HOSTI_OWNER_PASSWORD_HASH: "fixture-hash",
    CLERK_ISSUER: "https://fixture.invalid",
    HOSTI_OWNER_CLERK_USER_ID: "fixture-user",
    HOSTI_MCP_URL: "https://fixture.invalid/mcp",
    HOSTI_MCP_DELETE_CLIENT_IDS: "",
  });
  const [{ default: stack }, { evalStack }, { State }, Effect] = await Promise.all([
    import("./alchemy.run.ts"),
    import("alchemy/EvalStack"),
    import("alchemy/State/State"),
    import("effect/Effect"),
  ]);
  const result = await Effect.runPromise(
    evalStack(
      stack,
      (s) =>
        Effect.gen(function* () {
          const state = yield* yield* State;
          const context = Object.values(s.resources).find(
            (resource) => resource.Type === "Docker.Context",
          );
          assert.ok(context);
          return yield* state.get({ stack: "hosti", stage: "test", fqn: context.FQN });
        }),
      { stage: "test" },
    ),
  );
  assert.equal(result, undefined);
});

test("real Service provider sends the external-volume stop-first contract to Docker", async (t) => {
  process.env.HOSTI_IMAGE = "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab";
  process.env.HOSTI_NODE_ID = "fixture-node-id";
  const { envNames } = await import("./runtime.mjs");
  const root = mkdtempSync(`${tmpdir()}/hosti-provider-`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(`${root}/bin`);
  const calls = `${root}/calls`,
    created = `${root}/created`;
  writeFileSync(
    `${root}/bin/docker`,
    `#!/usr/bin/env node
    const fs=require('node:fs'), args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args)+'\\n');
    const command=args[0]==='--context'?args.slice(2):args;
    if(command[0]==='service' && command[1]==='inspect') {
      if(!fs.existsSync(${JSON.stringify(created)})) { console.error('no such service'); process.exit(1); }
      console.log(JSON.stringify([{ID:'fixture-service',Spec:{Name:'hosti',Mode:{Replicated:{Replicas:1}},TaskTemplate:{ContainerSpec:{Image:'fixture-image'}}}}]));
    } else if(command[0]==='service' && command[1]==='create') {
      fs.writeFileSync(${JSON.stringify(created)},'created'); console.log('fixture-service');
    } else { console.error('unexpected Docker operation'); process.exit(99); }
  `,
    { mode: 0o700 },
  );
  const result = spawnSync(
    "bun",
    [
      "-e",
      `
    import stack from './alchemy.run.ts';
    import {evalStack} from 'alchemy/EvalStack';
    import {Providers} from '@alchemy.run/docker';
    import * as Effect from 'effect/Effect';
    await Effect.runPromise(evalStack(stack, s => Effect.gen(function* () {
      const resource=Object.values(s.resources).find(r=>r.Type==='Docker.Service');
      const providers=yield* Providers;
      const provider=providers.get('Docker.Service');
      yield* provider.reconcile({id:resource.LogicalId,instanceId:'fixture',
        news:{...resource.Props,context:'hosti-hetzner-manager'},
        session:{note:()=>Effect.void}});
    }), {stage:'prod'}));
  `,
    ],
    {
      cwd: new URL(".", import.meta.url),
      env: {
        ...process.env,
        HOME: root,
        PATH: `${root}/bin:${process.env.PATH}`,
        DOCKER_BIN: "docker",
        HOSTI_IMAGE: "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab",
        HOSTI_NODE_ID: "fixture-node-id",
        HOSTI_RUNTIME_ENV: JSON.stringify({
          ...Object.fromEntries(envNames.map((name) => [name, "fixture-value"])),
          HOSTI_HOST_BUNDLES: "wiki.example.com=team-wiki",
        }),
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const commands = readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const creates = commands.filter((args) => args.includes("create"));
  assert.equal(creates.length, 1);
  const args = creates[0];
  assert.deepEqual(args.slice(0, 4), ["--context", "hosti-hetzner-manager", "service", "create"]);
  const flag = (name) => {
    const index = args.indexOf(name);
    assert.notEqual(index, -1, name);
    return args[index + 1];
  };
  assert.equal(flag("--mount"), "type=volume,source=hosti-data,target=/data");
  assert.equal(flag("--update-order"), "stop-first");
  assert.equal(flag("--constraint"), "node.id==fixture-node-id");
  assert.equal(flag("--replicas"), "1");
  assert.equal(args.at(-1), "ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab");
  const envFlags = args.flatMap((arg, index) => (arg === "--env" ? [args[index + 1]] : []));
  assert.ok(envFlags.includes("HOSTI_HOST_BUNDLES=wiki.example.com=team-wiki"));
  assert.equal(
    commands.some((command) => command.includes("volume")),
    false,
  );
});
