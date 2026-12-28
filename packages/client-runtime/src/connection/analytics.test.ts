import { describe, expect, it } from "@effect/vitest";
import type { ClientAnalyticsEventInput } from "@t3tools/contracts/analytics";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { beforeEach } from "vite-plus/test";

import {
  classifyClientRelayLinkError,
  connectionMethodFromPrepared,
  enqueueClientAnalyticsEvent,
  environmentKindFromTarget,
  resetClientAnalyticsStateForTest,
  runConnectedClientAnalytics,
} from "./analytics.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";

const envPrimary = EnvironmentId.make("env:primary");
const envRemote = EnvironmentId.make("env:remote");

function makeClient(recorded: Array<ClientAnalyticsEventInput>): WsRpcProtocolClient {
  return {
    [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
      Effect.sync(() => {
        recorded.push(event);
        return { recorded: true };
      }),
  } as unknown as WsRpcProtocolClient;
}

describe("client connection analytics", () => {
  beforeEach(() => {
    resetClientAnalyticsStateForTest();
  });

  it("maps connection targets and prepared socket URLs to closed enums", () => {
    const primary = new PrimaryConnectionTarget({
      environmentId: envPrimary,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773/ws",
    });
    const desktopLocal = new BearerConnectionTarget({
      environmentId: envRemote,
      label: "WSL Ubuntu",
      connectionId: "local:wsl-ubuntu",
    });
    const direct = new BearerConnectionTarget({
      environmentId: envRemote,
      label: "Direct",
      connectionId: "bearer:1",
    });
    const ssh = new SshConnectionTarget({
      environmentId: envRemote,
      label: "SSH",
      connectionId: "ssh:1",
    });
    const relay = new RelayConnectionTarget({
      environmentId: envRemote,
      label: "Relay",
    });

    expect(environmentKindFromTarget(primary)).toBe("local");
    expect(environmentKindFromTarget(desktopLocal)).toBe("local");
    expect(environmentKindFromTarget(direct)).toBe("direct");
    expect(environmentKindFromTarget(ssh)).toBe("ssh");
    expect(environmentKindFromTarget(relay)).toBe("relay");

    expect(
      connectionMethodFromPrepared({
        socketUrl: "wss://relay.example/ws?connectionMethod=relay",
        target: relay,
      }),
    ).toBe("relay");
    expect(
      connectionMethodFromPrepared({
        socketUrl: "ws://127.0.0.1:1234/ws?connectionMethod=invalid-custom-value",
        target: ssh,
      }),
    ).toBe("ssh");
  });

  it.effect(
    "emits client.session.started once per environment across reconnects and flushes queued events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const recorded: Array<ClientAnalyticsEventInput> = [];
          const client = makeClient(recorded);
          const target = new RelayConnectionTarget({ environmentId: envRemote, label: "Devbox" });
          const prepared = {
            environmentId: envRemote,
            socketUrl: "wss://relay.example/ws?connectionMethod=relay",
            target,
          };

          enqueueClientAnalyticsEvent({ event: "onboarding.signed_in", isAccountSwitch: false });

          const fiber1 = yield* runConnectedClientAnalytics({ prepared, client }).pipe(
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          enqueueClientAnalyticsEvent({ event: "onboarding.environment.added", kind: "ssh" });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber1);

          // Simulates an hourly T3 Connect reconnect for the same environment.
          const fiber2 = yield* runConnectedClientAnalytics({ prepared, client }).pipe(
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber2);

          expect(recorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "relay",
              environmentKind: "relay",
            },
            {
              event: "onboarding.signed_in",
              isAccountSwitch: false,
            },
            {
              event: "onboarding.environment.added",
              kind: "ssh",
            },
          ]);
        }),
      ),
  );

  it.effect(
    "routes targetEnvironmentId events strictly to that environment and never to an unrelated primary",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const primaryRecorded: Array<ClientAnalyticsEventInput> = [];
          const remoteRecorded: Array<ClientAnalyticsEventInput> = [];
          const primaryPrepared = {
            environmentId: envPrimary,
            socketUrl: "ws://127.0.0.1:3773/ws?connectionMethod=direct",
            target: new PrimaryConnectionTarget({
              environmentId: envPrimary,
              label: "Primary",
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773/ws",
            }),
          };
          const remotePrepared = {
            environmentId: envRemote,
            socketUrl: "wss://remote.example/ws?connectionMethod=direct",
            target: new BearerConnectionTarget({
              environmentId: envRemote,
              label: "Remote",
              connectionId: "bearer:remote",
            }),
          };

          const primaryFiber = yield* runConnectedClientAnalytics({
            prepared: primaryPrepared,
            client: makeClient(primaryRecorded),
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          enqueueClientAnalyticsEvent(
            {
              event: "onboarding.relay_link.completed",
              outcome: "failed",
              mode: "managed_tunnel",
              errorCategory: "relay_unreachable",
            },
            { targetEnvironmentId: envRemote },
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // Primary must never drain an event targeted at envRemote.
          expect(primaryRecorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "direct",
              environmentKind: "local",
            },
          ]);

          const remoteFiber = yield* runConnectedClientAnalytics({
            prepared: remotePrepared,
            client: makeClient(remoteRecorded),
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(remoteRecorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "direct",
              environmentKind: "direct",
            },
            {
              event: "onboarding.relay_link.completed",
              outcome: "failed",
              mode: "managed_tunnel",
              errorCategory: "relay_unreachable",
            },
          ]);

          yield* Fiber.interrupt(primaryFiber);
          yield* Fiber.interrupt(remoteFiber);
        }),
      ),
  );

  it.effect(
    "preserves the shared onboarding queue when an older or unauthorized server rejects server.recordClientAnalytics",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const compatibleRecorded: Array<ClientAnalyticsEventInput> = [];
          const unsupportedClient = {
            [WS_METHODS.serverRecordClientAnalytics]: () =>
              Effect.fail({ _tag: "UnsupportedRpcMethodError" } as const),
          } as unknown as WsRpcProtocolClient;
          const oldPrimaryPrepared = {
            environmentId: envPrimary,
            socketUrl: "ws://127.0.0.1:3773/ws?connectionMethod=direct",
            target: new PrimaryConnectionTarget({
              environmentId: envPrimary,
              label: "Old Primary",
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773/ws",
            }),
          };
          const newRemotePrepared = {
            environmentId: envRemote,
            socketUrl: "wss://relay.example/ws?connectionMethod=relay",
            target: new RelayConnectionTarget({
              environmentId: envRemote,
              label: "New Remote",
            }),
          };

          enqueueClientAnalyticsEvent({ event: "onboarding.signed_in", isAccountSwitch: false });

          const oldFiber = yield* runConnectedClientAnalytics({
            prepared: oldPrimaryPrepared,
            client: unsupportedClient,
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const newFiber = yield* runConnectedClientAnalytics({
            prepared: newRemotePrepared,
            client: makeClient(compatibleRecorded),
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          expect(compatibleRecorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "relay",
              environmentKind: "relay",
            },
            {
              event: "onboarding.signed_in",
              isAccountSwitch: false,
            },
          ]);

          yield* Fiber.interrupt(oldFiber);
          yield* Fiber.interrupt(newFiber);
        }),
      ),
  );

  it.effect("wakes an already-connected fallback sink when the primary disconnects mid-drain", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fallbackRecorded: Array<ClientAnalyticsEventInput> = [];
        let primaryCalls = 0;
        const stallingPrimaryClient = {
          [WS_METHODS.serverRecordClientAnalytics]: () => {
            primaryCalls += 1;
            // Session start succeeds; the untargeted event hangs until the primary disconnects.
            if (primaryCalls === 1) return Effect.succeed({ recorded: true });
            return Effect.never;
          },
        } as unknown as WsRpcProtocolClient;
        const primaryPrepared = {
          environmentId: envPrimary,
          socketUrl: "ws://127.0.0.1:3773/ws?connectionMethod=direct",
          target: new PrimaryConnectionTarget({
            environmentId: envPrimary,
            label: "Primary",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773/ws",
          }),
        };
        const fallbackPrepared = {
          environmentId: envRemote,
          socketUrl: "wss://relay.example/ws?connectionMethod=relay",
          target: new RelayConnectionTarget({
            environmentId: envRemote,
            label: "Fallback",
          }),
        };

        const primaryFiber = yield* runConnectedClientAnalytics({
          prepared: primaryPrepared,
          client: stallingPrimaryClient,
        }).pipe(Effect.forkScoped);
        const fallbackFiber = yield* runConnectedClientAnalytics({
          prepared: fallbackPrepared,
          client: makeClient(fallbackRecorded),
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        enqueueClientAnalyticsEvent({ event: "onboarding.signed_in", isAccountSwitch: false });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Primary claimed the event and is mid-flight; interrupting it must wake the connected fallback.
        yield* Fiber.interrupt(primaryFiber);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        expect(fallbackRecorded).toEqual([
          {
            event: "client.session.started",
            connectionMethod: "relay",
            environmentKind: "relay",
          },
          {
            event: "onboarding.signed_in",
            isAccountSwitch: false,
          },
        ]);

        yield* Fiber.interrupt(fallbackFiber);
      }),
    ),
  );

  it("classifies client relay link errors into closed enum categories without leaking details", () => {
    expect(
      classifyClientRelayLinkError({
        _tag: "CloudEnvironmentLinkError",
        cause: { _tag: "ManagedRelayRequestFailedError", code: "environment_link_limit_exceeded" },
      }),
    ).toBe("tunnel_limit");
    expect(
      classifyClientRelayLinkError({
        _tag: "ManagedRelayRequestFailedError",
        status: 401,
      }),
    ).toBe("relay_unauthorized");
    expect(
      classifyClientRelayLinkError({
        _tag: "ManagedRelayUnavailableError",
      }),
    ).toBe("relay_unreachable");
    expect(classifyClientRelayLinkError(new Error("raw internal host 10.0.0.1"))).toBe("unknown");
  });
});
