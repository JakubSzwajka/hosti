import { Identity, LoginThrottle, type IdentityCryptoError, type Verdict } from "@hosti/identity";
import { Effect } from "effect";

export type LoginResult =
  | { status: "unconfigured" | "locked" | "bad" }
  | { status: "authenticated"; session: string };

function failureStatus(verdict: Verdict): "bad" | "locked" {
  return verdict.allowed ? "bad" : "locked";
}

export const login = Effect.fn("login")(function* (
  caller: string,
  password: unknown,
  host?: string,
): Effect.fn.Return<LoginResult, IdentityCryptoError, Identity | LoginThrottle> {
  const identity = yield* Identity;
  const limiter = yield* LoginThrottle;
  const secrets = yield* identity.adminSecrets;
  if (!secrets) return { status: "unconfigured" };
  if (
    typeof password !== "string" ||
    !(yield* identity.verifyOwnerPassword(password, secrets.passwordHash))
  ) {
    return { status: failureStatus(yield* limiter.fail(caller)) };
  }

  yield* limiter.succeed(caller);
  if (host === undefined) {
    return { status: "authenticated", session: yield* identity.signSession(secrets.secret) };
  }
  const hostSecret = yield* identity.hostSessionSecret(secrets.secret, host);
  return {
    status: "authenticated",
    session: yield* identity.signSession(hostSecret, { audience: host }),
  };
});
