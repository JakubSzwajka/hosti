import fs from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ownerPasswordHash, useTempDataDir } from "./test-fixtures";
import { TEST_SECRET } from "./pin-helpers";

const PASSWORD = "the-owner-password";
process.env.HOSTI_SECRET = TEST_SECRET;
process.env.HOSTI_OWNER_PASSWORD_HASH = ownerPasswordHash(PASSWORD);

const { unlock } = await import("./api");
const { protectedLink } = await import("./pin-helpers");
const { createPushToken } = await import("./support");
const { POST: LOGIN } = await import("@/app/login/submit/route");

const EDGE = "172.70.1.1";
const OTHER_EDGE = "162.158.9.9";
type Way = Record<string, string>;
const through = (edge: string, visitor: string): Way => ({
  "x-forwarded-for": edge,
  "cf-connecting-ip": visitor,
});

let dataDir: string;
let token: string;
beforeAll(async () => {
  dataDir = await useTempDataDir();
  token = createPushToken("test").secret;
});
afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

const link = (slug: string) => protectedLink(token, slug, { pin: "4821" });

async function outcome(share: string, pin: string, way: Way): Promise<string> {
  const response = await unlock(share, { pin, next: `/v/${share}/` }, way);
  if (response.headers.has("set-cookie")) return "open";
  return response.headers.get("location")?.split("pin=")[1] ?? "none";
}

async function wrong(share: string, ways: Way[]): Promise<number> {
  const answers = await Promise.all(ways.map((way) => outcome(share, "0000", way)));
  return answers.filter((answer) => answer === "wrong").length;
}

async function login(password: string, way: Way): Promise<string | null> {
  const response = await LOGIN(
    new Request("http://127.0.0.1:3000/login/submit", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...way },
      body: new URLSearchParams({ password }),
    }),
  );
  return response.headers.get("location");
}

describe("the pin attempt count of one visitor", () => {
  it("follows the visitor across Cloudflare servers and leaves a second visitor alone", async () => {
    const share = await link("two-visitors");
    const ways = Array.from({ length: 150 }, (_, index) =>
      through(`172.70.1.${index % 20}`, "203.0.113.1"),
    );
    expect(await wrong(share, ways)).toBe(9);
    expect(await outcome(share, "4821", through(OTHER_EDGE, "203.0.113.1"))).toBe("locked");
    expect(await outcome(share, "4821", through("172.70.1.1", "203.0.113.2"))).toBe("open");
  });

  it("ignores every address a direct client writes itself", async () => {
    const share = await link("direct-client");
    const ways = Array.from({ length: 30 }, (_, index) => ({
      "x-forwarded-for": `${EDGE}, 203.0.113.${index}, 198.51.100.20`,
      "cf-connecting-ip": `203.0.113.${index}`,
      "x-real-ip": `203.0.113.${index}`,
    }));
    expect(await wrong(share, ways)).toBe(9);
    expect(await outcome(share, "4821", { "x-forwarded-for": "198.51.100.21" })).toBe("open");
  });

  it("does not trust an address right outside a Cloudflare range", async () => {
    const share = await link("near-cloudflare");
    const ways = Array.from({ length: 30 }, (_, index) =>
      through("172.72.0.1", `203.0.113.${index}`),
    );
    expect(await wrong(share, ways)).toBe(9);
  });

  it("counts a missing or broken visitor address as the Cloudflare server", async () => {
    const share = await link("broken-visitor");
    const ways = Array.from({ length: 30 }, (_, index) =>
      index % 2 ? { "x-forwarded-for": EDGE } : through(EDGE, `203.0.113.${index}, 203.0.113.1`),
    );
    expect(await wrong(share, ways)).toBe(9);
  });

  it("counts one IPv6 /64 as one visitor, and its neighbour as another", async () => {
    const share = await link("ipv6-visitor");
    const ways = Array.from({ length: 30 }, (_, index) =>
      through("2606:4700:10::1", `2001:db8:0:7:${index.toString(16)}::1`),
    );
    expect(await wrong(share, ways)).toBe(9);
    expect(await outcome(share, "4821", through("2606:4700:10::1", "2001:db8:0:8::1"))).toBe(
      "open",
    );
  });

  it("reads an IPv4 address written as IPv6 as the same address", async () => {
    const share = await link("mapped-visitor");
    const ways = Array.from({ length: 30 }, (_, index) =>
      index % 2 ? through(`::ffff:${EDGE}`, "203.0.113.5") : through(EDGE, "::ffff:203.0.113.5"),
    );
    expect(await wrong(share, ways)).toBe(9);
  });
});

describe("many addresses behind one connecting address", () => {
  it("get five times the limit together", async () => {
    const share = await link("many-addresses");
    const ways = Array.from({ length: 100 }, (_, index) => through(EDGE, `203.0.113.${index}`));
    expect(await wrong(share, ways)).toBe(49);
    expect(await outcome(share, "4821", through(OTHER_EDGE, "192.0.2.1"))).toBe("open");
  });

  it("include every /64 of one direct IPv6 /48", async () => {
    const share = await link("direct-ipv6");
    const ways = Array.from({ length: 100 }, (_, index) => ({
      "x-forwarded-for": `2001:db8:5:${index.toString(16)}::1`,
    }));
    expect(await wrong(share, ways)).toBe(49);
  });
});

describe("the owner sign-in", () => {
  it("locks a stranger and still lets the owner in through the same Cloudflare server", async () => {
    const stranger = through(EDGE, "203.0.113.66");
    const answers = await Promise.all(Array.from({ length: 20 }, () => login("nope", stranger)));
    expect(answers.filter((to) => to === "/login?error=bad")).toHaveLength(4);
    expect(await login(PASSWORD, stranger)).toBe("/login?error=locked");
    expect(await login(PASSWORD, through(EDGE, "203.0.113.67"))).toBe("/");
  });

  it("does not let a direct client pick a new address for each try", async () => {
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        login("nope", {
          "x-forwarded-for": `203.0.113.${index}, 198.51.100.77`,
          "cf-connecting-ip": `203.0.113.${index}`,
        }),
      ),
    );
    expect(answers.filter((to) => to === "/login?error=bad")).toHaveLength(4);
  });
});
