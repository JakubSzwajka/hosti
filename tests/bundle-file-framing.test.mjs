import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { installBundleFileFraming } from "../apps/web/scripts/bundle-file-framing.mjs";

let server;
let origin;

before(async () => {
  installBundleFileFraming(http);
  server = http.createServer((request, response) => {
    if (request.url === "/bundle") {
      response.statusCode = 206;
      response.setHeader("Content-Range", "bytes 2-5/10");
      response.setHeader("x-hosti-file-length", "4");
    }
    response.setHeader("X-Seen-Accept-Encoding", request.headers["accept-encoding"] ?? "");
    if (request.method === "HEAD") response.end();
    else {
      response.write("2345");
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

describe("bundle file framing across the Node HTTP boundary", () => {
  it("preserves byte length without exposing the internal header or compressing byte windows", async () => {
    const response = await fetch(`${origin}/bundle`, {
      headers: { "Accept-Encoding": "gzip", "X-Hosti-File-Length": "99999" },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-length"), "4");
    assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(response.headers.get("x-hosti-file-length"), null);
    assert.equal(response.headers.get("x-seen-accept-encoding"), "identity");
    assert.equal(await response.text(), "2345");
  });

  it("keeps the same byte length for HEAD with no body", async () => {
    const response = await fetch(`${origin}/bundle`, { method: "HEAD" });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-length"), "4");
    assert.equal(response.headers.get("x-hosti-file-length"), null);
    assert.equal(await response.text(), "");
  });

  it("does not trust incoming framing headers or change other responses", async () => {
    const response = await fetch(origin, {
      headers: { "Accept-Encoding": "gzip", "X-Hosti-File-Length": "99999" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), null);
    assert.equal(response.headers.get("x-seen-accept-encoding"), "gzip");
    assert.equal(await response.text(), "2345");
  });
});
