import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { call, dataDir, upload } from "./mcp-fixture";
import { part, putBody, staged } from "./mcp-chunk-fixture";
import { tarFixture } from "./test-fixtures";
import { PUT } from "@/app/api/mcp/uploads/[id]/route";

const MiB = 1024 * 1024;
const capacity = 1024 * MiB;

async function fillStaging(size: number) {
  while (size > 0) {
    const grant = await call("push", { slug: "occupied" });
    const handle = await fs.open(staged(grant.url), "wx", 0o600);
    const count = Math.min(size, 200 * MiB);
    await handle.truncate(count);
    await handle.close();
    size -= count;
  }
}

it("counts persisted staging files against the aggregate 1 GiB budget", async () => {
  const grant = await call("push", { slug: "budget" });
  await fillStaging(capacity);
  const response = await part(grant.url, Buffer.from("a"), 0, 2);
  expect(response.status).toBe(507);
  expect(await response.json()).toMatchObject({
    error: "staging_full",
    message: expect.stringContaining("1 GiB"),
  });
  expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
});

it("reserves capacity before reading concurrent bodies on different grants", async () => {
  const firstGrant = await call("push", { slug: "first-budget" });
  const secondGrant = await call("push", { slug: "second-budget" });
  await fillStaging(capacity - 1);
  let entered: (() => void) | undefined;
  let proceed: (() => void) | undefined;
  const reading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const first = putBody(
    firstGrant.url,
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          entered?.();
          await waiting;
          controller.enqueue(Buffer.from("a"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    "bytes 0-0/2",
  );
  await reading;
  try {
    expect((await part(secondGrant.url, Buffer.from("b"), 0, 2)).status).toBe(507);
  } finally {
    proceed?.();
  }
  expect((await first).status).toBe(202);
});

it("reconciles orphan staging files when a grant is issued", async () => {
  await call("push", { slug: "create-directory" });
  const orphan = path.join(dataDir, "mcp-transfers", `${randomUUID()}.part`);
  await fs.writeFile(orphan, "abandoned");
  await call("push", { slug: "reconcile" });
  expect(await fs.stat(orphan).catch(() => null)).toBeNull();
});

it("finalizes complete persisted staging without a used marker after a crash boundary", async () => {
  const grant = await call("push", { slug: "complete-recovery" });
  const bytes = await tarFixture("single-file");
  expect((await part(grant.url, bytes.subarray(0, 5), 0, bytes.length)).status).toBe(202);
  await fs.appendFile(staged(grant.url), bytes.subarray(5));
  const state = JSON.parse(
    await fs.readFile(staged(grant.url).replace(/\.part$/, ".json"), "utf8"),
  );
  expect(state.totalBytes).toBe(bytes.length);
  expect(await fs.stat(staged(grant.url).replace(/\.part$/, ".used")).catch(() => null)).toBeNull();
  const response = await part(grant.url, bytes.subarray(5), 5, bytes.length);
  expect(response.status).toBe(201);
  expect((await response.json()).revision).toBe(1);
  expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  expect((await part(grant.url, bytes.subarray(5), 5, bytes.length)).status).toBe(409);
});

it.each(["empty", "declared-oversize"])(
  "consumes a non-range grant before rejecting %s requests",
  async (kind) => {
    const grant = await call("push", { slug: "single-rejected" });
    const response = await PUT(
      new Request(grant.url, {
        method: "PUT",
        ...(kind === "empty"
          ? {}
          : {
              body: new Uint8Array([1]),
              headers: { "Content-Length": String(200 * MiB + 1) },
            }),
      }),
      { params: Promise.resolve({ id: new URL(grant.url).pathname.split("/").pop() ?? "" }) },
    );
    expect(response.status).toBe(kind === "empty" ? 400 : 413);
    expect((await upload(grant.url, await tarFixture("single-file"))).status).toBe(409);
  },
);
