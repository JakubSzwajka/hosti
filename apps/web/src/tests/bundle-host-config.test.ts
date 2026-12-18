import { afterEach, describe, expect, it, vi } from "vitest";

const WIKI_HOST = "wiki.example.test";
const NOTES_HOST = "notes.example.test";
const PRIVATE_HOST = "hosti.example.test";
const MAPPING = `${WIKI_HOST}=host-wiki, ${NOTES_HOST}=other-bundle`;

const { safeHostReturnPath, safeReturnPath } = await import("@/app/_http/return-path");
const serving = await import("@hosti/serving");
const { SLUG_PATTERN } = await import("@hosti/shared");
const { publishBundleHosts } = await import("./support");
const preload = await import("../../scripts/host-bundles.mjs");

afterEach(() => {
  publishBundleHosts(null);
  vi.restoreAllMocks();
});

describe("HOSTI_HOST_BUNDLES configuration", () => {
  it("reads host=slug pairs and treats empty as off", () => {
    expect([...preload.parseHostBundles(MAPPING, undefined).hosts]).toEqual([
      [WIKI_HOST, "host-wiki"],
      [NOTES_HOST, "other-bundle"],
    ]);
    for (const off of [undefined, "", "   "]) {
      expect(preload.parseHostBundles(off, undefined)).toEqual({ hosts: new Map(), error: null });
    }
  });

  it("fails closed on any invalid entry, never keeping a partial map", () => {
    for (const value of [
      "wiki.example.test",
      "Wiki.example.test=host-wiki",
      "wiki.example.test:443=host-wiki",
      "wiki.example.test=Host_Wiki",
      "wiki.example.test=host-wiki,wiki.example.test=other-bundle",
      "wiki.example.test=host-wiki,",
      "https://wiki.example.test=host-wiki",
      "wiki.example.test=host-wiki,hosti.example.test=other-bundle",
    ]) {
      const parsed = preload.parseHostBundles(value, `https://${PRIVATE_HOST}`);
      expect(parsed.hosts.size, value).toBe(0);
      expect(parsed.error, value).toMatch(/\S/);
    }
  });

  it("refuses localhost and IP literals, so loopback calls keep reaching the catalog", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "10.0.0.8",
      "127.1",
      "[::1]",
      "::1",
      "[2001:db8::1]",
    ]) {
      const parsed = preload.parseHostBundles(
        `${WIKI_HOST}=host-wiki,${host}=other-bundle`,
        undefined,
      );
      expect(parsed.hosts.size, host).toBe(0);
      expect(parsed.error, host).toBe(
        `"${host}" is localhost or an IP address, not a bundle host name`,
      );
    }
    expect(preload.parseHostBundles("a1.example.test=host-wiki", undefined).error).toBeNull();
  });

  it("installs nothing when off or invalid, and says why when invalid", () => {
    const http = { createServer: () => "server" };
    const original = http.createServer;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of [undefined, "", "not a mapping"]) {
      preload.installHostBundles(http, { HOSTI_HOST_BUNDLES: value });
      expect(http.createServer).toBe(original);
      expect(Reflect.get(globalThis, preload.HOST_BUNDLES)).toBeUndefined();
    }
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain(
      "HOSTI_HOST_BUNDLES is invalid, so no bundle host is active",
    );
  });

  it("rewrites only an exactly matching Host and leaves every other request untouched", () => {
    const seen: unknown[] = [];
    const http = {
      createServer: (listener: (request: unknown, response: unknown) => void) => listener,
    };
    preload.installHostBundles(http, { HOSTI_HOST_BUNDLES: MAPPING });
    const listener = http.createServer((request) => {
      seen.push(structuredClone(request));
    });
    const reply = () => {
      const state = { status: 0, headers: {} as Record<string, unknown> };
      return {
        state,
        setHeader: (name: string, value: string) => {
          state.headers[name] = value;
        },
        writeHead: (status: number) => {
          state.status = status;
        },
        end: () => {},
      };
    };
    try {
      for (const host of [
        PRIVATE_HOST,
        "example.test",
        `not${WIKI_HOST}`,
        `${WIKI_HOST}.evil.test`,
        `${WIKI_HOST}..`,
      ]) {
        const headers = { host, "x-forwarded-host": WIKI_HOST };
        const request = { method: "GET", url: "/b/host-wiki?x=1", headers: { ...headers } };
        const response = reply();
        listener(request, response);
        expect(seen.at(-1)).toEqual({ method: "GET", url: "/b/host-wiki?x=1", headers });
        expect(response.state).toEqual({ status: 0, headers: {} });
      }
      for (const host of [`${WIKI_HOST}:3000`, `${WIKI_HOST}.`, `${WIKI_HOST}.:443`]) {
        const count = seen.length;
        const response = reply();
        listener({ method: "GET", url: "/", headers: { host } }, response);
        expect(seen.length, host).toBe(count);
        expect(response.state.status, host).toBe(404);
      }
      const mapped = {
        method: "GET",
        url: "/guide.html?a=1",
        headers: { host: "WIKI.example.test" },
      };
      const response = reply();
      listener(mapped, response);
      expect(seen.at(-1)).toEqual({ ...mapped, url: "/v/~host/guide.html?a=1" });
      expect(response.state.headers).toEqual({
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
    } finally {
      Reflect.deleteProperty(globalThis, preload.HOST_BUNDLES);
    }
  });

  it("keeps the preload's constants equal to the app's", () => {
    expect(preload.HOST_BUNDLES).toBe(serving.HOST_BUNDLES);
    expect(preload.HOST_BUNDLE_PREFIX).toBe(serving.HOST_BUNDLE_PREFIX);
    expect([preload.SLUG_PATTERN.source, preload.SLUG_PATTERN.flags]).toEqual([
      SLUG_PATTERN.source,
      SLUG_PATTERN.flags,
    ]);
  });
});

