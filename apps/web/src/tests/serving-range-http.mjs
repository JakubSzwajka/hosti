import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const standaloneDir = path.resolve(
  process.env.HOSTI_RANGE_TEST_STANDALONE_DIR ??
    path.join(sourceRoot, "apps/web/.next/standalone/apps/web"),
);
const appDir = process.env.HOSTI_RANGE_TEST_STANDALONE_DIR
  ? standaloneDir
  : path.join(sourceRoot, "apps/web");
const serverPath = path.join(standaloneDir, "server.js");
const preloadPath = path.resolve(
  process.env.HOSTI_RANGE_TEST_PRELOAD ??
    path.join(sourceRoot, "apps/web/scripts/private-channel-preload.mjs"),
);
const fixturesDir = path.resolve(
  process.env.HOSTI_RANGE_TEST_FIXTURES_DIR ?? path.join(sourceRoot, "fixtures/byte-range"),
);

function http(origin, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, origin);
    const request = httpRequest(
      url,
      { method: options.method ?? "GET", headers: options.headers },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("aborted", () => reject(new Error("HTTP response was aborted")));
        response.on("end", () => {
          if (response.headers["x-hosti-file-length"] !== undefined) {
            reject(new Error("HTTP response exposed an internal file-length header"));
            return;
          }
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.on("error", reject);
    request.setTimeout(options.timeout ?? 15000, () =>
      request.destroy(new Error("HTTP request timed out")),
    );
    if (options.body) request.write(options.body);
    request.end();
  });
}

async function unusedPort() {
  const reservation = createServer();
  reservation.listen(0, "0.0.0.0");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

function terminateGroup(child) {
  if (!child.pid) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      resolve();
    };
    const deadline = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      finish();
    }, 5000);
    child.once("close", finish);
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      finish();
    }
  });
}

