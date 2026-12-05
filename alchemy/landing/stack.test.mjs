import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

const digest = "a".repeat(64);

const evaluate = (t, image) => {
  const home = mkdtempSync(`${tmpdir()}/hosti-landing-stack-`);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    LANDING_VERSION: "v0.9.1",
    LANDING_HOST: "hosti.kubaszwajka.com",
  };
  delete env.LANDING_IMAGE;
  if (image !== undefined) env.LANDING_IMAGE = image;
  const result = spawnSync(
    "bun",
    [
      "-e",
      `
    import stack from './alchemy.run.ts';
    import {evalStack} from 'alchemy/EvalStack';
    import * as Effect from 'effect/Effect';
    await Effect.runPromise(evalStack(stack, s => Effect.sync(() => {
      console.log(JSON.stringify(Object.values(s.resources).map(r => ({id:r.LogicalId, type:r.Type, props:r.Props}))));
    }), {stage:'prod'}));
  `,
    ],
    { cwd: new URL(".", import.meta.url), env, encoding: "utf8" },
  );
  return { status: result.status, resources: result.status === 0 ? JSON.parse(result.stdout) : [] };
};

test("landing image defaults to the version alias and keeps the service contract", (t) => {
  const { status, resources } = evaluate(t);

  assert.equal(status, 0);
  assert.deepEqual(resources.map((r) => `${r.type}:${r.id}`).sort(), [
    "Docker.Context:hetzner-manager",
    "Docker.Service:hosti-landing",
  ]);
  const service = resources.find((r) => r.type === "Docker.Service").props;
  assert.equal(service.image, "ghcr.io/jakubszwajka/hosti:landing-v0.9.1");
  assert.equal(service.name, "hosti-landing");
  assert.equal(service.updateConfig.order, "start-first");
  assert.equal(service.updateConfig.failureAction, "rollback");
});

test("landing image accepts only digest-qualified references for the same version", (t) => {
  for (const image of [
    "ghcr.io/jakubszwajka/hosti:landing-v0.9.1",
    `ghcr.io/jakubszwajka/hosti:landing-v0.9.1@sha256:${digest}`,
    `ghcr.io/jakubszwajka/hosti@sha256:${digest}`,
  ]) {
    const { status, resources } = evaluate(t, image);

    assert.equal(status, 0, image);
    assert.equal(resources.find((r) => r.type === "Docker.Service").props.image, image);
  }
  for (const image of [
    "ghcr.io/jakubszwajka/hosti",
    "ghcr.io/jakubszwajka/hosti:landing-v0.9.2",
    "ghcr.io/jakubszwajka/hosti:landing-v0x9x1",
    `ghcr.io/jakubszwajka/hosti:landing-v0.9.1@sha256:${digest.slice(1)}`,
    `ghcr.io/other/hosti@sha256:${digest}`,
    "ghcr.io/jakubszwajka/hosti:latest",
  ]) {
    assert.notEqual(evaluate(t, image).status, 0, image);
  }
});
