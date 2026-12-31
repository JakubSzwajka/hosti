import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repo = new URL("..", import.meta.url).pathname;
const sha = "0123456789abcdef0123456789abcdef01234567";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "hosti-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const executable = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o700);
    return path;
  };
  return { root, bin, executable };
}

function run(script, root, env = {}) {
  return spawnSync("bash", [join(repo, script)], {
    cwd: repo,
    env: {
      ...process.env,
      RUNNER_TEMP: root,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      ...env,
    },
    encoding: "utf8",
  });
}

test("context hydration uses existing random persisted names and creates missing contexts", (t) => {
  const { root, executable } = fixture(t);
  const calls = join(root, "docker-calls");
  const existing = "hosti-prod-context-r4nd0m";
  executable(
    "bun",
    `if [[ "$PWD" == */hosti ]]; then
  [[ "$ALCHEMY_STACK_NAME" == hosti ]] || exit 4
  name='hosti-prod-context-r4nd0m'
else
  [[ "$ALCHEMY_STACK_NAME" == hosti-landing ]] || exit 4
  name='landing-prod-context-rand0m'
fi
printf '%s\\t%s\\n' "$name" 'host=ssh://hetzner-manager'`,
  );
  executable(
    "docker",
    `printf '%s\\n' "$*" >> '${calls}'
if [[ "$1" == context && "$2" == inspect ]]; then
  [[ "$3" == '${existing}' ]] || exit 1
  printf '[{"Endpoints":{"docker":{"Host":"ssh://hetzner-manager"}}}]\\n'
elif [[ "$1" == context && "$2" == create ]]; then
  printf '%s\\n' "$3" >> '${calls}'
else
  exit 2
fi`,
  );
  const result = run("scripts/deploy-contexts.sh", root, {
    CONTEXT_NAME: existing,
    RELEASE_STATE_DIR: join(root, "state"),
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /context inspect hosti-prod-context-r4nd0m/);
  assert.match(lines[1], /context inspect landing-prod-context-rand0m/);
  assert.match(lines[2], /context create/);
  assert.match(lines[3], /landing-prod-context-rand0m/);
  assert.match(result.stdout, /Docker contexts hydrated/);
});

test("SSH setup writes both Docker aliases without opening a remote shell", (t) => {
  const { root, executable } = fixture(t);
  executable("ssh-keygen", "exit 0");
  executable("ssh", "exit 91");
  const githubPath = join(root, "github-path");
  const githubEnv = join(root, "github-env");
  writeFileSync(githubPath, "");
  writeFileSync(githubEnv, "");
  const key = "private-test-key";
  const result = run("scripts/release-connect.sh", root, {
    GITHUB_PATH: githubPath,
    GITHUB_ENV: githubEnv,
    DEPLOY_SSH_KEY: key,
    DEPLOY_KNOWN_HOSTS: "manager.example ssh-ed25519 key\nworker.example ssh-ed25519 key",
    DEPLOY_MANAGER_SSH: "deploy@manager.example",
    DEPLOY_WORKER_SSH: "deploy@worker.example",
  });
  assert.equal(result.status, 0, result.stderr);
  const config = readFileSync(join(root, "release-ssh", "config"), "utf8");
  assert.match(config, /Host hetzner-manager/);
  assert.match(config, /Host hosti-worker/);
  assert.match(config, /StrictHostKeyChecking yes/);
  assert.equal(readFileSync(join(root, "release-ssh", "key"), "utf8").trim(), key);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-test-key|manager\.example|worker\.example/,
  );
});

const authenticatedHeartbeatUrl = "http://loki.example:3101/loki/api/v1/push";

