// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_MAX_LINKED_ENVIRONMENTS,
  type RelayEnvironmentLinkProofPayload,
  type RelayEnvironmentLinkRequest,
} from "@t3tools/contracts/relay";
import { RELAY_LINK_PROOF_TYP } from "@t3tools/shared/relayJwt";
import { describe, expect, it } from "@effect/vitest";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

const relayKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const environmentKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make(relayKeyPair.privateKey),
  cloudMintPublicKey: relayKeyPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  managedEndpointConnectorTokenKey: Redacted.make("unused"),
});

function signTestJwt(payload: object, typ: string, privateKey: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ })).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${encodedPayload}`;
  return `${signingInput}.${NodeCrypto.sign(null, Buffer.from(signingInput), privateKey).toString("base64url")}`;
}

const makeRequest = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const relayTokens = yield* RelayTokens.RelayTokens;
  const challenge = yield* relayTokens.issueLinkChallenge({
    userId: "user_123",
    request: {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    },
    jti: "challenge-jti",
    issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
    expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
  });
  const payload = {
    iss: "t3-env:env-link-test",
    aud: "https://relay.example.test",
    sub: "env-link-test",
    jti: "link-proof-jti",
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    challenge,
    environmentId: "env-link-test" as RelayEnvironmentLinkProofPayload["environmentId"],
    descriptor: {
      environmentId: "env-link-test" as RelayEnvironmentLinkProofPayload["environmentId"],
      label: "Link Test Environment",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    environmentPublicKey: environmentKeyPair.publicKey.trim(),
    endpoint: {
      httpBaseUrl: "https://env.example.test/",
      wsBaseUrl: "wss://env.example.test/",
      providerKind: "manual",
    },
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    scopes: ["agent_activity_notifications", "managed_tunnels"],
  } satisfies RelayEnvironmentLinkProofPayload;
  return {
    request: {
      proof: signTestJwt(payload, RELAY_LINK_PROOF_TYP, environmentKeyPair.privateKey),
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: false,
    } satisfies RelayEnvironmentLinkRequest,
    payload,
  };
});

function layerTest(input?: {
  readonly upsert?: EnvironmentLinks.EnvironmentLinks["Service"]["upsert"];
  readonly listForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["listForUser"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly consume?: DpopProofs.DpopProofReplay["Service"]["consume"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
}) {
  return EnvironmentLinker.layer.pipe(
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provide(CloudMintSigner.layer))),
    Layer.provide(
      Layer.mergeAll(
        RelayConfiguration.layer(config),
        PlatformNodeCrypto.layerDigest,
        Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect }),
        Layer.succeed(DpopProofs.DpopProofReplay, {
          verify: () => Effect.die("unexpected DPoP proof verify"),
          spend: () => Effect.die("unexpected DPoP proof spend"),
          verifyAndConsume: () => Effect.die("unexpected DPoP proof verification"),
          consume: input?.consume ?? (() => Effect.succeed(true)),
          pruneExpired: Effect.void,
        }),
        Layer.succeed(EnvironmentLinks.EnvironmentLinks, {
          upsert: input?.upsert ?? (() => Effect.void),
          listDeliveryUsersForEnvironment: () => Effect.succeed([]),
          listDeliveryPreferences: () => Effect.succeed(new Map()),
          listForUser: input?.listForUser ?? (() => Effect.succeed([])),
          getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
          getWithAllocationForUser: () => Effect.succeed(null),
          findActiveManagedForEnvironment: () => Effect.succeed([]),
          updateLiveActivityPreference: () =>
            Effect.die("unexpected Live Activity preference update"),
          updateManagedEndpoint: () => Effect.succeed(false),
          setHoldWebhooksWhileOffline: () => Effect.void,
          revokeForUser: () => Effect.succeed(false),
          pruneRevokedForUser: () => Effect.void,
          pruneRevoked: Effect.succeed(0),
        }),
        Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, {
          create: () => Effect.succeed("t3env_credential_secret"),
          authenticate: () => Effect.succeedNone,
          revokeForEnvironmentPublicKey: () => Effect.succeed(false),
          pruneRevoked: Effect.succeed(0),
        }),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, {
          reconcileOrigin: () => Effect.succeed("ready"),
          prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
          deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
          releaseWithOutcome: () => Effect.succeed("deleted" as const),
          release: () => Effect.succeed(true),
          provision:
            input?.provision ??
            (() =>
              Effect.succeed({
                endpoint: {
                  httpBaseUrl: "https://managed.example.test/",
                  wsBaseUrl: "wss://managed.example.test/ws",
                  providerKind: "cloudflare_tunnel",
                },
                runtime: { providerKind: "cloudflare_tunnel", connectorToken: "connector-token" },
                allocationGeneration: 3,
              })),
        }),
      ),
    ),
    Layer.provideMerge(EffectNodeCrypto.layerSignature),
  );
}

describe("EnvironmentLinker", () => {
  it.effect(
    "rejects a new managed-tunnel link at the active link cap before provisioning a tunnel",
    () => {
      let provisioned = false;
      return Effect.gen(function* () {
        const { request } = yield* makeRequest;
        const linker = yield* EnvironmentLinker.EnvironmentLinker;
        const error = yield* Effect.flip(
          linker.link({ userId: "user_123", request: { ...request, managedTunnelsEnabled: true } }),
        );
        expect(error).toMatchObject({
          _tag: "EnvironmentLinkLimitExceeded",
          maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
          activeEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
        });
        expect(provisioned).toBe(false);
      }).pipe(
        Effect.provide(
          layerTest({
            listForUser: () =>
              Effect.succeed(
                Array.from({ length: DEFAULT_MAX_LINKED_ENVIRONMENTS }, (_, index) => ({
                  environmentId:
                    `existing-${index}` as RelayEnvironmentLinkProofPayload["environmentId"],
                  label: `Existing ${index}`,
                  endpoint: {
                    httpBaseUrl: "http://127.0.0.1:3773/",
                    wsBaseUrl: "ws://127.0.0.1:3773/",
                    providerKind: "manual" as const,
                  },
                  linkedAt: "2026-01-01T00:00:00.000Z",
                })),
              ),
            provision: () =>
              Effect.sync(() => {
                provisioned = true;
                return {
                  endpoint: {
                    httpBaseUrl: "https://managed.example.test/",
                    wsBaseUrl: "wss://managed.example.test/ws",
                    providerKind: "cloudflare_tunnel" as const,
                  },
                  runtime: { providerKind: "cloudflare_tunnel" as const, connectorToken: "token" },
                };
              }),
          }),
        ),
      );
    },
  );

  it.effect(
    "deprovisions a newly provisioned tunnel if concurrent upsert hits the link cap",
    () => {
      const deprovisionCalls: Array<{
        readonly environmentId: string;
        readonly forceDisconnect?: boolean;
        readonly expectedGeneration?: number;
      }> = [];
      return Effect.gen(function* () {
        const { request } = yield* makeRequest;
        const linker = yield* EnvironmentLinker.EnvironmentLinker;
        const error = yield* Effect.flip(
          linker.link({ userId: "user_123", request: { ...request, managedTunnelsEnabled: true } }),
        );
        expect(error).toMatchObject({ _tag: "EnvironmentLinkLimitExceeded" });
        // First deprovision call is leftover check before provision; second is generation-scoped rollback.
        expect(deprovisionCalls.at(-1)).toEqual({
          environmentId: "env-link-test",
          expectedGeneration: 3,
          forceDisconnect: true,
        });
      }).pipe(
        Effect.provide(
          layerTest({
            upsert: (input) =>
              Effect.fail(
                new EnvironmentLinks.EnvironmentLinkLimitExceeded({
                  userId: input.userId,
                  environmentId: input.proof.environmentId,
                  maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                  activeEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                }),
              ),
            deprovision: (input) =>
              Effect.sync(() => {
                deprovisionCalls.push({
                  environmentId: input.environmentId,
                  ...(input.expectedGeneration === undefined
                    ? {}
                    : { expectedGeneration: input.expectedGeneration }),
                  ...(input.forceDisconnect === undefined
                    ? {}
                    : { forceDisconnect: input.forceDisconnect }),
                });
                return true;
              }),
          }),
        ),
      );
    },
  );

  it.effect(
    "does not delete a concurrent winning link's tunnel during a losing cap-race rollback",
    () => {
      let getCalls = 0;
      const rollbackDeprovisions: Array<unknown> = [];
      return Effect.gen(function* () {
        const { request } = yield* makeRequest;
        const linker = yield* EnvironmentLinker.EnvironmentLinker;
        const error = yield* Effect.flip(
          linker.link({ userId: "user_123", request: { ...request, managedTunnelsEnabled: true } }),
        );
        expect(error).toMatchObject({ _tag: "EnvironmentLinkLimitExceeded" });
        // The winning link became active between provision and rollback; rollback must not deprovision it.
        expect(rollbackDeprovisions).toEqual([]);
      }).pipe(
        Effect.provide(
          layerTest({
            getForUser: (input) =>
              Effect.sync(() => {
                getCalls += 1;
                if (getCalls === 1) {
                  return null;
                }
                return {
                  environmentId: input.environmentId as never,
                  label: "Winning Concurrent Link",
                  endpoint: {
                    httpBaseUrl: "https://winning.example.test/",
                    wsBaseUrl: "wss://winning.example.test/ws",
                    providerKind: "cloudflare_tunnel",
                  },
                  environmentPublicKey: environmentKeyPair.publicKey,
                  linkedAt: "2026-08-25T12:00:00.000Z",
                };
              }),
            upsert: (input) =>
              Effect.fail(
                new EnvironmentLinks.EnvironmentLinkLimitExceeded({
                  userId: input.userId,
                  environmentId: input.proof.environmentId,
                  maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                  activeEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                }),
              ),
            deprovision: (input) =>
              Effect.sync(() => {
                if (input.target === undefined) {
                  rollbackDeprovisions.push(input);
                }
                return true;
              }),
          }),
        ),
      );
    },
  );

  it.effect(
    "maps EnvironmentLinkKeyMismatch from upsert under lock to environment_key_mismatch",
    () =>
      Effect.gen(function* () {
        const { request } = yield* makeRequest;
        const linker = yield* EnvironmentLinker.EnvironmentLinker;
        const error = yield* Effect.flip(linker.link({ userId: "user_123", request }));
        expect(error).toMatchObject({
          _tag: "EnvironmentLinkProofInvalid",
          userId: "user_123",
          environmentId: "env-link-test",
          reason: "environment_key_mismatch",
          stage: "validate_existing_link",
        });
      }).pipe(
        Effect.provide(
          layerTest({
            upsert: (input) =>
              Effect.fail(
                new EnvironmentLinks.EnvironmentLinkKeyMismatch({
                  userId: input.userId,
                  environmentId: input.proof.environmentId,
                }),
              ),
          }),
        ),
      ),
  );

  it.effect(
    "runs deferred cross-zone commitStaged inside the link transaction and passes expectedTunnelId on cap-race rollback",
    () => {
      const steps: Array<string> = [];
      const rollbackDeprovisions: Array<
        Parameters<ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"]>[0]
      > = [];
      return Effect.gen(function* () {
        const { request } = yield* makeRequest;
        const linker = yield* EnvironmentLinker.EnvironmentLinker;
        const error = yield* Effect.flip(
          linker.link({ userId: "user_123", request: { ...request, managedTunnelsEnabled: true } }),
        );
        expect(error).toMatchObject({ _tag: "EnvironmentLinkLimitExceeded" });
        expect(steps).toEqual(["commitStaged", "upsert"]);
        expect(rollbackDeprovisions).toEqual([
          expect.objectContaining({
            userId: "user_123",
            environmentId: "env-link-test",
            expectedGeneration: 7,
            expectedTunnelId: "tunnel-cap-race",
            forceDisconnect: true,
          }),
        ]);
      }).pipe(
        Effect.provide(
          layerTest({
            provision: (input) => {
              expect(input.deferCrossZoneCommit).toBe(true);
              return Effect.succeed({
                endpoint: {
                  httpBaseUrl: "https://prod-abc.b3tunnels.dev/",
                  wsBaseUrl: "wss://prod-abc.b3tunnels.dev/ws",
                  providerKind: "cloudflare_tunnel",
                },
                runtime: {
                  providerKind: "cloudflare_tunnel",
                  connectorToken: "connector-token",
                  tunnelId: "tunnel-cap-race",
                  tunnelName: "tunnel-name",
                },
                allocationGeneration: 7,
                commitStaged: Effect.sync(() => {
                  steps.push("commitStaged");
                }),
              });
            },
            upsert: (input) =>
              Effect.suspend(() => {
                steps.push("upsert");
                return Effect.fail(
                  new EnvironmentLinks.EnvironmentLinkLimitExceeded({
                    userId: input.userId,
                    environmentId: input.proof.environmentId,
                    maxEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                    activeEnvironments: DEFAULT_MAX_LINKED_ENVIRONMENTS,
                  }),
                );
              }),
            deprovision: (input) =>
              Effect.sync(() => {
                if (input.target === undefined) {
                  rollbackDeprovisions.push(input);
                }
                return true;
              }),
          }),
        ),
      );
    },
  );
});
