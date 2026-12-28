import type { ClientAnalyticsEventInput } from "@t3tools/contracts/analytics";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientInstallProgressEvent } from "@t3tools/contracts/relayClient";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { mSource } from "gt-i18n";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  EnvironmentSupervisor,
  EnvironmentRegistry,
  resetClientAnalyticsStateForTest,
  runConnectedClientAnalytics,
} from "./connection/index.ts";
import { type RpcSession, layerRemoteHttpClient } from "./rpc/index.ts";
import { ManagedRelay } from "./relay/index.ts";

import { type CloudLinkHost, linkEnvironmentToCloud } from "./cloudLink.ts";

const testHost: CloudLinkHost = {
  relayUrl: "https://relay.example.test",
  m: mSource,
  prepareTunnel: () => Effect.void,
};

const TARGET = {
  environmentId: "environment-1",
  label: "Desktop",
  httpBaseUrl: "http://127.0.0.1:3000",
  wsBaseUrl: "ws://127.0.0.1:3000",
};

const SAVED_SERVICE_TARGET = {
  environmentId: "saved-service",
  label: "Service",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
};

const createProof = vi.fn(() => Effect.succeed("dpop-proof"));
const layerDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof,
  }),
);

function layerRelay() {
  const layerHttp = layerRemoteHttpClient(globalThis.fetch);
  return Layer.mergeAll(
    layerHttp,
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayWebClientId,
    }).pipe(Layer.provideMerge(layerDpopSigner), Layer.provide(layerHttp)),
  );
}

function layerRegistry(options?: {
  readonly status?: { readonly status: "available"; readonly version: string };
  readonly installEvents?: ReadonlyArray<RelayClientInstallProgressEvent>;
}) {
  return Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const client = {
        [WS_METHODS.cloudGetRelayClientStatus]: () =>
          Effect.succeed(options?.status ?? { status: "available", version: "2026.6.0" }),
        [WS_METHODS.cloudInstallRelayClient]: () =>
          Stream.fromIterable(options?.installEvents ?? []),
      } as unknown as RpcSession["client"];
      const session: RpcSession = {
        client,
        initialConfig: Effect.never,
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const makeSupervisor = Effect.fn(function* (prepared: Option.Option<PreparedConnection>) {
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make(TARGET.environmentId),
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(prepared),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
      const supervisors = new Map([
        [
          TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(TARGET.environmentId),
              label: TARGET.label,
              httpBaseUrl: TARGET.httpBaseUrl,
              socketUrl: `${TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(TARGET.environmentId),
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                wsBaseUrl: TARGET.wsBaseUrl,
              }),
            }),
          ),
        ],
        [
          SAVED_SERVICE_TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
              label: SAVED_SERVICE_TARGET.label,
              httpBaseUrl: SAVED_SERVICE_TARGET.httpBaseUrl,
              socketUrl: `${SAVED_SERVICE_TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "saved-service-token" },
              target: new BearerConnectionTarget({
                environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
                label: SAVED_SERVICE_TARGET.label,
                connectionId: "saved-service-connection",
              }),
            }),
          ),
        ],
      ]);
      const supervisorFor = (environmentId: EnvironmentId) => supervisors.get(environmentId)!;
      const registry = {
        run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
        runStream: <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      return EnvironmentRegistry.EnvironmentRegistry.of(registry);
    }),
  );
}

function layerServices(options?: Parameters<typeof layerRegistry>[0]) {
  return Layer.mergeAll(layerRelay(), layerRegistry(options));
}

