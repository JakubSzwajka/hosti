import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ADMIN_LOGIN,
  HOST_ROUTE,
  HOSTI_ROUTE_PATHS,
  MAPPING,
  ORIGIN,
  PASSWORD,
  PREVIEW,
  PRIVATE_HOST,
  SHARE_ROUTE,
  WIKI_HOST,
  adminLogin,
  fixtureBytes,
  hostLogin,
  onHost,
  requestFor,
  seedBundles,
  snapshot,
  support,
} from "./bundle-host-fixture";
import { useTempDataDir } from "./test-fixtures";

const { HOST_PAGE_SCRIPT } = await import("@hosti/serving");
const { POST: fenceOn } = await import("@/app/internal/deploy/fence/on/route");
const { POST: fenceOff } = await import("@/app/internal/deploy/fence/off/route");

let dataDir: string;

beforeAll(async () => {
  dataDir = await useTempDataDir();
  await seedBundles();
});

afterEach(() => {
  support.publishBundleHosts(null);
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe("with the feature off", () => {
  it("answers the internal path exactly as /v/<slug> does, on every host", async () => {
    for (const mapping of [null, MAPPING]) {
      support.publishBundleHosts(mapping);
      for (const host of [PRIVATE_HOST, ...(mapping ? [] : [WIKI_HOST])]) {
        for (const url of ["/v/~host", "/v/~host/", "/v/~host/index.html", "/v/~host/unlock"]) {
          const ours = await snapshot(await HOST_ROUTE.GET(requestFor(host, url, {})));
          const share = await snapshot(await SHARE_ROUTE.GET(requestFor(host, url, {})));
          expect(ours, `${host}${url}`).toEqual(share);
          const head = await snapshot(await HOST_ROUTE.HEAD(requestFor(host, url, {})));
          expect(head).toEqual(await snapshot(await SHARE_ROUTE.HEAD(requestFor(host, url, {}))));
        }
        const form = { method: "POST", form: { pin: "1234", next: "/" } };
        const posted = await snapshot(
          await HOST_ROUTE.POST(requestFor(host, "/v/~host/unlock", form)),
        );
        const shared = await snapshot(
          await SHARE_ROUTE.POST(requestFor(host, "/v/~host/unlock", form)),
        );
        expect(posted).toEqual(shared);
      }
    }
  });

  it("still serves the private app's routes on the private host", async () => {
    support.publishBundleHosts(MAPPING);
    const admin = await adminLogin();
    const preview = await PREVIEW(
      requestFor(PRIVATE_HOST, "/b/host-wiki/preview/", { cookie: `hosti_admin=${admin}` }),
    );
    expect(preview.status).toBe(200);
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(await fixtureBytes("index.html"));
    const shared = await SHARE_ROUTE.GET(requestFor(PRIVATE_HOST, "/v/other-bundle/", {}));
    expect(shared.status).toBe(200);
  });
});

describe("an anonymous visitor on a bundle host", () => {
  it("is sent to the host's own login for every bundle path, with no file bytes", async () => {
    for (const [url, next] of [
      ["/", null],
      ["/index.html", "/index.html"],
      ["/guide.html?topic=start", "/guide.html?topic=start"],
      ["/data/links.json", "/data/links.json"],
      ["/docs", "/docs"],
      ["/no-such-file.html", "/no-such-file.html"],
      ["/api/x.json", "/api/x.json"],
      ["/%61pi/x.json", "/%61pi/x.json"],
      ["/b/other-bundle", "/b/other-bundle"],
    ] as const) {
      for (const method of ["GET", "HEAD"]) {
        const response = await onHost(WIKI_HOST, url, { method });
        expect(response.status, url).toBe(303);
        const location = next ? `/login?next=${encodeURIComponent(next)}` : "/login";
        expect(response.headers.get("location"), url).toBe(location);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
        expect(response.headers.get("set-cookie")).toBeNull();
        expect((await response.arrayBuffer()).byteLength).toBe(0);
      }
    }
  });

  it("meets Hosti's route names only as bundle paths, so they send it to login too", async () => {
    for (const url of HOSTI_ROUTE_PATHS) {
      const response = await onHost(WIKI_HOST, url);
      expect(response.status, url).toBe(303);
      expect(response.headers.get("location"), url).toBe(
        `/login?${new URLSearchParams({ next: url })}`,
      );
      expect((await response.arrayBuffer()).byteLength, url).toBe(0);
    }
  });

  it("gets the preload's 404 for anything that could leave the bundle", async () => {
    for (const url of [
      "/../b/host-wiki",
      "/%2e%2e/v/other-bundle/",
      "/..#",
      "/%2e%2e#",
      "/index.html#top",
      "/%2e%2e%2fb",
      "/x%5c..",
      "/./x",
      "//evil",
      "/\\x",
    ]) {
      const response = await onHost(WIKI_HOST, url);
      expect(response.status, url).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    }
    for (const method of ["PUT", "DELETE", "OPTIONS", "PATCH"]) {
      expect((await onHost(WIKI_HOST, "/index.html", { method })).status).toBe(404);
    }
    for (const url of ["/upload", "/api/v1/bundles/host-wiki/revisions", "/index.html"]) {
      expect((await onHost(WIKI_HOST, url, { method: "POST", form: {} })).status).toBe(404);
    }
  });

  it("refuses every service worker script fetch, so the bundle cannot control /login", async () => {
    const cookie = `hosti_host=${await hostLogin()}`;
    for (const url of ["/app.js", "/sw.js", "/login"]) {
      const response = await onHost(WIKI_HOST, url, {
        cookie,
        headers: { "service-worker": "script" },
      });
      expect(response.status, url).toBe(404);
      expect(response.headers.get("service-worker-allowed")).toBeNull();
    }
    expect((await onHost(WIKI_HOST, "/app.js", { cookie })).status).toBe(200);
  });

  it("gets a plain 404 on a near miss of the host name, never the catalog", async () => {
    for (const host of [
      `${WIKI_HOST}.`,
      `${WIKI_HOST}:443`,
      `${WIKI_HOST}.:8443`,
      "WIKI.example.test:",
    ]) {
      const response = await onHost(host, "/");
      expect(response.status, host).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });
});

describe("signing in on a bundle host", () => {
  it("returns to the exact path and query, with a host-only session cookie", async () => {
    const next = "/guide.html?topic=start";
    const response = await onHost(WIKI_HOST, "/login", {
      method: "POST",
      form: { password: PASSWORD, next },
      https: true,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(next);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(
      /^__Host-hosti_host=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/,
    );
    expect(cookie).not.toMatch(/domain/i);

    const plain = await onHost(WIKI_HOST, "/login", {
      method: "POST",
      form: { password: PASSWORD },
    });
    expect(plain.headers.get("location")).toBe("/");
    expect(plain.headers.get("set-cookie")).toMatch(/^hosti_host=/);
    expect(plain.headers.get("set-cookie")).not.toContain("Secure");
  });

  it("serves the bundle's current revision at the root with private, no-store headers", async () => {
    const cookie = `hosti_host=${await hostLogin()}`;
    for (const [url, file] of [
      ["/", "index.html"],
      ["/index.html", "index.html"],
      ["/guide.html?topic=start&view=full", "guide.html"],
      ["/guide?topic=start", "guide.html"],
      ["/docs/", "docs/index.html"],
      ["/data/links.json", "data/links.json"],
      ["/app.js", "app.js"],
      ["/api/x.json", "api/x.json"],
      ["/%61pi/x.json", "api/x.json"],
      ["/b/", "b/index.html"],
    ] as const) {
      const response = await onHost(WIKI_HOST, url, { cookie });
      expect(response.status, url).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(Buffer.from(await response.arrayBuffer()), url).toEqual(await fixtureBytes(file));
    }
    const directory = await onHost(WIKI_HOST, "/docs?x=1", { cookie });
    expect([directory.status, directory.headers.get("location")]).toEqual([308, "/docs/?x=1"]);
    expect(directory.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers an unknown file with 404 only after sign-in, and reaches no Hosti route", async () => {
    const cookie = `hosti_host=${await hostLogin()}`;
    const missing = await onHost(WIKI_HOST, "/no-such-file.html", { cookie });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
    const notFound = await missing.text();
    for (const url of HOSTI_ROUTE_PATHS) {
      const response = await onHost(WIKI_HOST, url, { cookie });
      expect(response.status, url).toBe(404);
      expect(await response.text(), url).toBe(notFound);
    }
  });

  it("keeps /login and /logout the host's own in any case or encoding", async () => {
    const cookie = `hosti_host=${await hostLogin()}`;
    for (const url of ["/login", "/LOGIN", "/%6Cogin", "/%6c%6f%67%69%6e"]) {
      const response = await onHost(WIKI_HOST, url, { cookie });
      expect([response.status, response.headers.get("location")], url).toEqual([303, "/"]);
    }
    for (const url of ["/Logout", "/%6cogout"]) {
      const response = await onHost(WIKI_HOST, url, { cookie });
      expect(response.status, url).toBe(200);
      expect(await response.text(), url).toContain('action="/logout"');
    }
    const anonymous = await onHost(WIKI_HOST, "/%4cOGIN");
    expect(anonymous.status).toBe(200);
    expect(await anonymous.text()).toContain('action="/login"');
  });

  it("refuses a wrong password without a cookie and keeps the safe next", async () => {
    const response = await onHost(WIKI_HOST, "/login", {
      method: "POST",
      form: { password: "nope", next: "/guide.html?topic=start" },
    });
    expect(response.headers.get("location")).toBe(
      "/login?error=bad&next=%2Fguide.html%3Ftopic%3Dstart",
    );
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("shares the login throttle with the catalog login", async () => {
    support.publishBundleHosts(MAPPING);
    const headers = { form: { password: "nope" }, method: "POST" };
    const ip = "192.0.2.77";
    const send = (request: Request) => {
      request.headers.set("x-forwarded-for", ip);
      return request;
    };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await HOST_ROUTE.POST(send(requestFor(WIKI_HOST, "/v/~host/login", headers)));
    }
    const locked = await ADMIN_LOGIN(send(requestFor(PRIVATE_HOST, "/login/submit", headers)));
    expect(locked.headers.get("location")).toBe("/login?error=locked");
  });

  it("goes through the writer fence like every other login", async () => {
    const fence = (kind: "on" | "off") =>
      support.privateRequest(`${ORIGIN}/internal/deploy/fence/${kind}`, {
        method: "POST",
        headers: { "X-Small-App-Epoch": "bundle-host-epoch" },
        body: JSON.stringify({ epoch: "bundle-host-epoch" }),
      });
    expect((await fenceOn(fence("on"))).status).toBe(200);
    try {
      const response = await onHost(WIKI_HOST, "/login", {
        method: "POST",
        form: { password: PASSWORD },
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("set-cookie")).toBeNull();
    } finally {
      expect((await fenceOff(fence("off"))).status).toBe(200);
    }
  });
});

describe("the bundle host login page", () => {
  it("carries the fragment into the form action under a hashed script, and links nowhere", async () => {
    const response = await onHost(WIKI_HOST, "/login?next=%2Fguide.html%3Ftopic%3Dstart");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const hash = createHash("sha256").update(HOST_PAGE_SCRIPT).digest("base64");
    expect(response.headers.get("content-security-policy")).toContain(
      `script-src 'sha256-${hash}'`,
    );
    const html = await response.text();
    expect(html).toContain(`<script>${HOST_PAGE_SCRIPT}</script>`);
    expect(HOST_PAGE_SCRIPT).toContain('form.action = "/login" + location.hash');
    expect(html).toContain('name="next" value="/guide.html?topic=start"');
    expect(html).toContain('action="/login"');
    expect(html).not.toMatch(/href=|<a\s/);
    expect(html).toContain(WIKI_HOST);
  });

  it("drops an unsafe next and sends a signed-in owner straight on", async () => {
    const unsafe = await onHost(WIKI_HOST, "/login?next=%2F%2Fevil.example");
    expect(await unsafe.text()).not.toContain('name="next"');
    const cookie = `hosti_host=${await hostLogin()}`;
    const back = await onHost(WIKI_HOST, "/login?next=%2Fdocs%2F", { cookie });
    expect([back.status, back.headers.get("location")]).toEqual([303, "/docs/"]);
  });
});
