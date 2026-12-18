import { SESSION_MAX_AGE_SECONDS } from "@hosti/identity";

export const SESSION_COOKIE = "hosti_admin";

export const HOST_SESSION_COOKIE = "hosti_host";

export const SECURE_HOST_SESSION_COOKIE = "__Host-hosti_host";

export function isSecureRequest(request: Request): boolean {
  if (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

function cookieString(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
  name: string = SESSION_COOKIE,
): string {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function sessionCookie(value: string, options: { secure: boolean }): string {
  return cookieString(value, SESSION_MAX_AGE_SECONDS, options.secure);
}

export function expiredSessionCookie(options: { secure: boolean }): string {
  return cookieString("", 0, options.secure);
}

export function hostSessionCookieName(secure: boolean): string {
  // The __Host- prefix makes the browser refuse a copy set with Domain= by a sibling subdomain.
  return secure ? SECURE_HOST_SESSION_COOKIE : HOST_SESSION_COOKIE;
}

export function hostSessionCookie(value: string, options: { secure: boolean }): string {
  const name = hostSessionCookieName(options.secure);
  return cookieString(value, SESSION_MAX_AGE_SECONDS, options.secure, name);
}

export function expiredHostSessionCookies(options: { secure: boolean }): string[] {
  // A browser that signed in over both schemes holds both names; plain http may not set __Host-.
  const names = options.secure
    ? [SECURE_HOST_SESSION_COOKIE, HOST_SESSION_COOKIE]
    : [HOST_SESSION_COOKIE];
  return names.map((name) => cookieString("", 0, options.secure, name));
}

export function readCookie(headers: Headers, name: string): string | null {
  const header = headers.get("cookie");
  if (!header) return null;
  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if (index === -1) continue;
    if (pair.slice(0, index).trim() !== name) continue;
    return decodeURIComponent(pair.slice(index + 1).trim());
  }
  return null;
}

export function readCookies(headers: Headers, name: string): string[] {
  const header = headers.get("cookie");
  if (!header) return [];
  const values: string[] = [];
  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if (index === -1 || pair.slice(0, index).trim() !== name) continue;
    try {
      values.push(decodeURIComponent(pair.slice(index + 1).trim()));
    } catch {
      continue;
    }
  }
  return values;
}
