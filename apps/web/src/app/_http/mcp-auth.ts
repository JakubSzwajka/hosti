import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export type McpPrincipal = { subject: string; clientId: string };

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

type SignIn = { signedIn: Promise<boolean>; until: number };
const signIns = new Map<string, SignIn>();
const MAX_SIGN_INS = 1024;
const CLOCK_TOLERANCE = 5;
const DAY = 24 * 60 * 60_000;

export class McpAuthError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403) {
    super(status === 401 ? "Unauthorized" : "Forbidden");
    this.status = status;
  }
}

function configuration() {
  const issuer = process.env.CLERK_ISSUER;
  const audience = process.env.HOSTI_MCP_URL;
  const owner = process.env.HOSTI_OWNER_CLERK_USER_ID;
  if (!issuer || !audience || !owner) throw new McpAuthError(401);
  let jwks = jwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`));
    jwksByIssuer.set(issuer, jwks);
  }
  return { issuer, audience, owner, jwks };
}

async function askClerk(issuer: string, token: string): Promise<number | string> {
  try {
    const response = await fetch(`${issuer.replace(/\/+$/, "")}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(2_000),
    });
    void response.body?.cancel().catch(() => undefined);
    return response.status;
  } catch (error) {
    return error instanceof Error ? error.name : "unknown error";
  }
}

function isSignedIn(issuer: string, token: string, expiresAt: number): Promise<boolean> {
  // The signed part alone names the token: the signature's last character has several spellings.
  const key = token.slice(0, token.lastIndexOf("."));
  const asked = Date.now();
  const known = signIns.get(key);
  if (known && asked < known.until) return known.signedIn;
  signIns.delete(key);
  if (signIns.size >= MAX_SIGN_INS) {
    const [first] = [...signIns].reduce((a, b) => (b[1].until < a[1].until ? b : a));
    signIns.delete(first);
  }
  const entry: SignIn = {
    until: Number.POSITIVE_INFINITY,
    signedIn: askClerk(issuer, token).then((answer) => {
      if (answer === 401) {
        entry.until = Math.min(expiresAt, asked + DAY);
        return false;
      }
      if (answer === 200) {
        entry.until = asked + 60_000;
        return true;
      }
      // Only a 401 means signed out; after any other answer, ask again soon.
      console.warn(`hosti: Clerk did not confirm an agent's sign-in (${answer})`);
      entry.until = Date.now() + 10_000;
      return true;
    }),
  };
  signIns.set(key, entry);
  return entry.signedIn;
}

export async function verifyMcpBearer(request: Request): Promise<McpPrincipal> {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) throw new McpAuthError(401);
  const { issuer, audience, owner, jwks } = configuration();
  const token = authorization.slice(7);
  let payload: JWTPayload & { client_id?: unknown; scope?: unknown };
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ["RS256"],
      clockTolerance: CLOCK_TOLERANCE,
      requiredClaims: ["exp", "sub", "client_id"],
    }));
  } catch {
    throw new McpAuthError(401);
  }
  if (
    typeof payload.sub !== "string" ||
    !payload.sub ||
    typeof payload.client_id !== "string" ||
    !payload.client_id ||
    !payload.client_id.trim() ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.aud !== audience ||
    payload.sub.length > 256 ||
    payload.client_id.length > 256 ||
    payload.sid !== undefined ||
    payload.act !== undefined ||
    payload.may_act !== undefined
  ) {
    throw new McpAuthError(401);
  }
  if (
    payload.sub !== owner ||
    typeof payload.scope !== "string" ||
    !payload.scope.split(/\s+/).includes("email")
  )
    throw new McpAuthError(403);
  if (!(await isSignedIn(issuer, token, (payload.exp + CLOCK_TOLERANCE) * 1000)))
    throw new McpAuthError(401);
  return { subject: payload.sub, clientId: payload.client_id };
}

export function isMcpDeleteClient(clientId: string): boolean {
  return (process.env.HOSTI_MCP_DELETE_CLIENT_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .includes(clientId);
}
