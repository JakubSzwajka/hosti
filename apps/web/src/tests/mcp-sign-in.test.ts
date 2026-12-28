import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, approve, connect, pollBody, useOwner } from "./agents";
import {
  base,
  call,
  initialize,
  otherKeys,
  publish,
  pull,
  rpc,
  session,
  signed,
  token,
  userinfo,
} from "./mcp-fixture";
import {
  createPushToken,
  mutationToken,
  SESSION_COOKIE,
  signSession,
  verifySession,
} from "./support";
import { ownerPasswordHash } from "./test-fixtures";
import { verifyMcpBearer } from "@/app/_http/mcp-auth";
import { GET as whoami } from "@/app/api/v1/whoami/route";

const DAY = 24 * 60 * 60;
const fresh = (claims: Record<string, unknown> = {}) => signed({ jti: randomUUID(), ...claims });
const status = async (credential: string) => (await rpc("tools/list", {}, credential)).status;
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  userinfo.answer = 200;
  userinfo.asked.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("asking Clerk about an agent's sign-in", () => {
  it("lets a signed-in agent work and asks again after 60 seconds", async () => {
    const credential = await fresh();
    expect(await status(credential)).toBe(200);
    pass(59_000);
    expect(await status(credential)).toBe(200);
    expect(userinfo.asked.map((sent) => sent === `Bearer ${credential}`)).toEqual([true]);
    pass(1_000);
    expect(await status(credential)).toBe(200);
    expect(userinfo.asked).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers a signed-out agent like an invalid token on its first request", async () => {
    userinfo.answer = 401;
    const { response } = await initialize(await fresh());
    const invalid = await initialize("not-a-token");
    expect(response.status).toBe(401);
    expect([...response.headers]).toEqual([...invalid.response.headers]);
    expect(await response.json()).toEqual(await invalid.response.json());
  });

  it("notices within 60 seconds that a known agent signed out", async () => {
    const credential = await fresh();
    expect(await status(credential)).toBe(200);
    userinfo.answer = 401;
    pass(60_000);
    expect(await status(credential)).toBe(401);
  });

  it("remembers a signed-out agent while its token could live", async () => {
    userinfo.answer = 401;
    const credential = await fresh({ exp: Math.floor(Date.now() / 1000) + DAY });
    expect(await status(credential)).toBe(401);
    for (const answer of ["drop", 200] as const) {
      userinfo.answer = answer;
      pass((DAY / 2 - 60) * 1000);
      expect(await status(credential)).toBe(401);
    }
    expect(userinfo.asked).toHaveLength(1);
  });

  it.each(["drop", 302, 403, 429, 500, 503] as const)(
    "keeps a new agent signed in when Clerk answers %s, and asks again after 10 seconds",
    async (answer) => {
      userinfo.answer = answer;
      const credential = await fresh();
      expect(await status(credential)).toBe(200);
      pass(9_000);
      expect(await status(credential)).toBe(200);
      expect(userinfo.asked).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls).includes(credential)).toBe(false);
      userinfo.answer = 401;
      pass(1_000);
      expect(await status(credential)).toBe(401);
      expect(userinfo.asked).toHaveLength(2);
    },
  );

  it("keeps a known agent signed in when Clerk fails after 60 seconds", async () => {
    const credential = await fresh();
    expect(await status(credential)).toBe(200);
    userinfo.answer = "drop";
    pass(60_000);
    expect(await status(credential)).toBe(200);
    expect(userinfo.asked).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a slow Clerk after 2 seconds and keeps the agent signed in", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
    userinfo.answer = "hang";
    expect(await status(await fresh())).toBe(200);
    expect(limit.mock.calls).toEqual([[2_000]]);
    expect(userinfo.asked).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [200, 200],
    [401, 401],
    ["drop", 200],
  ] as const)("shares one question between concurrent requests (%s)", async (answer, expected) => {
    userinfo.answer = answer;
    const credential = await fresh();
    const answers = await Promise.all(Array.from({ length: 8 }, () => status(credential)));
    expect(answers).toEqual(Array.from({ length: 8 }, () => expected));
    expect(userinfo.asked).toHaveLength(1);
  });

  it("asks nothing when the token fails a local check", async () => {
    expect(await status(await signed({ jti: randomUUID() }, otherKeys.privateKey))).toBe(401);
    for (const [claims, expected] of [
      [{ aud: "https://other.example/mcp" }, 401],
      [{ iss: "https://other.example" }, 401],
      [{ exp: 1 }, 401],
      [{ sid: "sess_browser" }, 401],
      [{ sub: "user_other" }, 403],
      [{ scope: "profile" }, 403],
    ] as const) {
      expect(await status(await fresh(claims))).toBe(expected);
    }
    expect(userinfo.asked).toEqual([]);
  });

  it("asks nothing for push tokens, the owner's cookie, agent connections and transfer links", async () => {
    expect(await status(token)).toBe(200);
    userinfo.asked.length = 0;
    await publish("other-doors");
    const link = await call("get_download_link", { slug: "other-doors" });
    const download = await pull(link.url);
    expect(download.status).toBe(200);
    await download.arrayBuffer();

    const who = (credential: string) =>
      whoami(
        new Request(`${base}/api/v1/whoami`, {
          headers: { Authorization: `Bearer ${credential}` },
        }),
      );
    const { secret } = createPushToken("other-doors");
    expect((await who(secret)).status).toBe(200);
    expect((await who(await fresh())).status).toBe(401);
    expect(await status(secret)).toBe(401);

    const key = process.env.HOSTI_SECRET ?? "";
    const cookie = signSession(key);
    const admin = verifySession(key, cookie);
    if (!admin) throw new Error("session should verify");
    vi.stubEnv("HOSTI_OWNER_PASSWORD_HASH", ownerPasswordHash("the-owner-password"));
    useOwner(cookie, mutationToken(key, admin));
    expect(
      (await rpc("tools/list", {}, "", session, { Cookie: `${SESSION_COOKIE}=${cookie}` })).status,
    ).toBe(401);
    const one = agent("other-doors-agent");
    const { id } = await connect(one);
    expect((await approve(id)).status).toBe(303);
    expect(await pollBody(id, one.pollingSecret)).toMatchObject({ status: "approved" });
    expect(userinfo.asked).toEqual([]);
  });

  it("remembers at most 1024 tokens and forgets signed-out ones last", async () => {
    const verify = (credential: string) =>
      verifyMcpBearer(
        new Request(`${base}/mcp`, { headers: { Authorization: `Bearer ${credential}` } }),
      );
    userinfo.answer = 401;
    const signedOut = await fresh();
    await expect(verify(signedOut)).rejects.toMatchObject({ status: 401 });
    userinfo.answer = 200;
    const first = await fresh();
    await verify(first);
    for (let i = 0; i < 1024; i++) await verify(await fresh());
    userinfo.asked.length = 0;
    await expect(verify(signedOut)).rejects.toMatchObject({ status: 401 });
    expect(userinfo.asked).toEqual([]);
    await verify(first);
    expect(userinfo.asked).toHaveLength(1);
  }, 60_000);
});
