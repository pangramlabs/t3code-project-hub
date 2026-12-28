import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as NetAddress from "effect/net/NetAddress";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfigModule from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new ServerSecretStore.SecretStorePersistError({
    resource: "cloud replay guard",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "cloud-replay-guard.bin",
    }),
  });

const unusedSecretStoreOperation = () => Effect.die("unused secret-store operation");

const idleAwarenessRelay = AgentAwarenessRelay.AgentAwarenessRelay.of({
  forgetLink: Effect.void,
  publishThread: () => Effect.void,
  publishState: () => Effect.void,
  releaseState: () => Effect.succeed(false),
  drain: Effect.void,
  requestCatchUp: () => Effect.void,
  start: () => Effect.void,
});

const idleHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

describe("releaseManagedTunnelOnShutdown", () => {
  const cliToken: CliTokenManager.PersistedToken = {
    accessToken: "cli-access-token",
    refreshToken: "cli-refresh-token",
    expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  };

  function makeMemorySecretStore(initial: Iterable<readonly [string, string]> = []) {
    const values = new Map<string, Uint8Array>(
      Array.from(initial, ([name, value]) => [name, new TextEncoder().encode(value)] as const),
    );
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      create: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      getOrCreateRandom: unusedSecretStoreOperation,
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    return { store, values };
  }

  interface ReleaseHarness {
    readonly store: ServerSecretStore.ServerSecretStore["Service"];
    readonly applyConfigCalls: Array<unknown>;
    readonly requests: Array<HttpClientRequest.HttpClientRequest>;
    readonly onRequest?: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void>;
    readonly respond?: () => Response;
    readonly address?: HttpServer.HttpServer["Service"]["address"];
    readonly respondEffect?: Effect.Effect<Response>;
    readonly getExisting?: CliTokenManager.CloudCliTokenManager["Service"]["getExisting"];
    readonly latestReachability?: ConnectReachability.ConnectReachability["Service"]["latest"];
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts;
    readonly recordedAnalytics?: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }>;
  }

  const provideReleaseHarness =
    (harness: ReleaseHarness) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(
          CloudLink.layer.pipe(
            Layer.provide(EnvironmentKeys.layer),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          ),
        ),
        Effect.provideService(
          ConnectReachability.ConnectReachability,
          ConnectReachability.ConnectReachability.of({
            tunnelChanges: Stream.empty,
            check: Effect.die("unused"),
            latest: harness.latestReachability ?? (() => Effect.succeedNone),
          }),
        ),
        Effect.provideService(HttpServer.HttpServer, {
          ...idleHttpServer,
          address: harness.address ?? idleHttpServer.address,
        }),
        Effect.provideService(ServerSecretStore.ServerSecretStore, harness.store),
        Effect.provideService(AgentAwarenessRelay.AgentAwarenessRelay, idleAwarenessRelay),
        Effect.provideService(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("env_123"),
              label: "Test environment",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          }),
        ),
        Effect.provideService(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
            applyConfig: (config) =>
              Effect.sync(() => {
                harness.applyConfigCalls.push(config);
                return config === null
                  ? ({
                      status: "disabled",
                    } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus)
                  : ({
                      status: "running",
                      providerKind: "cloudflare_tunnel",
                      pid: 123,
                    } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus);
              }),
            recoveryRequests: Stream.empty,
            requestRecovery: () => Effect.void,
            restartConnector: () => Effect.succeed(false),
            tunnelConnected: Stream.empty,
            tunnelWanted: Stream.empty,
            inspectConnector: Effect.succeed(harness.connector ?? null),
            readinessChanged: Stream.empty,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        Effect.provideService(
          EnvironmentAuth.EnvironmentAuth,
          EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
        ),
        (eff) =>
          harness.recordedAnalytics
            ? Effect.provideService(
                eff,
                AnalyticsService.AnalyticsService,
                makeTestAnalytics((event, properties) =>
                  Effect.sync(() => {
                    harness.recordedAnalytics!.push({ event, properties });
                    return true;
                  }),
                ),
              )
            : eff,
        Effect.provideService(
          CliTokenManager.CloudCliTokenManager,
          CliTokenManager.CloudCliTokenManager.of({
            get: unusedSecretStoreOperation(),
            getExisting: harness.getExisting ?? Effect.succeedSome(cliToken),
            hasCredential: unusedSecretStoreOperation(),
            store: () => unusedSecretStoreOperation(),
            clear: unusedSecretStoreOperation(),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              harness.requests.push(request);
            }).pipe(
              Effect.andThen(harness.onRequest?.(request) ?? Effect.void),
              Effect.andThen(
                harness.respondEffect ??
                  Effect.sync(() => (harness.respond ?? (() => Response.json({ ok: true })))()),
              ),
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            ),
          ),
        ),

        Effect.provide([
          ServerConfigModule.layerTest("/", { prefix: "t3-http-release-test-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ]),
        Effect.scoped,
      );

  // regression: 808d6853555 keep the managed tunnel across remote update restarts

  // regression: #9386 remove tunnels after hosts go offline

  const testCloudMintPublicKeyPem =
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMY09Vo5CzEA6aEkhB/0h27t4Qs71SHS1fTSI4K0KvZQ=\n-----END PUBLIC KEY-----\n";

  it.effect(
    "emits zero onboarding.relay_link.completed events during CLI startup reconciliation and retries",
    () => {
      const recordedAnalytics: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];
      const { store } = makeMemorySecretStore([
        [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "existing-cred"],
        [CLOUD_LINKED_USER_ID, "user_1"],
        [RELAY_URL_SECRET, "https://relay.example.test"],
      ]);
      let attempt = 0;
      const respond = () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response("temporarily unavailable", { status: 503 });
        }
        if (attempt === 2) {
          return Response.json({ challenge: "challenge-1", expiresAt: "2026-12-02T00:00:00.000Z" });
        }
        return Response.json({
          ok: true,
          cloudUserId: "user_1",
          environmentId: "env_123",
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
          endpointRuntime: null,
          relayIssuer: "https://relay.example.test",
          environmentCredential: "env-cred-reconciled",
          cloudMintPublicKey: testCloudMintPublicKeyPem,
        });
      };

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        // First startup attempt fails (simulating retry loop).
        yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773").pipe(Effect.flip);
        // Second attempt succeeds on publish_only restart.
        const mode = yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773");
        expect(mode).toBe("publish_only");
        expect(
          recordedAnalytics.filter((entry) => entry.event === "onboarding.relay_link.completed"),
        ).toEqual([]);
        expect(recordedAnalytics).toEqual([]);
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests: [],
          respond,
          recordedAnalytics,
        }),
      );
    },
  );

  it.effect(
    "emits onboarding.relay_link.completed succeeded only after tunnel confirmation and ignores analytics secret read failures",
    () => {
      const recordedFailureAnalytics: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];
      const { store: baseStore } = makeMemorySecretStore([]);
      let failNextCredentialRead = false;
      const instrumentedStore: ServerSecretStore.ServerSecretStore["Service"] = {
        ...baseStore,
        get: (name) => {
          if (name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET && failNextCredentialRead) {
            failNextCredentialRead = false;
            return Effect.fail(storeFailure("PermissionDenied"));
          }
          return baseStore.get(name);
        },
      };

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        // Tunnel recovery returns recovery_required (not ready) -> must emit ONLY failed, never succeeded.
        const err = yield* link
          .applyRelayConfig({
            relayUrl: "https://relay.example.test",
            relayIssuer: "https://relay.example.test",
            cloudUserId: "user_1",
            environmentCredential: "env-cred-1",
            cloudMintPublicKey: testCloudMintPublicKeyPem,
            endpointRuntime: {
              providerKind: "cloudflare_tunnel",
              connectorToken: "token-1",
              tunnelId: "tunnel-1",
              tunnelName: "env-tunnel",
            },
          })
          .pipe(Effect.flip);
        expect(err._tag).toBe("CloudLinkEndpointUnavailableError");
        expect(recordedFailureAnalytics).toEqual([
          {
            event: "onboarding.relay_link.completed",
            properties: {
              outcome: "failed",
              mode: "managed_tunnel",
              source: "client",
              errorCategory: "endpoint_unavailable",
            },
          },
        ]);

        // Publish-only link succeeds even when best-effort analytics secret read fails.
        failNextCredentialRead = true;
        const publishOnlyResult = yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          cloudUserId: "user_1",
          environmentCredential: "env-cred-2",
          cloudMintPublicKey: testCloudMintPublicKeyPem,
          endpointRuntime: null,
        });
        expect(publishOnlyResult.ok).toBe(true);
        expect(recordedFailureAnalytics.at(-1)).toEqual({
          event: "onboarding.relay_link.completed",
          properties: {
            outcome: "succeeded",
            mode: "publish_only",
            source: "client",
          },
        });
      }).pipe(
        provideReleaseHarness({
          store: instrumentedStore,
          applyConfigCalls: [],
          requests: [],
          respond: () => Response.json({ status: "recovery_required" }),
          recordedAnalytics: recordedFailureAnalytics,
        }),
      );
    },
  );
});
