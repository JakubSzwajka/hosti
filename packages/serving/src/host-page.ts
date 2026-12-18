import { escapeHtml, MARK, STYLE } from "./gate-page";

export const HOST_BUNDLE_PREFIX = "/v/~host";

export const HOST_BUNDLES = Symbol.for("hosti.hostBundles");

export const HOST_LOGIN_PATH = "/login";

export const HOST_LOGOUT_PATH = "/logout";

export type HostPageFault = "bad" | "locked" | "unavailable";

export type HostPageInput =
  | { kind: "sign-in"; host: string; next: string | null; fault?: HostPageFault }
  | { kind: "sign-out"; host: string; token: string };

export const HOST_PAGE_SCRIPT = `const form = document.getElementById("sign-in");
if (form && location.hash) form.action = "/login" + location.hash;`;

const FAULTS: Record<HostPageFault, string> = {
  bad: "That password does not open this bundle.",
  locked: "Too many attempts. Wait a few minutes and try again.",
  unavailable: "This server cannot sign anyone in yet.",
};

const HOST_STYLE = `
.gate input.word {
  font-family: var(--font-sans);
  font-size: 17px;
  letter-spacing: normal;
  text-indent: 0;
  text-align: left;
  padding: 11px 13px;
}
`.trim();

function signIn(input: Extract<HostPageInput, { kind: "sign-in" }>): string {
  const fault = input.fault;
  const message = fault ? FAULTS[fault] : "";
  if (fault === "unavailable") {
    return `<div class="gate" data-state="locked">
      <span class="mark">${MARK}</span>
      <h1>Sign in to read</h1>
      <p class="path">${escapeHtml(input.host)}</p>
      <p class="err" role="alert">${escapeHtml(message)}</p>
      </div>`;
  }
  const state = fault ? ` data-state="${fault === "bad" ? "wrong" : "locked"}"` : "";
  const next = input.next
    ? `\n      <input type="hidden" name="next" value="${escapeHtml(input.next)}" />`
    : "";
  return `<form id="sign-in" class="gate"${state} method="post" action="/login">
      <span class="mark">${MARK}</span>
      <h1>Sign in to read</h1>
      <p class="path">${escapeHtml(input.host)}</p>${next}
      <label for="password">Owner password</label>
      <input
        class="word"
        id="password"
        name="password"
        type="password"
        autocomplete="current-password"
        required
        autofocus
      />
      <p class="err" role="alert">${escapeHtml(message)}</p>
      <button class="go" type="submit">Sign in</button>
      <p class="note">Signing in here opens this host and nothing else.</p>
      </form>`;
}

function signOut(input: Extract<HostPageInput, { kind: "sign-out" }>): string {
  return `<form id="sign-out" class="gate" method="post" action="/logout">
      <span class="mark">${MARK}</span>
      <h1>Sign out</h1>
      <p class="path">${escapeHtml(input.host)}</p>
      <input type="hidden" name="token" value="${escapeHtml(input.token)}" />
      <button class="go" type="submit">Sign out</button>
      <p class="note">This ends the session on this host only.</p>
      </form>`;
}

export function hostPageHtml(input: HostPageInput): string {
  const title = input.kind === "sign-in" ? "Sign in" : "Sign out";
  const body = input.kind === "sign-in" ? signIn(input) : signOut(input);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${title}</title>
    <style>${STYLE}
${HOST_STYLE}</style>
  </head>
  <body>
    <div class="shell">
      ${body}
      <p class="by">hosti</p>
    </div>
    <script>${HOST_PAGE_SCRIPT}</script>
  </body>
</html>
`;
}
