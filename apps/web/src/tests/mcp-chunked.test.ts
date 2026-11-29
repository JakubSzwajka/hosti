import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { create } from "tar";
import { describe, expect, it } from "vitest";
import { call, dataDir, publish, upload } from "./mcp-fixture";
import { makeTar, tarFixture } from "./test-fixtures";
import {
  staged,
  putStream,
  putBody,
  part,
  digest,
  randomFile,
  previewFile,
} from "./mcp-chunk-fixture";

const MiB = 1024 * 1024;
const partBytes = 32 * MiB;

describe("MCP chunked uploads through the route", () => {
  it("pushes an incompressible archive over 100 MiB with bounded memory and serves exact bytes and ranges", async () => {
    await publish("warmup");
    const fixture = path.join(dataDir, "large-fixture");
    await fs.mkdir(fixture);
    const index = Buffer.from('<video src="demo-0.mp4" controls></video>');
    await fs.writeFile(path.join(fixture, "index.html"), index);
    const hashes = new Map([["index.html", createHash("sha256").update(index).digest("hex")]]);
    for (let i = 0; i < 3; i++) {
      const file = `demo-${i}.mp4`;
      hashes.set(file, await randomFile(path.join(fixture, file), 36 * MiB));
    }
    const archive = path.join(dataDir, "large.tar.gz");
    await create({ cwd: fixture, file: archive, gzip: true, portable: true }, [...hashes.keys()]);
    const total = (await fs.stat(archive)).size;
    expect(total).toBeGreaterThan(100 * MiB);
    const grant = await call("push", { slug: "large-private" });
    expect(grant.limits).toMatchObject({
      maxCompressedBytes: 209715200,
      maxFileBytes: 52428800,
      maxFiles: 2000,
      maxPartBytes: 33554432,
      maxStagingBytes: 1073741824,
      maxUnpackedBytes: 536870912,
    });
    const baseline = process.memoryUsage();
    const peak = { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers };
    const sample = () => {
      const current = process.memoryUsage();
      peak.rss = Math.max(peak.rss, current.rss);
      peak.arrayBuffers = Math.max(peak.arrayBuffers, current.arrayBuffers);
    };
    const sampler = setInterval(sample, 5);
    try {
      for (let start = 0; start < total; start += partBytes) {
        const end = Math.min(start + partBytes, total) - 1;
        const response = await putStream(
          grant.url,
          createReadStream(archive, { start, end }),
          `bytes ${start}-${end}/${total}`,
        );
        expect(response.status).toBe(end + 1 === total ? 201 : 202);
        if (end + 1 < total) {
          expect(await response.json()).toEqual({ received: end + 1, total });
          expect((await fs.stat(staged(grant.url))).mode & 0o777).toBe(0o600);
        } else {
          expect(await response.json()).toMatchObject({
            bundle: "large-private",
            revision: 1,
            sharing: { mode: "private" },
          });
        }
        sample();
      }
    } finally {
      clearInterval(sampler);
    }
    const growth = {
      rss: peak.rss - baseline.rss,
      arrayBuffers: peak.arrayBuffers - baseline.arrayBuffers,
    };
    process.stdout.write(
      `HOSTI-152 memory ${JSON.stringify({ archiveBytes: total, baseline: { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers }, peak, growth })}\n`,
    );
    expect(growth.rss).toBeLessThan(64 * MiB);
    expect(growth.arrayBuffers).toBeLessThan(64 * MiB);
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
    expect((await upload(grant.url, await tarFixture("single-file"))).status).toBe(409);
    for (const [file, expected] of hashes) {
      const response = await previewFile("large-private", file);
      expect(response.status).toBe(200);
      if (!response.body) throw new Error("Missing served body");
      expect(await digest(Readable.fromWeb(response.body as never))).toBe(expected);
    }
    const response = await previewFile("large-private", "demo-0.mp4", {
      Range: "bytes=1000000-1065535",
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 1000000-1065535/${36 * MiB}`);
    expect(
      createHash("sha256")
        .update(Buffer.from(await response.arrayBuffer()))
        .digest("hex"),
    ).toBe(
      await digest(
        createReadStream(path.join(fixture, "demo-0.mp4"), { start: 1000000, end: 1065535 }),
      ),
    );
  }, 120_000);

  it("returns the received offset for retries, rejects total changes and rolls back short and long bodies", async () => {
    const grant = await call("push", { slug: "resumable" });
    const bytes = await tarFixture("single-file");
    const first = bytes.subarray(0, 10);
    expect((await part(grant.url, first, 0, bytes.length)).status).toBe(202);
    for (const [start, total] of [
      [0, bytes.length],
      [11, bytes.length],
      [10, bytes.length + 1],
    ]) {
      const refused = await part(grant.url, first, start ?? 0, total ?? 0);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ received: 10, total: bytes.length });
    }
    for (const size of [2, 4]) {
      const refused = await upload(grant.url, bytes.subarray(10, 10 + size), {
        "Content-Range": `bytes 10-12/${bytes.length}`,
      });
      expect(refused.status).toBe(400);
      expect((await fs.stat(staged(grant.url))).size).toBe(10);
    }
    expect((await part(grant.url, bytes.subarray(10), 10, bytes.length)).status).toBe(201);
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  });

  it.each([
    "bytes */10",
    "bytes 2-1/10",
    "bytes 0-10/10",
    "bytes -1-1/10",
    "bytes 0-0/0",
    "bytes 0-1/*",
    "bytes 0-1/9007199254740992",
    "bytes 0-1/10 junk",
  ])("rejects malformed range %s without staging bytes", async (range) => {
    const grant = await call("push", { slug: "malformed" });
    expect((await upload(grant.url, Buffer.from("x"), { "Content-Range": range })).status).toBe(
      400,
    );
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  });

  it.each([
    [`bytes 0-${partBytes}/${partBytes + 1}`, 413],
    [`bytes 0-0/${200 * MiB + 1}`, 413],
  ])("bounds declared part and archive size: %s", async (range, status) => {
    const grant = await call("push", { slug: "oversize" });
    expect((await upload(grant.url, Buffer.from("x"), { "Content-Range": range })).status).toBe(
      status,
    );
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  });

  it("rejects concurrent PUTs on one grant without interleaving bytes", async () => {
    const grant = await call("push", { slug: "concurrent" });
    const bytes = await tarFixture("single-file");
    let proceed: (() => void) | undefined;
    let started: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = putBody(
      grant.url,
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            started?.();
            await waiting;
            controller.enqueue(bytes.subarray(0, 10));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      `bytes 0-9/${bytes.length}`,
    );
    await reading;
    try {
      expect((await part(grant.url, bytes.subarray(0, 10), 0, bytes.length)).status).toBe(409);
    } finally {
      proceed?.();
    }
    expect((await first).status).toBe(202);
    expect(await fs.readFile(staged(grant.url))).toEqual(bytes.subarray(0, 10));
    expect((await part(grant.url, bytes.subarray(10), 10, bytes.length)).status).toBe(201);
  });

  it("rolls back an interrupted part and accepts a retry at the same offset", async () => {
    const grant = await call("push", { slug: "interrupted" });
    const bytes = await tarFixture("single-file");
    expect((await part(grant.url, bytes.subarray(0, 5), 0, bytes.length)).status).toBe(202);
    const interrupted = await putStream(
      grant.url,
      Readable.from(
        (async function* () {
          yield bytes.subarray(5, 8);
          throw new Error("Synthetic disconnect");
        })(),
      ),
      `bytes 5-9/${bytes.length}`,
    );
    expect(interrupted.status).toBe(400);
    expect((await fs.stat(staged(grant.url))).size).toBe(5);
    expect((await part(grant.url, bytes.subarray(5), 5, bytes.length)).status).toBe(201);
  });

  it("removes staging and consumes the grant after final unpack failure", async () => {
    const grant = await call("push", { slug: "invalid-final" });
    expect((await part(grant.url, Buffer.from("bad"), 0, 6)).status).toBe(202);
    expect((await part(grant.url, Buffer.from("bad"), 3, 6)).status).toBe(400);
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
    expect((await part(grant.url, Buffer.from("badbad"), 0, 6)).status).toBe(409);
    expect((await call("get_bundle", { slug: "invalid-final" })).error).toBe("not_found");
  });

  it("rejects expired grants and sweeps their staging file at the next issue", async () => {
    const grant = await call("push", { slug: "expiring-part" });
    expect((await part(grant.url, Buffer.from("abc"), 0, 6)).status).toBe(202);
    const file = staged(grant.url).replace(/\.part$/, ".json");
    const state = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...state, expiresAt: 1 }));
    expect((await part(grant.url, Buffer.from("def"), 3, 6)).status).toBe(404);
    await call("push", { slug: "sweep" });
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
    expect(await fs.stat(file).catch(() => null)).toBeNull();
  });

  it("returns 413 for files over 50 MiB and for a streaming gzip bomb over 512 MiB", async () => {
    const tooBig = await call("push", { slug: "file-cap" });
    const file = makeTar([{ name: "index.html", declaredSize: 50 * MiB + 1 }]);
    expect((await part(tooBig.url, file, 0, file.length)).status).toBe(413);
    expect(await fs.stat(staged(tooBig.url)).catch(() => null)).toBeNull();
    const fixture = path.join(dataDir, "bomb-fixture");
    await fs.mkdir(fixture);
    const names = [];
    for (let i = 0; i < 11; i++) {
      const name = i === 0 ? "index.html" : `zeros-${i}.mp4`;
      const handle = await fs.open(path.join(fixture, name), "w");
      await handle.truncate(49 * MiB);
      await handle.close();
      names.push(name);
    }
    const archive = path.join(dataDir, "bomb.tar.gz");
    await create({ cwd: fixture, file: archive, gzip: true }, names);
    const grant = await call("push", { slug: "unpacked-cap" });
    const total = (await fs.stat(archive)).size;
    const response = await putStream(
      grant.url,
      createReadStream(archive),
      `bytes 0-${total - 1}/${total}`,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "unpacked_too_large" });
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
    expect(
      await fs.stat(path.join(dataDir, "bundles", "unpacked-cap", "r1")).catch(() => null),
    ).toBeNull();
    expect((await call("get_bundle", { slug: "unpacked-cap" })).error).toBe("not_found");
  }, 120_000);
});
