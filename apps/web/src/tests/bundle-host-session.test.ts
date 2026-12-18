import fs from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ADMIN_LOGOUT,
  NOTES_HOST,
  PREVIEW,
  PRIVATE_HOST,
  SECRET,
  WIKI_HOST,
  adminLogin,
  hostLogin,
  never,
  onHost,
  requestFor,
  seedBundles,
  support,
} from "./bundle-host-fixture";
import { useTempDataDir } from "./test-fixtures";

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

describe("session separation", () => {
  it("never accepts an admin session on a bundle host, under either cookie name", async () => {
    const admin = await adminLogin();
    for (const cookie of [`hosti_admin=${admin}`, `hosti_host=${admin}`]) {
      const response = await onHost(WIKI_HOST, "/index.html", { cookie });
      expect(response.status).toBe(303);
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    }
  });

  it("binds a host session to its own host", async () => {
    const wiki = await hostLogin(WIKI_HOST);
    expect((await onHost(WIKI_HOST, "/", { cookie: `hosti_host=${wiki}` })).status).toBe(200);
    expect((await onHost(NOTES_HOST, "/", { cookie: `hosti_host=${wiki}` })).status).toBe(303);
  });

  it("never accepts a host session as an admin session", async () => {
    const wiki = await hostLogin();
    expect(support.verifySession(SECRET, wiki)).toBeNull();
    for (const cookie of [`hosti_admin=${wiki}`, `hosti_host=${wiki}`]) {
      const preview = await PREVIEW(requestFor(PRIVATE_HOST, "/b/host-wiki/preview/", { cookie }));
      expect(preview.status).toBe(404);
      const logout = await ADMIN_LOGOUT(
        requestFor(PRIVATE_HOST, "/logout", { method: "POST", cookie, form: { token: "x" } }),
      );
      expect(logout.status).toBe(401);
    }
  });

  it("logs out of one host only, behind the mutation token", async () => {
    const wiki = await hostLogin();
    const admin = await adminLogin();
    const cookie = `hosti_host=${wiki}; hosti_admin=${admin}`;

    const page = await onHost(WIKI_HOST, "/logout", { cookie });
    expect(page.status).toBe(200);
    const token = /name="token" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
    expect(token).not.toBe("");

    const stale = await onHost(WIKI_HOST, "/logout", {
      method: "POST",
      cookie,
      form: { token: "x" },
    });
    expect(stale.status).toBe(403);
    expect(stale.headers.get("set-cookie")).toBeNull();

    const out = await onHost(WIKI_HOST, "/logout", { method: "POST", cookie, form: { token } });
    expect([out.status, out.headers.get("location")]).toEqual([303, "/login"]);
    expect(out.headers.getSetCookie()).toEqual([
      "hosti_host=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);

    const preview = await PREVIEW(
      requestFor(PRIVATE_HOST, "/b/host-wiki/preview/", { cookie: `hosti_admin=${admin}` }),
    );
    expect(preview.status).toBe(200);

    const adminToken = support.mutationToken(
      SECRET,
      support.verifySession(SECRET, admin) ?? never(),
    );
    const adminOut = await ADMIN_LOGOUT(
      requestFor(PRIVATE_HOST, "/logout", { method: "POST", cookie, form: { token: adminToken } }),
    );
    expect(adminOut.headers.get("set-cookie")).toMatch(/^hosti_admin=;/);
    expect((await onHost(WIKI_HOST, "/", { cookie: `hosti_host=${wiki}` })).status).toBe(200);
  });

  it("reads only the cookie name that matches the scheme, and clears that name", async () => {
    const secure = await hostLogin(WIKI_HOST, undefined, true);
    const plain = await hostLogin(WIKI_HOST);
    const https = { https: true };
    expect(
      (await onHost(WIKI_HOST, "/", { ...https, cookie: `__Host-hosti_host=${secure}` })).status,
    ).toBe(200);
    expect((await onHost(WIKI_HOST, "/", { ...https, cookie: `hosti_host=${plain}` })).status).toBe(
      303,
    );
    expect((await onHost(WIKI_HOST, "/", { cookie: `__Host-hosti_host=${secure}` })).status).toBe(
      303,
    );
    expect((await onHost(WIKI_HOST, "/", { cookie: `hosti_host=${plain}` })).status).toBe(200);

    const cookie = `__Host-hosti_host=${secure}`;
    const page = await onHost(WIKI_HOST, "/logout", { ...https, cookie });
    const token = /name="token" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
    const out = await onHost(WIKI_HOST, "/logout", {
      ...https,
      method: "POST",
      cookie,
      form: { token },
    });
    expect(out.status).toBe(303);
    expect(out.headers.getSetCookie()).toEqual([
      "__Host-hosti_host=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
      "hosti_host=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
    ]);
    expect(out.headers.getSetCookie().join()).not.toContain("hosti_admin");
  });

  it("lets no same-named cookie from a sibling subdomain shadow or forge the session", async () => {
    const wiki = await hostLogin();
    const notes = await hostLogin(NOTES_HOST);
    for (const planted of ["garbage", notes, "%E0%A4%A"]) {
      for (const cookie of [
        `hosti_host=${planted}; hosti_host=${wiki}`,
        `hosti_host=${wiki}; hosti_host=${planted}`,
      ]) {
        expect((await onHost(WIKI_HOST, "/", { cookie })).status, cookie).toBe(200);
      }
      expect((await onHost(WIKI_HOST, "/", { cookie: `hosti_host=${planted}` })).status).toBe(303);
    }
  });
});
