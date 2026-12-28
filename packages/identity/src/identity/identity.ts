import { Catalog, type CatalogError } from "@hosti/catalog";
import type { PushScope } from "@hosti/shared";
import { Context, Effect, Layer } from "effect";
import { adminSecrets, missingAdminVars, signingSecret, type AdminSecrets } from "../auth/config";
import {
  DEFAULT_LIMITS,
  makeCallerLimiter,
  makeLoginLimiter,
  type CallerLimiter,
  type EffectLoginLimiter,
  type LimiterOptions,
} from "../auth/rate-limit";
import { makeSessionOperations, type AdminSession } from "../auth/session";
import { IdentityCrypto, type IdentityCryptoError } from "../crypto/crypto";
import type { IdentityDatabaseError, IdentityInputError } from "../identity-error/identity-errors";
import type {
  AgentConnectionCreated,
  AgentConnectionPoll,
  AgentConnectionRequest,
  AgentConnectionView,
} from "../agent-connections/agent-connection-model";
import { makeAgentConnectionStore } from "../agent-connections/agent-connections";
import {
  makePushTokenOperations,
  type PushIdentity,
  type PushTokenRecord,
} from "../push-tokens/push-tokens";
import { makeOwnerPasswordOperations } from "../auth/owner-password";
import { makeSharePinOperations } from "../share-pin/share-pin";

export type IdentityFailure =
  | CatalogError
  | IdentityCryptoError
  | IdentityDatabaseError
  | IdentityInputError;

export class Identity extends Context.Service<
  Identity,
  {
    readonly adminSecrets: Effect.Effect<AdminSecrets | null>;
    readonly missingAdminVars: Effect.Effect<string[]>;
    readonly signingSecret: Effect.Effect<string | null>;
    readonly signSession: (
      secret: string,
      options?: { now?: number; maxAgeSeconds?: number },
    ) => Effect.Effect<string, IdentityCryptoError>;
    readonly verifySession: (
      secret: string,
      value: string | undefined | null,
      now?: number,
    ) => Effect.Effect<AdminSession | null, IdentityCryptoError>;
    readonly mutationToken: (
      secret: string,
      session: AdminSession,
    ) => Effect.Effect<string, IdentityCryptoError>;
    readonly checkMutationToken: (
      secret: string,
      session: AdminSession,
      supplied: string | null | undefined,
    ) => Effect.Effect<boolean, IdentityCryptoError>;
    readonly constantTimeEquals: (
      left: string,
      right: string,
    ) => Effect.Effect<boolean, IdentityCryptoError>;
    readonly hashOwnerPassword: (password: string) => Effect.Effect<string, IdentityCryptoError>;
    readonly verifyOwnerPassword: (
      password: string,
      hash: string,
    ) => Effect.Effect<boolean, IdentityCryptoError>;
    readonly createLoginLimiter: (
      options?: Partial<LimiterOptions>,
    ) => Effect.Effect<EffectLoginLimiter>;
    readonly createCallerLimiter: (
      options?: Partial<LimiterOptions>,
    ) => Effect.Effect<CallerLimiter>;
    readonly hashPin: (pin: string) => Effect.Effect<string, IdentityCryptoError>;
    readonly verifyPin: (
      pin: string,
      stored: string,
    ) => Effect.Effect<boolean, IdentityCryptoError>;
    readonly readJsonPin: (value: unknown) => Effect.Effect<string | null, IdentityInputError>;
    readonly readFormPin: (value: unknown) => Effect.Effect<string | null, IdentityInputError>;
    readonly requireSigningSecret: Effect.Effect<void, IdentityInputError>;
    readonly readTokenName: (value: unknown) => Effect.Effect<string, IdentityInputError>;
    readonly hashToken: (secret: string) => Effect.Effect<string, IdentityCryptoError>;
    readonly createPushToken: (
      name: string,
      scopes: readonly PushScope[],
    ) => Effect.Effect<
      { id: number; name: string; scopes: PushScope[]; secret: string },
      IdentityFailure
    >;
    readonly activatePushToken: (input: {
      name: string;
      tokenDigest: string;
      scopes: readonly PushScope[];
    }) => Effect.Effect<{ id: number; name: string; scopes: PushScope[] }, IdentityFailure>;
    readonly pushTokenDigestExists: (
      tokenDigest: string,
    ) => Effect.Effect<boolean, CatalogError | IdentityDatabaseError>;
    readonly listPushTokens: Effect.Effect<PushTokenRecord[], CatalogError | IdentityDatabaseError>;
    readonly deletePushToken: (
      id: number,
    ) => Effect.Effect<boolean, CatalogError | IdentityDatabaseError>;
    readonly authenticatePush: (
      secret: string | null,
    ) => Effect.Effect<PushIdentity | null, IdentityFailure>;
    readonly createAgentConnection: (
      request: AgentConnectionRequest,
      now?: number,
    ) => Effect.Effect<AgentConnectionCreated, IdentityFailure>;
    readonly pollAgentConnection: (
      id: string | null | undefined,
      pollingSecret: string | null | undefined,
      now?: number,
    ) => Effect.Effect<AgentConnectionPoll | null, IdentityCryptoError>;
    readonly showAgentConnection: (
      id: string | null | undefined,
      now?: number,
    ) => Effect.Effect<AgentConnectionView | null>;
    readonly approveAgentConnection: (
      id: string,
      grant: readonly PushScope[],
      now?: number,
    ) => Effect.Effect<AgentConnectionView | null, IdentityFailure>;
    readonly denyAgentConnection: (
      id: string,
      now?: number,
    ) => Effect.Effect<AgentConnectionView | null>;
  }
>()("@hosti/identity/Identity") {
  static readonly layer = Layer.effect(
    Identity,
    Effect.gen(function* () {
      const crypto = yield* IdentityCrypto;
      const catalog = yield* Catalog;
      const session = makeSessionOperations(crypto);
      const ownerPassword = makeOwnerPasswordOperations(crypto);
      const pushTokens = makePushTokenOperations({ catalog, crypto });
      const sharePin = makeSharePinOperations({ crypto, signingSecret: signingSecret() });
      const connections = yield* makeAgentConnectionStore({ crypto, tokens: pushTokens });
      const limiter = (options: Partial<LimiterOptions> = {}) =>
        makeLoginLimiter({ ...DEFAULT_LIMITS, ...options });

      return Identity.of({
        adminSecrets: adminSecrets(),
        missingAdminVars: missingAdminVars(),
        signingSecret: signingSecret(),
        ...session,
        constantTimeEquals: (left, right) => crypto.constantTimeEquals(left, right),
        createLoginLimiter: limiter,
        createCallerLimiter: makeCallerLimiter,
        ...ownerPassword,
        ...sharePin,
        requireSigningSecret: sharePin.requireSigningSecret(),
        ...pushTokens,
        listPushTokens: pushTokens.listPushTokens(),
        createAgentConnection: connections.create,
        pollAgentConnection: connections.poll,
        showAgentConnection: connections.show,
        approveAgentConnection: connections.approve,
        denyAgentConnection: connections.deny,
      });
    }),
  );
}
