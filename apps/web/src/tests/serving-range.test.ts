import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIXTURES, ownerPasswordHash, tarFixture, useTempDataDir } from "./test-fixtures";

const SECRET = "byte-range-test-signing-secret";
process.env.HOSTI_SECRET = SECRET;
process.env.HOSTI_OWNER_PASSWORD_HASH = ownerPasswordHash("range-test-owner");

const { push, pushAndShare, unlock } = await import("./api");
const { grantFrom } = await import("./pin-helpers");
const { createPushToken, signSession, signPreviewToken, unlockCookieName } = await import(
  "./support"
);
const share = await import("@/app/v/[slug]/[[...path]]/route");
const preview = await import("@/app/b/[slug]/preview/[[...path]]/route");

let dataDir: string;
const modes: Record<string, { prefix: string; cookie?: string; preview: boolean }> = {};
const contents = new Map<string, Buffer>();
const files = [
  ["clip.mp4", "video/mp4"],
  ["index.html", "text/html; charset=utf-8"],
] as const;

beforeAll(async () => {
  dataDir = await useTempDataDir();
  const token = createPushToken("range-tests").secret;
  const archive = await tarFixture("byte-range");
  const link = await pushAndShare(token, "range-link", archive);
  const pin = await pushAndShare(token, "range-pin", archive, { pin: "4821" });
  expect((await push(token, "range-private", archive)).status).toBe(201);
  const unlocked = await unlock(pin, { pin: "4821", next: `/v/${pin}/` });
  modes.link = { prefix: `/v/${link}/`, preview: false };
  modes.pin = {
    prefix: `/v/${pin}/`,
    cookie: grantFrom(unlocked, unlockCookieName(pin)),
    preview: false,
  };
  modes.owner = {
    prefix: "/b/range-private/preview/",
    cookie: `hosti_admin=${signSession(SECRET)}`,
    preview: true,
  };
  modes.grant = {
    prefix: `/b/range-private/preview/~${signPreviewToken(SECRET, "range-private")}/`,
    preview: true,
  };
  for (const [file] of files) {
    contents.set(file, await fs.readFile(path.join(FIXTURES, "byte-range", file)));
  }
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

function ask(mode: string, file: string, headers: HeadersInit = {}, method = "GET") {
  const target = modes[mode];
  if (!target) throw new Error(`Unknown mode: ${mode}`);
  const merged = new Headers(headers);
  if (target.cookie) merged.set("cookie", target.cookie);
  const routes = target.preview ? preview : share;
  return routes[method === "HEAD" ? "HEAD" : "GET"](
    new Request(`http://localhost:3000${target.prefix}${file}`, { method, headers: merged }),
  );
}

describe.each(["link", "pin", "owner", "grant"])("%s byte-range serving", (mode) => {
  describe.each(files)("%s", (file, contentType) => {
    function expectedBytes() {
      const bytes = contents.get(file);
      if (!bytes) throw new Error(`Missing fixture: ${file}`);
      return bytes;
    }

    it("serves the full file with range capability and unchanged security headers", async () => {
      const response = await ask(mode, file);
      expect(response.status).toBe(200);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-length")).toBe(String(expectedBytes().length));
      expect(response.headers.get("content-range")).toBeNull();
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("cache-control")).toBe(
        modes[mode]?.preview ? "no-cache" : "private, no-store",
      );
      expect(response.headers.get("content-security-policy")).toContain(
        modes[mode]?.preview ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes());
    });

    it.each([
      ["bytes=0-9", 0, 9],
      ["bytes=10-", 10, null],
      ["bytes=-12", -12, null],
      ["bytes=5-999999999999999999999", 5, null],
      ["bytes=-999999999999999999999", 0, null],
    ] as const)("streams only %s", async (range, start, end) => {
      const bytes = expectedBytes();
      const first = start < 0 ? bytes.length + start : start;
      const last = end ?? bytes.length - 1;
      const response = await ask(mode, file, { Range: range });
      expect(response.status).toBe(206);
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-range")).toBe(`bytes ${first}-${last}/${bytes.length}`);
      expect(response.headers.get("content-length")).toBe(String(last - first + 1));
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("cache-control")).toBe(
        modes[mode]?.preview ? "no-cache" : "private, no-store",
      );
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(first, last + 1));
    });

    it.each(["bytes=999999-", "bytes=-0"])("rejects unsatisfiable %s", async (range) => {
      const response = await ask(mode, file, { Range: range });
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe(`bytes */${expectedBytes().length}`);
      expect(response.headers.get("content-length")).toBe("0");
      expect(await response.text()).toBe("");
    });

    it.each(["bytes=oops", "bytes=9-1", "items=0-1", "bytes=0-1,5-6"])(
      "ignores malformed or unsupported %s",
      async (range) => {
        const response = await ask(mode, file, { Range: range });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-range")).toBeNull();
        expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes());
      },
    );

    it("answers HEAD with the full GET headers and no body, regardless of range headers", async () => {
      const get = await ask(mode, file);
      await get.arrayBuffer();
      for (const headers of [
        {},
        { Range: "bytes=0-9" },
        { Range: "bytes=999999-" },
        { Range: "bytes=999999-", "If-Range": '"different"' },
      ]) {
        const head = await ask(mode, file, headers, "HEAD");
        expect(head.status).toBe(200);
        expect([...head.headers]).toEqual([...get.headers]);
        expect(head.body).toBeNull();
      }
    });

    it.each(["etag", "last-modified"])("honors matching If-Range %s", async (validator) => {
      const initial = await ask(mode, file, {}, "HEAD");
      const value = initial.headers.get(validator);
      expect(value).toBeTruthy();
      const response = await ask(mode, file, { Range: "bytes=0-9", "If-Range": value ?? "" });
      expect(response.status).toBe(206);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes().subarray(0, 10));
    });

    it.each(['"different"', "Sun, 06 Nov 1994 08:49:37 GMT", "invalid", "weak"])(
      "ignores Range for mismatching If-Range %s",
      async (validator) => {
        const initial = await ask(mode, file, {}, "HEAD");
        const value = validator === "weak" ? `W/${initial.headers.get("etag")}` : validator;
        const response = await ask(mode, file, { Range: "bytes=999999-", "If-Range": value });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-range")).toBeNull();
        expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes());
      },
    );

    it("evaluates If-None-Match before Range", async () => {
      const initial = await ask(mode, file, {}, "HEAD");
      const response = await ask(mode, file, {
        Range: "bytes=999999-",
        "If-None-Match": initial.headers.get("etag") ?? "",
      });
      expect(response.status).toBe(304);
      expect(response.headers.get("content-range")).toBeNull();
      expect(response.body).toBeNull();
    });
  });

  it("handles a range of an empty file without opening an invalid stream", async () => {
    const full = await ask(mode, "empty.css");
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("0");
    expect(await full.text()).toBe("");
    const range = await ask(mode, "empty.css", { Range: "bytes=0-" });
    expect(range.status).toBe(416);
    expect(range.headers.get("content-range")).toBe("bytes */0");
    expect(await range.text()).toBe("");
  });

  it("does not replace a custom 404 with a partial response", async () => {
    const response = await ask(mode, "missing.mp4", { Range: "bytes=999999-" });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-range")).toBeNull();
    expect(await response.text()).toContain("Missing bundle file");
  });
});

