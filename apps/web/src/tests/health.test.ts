import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appCommit } from "@/app/api/health/app-commit";
import { GET } from "@/app/api/health/route";

const HEALTH_URL = "http://localhost:3000/api/health";
const health = () => GET(new Request(HEALTH_URL));

const SHA = "0123456789abcdef0123456789abcdef01234567";

beforeEach(() => {
  // An image built without the build arg; tests that need a commit stub one.
  vi.stubEnv("APP_COMMIT", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/health", () => {
  it("answers public 200 ok with no-store and no login", async () => {
    const response = await health();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok", commit: "unknown" });
  });

  it("reports the first 12 characters of APP_COMMIT", async () => {
    vi.stubEnv("APP_COMMIT", SHA);
    expect(await (await health()).json()).toEqual({ status: "ok", commit: "0123456789ab" });
  });

  it("reads APP_COMMIT per request, not once at load", async () => {
    vi.stubEnv("APP_COMMIT", "aaaaaaaaaaaaaaaa");
    expect((await (await health()).json()).commit).toBe("aaaaaaaaaaaa");
    vi.stubEnv("APP_COMMIT", "bbbbbbbbbbbbbbbb");
    expect((await (await health()).json()).commit).toBe("bbbbbbbbbbbb");
  });

  it("keeps the public health contract through a proxy without a private marker", async () => {
    vi.stubEnv("APP_COMMIT", SHA);
    const request = new Request(HEALTH_URL, {
      headers: { Host: "hosti.test", "X-Forwarded-For": "192.0.2.10" },
    });
    const response = await GET(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", commit: "0123456789ab" });
  });
});

describe("appCommit", () => {
  it("shortens a full sha to 12 characters", () => {
    expect(appCommit(SHA)).toBe("0123456789ab");
  });

  it("keeps a sha shorter than 12 characters", () => {
    expect(appCommit("abc123")).toBe("abc123");
  });

  it("says unknown when unset or blank", () => {
    expect(appCommit(undefined)).toBe("unknown");
    expect(appCommit("")).toBe("unknown");
    expect(appCommit("  ")).toBe("unknown");
  });
});
