import { createHash } from "node:crypto";
import {
  HOST_BUNDLE_PREFIX,
  HOST_BUNDLES,
  HOST_LOGIN_PATH,
  HOST_LOGOUT_PATH,
  HOST_PAGE_SCRIPT,
  type HostPageInput,
} from "@hosti/serving";
import { bundlesDir } from "@/server/config";
import { runCatalogSync, runServingSync, runStoragePromise } from "@/server/runtime";
import { BUNDLE_CSP, HOSTI_PAGE_CSP, hostiNotFound } from "@/server/serving/respond";
import { serveFromRevision } from "@/server/serving/serve-revision";

const HOST_CACHE_CONTROL = "private, no-store";

const HOST_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src 'sha256-${createHash("sha256").update(HOST_PAGE_SCRIPT).digest("base64")}'`,
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export type BundleHost = { host: string; bundleSlug: string };

export type HostRoute = "login" | "logout";

function hostBundles(): ReadonlyMap<unknown, unknown> | null {
  const published: unknown = Reflect.get(globalThis, HOST_BUNDLES);
  return published instanceof Map ? published : null;
}

export function bundleHostFor(request: Request): BundleHost | null {
  const hosts = hostBundles();
  const host = request.headers.get("host")?.toLowerCase();
  if (!hosts || host === undefined) return null;
  const bundleSlug = hosts.get(host);
  return typeof bundleSlug === "string" ? { host, bundleSlug } : null;
}

export function hostRouteFor(pathname: string): HostRoute | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return null;
  }
  // Compared decoded and lowercased, so /LOGIN or /%6cogin is the login page and never a file.
  if (decoded === HOST_LOGIN_PATH) return "login";
  if (decoded === HOST_LOGOUT_PATH) return "logout";
  return null;
}

export function hostTarget(request: Request): { pathname: string; search: string } | null {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(`${HOST_BUNDLE_PREFIX}/`)) return null;
  return { pathname: url.pathname.slice(HOST_BUNDLE_PREFIX.length), search: url.search };
}

function hostHeaders(headers: Headers, csp: string | null): Headers {
  headers.set("Cache-Control", HOST_CACHE_CONTROL);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  // Another site must not embed or load these bytes with the owner's cookie attached.
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (csp !== null) headers.set("Content-Security-Policy", csp);
  return headers;
}

function asHostResponse(response: Response): Response {
  hostHeaders(response.headers, null);
  return response;
}

export function hostNotFound(): Response {
  return asHostResponse(hostiNotFound());
}

export function hostRedirect(location: string, extra?: HeadersInit): Response {
  const headers = hostHeaders(new Headers(extra), BUNDLE_CSP);
  headers.set("Location", location);
  return new Response(null, { status: 303, headers });
}

export function hostPage(input: HostPageInput, status = 200): Response {
  const html = runServingSync((serving) => serving.hostPageHtml(input));
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  return new Response(html, { status, headers: hostHeaders(headers, HOST_PAGE_CSP) });
}

export function hostText(body: string, status: number): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  return new Response(body, { status, headers: hostHeaders(headers, HOSTI_PAGE_CSP) });
}

export async function serveHostBundle(
  request: Request,
  bundleHost: BundleHost,
  pathname: string,
): Promise<Response> {
  const bundle = runCatalogSync((catalog) => catalog.findBundle(bundleHost.bundleSlug));
  if (!bundle) return hostNotFound();
  const root = await runStoragePromise((storage) =>
    storage.currentRevisionRoot(bundlesDir(), bundle.slug),
  );
  if (!root) return hostNotFound();
  return asHostResponse(
    await serveFromRevision(request, root, { prefix: "", requestPath: pathname }),
  );
}
