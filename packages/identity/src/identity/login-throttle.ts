import { Context, Effect, Layer } from "effect";
import type { CallerLimiter } from "../auth/rate-limit";
import { Identity } from "./identity";

export class LoginThrottle extends Context.Service<LoginThrottle, CallerLimiter>()(
  "@hosti/identity/LoginThrottle",
) {
  static readonly layer = Layer.effect(
    LoginThrottle,
    Effect.gen(function* () {
      const identity = yield* Identity;
      return LoginThrottle.of(yield* identity.createCallerLimiter());
    }),
  );
}
