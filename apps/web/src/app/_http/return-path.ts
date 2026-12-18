import { CONNECTION_ID_PATTERN } from "@hosti/identity";
import { hostRouteFor } from "@/server/serving/host-bundle";

const HOST_RETURN_PATH_MAX_LENGTH = 2048;

export function safeReturnPath(value: unknown): string | null {
  // Only a relative /connect/<id> path, so the login form can never become an open redirect.
  if (typeof value !== "string") return null;
  const match = /^\/connect\/([^/?#]+)$/.exec(value);
  if (!match?.[1] || !CONNECTION_ID_PATTERN.test(match[1])) return null;
  return value;
}

export function safeHostReturnPath(value: unknown): string | null {
  // Only a printable local path and query inside the bundle, so no decoding step can leave the host.
  if (typeof value !== "string" || value.length > HOST_RETURN_PATH_MAX_LENGTH) return null;
  if (!/^\/(?![/\\])[\x21-\x7e]*$/.test(value) || /[\\#]/.test(value)) return null;
  const lowered = value.toLowerCase();
  if (/%(?:[01][0-9a-f]|7f)/.test(lowered)) return null;
  const path = lowered.split("?", 1)[0] ?? "";
  if (path.includes("@") || path.includes("//") || /%(?:2f|5c)/.test(path)) return null;
  const segments = path.replace(/%2e/g, ".").split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return hostRouteFor(path) === null ? value : null;
}

export function connectPath(id: string): string | null {
  return CONNECTION_ID_PATTERN.test(id) ? `/connect/${id}` : null;
}
