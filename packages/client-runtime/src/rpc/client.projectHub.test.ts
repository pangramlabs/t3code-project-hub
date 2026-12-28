import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectHubSnapshot,
  ProjectHubSummariesSnapshot,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  readProjectHubInCurrentSession,
  subscribeProjectHub,
  subscribeProjectHubSummaries,
  type ProjectHubSubscriptionState,
} from "./client.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("TestEnvironmentRpc.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE);
  const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const retryCount = yield* Ref.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: activeSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  return {
    activeSession,
    retryCount,
    supervisor,
  };
});

describe("Project Hub capability-gated subscriptions", () => {
  it.effect(
    "does not subscribe to summaries on servers without capabilities.projectHub and upgrades on reconnect",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        let unsupportedCalls = 0;
        let supportedCalls = 0;
        const summaryEvents = yield* Queue.unbounded<ProjectHubSummariesSnapshot>();

        const unsupportedClient = {
          [WS_METHODS.projectHubSummariesSubscribe]: () => {
            unsupportedCalls += 1;
            return Stream.die(
              "unsupported server should never receive projectHub.summariesSubscribe",
            );
          },
        } as unknown as WsRpcProtocolClient;

        const supportedClient = {
          [WS_METHODS.projectHubSummariesSubscribe]: () => {
            supportedCalls += 1;
            return Stream.fromQueue(summaryEvents);
          },
        } as unknown as WsRpcProtocolClient;

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(unsupportedClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: {} },
            } as ServerConfig),
          }),
        );

        const collected: ProjectHubSummariesSnapshot[] = [];
        const firstReceived = yield* Deferred.make<void>();
        const upgradedReceived = yield* Deferred.make<void>();
        const fiber = yield* subscribeProjectHubSummaries({}).pipe(
          Stream.runForEach((snapshot) =>
            Effect.gen(function* () {
              collected.push(snapshot);
              if (collected.length === 1) {
                yield* Deferred.succeed(firstReceived, undefined);
              } else if (collected.length === 2) {
                yield* Deferred.succeed(upgradedReceived, undefined);
              }
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Deferred.await(firstReceived);
        expect(unsupportedCalls).toBe(0);
        expect(collected).toEqual([{ summaries: [] }]);

        // Reconnecting to an upgraded fork server automatically starts live summaries.
        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(supportedClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );
        yield* Queue.offer(summaryEvents, {
          summaries: [
            {
              projectId: ProjectId.make("proj-1"),
              enabled: true,
              goal: "Ship Project Hub",
              coordinatorThreadId: null,
              unreadOutboxCount: 2,
              urgentUnreadCount: 0,
              unreadUrgentOutbox: [],
              readyTaskCount: 1,
              claimedTaskCount: 0,
              blockedTaskCount: 0,
              pendingInboxCount: 0,
            },
          ],
        });

        yield* Deferred.await(upgradedReceived);
        yield* Fiber.interrupt(fiber);
        expect(unsupportedCalls).toBe(0);
        expect(supportedCalls).toBe(1);
        expect(collected[1]?.summaries).toHaveLength(1);
        expect(collected[1]?.summaries[0]?.unreadOutboxCount).toBe(2);
      }),
  );

  const makeProjectHubSnapshot = (projectId: ProjectId, revision: number): ProjectHubSnapshot => ({
    projectId,
    config: null,
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: {
      wakesInWindow: 0,
      maxWakesPerHour: 20,
      tripped: false,
      cooldownUntil: null,
    },
    revision,
  });

  it.effect(
    "keeps subscribeProjectHub alive across unsupported -> supported server upgrades without calling RPC on unsupported sessions",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const projectId = ProjectId.make("proj-1");
        let unsupportedCalls = 0;
        let supportedCalls = 0;
        const snapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

        const unsupportedClient = {
          [WS_METHODS.projectHubSubscribe]: () => {
            unsupportedCalls += 1;
            return Stream.die("unsupported server should never receive projectHub.subscribe");
          },
        } as unknown as WsRpcProtocolClient;

        const supportedClient = {
          [WS_METHODS.projectHubSubscribe]: () => {
            supportedCalls += 1;
            return Stream.fromQueue(snapshots);
          },
        } as unknown as WsRpcProtocolClient;

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(unsupportedClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: {} },
            } as ServerConfig),
          }),
        );

        const observed: ProjectHubSubscriptionState[] = [];
        const unsupportedSeen = yield* Deferred.make<void>();
        const supportedSeen = yield* Deferred.make<void>();
        const fiber = yield* subscribeProjectHub({ projectId }).pipe(
          Stream.runForEach((state) =>
            Effect.gen(function* () {
              observed.push(state);
              if (observed.length === 1) {
                yield* Deferred.succeed(unsupportedSeen, undefined);
              } else if (observed.length === 2) {
                yield* Deferred.succeed(supportedSeen, undefined);
              }
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Deferred.await(unsupportedSeen);
        expect(unsupportedCalls).toBe(0);
        expect(observed).toEqual([{ status: "unsupported" }]);

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(supportedClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );
        const upgradedSnapshot = makeProjectHubSnapshot(projectId, 1);
        yield* Queue.offer(snapshots, upgradedSnapshot);

        yield* Deferred.await(supportedSeen);
        yield* Fiber.interrupt(fiber);
        expect(unsupportedCalls).toBe(0);
        expect(supportedCalls).toBe(1);
        expect(observed[1]).toEqual({ status: "supported", snapshot: upgradedSnapshot });
      }),
  );

  it.effect(
    "reads the hub from the current session, not a snapshot an earlier session cached",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const projectId = ProjectId.make("proj-1");
        const read = readProjectHubInCurrentSession({ projectId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        const supportedSnapshot = makeProjectHubSnapshot(projectId, 1);
        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session({
              [WS_METHODS.projectHubSubscribe]: () => Stream.make(supportedSnapshot),
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );
        expect(yield* read).toEqual(
          Option.some({ status: "supported", snapshot: supportedSnapshot }),
        );

        // A rolled-back host's session answers for itself.
        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session({} as WsRpcProtocolClient),
            initialConfig: Effect.succeed({ environment: { capabilities: {} } } as ServerConfig),
          }),
        );
        expect(yield* read).toEqual(Option.some({ status: "unsupported" }));
      }),
  );

  it.effect(
    "recovers subscribeProjectHub cleanly across supported -> unsupported -> supported transitions",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const projectId = ProjectId.make("proj-2");
        let unsupportedCalls = 0;
        let supportedCalls = 0;
        const firstSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();
        const secondSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

        const unsupportedClient = {
          [WS_METHODS.projectHubSubscribe]: () => {
            unsupportedCalls += 1;
            return Stream.die("unsupported server should never receive projectHub.subscribe");
          },
        } as unknown as WsRpcProtocolClient;

        const makeSupportedClient = (queue: Queue.Queue<ProjectHubSnapshot>) =>
          ({
            [WS_METHODS.projectHubSubscribe]: () => {
              supportedCalls += 1;
              return Stream.fromQueue(queue);
            },
          }) as unknown as WsRpcProtocolClient;

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeSupportedClient(firstSnapshots)),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );

        const observed: ProjectHubSubscriptionState[] = [];
        const firstSupportedSeen = yield* Deferred.make<void>();
        const downgradedSeen = yield* Deferred.make<void>();
        const recoveredSeen = yield* Deferred.make<void>();
        const fiber = yield* subscribeProjectHub({ projectId }).pipe(
          Stream.runForEach((state) =>
            Effect.gen(function* () {
              observed.push(state);
              if (observed.length === 1) {
                yield* Deferred.succeed(firstSupportedSeen, undefined);
              } else if (observed.length === 2) {
                yield* Deferred.succeed(downgradedSeen, undefined);
              } else if (observed.length === 3) {
                yield* Deferred.succeed(recoveredSeen, undefined);
              }
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        const snap1 = makeProjectHubSnapshot(projectId, 1);
        yield* Queue.offer(firstSnapshots, snap1);
        yield* Deferred.await(firstSupportedSeen);
        expect(observed[0]).toEqual({ status: "supported", snapshot: snap1 });

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(unsupportedClient),
            initialConfig: Effect.succeed({
              environment: { capabilities: {} },
            } as ServerConfig),
          }),
        );
        yield* Deferred.await(downgradedSeen);
        expect(observed[1]).toEqual({ status: "unsupported" });
        expect(unsupportedCalls).toBe(0);

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeSupportedClient(secondSnapshots)),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );
        const snap2 = makeProjectHubSnapshot(projectId, 2);
        yield* Queue.offer(secondSnapshots, snap2);
        yield* Deferred.await(recoveredSeen);
        yield* Fiber.interrupt(fiber);

        expect(unsupportedCalls).toBe(0);
        expect(supportedCalls).toBe(2);
        expect(observed[2]).toEqual({ status: "supported", snapshot: snap2 });
      }),
  );

  it.effect(
    "opts into includeCrossProjectEvents only when server advertises capabilities.projectHubFederation",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const projectId = ProjectId.make("proj-fed-cap");
        const receivedInputs: Array<unknown> = [];
        const legacySnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();
        const federatedSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

        const makeClient = (queue: Queue.Queue<ProjectHubSnapshot>) =>
          ({
            [WS_METHODS.projectHubSubscribe]: (input: unknown) => {
              receivedInputs.push(input);
              return Stream.fromQueue(queue);
            },
          }) as unknown as WsRpcProtocolClient;

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeClient(legacySnapshots)),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true } },
            } as ServerConfig),
          }),
        );

        const firstSeen = yield* Deferred.make<void>();
        const secondSeen = yield* Deferred.make<void>();
        let seen = 0;
        const fiber = yield* subscribeProjectHub({ projectId }).pipe(
          Stream.runForEach(() =>
            Effect.gen(function* () {
              seen += 1;
              if (seen === 1) yield* Deferred.succeed(firstSeen, undefined);
              if (seen === 2) yield* Deferred.succeed(secondSeen, undefined);
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(legacySnapshots, makeProjectHubSnapshot(projectId, 1));
        yield* Deferred.await(firstSeen);

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeClient(federatedSnapshots)),
            initialConfig: Effect.succeed({
              environment: {
                capabilities: { projectHub: true, projectHubFederation: true },
              },
            } as ServerConfig),
          }),
        );
        yield* Queue.offer(federatedSnapshots, makeProjectHubSnapshot(projectId, 2));
        yield* Deferred.await(secondSeen);
        yield* Fiber.interrupt(fiber);

        expect(receivedInputs).toEqual([
          { projectId },
          { projectId, includeCrossProjectEvents: true },
        ]);
      }),
  );

  it.effect(
    "opts into includeAwaitingInputEvents only when server advertises capabilities.projectHubAwaitingInputEvents",
    () =>
      Effect.gen(function* () {
        const { activeSession, supervisor } = yield* makeHarness();
        const projectId = ProjectId.make("proj-awaiting-cap");
        const receivedInputs: Array<unknown> = [];
        const legacySnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();
        const upgradedSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

        const makeClient = (queue: Queue.Queue<ProjectHubSnapshot>) =>
          ({
            [WS_METHODS.projectHubSubscribe]: (input: unknown) => {
              receivedInputs.push(input);
              return Stream.fromQueue(queue);
            },
          }) as unknown as WsRpcProtocolClient;

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeClient(legacySnapshots)),
            initialConfig: Effect.succeed({
              environment: { capabilities: { projectHub: true, projectHubFederation: true } },
            } as ServerConfig),
          }),
        );

        const firstSeen = yield* Deferred.make<void>();
        const secondSeen = yield* Deferred.make<void>();
        let seen = 0;
        const fiber = yield* subscribeProjectHub({ projectId }).pipe(
          Stream.runForEach(() =>
            Effect.gen(function* () {
              seen += 1;
              if (seen === 1) yield* Deferred.succeed(firstSeen, undefined);
              if (seen === 2) yield* Deferred.succeed(secondSeen, undefined);
            }),
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        yield* Queue.offer(legacySnapshots, makeProjectHubSnapshot(projectId, 1));
        yield* Deferred.await(firstSeen);

        yield* SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(makeClient(upgradedSnapshots)),
            initialConfig: Effect.succeed({
              environment: {
                capabilities: {
                  projectHub: true,
                  projectHubFederation: true,
                  projectHubAwaitingInputEvents: true,
                },
              },
            } as ServerConfig),
          }),
        );
        yield* Queue.offer(upgradedSnapshots, makeProjectHubSnapshot(projectId, 2));
        yield* Deferred.await(secondSeen);
        yield* Fiber.interrupt(fiber);

        expect(receivedInputs).toEqual([
          { projectId, includeCrossProjectEvents: true },
          { projectId, includeCrossProjectEvents: true, includeAwaitingInputEvents: true },
        ]);
      }),
  );
});
