import fs from "node:fs/promises";
import path from "node:path";
import { FIXTURES, ownerPasswordHash, tarFixture } from "./test-fixtures";

export const SECRET = "a-long-random-string-for-bundle-host-tests";
export const PASSWORD = "the-owner-password";
export const ORIGIN = "http://localhost:3000";
export const WIKI_HOST = "wiki.example.test";
export const NOTES_HOST = "notes.example.test";
export const PRIVATE_HOST = "hosti.example.test";
export const MAPPING = `${WIKI_HOST}=host-wiki, ${NOTES_HOST}=other-bundle`;

process.env.HOSTI_SECRET = SECRET;
process.env.HOSTI_OWNER_PASSWORD_HASH = ownerPasswordHash(PASSWORD);

const HOST_ROUTE = await import("@/app/v/~host/[[...path]]/route");
const SHARE_ROUTE = await import("@/app/v/[slug]/[[...path]]/route");
const { GET: PREVIEW } = await import("@/app/b/[slug]/preview/[[...path]]/route");
const { POST: ADMIN_LOGIN } = await import("@/app/login/submit/route");
const { POST: ADMIN_LOGOUT } = await import("@/app/logout/route");
const { push, setSharing } = await import("./api");
const support = await import("./support");
const preload = await import("../../scripts/host-bundles.mjs");

export { ADMIN_LOGIN, ADMIN_LOGOUT, HOST_ROUTE, PREVIEW, SHARE_ROUTE, support };

export type Init = {
  method?: string;
  cookie?: string;
  form?: Record<string, string>;
  https?: boolean;
};

let caller = 0;

function headersFor(host: string, init: Init): Headers {
  caller += 1;
  const headers = new Headers({ host, "x-forwarded-for": `198.51.100.${caller}` });
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.https) headers.set("x-forwarded-proto", "https");
  if (init.form) headers.set("content-type", "application/x-www-form-urlencoded");
  return headers;
}

export function requestFor(host: string, url: string, init: Init): Request {
  const method = init.method ?? "GET";
  return new Request(`${ORIGIN}${url}`, {
    method,
    headers: headersFor(host, init),
    ...(init.form ? { body: new URLSearchParams(init.form) } : {}),
  });
}

export type NodeHeaders = Record<string, string>;

export async function onHost(
  host: string,
  rawPath: string,
  init: Init & { headers?: NodeHeaders } = {},
): Promise<Response> {
  const method = init.method ?? "GET";
  const node = { headers: { ...init.headers, host }, method, url: rawPath };
  const preset = new Headers();
  let refused: Response | null = null;
  const reply = {
    setHeader(name: string, value: string) {
      preset.set(name, value);
    },
    writeHead(status: number, headers: Record<string, string>) {
      refused = new Response(null, { status, headers });
    },
    end() {},
  };
  const hosts = new Map(support.publishBundleHosts(MAPPING).hosts);
  if (preload.routeBundleHost(hosts, node, reply)) return refused ?? new Response(null);
  const request = requestFor(host, node.url, init);
  for (const [name, value] of Object.entries(init.headers ?? {})) request.headers.set(name, value);
  const response =
    method === "POST"
      ? await HOST_ROUTE.POST(request)
      : method === "HEAD"
        ? await HOST_ROUTE.HEAD(request)
        : await HOST_ROUTE.GET(request);
  // Next keeps a header the preload already set on the Node response, as send-response.js does.
  const headers = new Headers(response.headers);
  for (const [name, value] of preset) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

export function cookieValue(response: Response, name: string): string | null {
  const header = response.headers.get("set-cookie");
  if (!header?.startsWith(`${name}=`)) return null;
  return header.slice(name.length + 1).split(";")[0] ?? null;
}

export async function hostLogin(host = WIKI_HOST, next?: string, https = false): Promise<string> {
  const form: Record<string, string> = { password: PASSWORD };
  if (next) form.next = next;
  const response = await onHost(host, "/login", { method: "POST", form, https });
  const value = cookieValue(response, https ? "__Host-hosti_host" : "hosti_host");
  if (!value) throw new Error(`no host session: ${response.status}`);
  return value;
}

export async function adminLogin(): Promise<string> {
  const response = await ADMIN_LOGIN(
    requestFor(PRIVATE_HOST, "/login/submit", {
      method: "POST",
      form: { password: PASSWORD },
    }),
  );
  const value = cookieValue(response, "hosti_admin");
  if (!value) throw new Error(`no admin session: ${response.status}`);
  return value;
}

export async function fixtureBytes(file: string): Promise<Buffer> {
  return fs.readFile(path.join(FIXTURES, "bundle-host", file));
}

export async function snapshot(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: Buffer.from(await response.arrayBuffer()).toString("base64"),
  };
}

export const HOSTI_ROUTE_PATHS = [
  "/b/other-bundle",
  "/b/host-wiki",
  "/b/host-wiki/preview/",
  "/v/other-bundle/",
  "/v/host-wiki/",
  "/v/~host/index.html",
  "/c/reports",
  "/api/health",
  "/api/v1/bundles",
  "/api/v1/whoami",
  "/api/mcp/uploads/x",
  "/mcp",
  "/upload",
  "/tokens",
  "/connect/abc",
  "/internal/deploy/ready",
  "/og/hosti-card.png",
  "/.well-known/oauth-protected-resource",
];

export async function seedBundles(): Promise<void> {
  const token = support.createPushToken("bundle-host-test").secret;
  const statuses = [
    (await push(token, "host-wiki", await tarFixture("bundle-host"))).status,
    (await push(token, "other-bundle", await tarFixture("multi-page"))).status,
    (await setSharing(token, "other-bundle", { mode: "link" })).status,
  ];
  if (statuses.join() !== "201,201,200") throw new Error(`seeding failed: ${statuses.join()}`);
}

export function never(): never {
  throw new Error("expected a session");
}