describe("the bundle host return path", () => {
  it("allows a local path and query inside the bundle", () => {
    for (const value of [
      "/",
      "/page.html?topic=a",
      "/index.html?view=full&kind=b",
      "/docs/",
      "/src/file.test.ts",
      "/a-b_c.d~e/f.json",
      "/x?to=a@example.test",
      "/b/other-bundle",
      "/api/health",
      "/%61pi/x",
      "/v/other-bundle/",
      "/login/",
      "/logins",
    ]) {
      expect(safeHostReturnPath(value), value).toBe(value);
    }
  });

  it("refuses everything that could leave the host or the bundle", () => {
    for (const value of [
      undefined,
      null,
      42,
      "",
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "/%2f%2fevil.example",
      "/%2F%2Fevil.example",
      "/%5cevil.example",
      "/%5Cevil.example",
      "/%2F..%2F",
      "/../b/other-bundle",
      "/./x",
      "/%2e%2e/b/other-bundle",
      "/.%2E/x",
      "/%2e/x",
      "/x/..",
      "javascript:alert(1)",
      "/x%0d%0aSet-Cookie:a=b",
      "/x\r\nSet-Cookie:a=b",
      "/x\u0000",
      "/x y",
      "/caf\\u00e9",
      "http:/evil.example",
      "/@evil.example",
      "/x@evil.example?y=1",
      "///evil.example",
      "/a//b",
      "/x#frag",
      "/x?y=1#frag",
      "/login",
      "/LOGIN",
      "/%6cogin",
      "/%4C%4F%47%49%4E",
      "/login?next=%2F",
      "/logout",
      "/Logout",
      "/%6cogout",
      `/${"a".repeat(4096)}`,
    ]) {
      expect(safeHostReturnPath(value), String(value)).toBeNull();
    }
  });

  it("leaves the catalog login's /connect/<id> rule as it was", () => {
    const id = "a".repeat(24);
    expect(safeReturnPath(`/connect/${id}`)).toBe(`/connect/${id}`);
    for (const value of ["/", "/page.html", `/connect/${id}?x=1`, "//evil.example"]) {
      expect(safeReturnPath(value)).toBeNull();
    }
  });
});
