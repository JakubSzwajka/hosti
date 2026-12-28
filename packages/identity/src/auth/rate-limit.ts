import { Clock, Effect, Ref } from "effect";

export type LimiterOptions = {
  maxAttempts: number;
  windowMs: number;
  lockMs: number;
};

export const DEFAULT_LIMITS: LimiterOptions = {
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000,
  lockMs: 10 * 60 * 1000,
};

export const PIN_LIMITS: LimiterOptions = {
  maxAttempts: 10,
  windowMs: 15 * 60 * 1000,
  lockMs: 60 * 60 * 1000,
};

export type Verdict = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type Attempt = Verdict & { admitted: boolean };

export type EffectLoginLimiter = {
  check(key: string, now?: number): Effect.Effect<Verdict>;
  attempt(key: string, now?: number): Effect.Effect<Attempt>;
  succeed(key: string): Effect.Effect<void>;
};

export type Caller = { visitor: string; peer: string };

export type CallerLimiter = {
  check(caller: Caller): Effect.Effect<Verdict>;
  attempt(caller: Caller): Effect.Effect<Attempt>;
  succeed(caller: Caller): Effect.Effect<void>;
};

const VISITORS_PER_PEER = 5;

type Entry = { failures: number[]; lockedUntil: number };

function currentTime(supplied?: number): Effect.Effect<number> {
  return supplied === undefined ? Clock.currentTimeMillis : Effect.succeed(supplied);
}

export function makeLoginLimiter(
  options: Partial<LimiterOptions> = {},
): Effect.Effect<EffectLoginLimiter> {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const isLive = (entry: Entry, now: number) =>
    entry.lockedUntil > now || entry.failures.some((at) => now - at < limits.windowMs);
  return Effect.gen(function* () {
    const state = yield* Ref.make(new Map<string, Entry>());

    const check = Effect.fn("Identity.loginLimiter.check")(function* (
      key: string,
      suppliedNow?: number,
    ) {
      const now = yield* currentTime(suppliedNow);
      const lockedUntil = (yield* Ref.get(state)).get(key)?.lockedUntil ?? 0;
      const verdict: Verdict =
        lockedUntil > now
          ? { allowed: false, retryAfterSeconds: Math.ceil((lockedUntil - now) / 1000) }
          : { allowed: true };
      return verdict;
    });

    // Counts before the slow hash runs, so simultaneous attempts share one budget.
    const attempt = Effect.fn("Identity.loginLimiter.attempt")(function* (
      key: string,
      suppliedNow?: number,
    ) {
      const now = yield* currentTime(suppliedNow);
      return yield* Ref.modify(state, (seen) => {
        const next = new Map([...seen].filter(([, entry]) => isLive(entry, now)));
        const previous = next.get(key) ?? { failures: [], lockedUntil: 0 };
        const entry = {
          failures: previous.failures.filter((at) => now - at < limits.windowMs),
          lockedUntil: previous.lockedUntil,
        };
        const admitted = entry.lockedUntil <= now;
        if (admitted) entry.failures.push(now);
        if (entry.failures.length >= limits.maxAttempts) {
          entry.lockedUntil = now + limits.lockMs;
          entry.failures = [];
        }
        next.set(key, entry);
        const counted: Attempt =
          entry.lockedUntil > now
            ? {
                admitted,
                allowed: false,
                retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000),
              }
            : { admitted, allowed: true };
        return [counted, next];
      });
    });

    const succeed = Effect.fn("Identity.loginLimiter.succeed")(function* (key: string) {
      yield* Ref.update(state, (seen) => {
        const next = new Map(seen);
        next.delete(key);
        return next;
      });
    });

    return { check, attempt, succeed };
  });
}

export function makeCallerLimiter(
  options: Partial<LimiterOptions> = {},
): Effect.Effect<CallerLimiter> {
  const limits = { ...DEFAULT_LIMITS, ...options };
  return Effect.gen(function* () {
    const visitors = yield* makeLoginLimiter(limits);
    // Bounds a visitor who has many addresses.
    const peers = yield* makeLoginLimiter({
      ...limits,
      maxAttempts: limits.maxAttempts * VISITORS_PER_PEER,
    });

    const check = Effect.fn("Identity.callerLimiter.check")(function* (caller: Caller) {
      const peer = yield* peers.check(caller.peer);
      return peer.allowed ? yield* visitors.check(caller.visitor) : peer;
    });

    const attempt = Effect.fn("Identity.callerLimiter.attempt")(function* (caller: Caller) {
      const open = yield* peers.check(caller.peer);
      if (!open.allowed) return { ...open, admitted: false };
      const visitor = yield* visitors.attempt(caller.visitor);
      if (!visitor.admitted) return visitor;
      const peer = yield* peers.attempt(caller.peer);
      return peer.allowed ? visitor : peer;
    });

    const succeed = Effect.fn("Identity.callerLimiter.succeed")(function* (caller: Caller) {
      yield* visitors.succeed(caller.visitor);
      yield* peers.succeed(caller.peer);
    });

    return { check, attempt, succeed };
  });
}
