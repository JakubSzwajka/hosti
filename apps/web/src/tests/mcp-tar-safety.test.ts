import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { create } from "tar";
import { expect, it } from "vitest";
import { call, dataDir, publish, upload } from "./mcp-fixture";
import { putStream, staged } from "./mcp-chunk-fixture";
import { makeTar, tarFixture } from "./test-fixtures";

const MiB = 1024 * 1024;

it("rejects nested gzip instead of allowing the tar parser to decompress again", async () => {
  const grant = await call("push", { slug: "nested-gzip" });
  const response = await upload(grant.url, gzipSync(await tarFixture("single-file")));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "nested_compression" });
  expect((await call("get_bundle", { slug: "nested-gzip" })).error).toBe("not_found");
});

it("counts a huge ignored __MACOSX entry against decoded bytes", async () => {
  const fixture = path.join(dataDir, "ignored-source");
  await fs.mkdir(path.join(fixture, "__MACOSX"), { recursive: true });
  await fs.writeFile(path.join(fixture, "index.html"), "<h1>test</h1>");
  const ignored = await fs.open(path.join(fixture, "__MACOSX", "zeros"), "wx");
  await ignored.truncate(513 * MiB);
  await ignored.close();
  const archive = path.join(dataDir, "ignored.tar.gz");
  await create({ file: archive, cwd: fixture, gzip: true }, ["."]);
  const grant = await call("push", { slug: "ignored-cap" });
  const total = (await fs.stat(archive)).size;
  const response = await putStream(
    grant.url,
    createReadStream(archive),
    `bytes 0-${total - 1}/${total}`,
  );
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: "unpacked_too_large" });
  expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  expect((await call("get_bundle", { slug: "ignored-cap" })).error).toBe("not_found");
}, 120_000);

it.each([256, 513])(
  "discards %i MiB after tar EOF with bounded memory and enforces the decoded cap",
  async (padding) => {
    await publish("warmup");
    const archive = path.join(dataDir, "trailing.tar.gz");
    const zeros = Buffer.alloc(64 * 1024);
    await pipeline(
      Readable.from(
        (async function* () {
          yield gunzipSync(makeTar([{ name: "index.html", content: "<h1>padding</h1>" }]));
          for (let n = 0; n < padding * 16; n++) yield zeros;
        })(),
      ),
      createGzip(),
      createWriteStream(archive),
    );
    const grant = await call("push", { slug: "trailing-padding" });
    const baseline = process.memoryUsage();
    const peak = { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers };
    const sample = () => {
      const current = process.memoryUsage();
      peak.rss = Math.max(peak.rss, current.rss);
      peak.arrayBuffers = Math.max(peak.arrayBuffers, current.arrayBuffers);
    };
    const timer = setInterval(sample, 5);
    const total = (await fs.stat(archive)).size;
    let response: Response;
    try {
      response = await putStream(
        grant.url,
        createReadStream(archive),
        `bytes 0-${total - 1}/${total}`,
      );
      sample();
    } finally {
      clearInterval(timer);
    }
    expect(response.status).toBe(padding > 512 ? 413 : 201);
    if (padding > 512) expect(await response.json()).toMatchObject({ error: "unpacked_too_large" });
    const growth = {
      rss: peak.rss - baseline.rss,
      arrayBuffers: peak.arrayBuffers - baseline.arrayBuffers,
    };
    process.stdout.write(
      `HOSTI-152 trailing memory ${JSON.stringify({ paddingMiB: padding, baseline: { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers }, peak, growth })}\n`,
    );
    expect(growth.rss).toBeLessThan(64 * MiB);
    expect(growth.arrayBuffers).toBeLessThan(64 * MiB);
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  },
  120_000,
);
