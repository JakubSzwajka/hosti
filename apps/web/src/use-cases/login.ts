import {
  type Caller,
  Identity,
  LoginThrottle,
  type IdentityCryptoError,
  type Verdict,
} from "@hosti/identity";
import { Effect } from "effect";

export type LoginResult =
  | { status: "unconfigured" | "locked" | "bad" }
  | { status: "authenticated"; session: string };

function failureStatus(verdict: Verdict): "bad" | "locked" {
  return verdict.allowed ? "bad" : "locked";
}

export const login = Effect.fn("login")(function* (
  caller: Caller,
  password: unknown,
): Effect.fn.Return<LoginResult, IdentityCryptoError, Identity | LoginThrottle> {
  const identity = yield* Identity;
  const limiter = yield* LoginThrottle;
  const secrets = yield* identity.adminSecrets;
  if (!secrets) return { status: "unconfigured" };
  const attempt = yield* limiter.attempt(caller);
  if (!attempt.admitted) return { status: "locked" };
  if (
    typeof password !== "string" ||
    !(yield* identity.verifyOwnerPassword(password, secrets.passwordHash))
  ) {
    return { status: failureStatus(attempt) };
  }

  yield* limiter.succeed(caller);
  return { status: "authenticated", session: yield* identity.signSession(secrets.secret) };
});
