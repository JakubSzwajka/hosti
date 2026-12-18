import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  HOST_BUNDLE_PREFIX,
  HOST_BUNDLES,
  installHostBundles,
} from "../apps/web/scripts/host-bundles.mjs";

const MAPPED = "wiki.example.test";
const OTHER = "hosti.example.test";

let server;
let port;
const seen = [];
const upgrades = [];

function raw(target, headers = {}) {
  const lines = [
    `GET ${target} HTTP/1.1`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
  ];
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
      resolve({ status, text, body: text.split("\r\n\r\n").slice(1).join("\r\n\r\n") });
    });
    socket.end(`${lines.join("\r\n")}\r\nConnection: close\r\n\r\n`);
  });
}

function staysInPrefix(url) {
  const inside = (pathname) => pathname.startsWith(`${HOST_BUNDLE_PREFIX}/`);
  const { pathname } = new URL(url, "http://n");
  let decoded;
  try {
    decoded = path.posix.normalize(decodeURIComponent(pathname));
  } catch {
    decoded = pathname;
  }
  return url.startsWith(`${HOST_BUNDLE_PREFIX}/`) && inside(pathname) && inside(decoded);
}

before(async () => {
  // A shim, so the real node:http stays unpatched for every other test in this process.
  const shim = { createServer: http.createServer };
  installHostBundles(shim, { HOSTI_HOST_BUNDLES: `${MAPPED}=host-wiki` });
  server = shim.createServer((request, response) => {
    seen.push(request.url);
    response.setHeader("X-Seen-Url", request.url);
    response.end("listener");
  });
  server.on("upgrade", (request, socket) => {
    upgrades.push(request.headers.host);
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});

after(async () => {
  Reflect.deleteProperty(globalThis, HOST_BUNDLES);
  await new Promise((resolve) => server.close(resolve));
});

describe("the bundle host preload on a real Node server", () => {
  it("never hands the app a target that leaves the internal prefix", async () => {
    const targets = [
      "/..",
      "/../",
      "/../b/x",
      "/..#",
      "/%2e%2e#",
      "/%2E%2E#/b",
      "/.%2e/b",
      "/%2e./b",
      "/./b",
      "/.",
      "/x/..",
      "/x/../..",
      "/x/..#",
      "/..?",
      "/..?x=1",
      "/?#/../..",
      "/#",
      "/a?b#c",
      "/..;/b",
      "/%2e%2e%2fb",
      "/%2e%2e%5cb",
      "/..%2f..%2fb",
      "/%2e%2e/%2e%2e/b",
      "/%252e%252e/b",
      "/..\\b",
      "/\\..",
      "//b",
      "///b",
      "/x//../b",
      "/..%00",
      "/.\t./b",
      "http://evil.example/b",
      "*",
      "/index.html",
      "/page.html?topic=x",
      "/b/other-bundle",
    ];
    for (const target of targets) {
      const before = seen.length;
      const response = await raw(target, { Host: MAPPED });
      if (seen.length === before) {
        assert.ok([400, 404].includes(response.status), `${target}: ${response.status}`);
        continue;
      }
      const url = seen.at(-1);
      assert.ok(staysInPrefix(url), `${JSON.stringify(target)} reached the app as ${url}`);
    }
    for (const target of ["/..#", "/%2e%2e#", "/index.html#top", "/%2e%2e%2fb"]) {
      const response = await raw(target, { Host: MAPPED });
      assert.equal(response.status, 404, target);
      assert.equal(response.body, "Not found\n", target);
      assert.match(response.text, /cross-origin-resource-policy: same-origin/i);
    }
    const plain = await raw("/index.html", { Host: MAPPED });
    assert.match(plain.text, /x-seen-url: \/v\/~host\/index\.html/i);
    assert.match(plain.text, /cache-control: private, no-store/i);
    assert.match(plain.text, /cross-origin-resource-policy: same-origin/i);
  });

  it("answers a near miss of the host name with the plain 404", async () => {
    for (const host of [`${MAPPED}.`, `${MAPPED}:443`, `${MAPPED.toUpperCase()}.:80`]) {
      const before = seen.length;
      const response = await raw("/", { Host: host });
      assert.equal(response.status, 404, host);
      assert.equal(seen.length, before, host);
    }
    const other = await raw("/..#", { Host: OTHER });
    assert.equal(other.status, 200);
    assert.match(other.text, /x-seen-url: \/\.\.#/i);
  });

  it("refuses service worker script fetches on the mapped host only", async () => {
    const mapped = await raw("/sw.js", { Host: MAPPED, "Service-Worker": "script" });
    assert.equal(mapped.status, 404);
    assert.doesNotMatch(mapped.text, /service-worker-allowed/i);
    const other = await raw("/sw.js", { Host: OTHER, "Service-Worker": "script" });
    assert.equal(other.status, 200);
  });

  it("forwards every other event with exactly its own arguments", () => {
    const received = [];
    server.on("hosti-probe", (...args) => received.push(args));
    server.emit("hosti-probe");
    server.emit("hosti-probe", 1);
    server.emit("hosti-probe", 1, undefined, 3);
    assert.deepEqual(received, [[], [1], [1, undefined, 3]]);
  });

  it("destroys upgrade requests on the mapped host and leaves other hosts' upgrades alone", async () => {
    const upgrade = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13" };
    const headers = (host) => ({
      ...upgrade,
      Host: host,
      "Sec-WebSocket-Key": Buffer.from("the sample nonce").toString("base64"),
    });
    const before = upgrades.length;
    for (const host of [MAPPED, `${MAPPED}:443`]) {
      const response = await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        const chunks = [];
        socket.on("data", (chunk) => chunks.push(chunk));
        socket.on("error", reject);
        socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
        const lines = Object.entries(headers(host)).map(([k, v]) => `${k}: ${v}`);
        socket.write(`GET /socket HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      });
      assert.equal(response, "", host);
    }
    assert.equal(upgrades.length, before);
    const other = await new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("error", reject);
      socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      const lines = Object.entries(headers(OTHER)).map(([k, v]) => `${k}: ${v}`);
      socket.write(`GET /socket HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    });
    assert.match(other, /^HTTP\/1\.1 101/);
    assert.deepEqual(upgrades.slice(before), [OTHER]);
  });
});