function backupEnv(root, extra = {}) {
  const state = join(root, "state");
  mkdirSync(state);
  writeFileSync(
    join(state, "live_image"),
    `ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab@sha256:${"a".repeat(64)}`,
  );
  writeFileSync(join(state, "live_sha"), sha);
  return {
    RELEASE_STATE_DIR: state,
    BACKUP_HEARTBEAT_URL: "http://loki.example:3100/loki/api/v1/push",
    BACKUP_AGE_RECIPIENT: "age1fixturevalue",
    BACKUP_S3_ENDPOINT: "https://objects.example",
    BACKUP_S3_BUCKET: "hosti-backups",
    BACKUP_S3_ACCESS_KEY_ID: "test-access-secret",
    BACKUP_S3_SECRET_ACCESS_KEY: "test-secret-value",
    ...extra,
  };
}

function backupStubs({ root, executable, headSize }) {
  const stored = join(root, "uploaded");
  executable(
    "docker",
    `if [[ "$*" == *'service inspect hosti'* ]]; then printf 'ghcr.io/jakubszwajka/hosti:prod-sha-0123456789ab@sha256:${"a".repeat(64)}\\n'; exit 0; fi
if [[ "$*" == *'volume inspect'* ]]; then exit 0; fi
if [[ "$*" == *'image inspect'* ]]; then printf '[{"Config":{"Env":["APP_COMMIT=${sha}"]}}]\\n'; exit 0; fi
[[ "$*" == *'--network none'* && "$*" == *'--log-driver none'* && "$*" == *'target=/data,readonly'* && "$*" == *'ssh://hosti-worker'* ]] || exit 4
printf 'consistent sqlite copy'`,
  );
  executable(
    "age",
    `while [[ $# -gt 0 ]]; do
  if [[ "$1" == --output ]]; then shift; output="$1"; fi
  shift
done
cat > "$output"`,
  );
  executable(
    "curl",
    `args="$*"
if [[ "$args" == *'/loki/api/v1/push'* ]]; then
  cat > '${join(root, "heartbeat")}'
  printf '%s' "$args" > '${join(root, "heartbeat-args")}'
  if [[ "$args" == *'--config '* ]]; then cp -p "$(printf '%s' "$args" | sed -n 's/.*--config \\([^ ]*\\).*/\\1/p')" '${join(root, "heartbeat-config")}'; fi
  printf '%s' "\${HEARTBEAT_STATUS:-204}"
  exit "\${HEARTBEAT_EXIT:-0}"
fi
if [[ "$args" == *'--upload-file'* ]]; then
  while [[ $# -gt 0 ]]; do if [[ "$1" == --upload-file ]]; then cp "$2" '${stored}'; fi; shift; done
  exit 0
fi
if [[ "$args" == *'--head'* ]]; then printf 'Content-Length: ${headSize}\\r\\n' > "$(printf '%s' "$args" | sed -n 's/.*--output \\([^ ]*\\).*/\\1/p')"; exit 0; fi
exit 5`,
  );
  return stored;
}

test("backup streams a live-image SQLite copy through age and checks uploaded size", (t) => {
  const { root, executable } = fixture(t);
  const stored = backupStubs({ root, executable, headSize: "22" });
  const result = run("scripts/release-backup.sh", root, backupEnv(root));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(stored, "utf8"), "consistent sqlite copy");
  assert.match(result.stdout, /uploaded and verified/);
  const { streams } = JSON.parse(readFileSync(join(root, "heartbeat"), "utf8"));
  assert.deepEqual(streams[0].stream, { job: "backup-heartbeat", app: "hosti" });
  assert.match(streams[0].values[0][0], /^\d{19}$/);
  assert.equal(streams[0].values[0][1], "backup succeeded");
  assert.doesNotMatch(result.stdout + result.stderr, /loki\.example|\.db\.age|hosti\//);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /test-access-secret|test-secret-value|age1fixturevalue/,
  );
});

test("heartbeat sends its credentials through a private file, never as an argument", (t) => {
  const { root, executable } = fixture(t);
  backupStubs({ root, executable, headSize: "22" });
  const result = run(
    "scripts/release-backup.sh",
    root,
    backupEnv(root, {
      BACKUP_HEARTBEAT_URL: authenticatedHeartbeatUrl,
      BACKUP_HEARTBEAT_AUTH: "writer:synthetic-heartbeat",
      BACKUP_HEARTBEAT_REQUIRED: "true",
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(root, "heartbeat-config"), "utf8"),
    'user = "writer:synthetic-heartbeat"\n',
  );
  assert.equal(statSync(join(root, "heartbeat-config")).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(root, "heartbeat-args"), "utf8"), /synthetic-heartbeat/);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-heartbeat|loki\.example/);
});

