import { HOST_LOGIN_PATH, type HostPageFault } from "@hosti/serving";
import { callerKey } from "@/app/_http/caller-key";
import { safeHostReturnPath } from "@/app/_http/return-path";
import { runAppUseCase } from "@/app/_http/run-use-case";
import { writerRoute } from "@/app/_http/writer-route";
import { checkHostMutationToken, hostMutationToken, hostSession } from "@/server/auth/admin";
import {
  expiredHostSessionCookies,
  hostSessionCookie,
  isSecureRequest,
} from "@/server/auth/cookie";
import {
  type BundleHost,
  bundleHostFor,
  hostNotFound,
  hostPage,
  hostRedirect,
  hostRouteFor,
  hostTarget,
  hostText,
  serveHostBundle,
} from "@/server/serving/host-bundle";
import { headResponse } from "@/server/serving/respond";
import { serveBundleRequest, unlockBundleRequest } from "@/server/serving/serve-bundle";
import { checkLoginAttempt } from "@/use-cases/check-login-attempt";
import { login } from "@/use-cases/login";
import { showLoginSetup } from "@/use-cases/show-login-setup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function loginLocation(next: string | null, error?: string): string {
  const query = new URLSearchParams();
  if (error) query.set("error", error);
  if (next && next !== "/") query.set("next", next);
  const search = query.toString();
  return search ? `${HOST_LOGIN_PATH}?${search}` : HOST_LOGIN_PATH;
}

function readForm(request: Request): Promise<FormData> {
  return request.formData().catch(() => new FormData());
}

async function loginPage(request: Request, bundleHost: BundleHost): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const next = safeHostReturnPath(query.get("next"));
  const missing = await runAppUseCase(showLoginSetup());
  if (missing.length > 0) {
    return hostPage({ kind: "sign-in", host: bundleHost.host, next, fault: "unavailable" }, 503);
  }
  if (hostSession(request, bundleHost.host)) return hostRedirect(next ?? "/");
  const error = query.get("error");
  const fault: { fault?: HostPageFault } =
    error === "bad" || error === "locked" ? { fault: error } : {};
  return hostPage({ kind: "sign-in", host: bundleHost.host, next, ...fault });
}

function logoutPage(request: Request, bundleHost: BundleHost): Response {
  const session = hostSession(request, bundleHost.host);
  if (!session) return hostRedirect(HOST_LOGIN_PATH);
  return hostPage({ kind: "sign-out", host: bundleHost.host, token: hostMutationToken(session) });
}

async function getOnHost(request: Request, bundleHost: BundleHost): Promise<Response> {
  const target = hostTarget(request);
  if (!target) return hostNotFound();
  const route = hostRouteFor(target.pathname);
  if (route === "login") return loginPage(request, bundleHost);
  if (route === "logout") return logoutPage(request, bundleHost);
  if (!hostSession(request, bundleHost.host)) {
    return hostRedirect(loginLocation(safeHostReturnPath(target.pathname + target.search)));
  }
  return serveHostBundle(request, bundleHost, target.pathname);
}

async function postLogin(request: Request, bundleHost: BundleHost): Promise<Response> {
  const missing = await runAppUseCase(showLoginSetup());
  if (missing.length > 0) return hostRedirect(HOST_LOGIN_PATH);

  const form = await readForm(request);
  const next = safeHostReturnPath(form.get("next"));
  const caller = callerKey(request.headers);
  const verdict = await runAppUseCase(checkLoginAttempt(caller));
  if (!verdict.allowed) return hostRedirect(loginLocation(next, "locked"));

  const result = await runAppUseCase(login(caller, form.get("password"), bundleHost.host));
  if (result.status === "unconfigured") return hostRedirect(HOST_LOGIN_PATH);
  if (result.status !== "authenticated") return hostRedirect(loginLocation(next, result.status));

  const cookie = hostSessionCookie(result.session, { secure: isSecureRequest(request) });
  return hostRedirect(next ?? "/", { "Set-Cookie": cookie });
}

async function postLogout(request: Request, bundleHost: BundleHost): Promise<Response> {
  const form = await readForm(request);
  const session = hostSession(request, bundleHost.host);
  if (!session) return hostText("Sign in first", 401);
  if (!checkHostMutationToken(session, form.get("token"))) {
    return hostText("Stale form, reload the page", 403);
  }
  const cookies = expiredHostSessionCookies({ secure: isSecureRequest(request) });
  return hostRedirect(
    HOST_LOGIN_PATH,
    cookies.map((cookie): [string, string] => ["Set-Cookie", cookie]),
  );
}

const unlock = writerRoute(unlockBundleRequest);
const hostLogin = writerRoute(postLogin);

export async function GET(request: Request): Promise<Response> {
  const bundleHost = bundleHostFor(request);
  // Off this host the path answers exactly as /v/<slug> does, so the route adds nothing elsewhere.
  if (!bundleHost) return serveBundleRequest(request);
  return getOnHost(request, bundleHost);
}

export async function HEAD(request: Request): Promise<Response> {
  return headResponse(await GET(request));
}

export async function POST(request: Request): Promise<Response> {
  const bundleHost = bundleHostFor(request);
  if (!bundleHost) return unlock(request);
  const target = hostTarget(request);
  const route = target ? hostRouteFor(target.pathname) : null;
  if (route === "login") return hostLogin(request, bundleHost);
  if (route === "logout") return postLogout(request, bundleHost);
  return hostNotFound();
}