function withServices<A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | EnvironmentRegistry.EnvironmentRegistry
  >,
  options?: Parameters<typeof layerRegistry>[0],
) {
  return effect.pipe(Effect.provide(layerServices(options)));
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("web cloud link environment client", () => {
  it.effect("enqueues closed-enum onboarding.relay_link.completed failure before relayConfig", () =>
    Effect.gen(function* () {
      resetClientAnalyticsStateForTest();
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          Response.json(
            {
              _tag: "RelayInternalError",
              code: "internal_error",
              reason: "upstream_unavailable",
              traceId: "trace-challenge-fail",
            },
            { status: 503 },
          ),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      const error = yield* withServices(
        linkEnvironmentToCloud(testHost, {
          target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
          clerkToken: "secret-clerk-token",
          mode: "managed",
        }),
      ).pipe(Effect.flip);
      expect(error._tag).toBe("CloudEnvironmentLinkError");

      const recorded: Array<ClientAnalyticsEventInput> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* runConnectedClientAnalytics({
            prepared: {
              environmentId: EnvironmentId.make(TARGET.environmentId),
              socketUrl: "ws://127.0.0.1:3000/ws?connectionMethod=direct",
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(TARGET.environmentId),
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                wsBaseUrl: TARGET.wsBaseUrl,
              }),
            },
            client: {
              [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
                Effect.sync(() => {
                  recorded.push(event);
                  return { recorded: true };
                }),
            } as unknown as RpcSession["client"],
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
        }),
      );

      expect(recorded).toEqual([
        {
          event: "client.session.started",
          connectionMethod: "direct",
          environmentKind: "local",
        },
        {
          event: "onboarding.relay_link.completed",
          outcome: "failed",
          mode: "managed_tunnel",
          errorCategory: "relay_unreachable",
        },
      ]);
      expect(JSON.stringify(recorded)).not.toContain("secret-clerk-token");
      resetClientAnalyticsStateForTest();
    }),
  );

  it.effect(
    "records client-side failure when relayConfig fails pre-handler (401/transport) and suppresses when server handler answers 503",
    () =>
      Effect.gen(function* () {
        resetClientAnalyticsStateForTest();
        const makeFetch = (relayConfigResponse: () => Response | Promise<Response>) =>
          vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url === "https://relay.example.test/v1/client/environment-link-challenges") {
              return new Response(
                JSON.stringify({ challenge: "challenge-1", expiresAt: "2026-04-01T00:05:00.000Z" }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url === "http://127.0.0.1:3000/api/connect/link-proof") {
              return new Response(JSON.stringify("signed-proof"), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (url === "https://relay.example.test/v1/client/environment-links") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  environmentId: TARGET.environmentId,
                  cloudUserId: "user_1",
                  relayIssuer: "https://relay.example.test",
                  environmentCredential: "env-cred-1",
                  cloudMintPublicKey: "pub-key-1",
                  endpoint: {
                    httpBaseUrl: "https://env.relay.example.test",
                    wsBaseUrl: "wss://env.relay.example.test",
                    providerKind: "cloudflare_tunnel",
                  },
                  endpointRuntime: {
                    providerKind: "cloudflare_tunnel",
                    connectorToken: "tunnel-token-1",
                    tunnelId: "tunnel-1",
                    tunnelName: "env-tunnel",
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url === "http://127.0.0.1:3000/api/connect/relay-config") {
              return await relayConfigResponse();
            }
            throw new Error(`Unexpected URL ${url}`);
          });

        // Case 1: relayConfig returns 401 (pre-handler auth rejection) -> client records failure.
        vi.stubGlobal(
          "fetch",
          makeFetch(
            () =>
              new Response(
                JSON.stringify({
                  _tag: "EnvironmentAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_credential",
                  traceId: "trace-1",
                }),
                {
                  status: 401,
                  headers: { "content-type": "application/json" },
                },
              ),
          ),
        );
        yield* withServices(
          linkEnvironmentToCloud(testHost, {
            target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
            clerkToken: "clerk-token",
            mode: "managed",
          }),
        ).pipe(Effect.flip);

        // Case 2: relayConfig returns 503 from server's applyRelayConfig handler -> client suppresses duplicate.
        vi.stubGlobal(
          "fetch",
          makeFetch(
            () =>
              new Response(
                JSON.stringify({
                  _tag: "EnvironmentCloudEndpointUnavailableError",
                  message: "Tunnel unavailable",
                  endpointRuntimeStatus: { status: "disabled" },
                }),
                { status: 503, headers: { "content-type": "application/json" } },
              ),
          ),
        );
        yield* withServices(
          linkEnvironmentToCloud(testHost, {
            target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
            clerkToken: "clerk-token",
            mode: "managed",
          }),
        ).pipe(Effect.flip);

        const recorded: Array<ClientAnalyticsEventInput> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* runConnectedClientAnalytics({
              prepared: {
                environmentId: EnvironmentId.make(TARGET.environmentId),
                socketUrl: "ws://127.0.0.1:3000/ws?connectionMethod=direct",
                target: new PrimaryConnectionTarget({
                  environmentId: EnvironmentId.make(TARGET.environmentId),
                  label: TARGET.label,
                  httpBaseUrl: TARGET.httpBaseUrl,
                  wsBaseUrl: TARGET.wsBaseUrl,
                }),
              },
              client: {
                [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
                  Effect.sync(() => {
                    recorded.push(event);
                    return { recorded: true };
                  }),
              } as unknown as RpcSession["client"],
            }).pipe(Effect.forkScoped);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(fiber);
          }),
        );

        expect(recorded).toEqual([
          {
            event: "client.session.started",
            connectionMethod: "direct",
            environmentKind: "local",
          },
          {
            event: "onboarding.relay_link.completed",
            outcome: "failed",
            mode: "managed_tunnel",
            errorCategory: "auth_missing",
          },
        ]);
        resetClientAnalyticsStateForTest();
      }),
  );
});