test("heartbeat never sends its credentials to the port without a password", (t) => {
  const { root, executable } = fixture(t);
  backupStubs({ root, executable, headSize: "22" });
  const result = run(
    "scripts/release-backup.sh",
    root,
    backupEnv(root, {
      BACKUP_HEARTBEAT_AUTH: "writer:synthetic-heartbeat",
      BACKUP_HEARTBEAT_REQUIRED: "true",
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    readFileSync(join(root, "heartbeat-args"), "utf8"),
    /--config|synthetic-heartbeat/,
  );
});

test("heartbeat failure is fatal nightly but only warns before deploy", async (t) => {
  for (const required of ["true", "false", undefined]) {
    for (const extra of [
      { HEARTBEAT_STATUS: "503" },
      { HEARTBEAT_EXIT: "7" },
      { BACKUP_HEARTBEAT_URL: "" },
      { BACKUP_HEARTBEAT_URL: authenticatedHeartbeatUrl },
      {
        BACKUP_HEARTBEAT_URL: authenticatedHeartbeatUrl,
        BACKUP_HEARTBEAT_AUTH: 'writer:bad"value',
      },
    ]) {
      await t.test(`${required ?? "default"} ${JSON.stringify(extra)}`, (t) => {
        const { root, executable } = fixture(t);
        const stored = backupStubs({ root, executable, headSize: "22" });
        const result = run(
          "scripts/release-backup.sh",
          root,
          backupEnv(root, {
            ...extra,
            BACKUP_HEARTBEAT_REQUIRED: required,
          }),
        );
        assert.equal(result.status, required === "true" ? 1 : 0);
        assert.equal(readFileSync(stored, "utf8"), "consistent sqlite copy");
        assert.equal(
          result.stderr,
          required === "true"
            ? "Backup heartbeat failed after verified upload.\n"
            : "Warning: backup verified, but heartbeat delivery failed; continuing release.\n",
        );
        assert.doesNotMatch(
          result.stdout + result.stderr,
          /Encrypted backup failed|loki\.example|\.db\.age|test-secret-value/,
        );
      });
    }
  }
});

test("nightly source capture feeds the consistent backup without release state", (t) => {
  const { root, executable } = fixture(t);
  const stored = backupStubs({ root, executable, headSize: "22" });
  const env = backupEnv(root);
  rmSync(join(env.RELEASE_STATE_DIR, "live_image"));
  rmSync(join(env.RELEASE_STATE_DIR, "live_sha"));
  const source = run("scripts/release-backup-source.sh", root, env);
  assert.equal(source.status, 0, source.stderr);
  assert.equal(source.stdout, "Backup source verified\n");
  assert.equal(readFileSync(join(env.RELEASE_STATE_DIR, "live_sha"), "utf8").trim(), sha);
  const result = run("scripts/release-backup.sh", root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(stored, "utf8"), "consistent sqlite copy");
});

test("nightly source discovery rejects unverified images and hides private errors", (t) => {
  const { root, executable } = fixture(t);
  executable("docker", "printf 'private-host-node-secret\\n'; exit 0");
  const result = run("scripts/release-backup-source.sh", root);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Backup source verification failed\n");
});

test("backup failure at the object-size boundary stays closed and hides credentials", (t) => {
  const { root, executable } = fixture(t);
  backupStubs({ root, executable, headSize: "1" });
  const result = run("scripts/release-backup.sh", root, backupEnv(root));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Encrypted backup failed/);
  assert.throws(() => readFileSync(join(root, "heartbeat")), { code: "ENOENT" });
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /test-access-secret|test-secret-value|age1fixturevalue/,
  );
});
