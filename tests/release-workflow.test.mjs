import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/release-create.yml"), "utf8");
const run = promisify(execFile);

const position = (text) => {
  const index = workflow.indexOf(text);
  assert.notEqual(index, -1, `workflow is missing ${text}`);
  return index;
};

describe("Alchemy release workflow", () => {
  it("starts after successful main CI and gates automatic release until bootstrap", () => {
    assert.match(
      workflow,
      /workflow_run:\n {4}workflows: \[CI\]\n {4}types: \[completed\]\n {4}branches: \[main\]/,
    );
    assert.match(
      workflow,
      /github\.event\.workflow_run\.conclusion == 'success'.*vars\.HOSTI_AUTO_RELEASE_ENABLED == 'true'/,
    );
    assert.match(
      fs.readFileSync(path.join(root, "scripts/release-target.sh"), "utf8"),
      /head_repository\.full_name/,
    );
    assert.match(workflow, /controller_sha: \$\{\{ steps\.target\.outputs\.controller_sha \}\}/);
    assert.match(workflow, /needs\.build-and-tag\.outputs\.controller_sha/);
    assert.match(workflow, /needs: build-and-tag/);
    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /dry_run:/);
    assert.match(workflow, /redeploy:/);
    assert.match(workflow, /allow_destructive:/);
    assert.match(workflow, /bash scripts\/release-target\.sh/);
    assert.match(workflow, /bash scripts\/release-ci-gate\.sh/);
    assert.match(workflow, /if: steps\.target\.outputs\.skip != 'true' && inputs\.redeploy == ''/);
  });

  it("offers backup modes and defaults automatic releases to schema-aware selection", () => {
    assert.match(
      workflow,
      /backup:\n {8}description: [^\n]+\n {8}type: choice\n {8}options: \[auto, always, never\]\n {8}default: auto/,
    );
    assert.match(
      workflow.slice(position("  deploy:")),
      /BACKUP_MODE: \$\{\{ inputs\.backup \|\| 'auto' \}\}/,
    );
  });

  it("requires heartbeat delivery nightly but not during deployment", () => {
    const nightly = fs.readFileSync(path.join(root, ".github/workflows/backup.yml"), "utf8");
    assert.match(nightly, /BACKUP_HEARTBEAT_REQUIRED: "true"/);
    assert.match(workflow.slice(position("  deploy:")), /BACKUP_HEARTBEAT_REQUIRED: "false"/);
  });

  it("retags both CI images without rebuilding and leaves GitHub latest on CLI releases", () => {
    assert.match(workflow, /bash scripts\/release-image\.sh/);
    assert.match(workflow, /RELEASE_MARK_LATEST: "false"/);
    assert.match(
      workflow,
      /gh release create "\$VERSION".*--target "\$SHA".*--latest="\$RELEASE_MARK_LATEST"/,
    );
    assert.doesNotMatch(workflow, /docker\/build-push-action/);
    const script = fs.readFileSync(path.join(root, "scripts/release-image.sh"), "utf8");
    assert.match(script, /prod-sha-\$\{SHA12\}/);
    assert.match(script, /landing-prod-sha-\$\{SHA12\}/);
    assert.match(script, /:latest/);
    assert.match(script, /imagetools create/);
  });

  it("keeps deploy secrets in the prod environment and runs private lifecycle setup in order", () => {
    const deploy = workflow.slice(position("  deploy:"));
    assert.match(deploy, /environment: prod/);
    assert.match(deploy, /runs-on: ubuntu-24\.04/);
    assert.match(deploy, /tailscale\/github-action@064b10558093f38325e838ddea35486bdc6b1d5c/);
    assert.match(deploy, /tags: tag:ci-deploy/);
    assert.doesNotMatch(deploy, /tailscale\.com\/install\.sh/);
    for (const name of [
      "TS_CI_OAUTH_CLIENT_ID",
      "TS_CI_OAUTH_SECRET",
      "DEPLOY_SSH_KEY",
      "DEPLOY_KNOWN_HOSTS",
      "DEPLOY_MANAGER_SSH",
      "DEPLOY_WORKER_SSH",
      "HOSTI_NODE_ID",
      "DOKPLOY_HOSTI_SERVICE",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "HOSTI_RUNTIME_ENV",
      "BACKUP_S3_ENDPOINT",
      "BACKUP_S3_BUCKET",
      "BACKUP_S3_ACCESS_KEY_ID",
      "BACKUP_S3_SECRET_ACCESS_KEY",
      "BACKUP_AGE_RECIPIENT",
      "BACKUP_HEARTBEAT_WRITE_URL",
      "BACKUP_HEARTBEAT_AUTH",
    ]) {
      assert.match(deploy, new RegExp(`secrets\\.${name} \\}\\}`));
      assert.doesNotMatch(
        workflow.slice(0, position("  deploy:")),
        new RegExp(`secrets\\.${name}`),
      );
    }
    assert.ok(
      position("bun install --frozen-lockfile") < position("Hydrate private SSH and Docker access"),
    );
    assert.ok(position("Log in to GHCR") < position("Connect private deploy network"));
    assert.ok(
      position("bash scripts/release-connect.sh") < position("bash scripts/deploy-contexts.sh"),
    );
    assert.ok(
      position("bash scripts/deploy-contexts.sh") < position("bash scripts/release-deploy.sh"),
    );
    assert.doesNotMatch(workflow, /slack|dokploy.*api|Notify/i);
  });

  it("exposes production credentials only to each operation that needs them", () => {
    const deploy = workflow.slice(position("  deploy:"));
    const job = deploy.slice(0, deploy.indexOf("    steps:"));
    assert.doesNotMatch(job, /secrets\./);
    const allowed = {
      "tailscale/github-action@064b10558093f38325e838ddea35486bdc6b1d5c": [
        "TS_CI_OAUTH_CLIENT_ID",
        "TS_CI_OAUTH_SECRET",
      ],
      "bash scripts/release-connect.sh": [
        "DEPLOY_SSH_KEY",
        "DEPLOY_KNOWN_HOSTS",
        "DEPLOY_MANAGER_SSH",
        "DEPLOY_WORKER_SSH",
      ],
      "bash scripts/deploy-contexts.sh": [
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "HOSTI_NODE_ID",
        "HOSTI_RUNTIME_ENV",
      ],
      "exec bash scripts/release-recover.sh": [
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "HOSTI_NODE_ID",
        "HOSTI_RUNTIME_ENV",
      ],
      "exec bash scripts/release-deploy.sh": [
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "HOSTI_NODE_ID",
        "HOSTI_RUNTIME_ENV",
        "DOKPLOY_HOSTI_SERVICE",
        "BACKUP_S3_ENDPOINT",
        "BACKUP_S3_BUCKET",
        "BACKUP_S3_ACCESS_KEY_ID",
        "BACKUP_S3_SECRET_ACCESS_KEY",
        "BACKUP_AGE_RECIPIENT",
        "BACKUP_HEARTBEAT_WRITE_URL",
        "BACKUP_HEARTBEAT_AUTH",
      ],
    };
    for (const step of deploy.split("\n      - ").slice(1)) {
      const operation = step.match(/^(?: {8})?(?:uses|run): (.*)$/m)?.[1];
      const secrets = [...step.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
      assert.deepEqual(secrets.sort(), (allowed[operation] ?? []).toSorted(), operation);
    }
  });

  it("keeps dry runs outside every image mutation and production setup", () => {
    const build = workflow.slice(position("  build-and-tag:"), position("  deploy:"));
    for (const step of build.split("\n      - ").slice(1)) {
      if (/docker login|release-image\.sh|setup-buildx-action/.test(step))
        assert.match(step, /if: .* !inputs\.dry_run/);
    }
    assert.match(workflow.slice(position("  deploy:")), /if: .*outputs\.dry_run != 'true'/);
    assert.doesNotMatch(build, /secrets\./);
  });

  it("selects and verifies the landing version alias the stack actually deploys", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hosti-image-selection-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const output = path.join(directory, "output");
    const images = workflow
      .split("\n      - ")
      .find((step) => step.startsWith("name: Select immutable images"));
    const script = images.split("        run: |\n")[1].replace(/^ {10}/gm, "");
    await run("bash", ["-euo", "pipefail", "-c", script], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "Owner/Hosti",
        VERSION: "v1.2.3",
        SHA12: "123456789abc",
      },
    });
    assert.deepEqual(fs.readFileSync(output, "utf8").trim().split("\n"), [
      "image=ghcr.io/owner/hosti:prod-sha-123456789abc",
      "landing_image=ghcr.io/owner/hosti:landing-v1.2.3",
    ]);
    const recovery = workflow
      .split("\n      - ")
      .find((step) => step.startsWith("name: Verify redeploy images"));
    assert.match(recovery, /REDEPLOY: \$\{\{ inputs\.redeploy \}\}/);
    assert.match(recovery, /bash scripts\/release-image\.sh/);
  });

  it("reserves the full lifecycle budget after bounded setup and recovery time after it", () => {
    const deploy = workflow.slice(position("  deploy:"));
    const jobMinutes = Number(deploy.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
    const steps = deploy.split("\n      - ").slice(1);
    const minutes = (step) => Number(step.match(/^ {8}timeout-minutes: (\d+)$/m)?.[1]);
    const lifecycle = steps.findIndex((step) =>
      step.includes("run: exec bash scripts/release-deploy.sh"),
    );
    const recovery = steps.findIndex((step) =>
      step.includes("run: exec bash scripts/release-recover.sh"),
    );
    assert.equal(recovery, steps.length - 1);
    assert.ok(lifecycle >= 0 && lifecycle < recovery);
    assert.match(
      steps[recovery],
      /^ {8}if: \(failure\(\) \|\| cancelled\(\)\) && needs\.build-and-tag\.outputs\.dry_run != 'true'$/m,
    );
    const allMinutes = steps.map(minutes);
    assert.ok(allMinutes.every((value) => Number.isFinite(value) && value > 0));
    assert.ok(allMinutes[lifecycle] >= 50);
    assert.ok(allMinutes[recovery] >= 30);
    assert.ok(allMinutes.reduce((total, value) => total + value, 0) <= jobMinutes);
  });

  it("keeps the existing HTTP health test contract", async (t) => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const healthy = JSON.stringify({ status: "ok", commit: commit.slice(0, 12) });
    const cases = [
      { name: "matching image", status: 200, body: healthy, accepts: true },
      { name: "old image", status: 200, body: '{"status":"ok","commit":"aaaaaaaaaaaa"}' },
      { name: "missing commit", status: 200, body: '{"status":"ok"}' },
      { name: "failed status", status: 200, body: '{"status":"failed","commit":"0123456789ab"}' },
      { name: "invalid JSON", status: 200, body: "not JSON" },
      { name: "non-200 success", status: 202, body: healthy },
      { name: "redirect", status: 302, body: healthy },
      { name: "private health", status: 404, body: healthy },
      { name: "incomplete transfer", status: 200, body: healthy, truncate: true },
      {
        name: "retries after incomplete transfer",
        status: 200,
        body: healthy,
        truncateOnce: true,
        accepts: true,
      },
    ];
    let response = cases[0];
    let requests = 0;
    const server = createServer((_request, reply) => {
      requests++;
      const truncated = response.truncate || (response.truncateOnce && requests === 1);
      reply.writeHead(response.status, {
        "Content-Type": "application/json",
        Connection: "close",
        ...(truncated ? { "Content-Length": Buffer.byteLength(response.body) + 1 } : {}),
      });
      reply.end(response.body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}/api/health`;
    for (const scenario of cases) {
      await t.test(scenario.name, async () => {
        response = scenario;
        requests = 0;
        const wait = run("bash", [
          path.join(root, "scripts/wait-public-health.sh"),
          url,
          commit,
          scenario.truncateOnce ? "5" : "0",
          "0",
        ]);
        if (scenario.accepts) {
          assert.match((await wait).stdout, /public health HTTP 200, commit 0123456789ab/);
          assert.equal(requests, scenario.truncateOnce ? 2 : 1);
        } else {
          await assert.rejects(wait, { code: 1 });
        }
      });
    }
  });
});
