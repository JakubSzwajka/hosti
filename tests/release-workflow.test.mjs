import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/release-create.yml"), "utf8");

const githubExpression = (body) => ["$", "{", "{", body, "}", "}"].join("");

const position = (text) => {
  const index = workflow.indexOf(text);
  assert.notEqual(index, -1, `workflow is missing ${text}`);
  return index;
};

describe("gated two-image release workflow", () => {
  it("blocks Dokploy releases and redeploys when Alchemy owns the app", () => {
    const condition = workflow
      .match(/\n {2}deploy:[\s\S]*?\n {4}if: \$\{\{ (.*?) \}\}/)[1]
      .replaceAll("cancelled()", "cancelled")
      .replaceAll("inputs.dry_run", "dryRun")
      .replaceAll("vars.HOSTI_DEPLOY_TARGET", "target")
      .replaceAll("needs.build-and-tag.result", "result")
      .replaceAll("inputs.redeploy", "redeploy");
    for (const [target, result, redeploy, expected] of [
      ["alchemy", "success", "", false],
      ["alchemy", "skipped", "v0.9.1", false],
      ["", "success", "", true],
      ["dokploy", "skipped", "v0.9.1", true],
      ["", "failure", "", false],
    ]) {
      assert.equal(
        runInNewContext(condition, { target, result, redeploy, cancelled: false, dryRun: false }),
        expected,
      );
    }
  });

  it("runs only by workflow dispatch and keeps dry runs side-effect free", () => {
    assert.match(workflow, /on:\n {2}workflow_dispatch:/);
    assert.doesNotMatch(workflow, /\n {2}push:/);
    assert.match(workflow, /if: \$\{\{ !inputs\.dry_run \}\}/);
    assert.match(workflow, /Nothing built, tagged or deployed\./);
    assert.match(
      workflow,
      /for name in DOKPLOY_BASE_URL DOKPLOY_API_KEY DOKPLOY_APPLICATION_ID APP_URL; do/g,
    );
    assert.doesNotMatch(workflow, /DOKPLOY_LANDING_APPLICATION_ID/);
    assert.match(workflow, /if: \$\{\{ !cancelled\(\) && !inputs\.dry_run/);
    assert.doesNotMatch(workflow, /always\(\) && !cancelled\(\)/);
  });

  it("keeps Slack notices enabled by default and lets dispatch skip only the notice", () => {
    assert.match(
      workflow,
      /notify:\n {8}description: Post the deployment result to Slack\n {8}type: boolean\n {8}default: true/,
    );
    assert.match(
      workflow,
      /- name: Notify Slack\n        if: \$\{\{ always\(\) && github\.ref == 'refs\/heads\/main' && inputs\.notify \}\}\n        continue-on-error: true/,
    );
    assert.match(workflow, /SLACK_BOT_TOKEN: \$\{\{ secrets\.SLACK_BOT_TOKEN \}\}/);
    assert.match(
      workflow,
      /jq -n --arg c C0CN3MPU3J4 --arg t "\$msg" '\{channel:\$c,text:\$t\}' \| curl -sf -X POST https:\/\/slack\.com\/api\/chat\.postMessage/,
    );
    assert.match(workflow, /Authorization: Bearer \$SLACK_BOT_TOKEN/);
    assert.match(workflow, /jq -e \.ok/);
    assert.doesNotMatch(workflow, /discord/i);
    assert.match(workflow, /if: \$\{\{ !cancelled\(\) && !inputs\.dry_run/);
  });

  it("does not gate a release or a redeploy on the live landing health", () => {
    assert.doesNotMatch(workflow, /Preflight landing health/);
    assert.doesNotMatch(workflow, /Landing preflight failed/);
    assert.doesNotMatch(workflow, /endpoint="\$\{LANDING_URL%\/\}/);
    // The landing origin is only printed in the operator's deploy summary.
    const landingUrlExpression = "$" + "{LANDING_URL%/}";
    assert.equal(workflow.split(landingUrlExpression).length - 1, 1);
    assert.ok(position(landingUrlExpression) > position("Print the landing deploy command"));
  });

  it("pushes app and landing immutable tags before creating the release tag", () => {
    const appBuild = position(`file: ${githubExpression(" env.DOCKERFILE ")}`);
    const landingBuild = position(`file: ${githubExpression(" env.LANDING_DOCKERFILE ")}`);
    const gitTag = position('gh release create "$VERSION"');

    assert.ok(appBuild < landingBuild);
    assert.ok(landingBuild < gitTag);
    assert.match(workflow, /:prod-sha-\$\{\{ steps\.version\.outputs\.sha12 \}\}/);
    assert.match(workflow, /:landing-prod-sha-\$\{\{ steps\.version\.outputs\.sha12 \}\}/);
    assert.match(workflow, /build-args: APP_COMMIT=\$\{\{ github\.sha \}\}/);
    assert.match(workflow, /LANDING_DOCKERFILE: landing\/Dockerfile/);
    assert.match(workflow, /RELEASE_MARK_LATEST: "false"/);
    assert.match(workflow, /--target "\$GITHUB_SHA"/);
    assert.doesNotMatch(workflow, /git push origin/);
    assert.match(workflow, /--latest="\$RELEASE_MARK_LATEST"/);
  });

  it("checks both immutable images before deploying the app to Dokploy", () => {
    const imageCheck = position("Check release images exist");
    const appDeploy = position("Deploy app to Dokploy");

    assert.ok(imageCheck < appDeploy);
    assert.match(workflow, /docker manifest inspect "\$image"/);
    assert.match(
      workflow,
      /LANDING_IMAGE=ghcr\.io\/\$\{GITHUB_REPOSITORY,,\}:landing-prod-sha-\$\{sha:0:12\}/,
    );
  });

  it("keeps the CI redirect smoke query-string check", () => {
    const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");

    assert.match(ci, /\/v\/example\?x=y/);
    assert.match(ci, /hosti-private\.kubaszwajka\.com\/v\/example\?x=y/);
  });

  it("accepts only HTTP 200 health with the expected image commit", async (t) => {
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
        name: "retries after an incomplete transfer",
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
    const run = promisify(execFile);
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

  it("waits for the app health, then tells the operator to deploy landing with Alchemy", () => {
    const appHealth = position("Wait for the new commit on health");
    const landingCommand = position("Print the landing deploy command");

    assert.ok(appHealth < landingCommand);
    assert.doesNotMatch(workflow, /Deploy landing to Dokploy/);
    assert.doesNotMatch(workflow, /Wait for the landing commit on health/);
    assert.match(workflow, /HEALTH_PATH: \/api\/health/);
    assert.match(workflow, /LANDING_HEALTH_PATH: \/healthz/);
    assert.match(workflow, /LANDING_DEPLOY_HOST: hosti\.kubaszwajka\.com/);
    assert.match(
      workflow,
      /echo "alchemy\/landing\/deploy\.sh deploy \$\{VERSION\} \$\{LANDING_DEPLOY_HOST\}"/,
    );
    assert.match(workflow, /serves commit \$\{SHA12\}/);
    assert.match(workflow, /tee -a "\$GITHUB_STEP_SUMMARY"/);
    assert.match(
      workflow,
      /bash scripts\/wait-public-health\.sh "\$\{URL%\/\}\$\{HEALTH_PATH\}" "\$SHA12"/,
    );
  });
});
