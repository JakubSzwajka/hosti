import fs, { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_SECRET } from "./pin-helpers";
import { FIXTURES, useTempDataDir } from "./test-fixtures";

process.env.HOSTI_SECRET = TEST_SECRET;
process.env.HOSTI_PUBLIC_URL = "https://hosti.example.test/";

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "internal.invalid:3000" }),
}));

const { navigate, push, rotateSharing, serve, setSharing, shareSlugOf, unlock } = await import(
  "./api"
);
const { createPushToken } = await import("./support");
const { metaTags: tags, tarFixture } = await import("./test-fixtures");
const { generateMetadata: rootMetadata } = await import("@/app/layout");
const { generateMetadata: loginMetadata } = await import("@/app/login/page");

const SECRET_TITLE = "Quarterly layoffs plan";
const BASE = "https://hosti.example.test";
const PRIVATE_TITLE = "Prywatna strona na Hosti";
const PRIVATE_IMAGE = `${BASE}/og/hosti-private.png`;
const BOT = {
  accept: "*/*",
  "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
};

let dataDir: string;
let token: string;

async function pinnedLink(slug: string): Promise<string> {
  const pushed = await push(token, slug, await tarFixture("multi-page"), { title: SECRET_TITLE });
  expect(pushed.status).toBe(201);
  const shared = await setSharing(token, slug, { mode: "pin", pin: "4821" });
  expect(shared.status).toBe(200);
  return shareSlugOf(shared);
}

beforeAll(async () => {
  dataDir = await useTempDataDir();
  token = createPushToken("test").secret;
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe("the pin gate's link card", () => {
  it("is generic, absolute and carries no bundle content", async () => {
    const link = await pinnedLink("gate-card");
    const response = await navigate(`/v/${link}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const meta = tags(html);

    expect(meta.get("og:title")).toBe(PRIVATE_TITLE);
    expect(meta.get("og:description")).toMatch(/prywatna.*PIN/);
    expect(meta.get("og:image")).toBe(PRIVATE_IMAGE);
    expect(meta.get("og:url")).toBe(`${BASE}/v/${link}/`);
    expect(meta.get("twitter:card")).toBe("summary_large_image");
    expect(meta.get("twitter:image")).toBe(PRIVATE_IMAGE);
    for (const text of [meta.get("og:title"), meta.get("og:description")]) {
      expect(text).not.toContain(link);
    }
    expect(html).toContain('<link rel="icon" href="/icon.svg"');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).toContain("<title>Protected link</title>");
    expect(html).not.toContain(SECRET_TITLE);
    expect(html).not.toContain("multi-page");
  });

  it("shows the card to a link-preview bot that asks for */*", async () => {
    const link = await pinnedLink("gate-bot");
    const bot = await serve(`/v/${link}/`, {
      accept: "*/*",
      "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    });
    expect(bot.status).toBe(200);
    const card = await bot.text();
    expect(tags(card).get("og:title")).toBe(PRIVATE_TITLE);
    expect(tags(card).get("og:image")).toBe(PRIVATE_IMAGE);
    for (const leak of [
      SECRET_TITLE,
      "Squad 2026",
      "index.html",
      "chart.js",
      "athletes",
      "2026-q3",
    ]) {
      expect(card).not.toContain(leak);
    }

    const plain = await serve(`/v/${link}/`, { accept: "*/*", "user-agent": "curl/8.0" });
    expect(plain.status).toBe(404);
  });
});

describe("a link-preview bot at a gate", () => {
  it("gets the generic gate for a bundle asset path, never the bundle bytes", async () => {
    const link = await pinnedLink("gate-bot-asset");
    const asset = await readFile(path.join(FIXTURES, "multi-page/assets/chart.js"), "utf8");
    const response = await serve(`/v/${link}/assets/chart.js`, BOT);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/html/);
    const body = await response.text();
    expect(tags(body).get("og:title")).toBe(PRIVATE_TITLE);
    expect(body).not.toContain(asset.trim());
    expect(body).not.toContain(SECRET_TITLE);
  });

  it("still gets the plain 404 for a private or unknown share", async () => {
    await push(token, "bot-private", await tarFixture("multi-page"));
    const privateLink = await shareSlugOf(
      await setSharing(token, "bot-private", { mode: "private" }),
    );
    const unknown = await serve("/v/never-pushed-at-all/", BOT);
    expect(unknown.status).toBe(404);
    for (const target of [`/v/${privateLink}/`, `/v/${privateLink}/assets/chart.js`]) {
      const response = await serve(target, BOT);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(await unknown.clone().text());
    }
  });

  it("gets no unlock cookie for a wrong PIN", async () => {
    const link = await pinnedLink("gate-bot-wrong-pin");
    const response = await unlock(link, { pin: "0000", next: `/v/${link}/` }, BOT);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/v/${link}/?pin=wrong`);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("the card on a link that answers nothing", () => {
  it("is the same generic card for an unknown, private or rotated-away link", async () => {
    await push(token, "card-gone-private", await tarFixture("multi-page"), { title: SECRET_TITLE });
    const privateLink = await shareSlugOf(
      await setSharing(token, "card-gone-private", { mode: "private" }),
    );
    await push(token, "card-gone-rotated", await tarFixture("multi-page"), { title: SECRET_TITLE });
    const rotatedAway = await shareSlugOf(
      await setSharing(token, "card-gone-rotated", { mode: "link" }),
    );
    expect((await rotateSharing(token, "card-gone-rotated")).status).toBe(200);

    const unknown = await (await serve("/v/never-pushed-at-all/", BOT)).text();
    const meta = tags(unknown);
    expect(meta.get("og:title")).toBe("Strona niedostępna");
    expect(meta.get("og:image")).toBe(PRIVATE_IMAGE);
    expect(meta.get("twitter:card")).toBe("summary_large_image");
    expect(unknown).not.toContain("never-pushed-at-all");

    for (const link of [privateLink, rotatedAway]) {
      const response = await serve(`/v/${link}/`, BOT);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(unknown);
    }
  });
});

describe("the root layout's link card", () => {
  it("builds absolute og tags from the public URL, not the request host", async () => {
    for (const [metadata, path] of [
      [await rootMetadata(), "/"],
      [await loginMetadata(), "/login"],
    ] as const) {
      expect(String(metadata.metadataBase)).toBe(`${BASE}/`);
      expect(metadata.openGraph?.title).toBe("Hosti");
      expect(metadata.openGraph?.description).toBeTruthy();
      expect(metadata.openGraph?.url).toBe(`${BASE}${path}`);
      expect(metadata.openGraph?.images).toEqual([
        expect.objectContaining({ url: "/opengraph-image.png", width: 1200, height: 630 }),
      ]);
      expect(metadata.twitter).toMatchObject({ card: "summary_large_image" });
    }
  });
});
