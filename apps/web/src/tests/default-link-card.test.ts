import fs from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_SECRET } from "./pin-helpers";
import { useTempDataDir } from "./test-fixtures";

process.env.HOSTI_SECRET = TEST_SECRET;
process.env.HOSTI_PUBLIC_URL = "https://hosti.example.test/";

const { navigate, push, serve, setSharing, shareSlugOf, unlock } = await import("./api");
const { grantFrom } = await import("./pin-helpers");
const { createPushToken, unlockCookieName } = await import("./support");
const { makeTar, metaTags: tags } = await import("./test-fixtures");
const { GET: cardImage, HEAD: cardImageHead } = await import("@/app/og/[image]/route");
const { HEAD: serveHead } = await import("@/app/v/[slug]/[[...path]]/route");

const SECRET_TITLE = "Quarterly layoffs plan";
const BASE = "https://hosti.example.test";
const PRIVATE_TITLE = "Prywatna strona na Hosti";
const SHARED_IMAGE = `${BASE}/og/hosti-card.png`;
const BOT = {
  accept: "*/*",
  "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
};

let dataDir: string;
let token: string;

async function sharedFiles(
  slug: string,
  files: Record<string, string>,
  sharing: { mode: "link" } | { mode: "pin"; pin: string } = { mode: "link" },
): Promise<string> {
  const entries = Object.entries(files).map(([name, content]) => ({ name, content }));
  const pushed = await push(token, slug, makeTar(entries), { title: SECRET_TITLE });
  expect(pushed.status).toBe(201);
  const shared = await setSharing(token, slug, sharing);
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

describe("a shared link's default card", () => {
  const HEAD = '<!doctype html>\n<html lang="en">\n  <head>';
  const REST =
    '\n    <title>Tom & Jerry\'s "<b>plan</b>"</title>\n  </head>\n  <body>Hello</body>\n</html>\n';

  it("adds a Hosti card to an HTML document without one, keeping its own bytes", async () => {
    const link = await sharedFiles("card-default", { "index.html": `${HEAD}${REST}` });
    const response = await serve(`/v/${link}/`, BOT);
    expect(response.status).toBe(200);
    const body = await response.text();
    const meta = tags(body);

    expect(meta.get("og:title")).toBe("Tom &amp; Jerry&#39;s &quot;&lt;b&gt;plan&lt;/b&gt;&quot;");
    expect(meta.get("twitter:title")).toBe(meta.get("og:title"));
    expect(meta.get("og:description")).toBeTruthy();
    expect(meta.get("og:image")).toBe(SHARED_IMAGE);
    expect(meta.get("twitter:image")).toBe(SHARED_IMAGE);
    expect(meta.get("og:image:width")).toBe("1200");
    expect(meta.get("og:image:height")).toBe("630");
    expect(meta.get("og:site_name")).toBe("Hosti");
    expect(meta.get("twitter:card")).toBe("summary_large_image");
    expect(body.startsWith(HEAD)).toBe(true);
    expect(body.endsWith(REST)).toBe(true);
    expect(body).not.toContain(SECRET_TITLE);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(body));
  });

  it("answers ETag, HEAD and range requests from the carded bytes", async () => {
    const link = await sharedFiles("card-http", { "index.html": `${HEAD}${REST}` });
    const full = await serve(`/v/${link}/`);
    const bytes = Buffer.from(await full.arrayBuffer());
    const etag = full.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(bytes.length).toBeGreaterThan(Buffer.byteLength(`${HEAD}${REST}`));

    const again = await serve(`/v/${link}/`, { "if-none-match": etag ?? "" });
    expect(again.status).toBe(304);

    const head = await serveHead(
      new Request(`http://localhost:3000/v/${link}/`, { method: "HEAD" }),
    );
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(head.headers.get("etag")).toBe(etag);

    const range = await serve(`/v/${link}/`, { range: "bytes=10-59" });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(`bytes 10-59/${bytes.length}`);
    expect(range.headers.get("content-length")).toBe("50");
    expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(10, 60));

    const stale = await serve(`/v/${link}/`, { range: "bytes=0-9", "if-range": '"other"' });
    expect(stale.status).toBe(200);
    expect(Buffer.from(await stale.arrayBuffer())).toEqual(bytes);
  });

  it("falls back to the share slug when the document has no usable title", async () => {
    const link = await sharedFiles("card-untitled", {
      "index.html": "<html><head><title>   </title></head><body>x</body></html>",
    });
    const meta = tags(await (await serve(`/v/${link}/`)).text());
    expect(meta.get("og:title")).toBe(link);
    expect(meta.get("og:image")).toBe(SHARED_IMAGE);
  });

  it.each([
    ["title", '<meta property="og:title" content="Own title" />'],
    ["image", "<meta name='og:image' content='https://example.test/own.png'>"],
    ["title-content-first", '<meta content="A > B" property="og:title">'],
    ["image-secure-url", '<meta property="og:image:secure_url" content="https://x.test/a.png">'],
  ])("leaves a document that already has its own card (%s) byte-identical", async (kind, own) => {
    const html = `<!doctype html><html><head><title>Mine</title>${own}</head><body></body></html>`;
    const link = await sharedFiles(`card-own-${kind}`, { "index.html": html });
    const response = await serve(`/v/${link}/`, BOT);
    expect(await response.text()).toBe(html);
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
  });

  it("still cards a document whose only og tags are image sizes or commented out", async () => {
    const html =
      '<html><head data-note="a>b"><!-- <meta property="og:title" content="Old"> -->' +
      '<meta property="og:image:width" content="1200"><title>Caf&eacute; &copy;</title>' +
      "</head><body></body></html>";
    const link = await sharedFiles("card-partial-own", { "index.html": html });
    const body = await (await serve(`/v/${link}/`, BOT)).text();
    expect(tags(body.slice(0, body.indexOf("<!--"))).get("og:title")).toBe("Café ©");
    expect(body.startsWith('<html><head data-note="a>b">\n<meta ')).toBe(true);
  });

  it("leaves a document without a head tag byte-identical", async () => {
    const html = "<!doctype html><title>Bare</title><p>No head here, not even a <header>.</p>";
    const link = await sharedFiles("card-no-head", { "index.html": html });
    expect(await (await serve(`/v/${link}/`, BOT)).text()).toBe(html);
  });

  it("never touches a file that is not HTML", async () => {
    const text = "<html><head><title>Looks like a page</title></head></html>";
    const link = await sharedFiles("card-not-html", {
      "index.html": "<html><head><title>Entry</title></head></html>",
      "notes.txt": text,
      "data.json": JSON.stringify({ html: text }),
    });
    for (const [file, content] of [
      ["notes.txt", text],
      ["data.json", JSON.stringify({ html: text })],
    ]) {
      const response = await serve(`/v/${link}/${file}`, BOT);
      expect(response.headers.get("content-type")).not.toMatch(/text\/html/);
      expect(await response.text()).toBe(content);
    }
  });

  it("never rewrites a pin-guarded bundle, even once it is unlocked", async () => {
    const html = `${HEAD}${REST}`;
    const link = await sharedFiles(
      "card-pin",
      { "index.html": html },
      { mode: "pin", pin: "4821" },
    );
    const unlocked = await unlock(link, { pin: "4821", next: `/v/${link}/` });
    const cookie = grantFrom(unlocked, unlockCookieName(link));

    const page = await navigate(`/v/${link}/`, { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(html);

    const gate = await serve(`/v/${link}/`, BOT);
    const card = await gate.text();
    expect(tags(card).get("og:title")).toBe(PRIVATE_TITLE);
    for (const leak of [SECRET_TITLE, "Tom &amp; Jerry", "Jerry", "Hello", "index.html"]) {
      expect(card).not.toContain(leak);
    }
  });
});

describe("the link card images", () => {
  it.each(["hosti-card.png", "hosti-private.png"])(
    "serves %s as a cacheable 1200x630 PNG without a session",
    async (image) => {
      const response = await cardImage(new Request(`${BASE}/og/${image}`), {
        params: Promise.resolve({ image }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toMatch(/^public, max-age=\d{6,}$/);
      const png = Buffer.from(await response.arrayBuffer());
      expect(response.headers.get("content-length")).toBe(String(png.length));
      expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
      expect(png.readUInt32BE(16)).toBe(1200);
      expect(png.readUInt32BE(20)).toBe(630);
      expect(png.length).toBeLessThan(150 * 1024);

      const head = await cardImageHead(new Request(`${BASE}/og/${image}`, { method: "HEAD" }), {
        params: Promise.resolve({ image }),
      });
      expect(head.headers.get("content-length")).toBe(String(png.length));
    },
  );

  it("answers 404 for any other name", async () => {
    for (const image of ["README.md", "hosti-card.html", "..%2Fpackage.json"]) {
      const response = await cardImage(new Request(`${BASE}/og/${image}`), {
        params: Promise.resolve({ image }),
      });
      expect(response.status).toBe(404);
    }
  });
});