test("production HTTP serving preserves byte ranges and identity responses", {
  timeout: 90000,
}, async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "hosti-range-http-"));
  let server;
  let cleanupPromise;
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      if (server) await terminateGroup(server);
      await rm(tempDir, { recursive: true, force: true });
    })();
    return cleanupPromise;
  };
  t.after(cleanup);
  try {
    const dataDir = path.join(tempDir, "data");
    const salt = randomBytes(16);
    const password = randomBytes(24).toString("base64url");
    const key = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const env = {
      ...process.env,
      HOSTI_DATA_DIR: dataDir,
      HOSTI_SECRET: randomBytes(32).toString("hex"),
      HOSTI_OWNER_PASSWORD_HASH: `scrypt:16384:8:1:${salt.toString("base64url")}:${key.toString("base64url")}`,
      HOSTI_KEEP_REVISIONS: "2",
    };
    const tokenResult = spawnSync(
      process.execPath,
      [path.join(appDir, "scripts/new-token.mjs"), "--name", "range-http-test"],
      {
        cwd: appDir,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    assert.equal(tokenResult.status, 0, "test push token is created");
    const token = tokenResult.stdout.match(/^hosti_[\w-]+$/m)?.[0];
    assert(token, "token creation returns a push token");
    const port = await unusedPort();
    const origin = `http://127.0.0.1:${port}`;
    env.HOSTI_PUBLIC_URL = origin;
    env.PORT = String(port);
    env.HOSTNAME = "0.0.0.0";
    server = spawn(process.execPath, ["--import", preloadPath, serverPath], {
      cwd: standaloneDir,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const startupOutput = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Production server startup timed out")),
        60000,
      );
      let output = "";
      const onChunk = (chunk) => {
        output = (output + chunk.toString()).slice(-4096);
        if (/Ready in|started server on|listening on/i.test(output)) {
          clearTimeout(timeout);
          resolve();
        }
      };
      server.stdout.on("data", onChunk);
      server.stderr.on("data", onChunk);
      server.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      server.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Production server exited before readiness (${code})`));
      });
    });
    await startupOutput;
    assert.equal((await http(origin, "/login")).status, 200);

    const tar = spawnSync("tar", ["-czf", "-", "-C", fixturesDir, "."], {
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(tar.status, 0, "byte-range fixture archive is created");
    const pushHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip" };
    for (const slug of ["range-link", "range-pin", "range-private"]) {
      const response = await http(origin, `/api/v1/bundles/${slug}/revisions`, {
        method: "POST",
        headers: pushHeaders,
        body: tar.stdout,
      });
      assert.equal(response.status, 201, `${slug} fixture push succeeds`);
    }
    for (const [slug, sharing] of [
      ["range-link", { mode: "link" }],
      ["range-pin", { mode: "pin", pin: "4821" }],
    ]) {
      const response = await http(origin, `/api/v1/bundles/${slug}/sharing`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(sharing),
      });
      assert.equal(response.status, 200, `${slug} sharing state is set`);
    }

    const login = await http(origin, "/login/submit", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password }).toString(),
    });
    assert.equal(login.status, 303);
    const ownerCookie = login.headers["set-cookie"]?.[0]?.split(";")[0];
    assert(ownerCookie);
    const unlock = await http(origin, "/v/range-pin/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ pin: "4821", next: "/v/range-pin/" }).toString(),
    });
    assert.equal(unlock.status, 303);
    const pinCookie = unlock.headers["set-cookie"]?.[0]?.split(";")[0];
    assert(pinCookie);
    const ownerPage = await http(origin, "/b/range-private", { headers: { Cookie: ownerCookie } });
    assert.equal(ownerPage.status, 200);
    const ownerHtml = ownerPage.body.toString();
    const preview = ownerHtml.match(/\/b\/range-private\/preview\/~[A-Za-z0-9._-]+\//)?.[0];
    assert(preview, "owner page supplies a signed preview grant");

    const modes = [
      { name: "link", prefix: "/v/range-link/" },
      { name: "unlocked pin", prefix: "/v/range-pin/", cookie: pinCookie },
      { name: "owner preview", prefix: "/b/range-private/preview/", cookie: ownerCookie },
      { name: "signed grant", prefix: preview },
    ];
    let count = 0;
    async function check(mode, file, headers, status, expected, contentRange, method = "GET") {
      const response = await http(origin, `${mode.prefix}${file}`, {
        method,
        headers: {
          "Accept-Encoding": "gzip",
          ...(mode.cookie ? { Cookie: mode.cookie } : {}),
          ...headers,
        },
      });
      assert.equal(response.status, status, `${mode.name} ${file} ${method} status`);
      assert.equal(response.headers["content-range"] ?? null, contentRange);
      assert.equal(response.headers["accept-ranges"], "bytes");
      assert.equal(response.headers["content-length"], String(expected.length));
      assert.equal(response.headers["content-encoding"], undefined);
      assert.deepEqual(response.body, method === "HEAD" ? Buffer.alloc(0) : expected);
      count += 1;
    }

    for (const mode of modes) {
      for (const file of ["clip.mp4", "index.html"]) {
        const bytes = await readFile(path.join(fixturesDir, file));
        const baseHeaders = {
          "Accept-Encoding": "gzip",
          ...(mode.cookie ? { Cookie: mode.cookie } : {}),
        };
        const full = await http(origin, `${mode.prefix}${file}`, { headers: baseHeaders });
        assert.equal(full.status, 200);
        assert.equal(full.headers["accept-ranges"], "bytes");
        assert.equal(full.headers["content-length"], String(bytes.length));
        assert.equal(full.headers["content-encoding"], undefined);
        assert.equal(full.headers["content-range"], undefined);
        assert.deepEqual(full.body, bytes);
        count += 1;
        for (const validator of [full.headers.etag, full.headers["last-modified"]].filter(
          Boolean,
        )) {
          await check(
            mode,
            file,
            { Range: "bytes=10-19", "If-Range": validator },
            206,
            bytes.subarray(10, 20),
            `bytes 10-19/${bytes.length}`,
          );
        }
        await check(
          mode,
          file,
          { Range: "bytes=999999-", "If-Range": '"mismatch"' },
          200,
          bytes,
          null,
        );
        await check(
          mode,
          file,
          { Range: "bytes=10-19" },
          206,
          bytes.subarray(10, 20),
          `bytes 10-19/${bytes.length}`,
        );
        await check(
          mode,
          file,
          { Range: "bytes=10-" },
          206,
          bytes.subarray(10),
          `bytes 10-${bytes.length - 1}/${bytes.length}`,
        );
        await check(
          mode,
          file,
          { Range: "bytes=-12" },
          206,
          bytes.subarray(-12),
          `bytes ${bytes.length - 12}-${bytes.length - 1}/${bytes.length}`,
        );
        await check(
          mode,
          file,
          { Range: "bytes=999999-" },
          416,
          Buffer.alloc(0),
          `bytes */${bytes.length}`,
        );
        for (const range of ["bytes=bad", "bytes=9-1", "bytes=0-1,5-6"]) {
          const fullHeaders = await http(origin, `${mode.prefix}${file}`, {
            headers: { ...baseHeaders, Range: range },
          });
          assert.equal(fullHeaders.status, 200);
          assert.equal(fullHeaders.headers["content-length"], String(bytes.length));
          assert.equal(fullHeaders.headers["content-encoding"], undefined);
          assert.equal(fullHeaders.headers["content-range"], undefined);
          assert.deepEqual(fullHeaders.body, bytes);
          count += 1;
        }
        const headCases = [
          { range: undefined },
          { range: "bytes=10-19" },
          { range: "bytes=999999-" },
          { range: "bytes=10-19", ifRange: '"mismatch"' },
        ];
        for (const { range, ifRange } of headCases) {
          const response = await http(origin, `${mode.prefix}${file}`, {
            method: "HEAD",
            headers: {
              ...baseHeaders,
              ...(range ? { Range: range } : {}),
              ...(ifRange ? { "If-Range": ifRange } : {}),
            },
          });
          assert.equal(response.status, 200);
          assert.equal(response.headers["accept-ranges"], "bytes");
          assert.equal(response.headers["content-range"], undefined);
          assert.equal(response.body.length, 0);
          for (const header of [
            "content-length",
            "content-type",
            "etag",
            "last-modified",
            "cache-control",
            "content-security-policy",
            "x-content-type-options",
            "referrer-policy",
          ]) {
            assert.equal(
              response.headers[header],
              full.headers[header],
              `${mode.name} ${file} HEAD ${header}`,
            );
          }
          assert.equal(response.headers["content-encoding"], undefined);
          count += 1;
        }
      }
    }

    for (const [pathname, method] of [
      ["/v/range-private/clip.mp4", "GET"],
      ["/v/range-pin/clip.mp4", "GET"],
      ["/v/unknown-range/clip.mp4", "GET"],
      ["/b/range-private/preview/clip.mp4", "GET"],
      ["/b/range-private/preview/~invalid/clip.mp4", "GET"],
      ["/v/range-private/clip.mp4", "HEAD"],
    ]) {
      const response = await http(origin, pathname, {
        method,
        headers: { "Accept-Encoding": "gzip", Range: "bytes=999999-" },
      });
      assert.equal(response.status, 404);
      assert.equal(response.headers["content-range"], undefined);
      count += 1;
    }
    assert(count > 0);
    process.stdout.write(`Production byte-range HTTP cases passed: ${count}\n`);
  } finally {
    await cleanup();
  }
});
