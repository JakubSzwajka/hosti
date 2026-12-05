import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  type DefaultCardInput,
  parseByteRange,
  unavailableCardTags,
  withDefaultLinkCard,
} from "@hosti/serving";
import { contentTypeFor } from "@/server/serving/content-type";

function bundleCsp(frameAncestors: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    "style-src 'self' 'unsafe-inline' data:",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");
}

export const BUNDLE_CSP = bundleCsp("'none'");

export const PREVIEW_CSP = bundleCsp("'self'");

export type ServeOptions = {
  status?: number;

  embeddable?: boolean;
  defaultCard?: DefaultCardInput;
  notFoundCardBaseUrl?: string;
};

const CARD_HTML_MAX_BYTES = 8 * 1024 * 1024;

export const HOSTI_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function hostiPageHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("Content-Security-Policy", HOSTI_PAGE_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  return headers;
}

export function bundleHeaders(extra?: HeadersInit, options: ServeOptions = {}): Headers {
  const headers = new Headers(extra);
  headers.set("Content-Security-Policy", options.embeddable ? PREVIEW_CSP : BUNDLE_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  // Bundle content stays same-origin; adding CORS would expose it elsewhere.
  return headers;
}

function etagFor(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

export async function fileResponse(
  request: Request,
  root: string,
  absolutePath: string,
  options: ServeOptions = {},
): Promise<Response | null> {
  let status = options.status ?? 200;
  let real: string;
  try {
    real = await fs.realpath(absolutePath);
  } catch {
    return null;
  }
  if (real !== root && !real.startsWith(root + path.sep)) return null;

  const stat = await fs.stat(real).catch(() => null);
  if (!stat?.isFile()) return null;

  const contentType = contentTypeFor(real);
  const carded = await cardedHtml(real, stat.size, contentType, options);
  const size = carded ? carded.length : stat.size;
  const etag = carded ? cardedEtag(carded) : etagFor(stat.size, stat.mtimeMs);
  const lastModified = carded ? "" : stat.mtime.toUTCString();
  const headers = bundleHeaders(
    {
      "Content-Type": contentType,
      ETag: etag,
      ...(lastModified ? { "Last-Modified": lastModified } : {}),
      "Cache-Control": "no-cache",
    },
    options,
  );

  if (matchesEtag(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }

  let window: { start: number; end: number } | undefined;
  if (status === 200) {
    headers.set("Accept-Ranges", "bytes");
    if (request.method === "GET") {
      const range = matchesIfRange(request.headers.get("if-range"), etag, lastModified)
        ? parseByteRange(request.headers.get("range"), size)
        : { kind: "ignore" as const };
      if (range.kind === "unsatisfiable") {
        headers.set("Content-Range", `bytes */${size}`);
        setFileLength(headers, 0);
        return new Response(null, { status: 416, headers });
      }
      if (range.kind === "range") {
        window = { start: range.start, end: range.end };
        status = 206;
        headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      }
    }
  }
  setFileLength(headers, window ? window.end - window.start + 1 : size);
  if (request.method === "HEAD") {
    return new Response(null, { status, headers });
  }
  if (carded) {
    const bytes = window ? carded.subarray(window.start, window.end + 1) : carded;
    return new Response(new Uint8Array(bytes), { status, headers });
  }
  const body = Readable.toWeb(createReadStream(real, window)) as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

async function cardedHtml(
  real: string,
  size: number,
  contentType: string,
  options: ServeOptions,
): Promise<Uint8Array | null> {
  if (!options.defaultCard || !contentType.startsWith("text/html")) return null;
  // A larger document streams untouched rather than being buffered whole for its card.
  if (size === 0 || size > CARD_HTML_MAX_BYTES) return null;
  const html = await fs.readFile(real);
  return withDefaultLinkCard(html, options.defaultCard);
}

function cardedEtag(body: Uint8Array): string {
  return `"card-${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

function setFileLength(headers: Headers, length: number): void {
  headers.set("Content-Length", String(length));
  headers.set("X-Hosti-File-Length", String(length));
}

export async function headResponse(response: Response): Promise<Response> {
  await response.body?.cancel();
  return new Response(null, { status: response.status, headers: response.headers });
}

function matchesIfRange(header: string | null, etag: string, lastModified: string): boolean {
  if (header === null) return true;
  if (header.startsWith('"') || header.startsWith("W/")) {
    return !etag.startsWith("W/") && header === etag;
  }
  return lastModified !== "" && header === lastModified;
}

function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === etag || value === `W/${etag}` || value === "*");
}

function notFoundHtml(cardBaseUrl: string | undefined): string {
  const card = cardBaseUrl ? `\n    ${unavailableCardTags(cardBaseUrl).join("\n    ")}` : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Not found</title>${card}
    <style>
      body { font: 16px/1.6 ui-sans-serif, system-ui, sans-serif; margin: 20vh auto; max-width: 32rem;
             padding: 0 1.5rem; color: #2b3133; background: #ecf2f3; }
      code { background: #dee4e5; padding: 0.1rem 0.3rem; border-radius: 3px; }
    </style>
  </head>
  <body>
    <h1>Not found</h1>
    <p>There is nothing at this link. It may never have existed, or the bundle behind it
       has no revision yet.</p>
    <p><small>Hosti</small></p>
  </body>
</html>
`;
}

export function hostiNotFound(options: ServeOptions = {}): Response {
  return new Response(notFoundHtml(options.notFoundCardBaseUrl), {
    status: 404,
    headers: bundleHeaders({ "Content-Type": "text/html; charset=utf-8" }, options),
  });
}

export function hostiPage(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: hostiPageHeaders({ "Content-Type": "text/html; charset=utf-8" }),
  });
}

export function bundleRedirect(location: string, options: ServeOptions = {}): Response {
  return new Response(null, {
    status: 308,
    headers: bundleHeaders({ Location: location }, options),
  });
}
