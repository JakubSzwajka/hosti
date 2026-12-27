import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ownerPasswordHash, useTempDataDir, zipFixture } from "./test-fixtures";

const secret = "browser-cap-local-test-secret";
process.env.HOSTI_OWNER_PASSWORD_HASH = ownerPasswordHash("browser-cap-owner");
process.env.HOSTI_SECRET = secret;
const { signSession, verifySession, mutationToken, findBundle } = await import("./support");
const { POST } = await import("@/app/upload/route");
const { POST: submitLogin } = await import("@/app/login/submit/route");
const { POST: createAuthorization } = await import("@/app/api/v1/agent-authorizations/route");
let dataDir: string;

beforeAll(async () => {
  dataDir = await useTempDataDir();
});
afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

it.each([50 * 1024 * 1024 + 1, 52 * 1024 * 1024])(
  "caps browser zip bodies at 50 MiB, including unknown-length forms (%i bytes)",
  async (size) => {
    const file = path.join(dataDir, "oversize.zip");
    const handle = await fs.open(file, "w");
    await handle.write(await zipFixture("multi-page"));
    await handle.truncate(size);
    await handle.close();
    const cookie = signSession(secret);
    const session = verifySession(secret, cookie);
    if (!session) throw new Error("Missing test session");
    const token = mutationToken(secret, session);
    const body = Readable.from(
      (async function* () {
        yield Buffer.from(
          `--hosti152multipartboundary\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n--hosti152multipartboundary\r\nContent-Disposition: form-data; name="slug"\r\n\r\nbrowser-cap\r\n--hosti152multipartboundary\r\nContent-Disposition: form-data; name="file"; filename="oversize.zip"\r\nContent-Type: application/zip\r\n\r\n`,
        );
        yield* createReadStream(file);
        yield Buffer.from("\r\n--hosti152multipartboundary--\r\n");
      })(),
    );
    const response = await POST(
      new Request("http://127.0.0.1:3000/upload", {
        method: "POST",
        headers: {
          cookie: `hosti_admin=${cookie}`,
          "Content-Type": "multipart/form-data; boundary=hosti152multipartboundary",
        },
        body: Readable.toWeb(body),
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status, await response.clone().text()).toBe(413);
    expect(await response.json()).toMatchObject({
      error: "push_too_large",
      message: expect.stringContaining("tar.gz"),
    });
    expect(findBundle("browser-cap")).toBeNull();
  },
);

it.each([
  ["/login/submit", "application/x-www-form-urlencoded", submitLogin, 413],
  ["/api/v1/agent-authorizations", "application/json", createAuthorization, 400],
] as const)("stops reading an oversized body at %s", async (route, contentType, post, status) => {
  const total = 4 * 1024 * 1024;
  const chunk = new Uint8Array(16 * 1024).fill(97);
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      sent += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = await post(
    new Request(`http://127.0.0.1:3000${route}`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
      duplex: "half",
    } as RequestInit),
  );
  expect(response.status).toBe(status);
  expect(sent).toBeLessThanOrEqual(128 * 1024);
  expect(cancelled).toBe(true);
});