describe("range requests do not bypass access checks", () => {
  it.each(["GET", "HEAD"])("keeps denial responses size-free for %s", async (method) => {
    const paths = [
      ["/v/range-private/clip.mp4", share],
      ["/v/unknown-range/clip.mp4", share],
      ["/v/range-pin/clip.mp4", share],
      ["/b/range-private/preview/clip.mp4", preview],
      ["/b/range-private/preview/~forged/clip.mp4", preview],
      [`/b/range-private/preview/~${signPreviewToken(SECRET, "other-bundle")}/clip.mp4`, preview],
    ] as const;
    for (const [pathname, routes] of paths) {
      const response = await routes[method === "HEAD" ? "HEAD" : "GET"](
        new Request(`http://localhost:3000${pathname}`, {
          method,
          headers: { Range: "bytes=999999-", "If-Range": '"anything"' },
        }),
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("content-range")).toBeNull();
      expect(response.headers.get("accept-ranges")).toBeNull();
      if (method === "HEAD") expect(response.body).toBeNull();
      await response.arrayBuffer();
    }
  });

  it("keeps the pin gate independent of ranges, including HEAD", async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await share[method === "HEAD" ? "HEAD" : "GET"](
        new Request("http://localhost:3000/v/range-pin/index.html", {
          method,
          headers: { Range: "bytes=999999-", Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-range")).toBeNull();
      expect(response.headers.get("accept-ranges")).toBeNull();
      if (method === "HEAD") expect(response.body).toBeNull();
      else expect(await response.text()).toContain("This link is protected");
    }
  });
});
