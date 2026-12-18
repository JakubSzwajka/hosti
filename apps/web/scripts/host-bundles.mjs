import { isIP } from "node:net";

export const HOST_BUNDLES_VAR = "HOSTI_HOST_BUNDLES";
export const HOST_BUNDLES = Symbol.for("hosti.hostBundles");
export const HOST_BUNDLE_PREFIX = "/v/~host";
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$|^[a-z0-9]$/;

const HOST_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HOST_METHODS = new Set(["GET", "HEAD", "POST"]);
const HOST_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function publicHost(publicUrl) {
  try {
    return publicUrl ? new URL(publicUrl).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function isLoopbackOrAddress(host) {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0) return true;
  // URL parsing reads a numeric last label as IPv4, so 127.1 or 0x7f.1 is an address too.
  const last = bare.split(".").at(-1) ?? "";
  return /^(?:[0-9]+|0x[0-9a-f]*)$/i.test(last) || /(?:^|\.)localhost\.?$/i.test(bare);
}

function invalid(reason) {
  return { hosts: new Map(), error: reason };
}

export function parseHostBundles(value, publicUrl) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") return { hosts: new Map(), error: null };
  const catalogHost = publicHost(publicUrl);
  const hosts = new Map();
  for (const entry of text.split(",")) {
    const pair = entry.trim();
    const cut = pair.indexOf("=");
    if (cut === -1) return invalid(`"${pair}" is not host=bundle-slug`);
    const host = pair.slice(0, cut);
    const slug = pair.slice(cut + 1);
    // Loopback names must keep reaching the catalog: the healthcheck and deploy calls use them.
    if (isLoopbackOrAddress(host)) {
      return invalid(`"${host}" is localhost or an IP address, not a bundle host name`);
    }
    if (!HOST_PATTERN.test(host)) {
      return invalid(`"${host}" is not a lowercase host name without a port`);
    }
    if (!SLUG_PATTERN.test(slug)) return invalid(`"${slug}" is not a bundle slug`);
    if (hosts.has(host)) return invalid(`"${host}" is mapped twice`);
    if (host === catalogHost)
      return invalid(`"${host}" is the catalog's own HOSTI_PUBLIC_URL host`);
    hosts.set(host, slug);
  }
  return { hosts, error: null };
}

export function bundleHostMatch(hosts, rawHost) {
  if (typeof rawHost !== "string") return null;
  const host = rawHost.toLowerCase();
  if (hosts.has(host)) return "exact";
  // A port or trailing dot still names this site, so it must not fall through to the catalog.
  const base = host.replace(/:[0-9]*$/, "").replace(/\.$/, "");
  return hosts.has(base) ? "near" : null;
}

function notFound(response) {
  const body = "Not found\n";
  response.writeHead(404, {
    ...HOST_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  });
  response.end(body);
}

function leavesPrefix(target) {
  // URL parsing drops a fragment and folds these, so /..# or /../b would climb out of the prefix.
  if (/[^\x21-\x7e]|#/.test(target)) return true;
  const pathname = target.split(/[?#]/, 1)[0] ?? "";
  if (/\/\/|\\|%2f|%5c/i.test(pathname)) return true;
  const segments = pathname.replace(/%2e/gi, ".").split("/");
  return segments.some((segment) => segment === "." || segment === "..");
}

export function routeBundleHost(hosts, request, response) {
  // Host, not X-Forwarded-Host: the browser sets it, the edge routes on it and no client hop adds it.
  const match = bundleHostMatch(hosts, request.headers.host);
  if (match === null) return false;
  const url = request.url ?? "";
  const refused =
    match === "near" ||
    !HOST_METHODS.has(request.method) ||
    !url.startsWith("/") ||
    leavesPrefix(url) ||
    // The bundle sits at the origin root, so a service worker from it would control /login.
    request.headers["service-worker"] !== undefined;
  if (refused) {
    notFound(response);
    return true;
  }
  for (const [name, value] of Object.entries(HOST_HEADERS)) response.setHeader(name, value);
  request.url = HOST_BUNDLE_PREFIX + url;
  return false;
}

function refuseBundleHostUpgrades(server, hosts) {
  if (typeof server?.emit !== "function") return server;
  const emit = server.emit;
  // Upgrades skip the request listener, so a mapped host would otherwise reach Next's handler.
  server.emit = function bundleHostEmit(event, ...args) {
    if (event === "upgrade" && bundleHostMatch(hosts, args[0]?.headers?.host) !== null) {
      args[1]?.destroy();
      return true;
    }
    return emit.call(this, event, ...args);
  };
  return server;
}

export function installHostBundles(http, env) {
  const vars = env ?? process.env;
  const parsed = parseHostBundles(vars[HOST_BUNDLES_VAR], vars.HOSTI_PUBLIC_URL);
  if (parsed.error) {
    console.error(`${HOST_BUNDLES_VAR} is invalid, so no bundle host is active: ${parsed.error}`);
  }
  // Off means untouched: no hook and no published map, so every request runs exactly as before.
  if (parsed.hosts.size === 0) return parsed;
  if (Reflect.get(globalThis, HOST_BUNDLES) !== undefined) {
    throw new Error("The bundle hosts are already installed");
  }
  Reflect.set(globalThis, HOST_BUNDLES, parsed.hosts);
  const createServer = http.createServer;
  http.createServer = function createBundleHostServer(...args) {
    const index = args.findIndex((argument) => typeof argument === "function");
    if (index === -1) return refuseBundleHostUpgrades(createServer.apply(this, args), parsed.hosts);
    const listener = args[index];
    args[index] = function bundleHostListener(request, response) {
      if (routeBundleHost(parsed.hosts, request, response)) return;
      return listener.call(this, request, response);
    };
    return refuseBundleHostUpgrades(createServer.apply(this, args), parsed.hosts);
  };
  return parsed;
}
