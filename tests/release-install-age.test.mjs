import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = new URL("..", import.meta.url).pathname;
const pinnedUrl =
  "https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz";
const pinnedDigest = "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd";
const proxyError = "curl: (7) Failed to connect to proxy.corp.internal port 3128";
const realSha256sum = spawnSync("bash", ["-c", "command -v sha256sum"], {
  encoding: "utf8",
}).stdout.trim();

function fixture(t, { failures = 0, tampered = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hosti-install-age-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner");
  mkdirSync(bin);
  mkdirSync(runnerTemp);
  mkdirSync(join(root, "release/age"), { recursive: true });
  const executable = (path, body) => {
    writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(path, 0o700);
  };
  executable(join(root, "release/age/age"), "echo v1.4.0");
  executable(join(root, "release/age/age-keygen"), "echo age-keygen");
  const archive = join(root, "age.tar.gz");
  const packed = spawnSync("tar", ["-czf", archive, "-C", join(root, "release"), "age"]);
  assert.equal(packed.status, 0);
  const fixtureDigest = spawnSync(realSha256sum, [archive], { encoding: "utf8" }).stdout.split(
    " ",
  )[0];
  const payload = join(root, "payload");
  writeFileSync(payload, tampered ? "tampered" : readFileSync(archive));
  executable(join(bin, "uname"), '[[ "$1" == -s ]] && echo Linux || echo x86_64');
  executable(join(bin, "sleep"), "exit 0");
  executable(
    join(bin, "sha256sum"),
    `read -r expected file
[[ "$expected" == '${pinnedDigest}' ]] || exit 1
printf '%s  %s\\n' '${fixtureDigest}' "$file" | '${realSha256sum}' "$@"`,
  );
  executable(
    join(bin, "curl"),
    `printf '%s\\n' "\${!#}" >> '${root}/downloads'
if (( $(wc -l < '${root}/downloads') <= ${failures} )); then
  echo '${proxyError}' >&2
  exit 7
fi
while (( $# > 0 )); do
  if [[ "$1" == --output ]]; then cp '${payload}' "$2"; shift; fi
  shift
done`,
  );
  const githubPath = join(root, "github-path");
  const result = spawnSync("bash", [join(repo, "scripts/release-install-age.sh")], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: runnerTemp,
      GITHUB_PATH: githubPath,
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    result,
    binDir: join(runnerTemp, "age-bin"),
    downloads: read(join(root, "downloads")),
    githubPath: read(githubPath),
  };
}

const retry = (attempt) => `age download attempt ${attempt} failed, retrying.\n`;

function assertNoCurlDiagnostics(result) {
  assert.doesNotMatch(result.stdout + result.stderr, /proxy\.corp\.internal|curl:/);
}

test("installs pinned age and age-keygen after transient download failures", (t) => {
  const { result, binDir, downloads, githubPath } = fixture(t, { failures: 2 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(downloads, `${pinnedUrl}\n`.repeat(3));
  assert.equal(result.stderr, retry(1) + retry(2));
  assert.equal(result.stdout, "v1.4.0\nPinned age installed.\n");
  assertNoCurlDiagnostics(result);
  for (const name of ["age", "age-keygen"]) {
    assert.equal(statSync(join(binDir, name)).mode & 0o777, 0o755, name);
  }
  assert.equal(githubPath, `${binDir}\n`);
});

test("fails after four download attempts with only generic messages", (t) => {
  const { result, binDir, downloads, githubPath } = fixture(t, { failures: 4 });
  assert.equal(result.status, 1);
  assert.equal(downloads, `${pinnedUrl}\n`.repeat(4));
  assert.equal(
    result.stderr,
    `${retry(1) + retry(2) + retry(3)}age download failed after 4 attempts.\n`,
  );
  assertNoCurlDiagnostics(result);
  assert.equal(existsSync(binDir), false);
  assert.equal(githubPath, "");
});

test("rejects a checksum mismatch after one download without retrying", (t) => {
  const { result, binDir, downloads, githubPath } = fixture(t, { tampered: true });
  assert.equal(result.status, 1);
  assert.equal(downloads, `${pinnedUrl}\n`);
  assert.equal(result.stderr, "age checksum mismatch.\n");
  assert.equal(existsSync(binDir), false);
  assert.equal(githubPath, "");
});
