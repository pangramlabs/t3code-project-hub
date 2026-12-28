import * as EnvironmentServers from "./environmentServers.ts";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubSnapshot } from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerSelfUpdateError, type ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createServerEnvironmentAtoms,
  matchesServerUpdateReadyEvent,
  serverUpdateStateAtom,
  serverUpdateFailureText,
} from "./server.ts";
import { errorDisplayMessage, errorI18nMessage } from "../errors/translatable.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import { runAtomCommand } from "./runtime.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

describe("accepted server update recovery", () => {
  it.effect.each([
    { loss: "interrupt", resumes: true },
    { loss: "socket", resumes: true },
    { loss: "server_error", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", unary: true, resumes: false },
    { loss: "no_progress", resumes: false },
    { loss: "cancel", resumes: false },
    { loss: "socket", method: "respawn", resumes: true },
    { loss: "socket", method: "desktop-managed", resumes: false },
  ] as const)("handles $loss with $method, unary=$unary and recovery=$resumes", (scenario) =>
    Effect.gen(function* () {
      const { loss, resumes } = scenario;
      const method = "method" in scenario ? scenario.method : "boot-service";
      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });
      const observing = yield* Deferred.make<void>();
      const cancelFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const oldReadyObserved = yield* Deferred.make<void>();
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const config = {
        ...CONFIG,
        environment: {
          ...CONFIG.environment,
          serverVersion: "0.0.30",
          capabilities: {
            serverSelfUpdate: method,
            serverSelfUpdateProgress: !("unary" in scenario),
          },
        },
      } as ServerConfig;
      const ready = (serverVersion: string) =>
        ({
          version: 1,
          sequence: 1,
          type: "ready",
          payload: { at: "2026-09-01T00:00:00.000Z", environment: { serverVersion } },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      let requested = false;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        // Before the request, a boot-service update reads the accepting server's ready.
        [WS_METHODS.subscribeServerLifecycle]: () =>
          requested
            ? Stream.fromEffect(Deferred.succeed(observing, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.fromQueue(readyEvents)),
                Stream.tap((event) =>
                  event.payload.environment.serverVersion === "0.0.30"
                    ? Deferred.succeed(oldReadyObserved, undefined)
                    : Effect.void,
                ),
              )
            : Stream.make(ready("0.0.30")).pipe(Stream.concat(Stream.never)),
        [WS_METHODS.serverUpdateServer]: () => Effect.fail(trackMismatch),
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              requested = true;
              return loss === "no_progress"
                ? Stream.empty
                : Stream.make({ type: "progress" as const, stage: "downloading" as const });
            }),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(
                loss === "cancel"
                  ? Effect.fiber.pipe(
                      Effect.flatMap((fiber) => Deferred.succeed(cancelFiber, fiber)),
                      Effect.andThen(Effect.never),
                    )
                  : loss === "interrupt"
                    ? Effect.interrupt
                    : Effect.fail(
                        loss === "server_error"
                          ? new ServerSelfUpdateError({
                              reason: "Archive verification failed.",
                            })
                          : loss === "track_mismatch"
                            ? trackMismatch
                            : new RpcClientError.RpcClientError({
                                reason: new Socket.SocketCloseError({ code: 1006 }),
                              }),
                      ),
              ),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
        _id,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        runStream,
        followStream: runStream,
        stateChanges: () => Stream.never,
        retryNow: () => Effect.void,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.mock(EnvironmentServers.EnvironmentServers)({ subscription: {} }),
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
          Layer.succeed(Persistence.EnvironmentCacheStore, {
            loadServerConfig: () => Effect.succeedNone,
          } as unknown as Persistence.EnvironmentCacheStore["Service"]),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(config),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      // The registry drops an unmounted atom's value while the update is still running.
      yield* AtomRegistry.mount(registry, serverUpdateStateAtom(TARGET.environmentId));
      const pending = runAtomCommand(
        registry,
        atoms.updateServer,
        {
          environmentId: TARGET.environmentId,
          input: { targetVersion: "0.0.31" },
          releaseRepository: undefined,
        },
        { reportFailure: false, reportDefect: false },
      );
      if (loss === "cancel") {
        yield* Fiber.interrupt(yield* Deferred.await(cancelFiber));
        const cancelled = yield* Effect.promise(() => pending);
        expect(cancelled._tag).toBe("Failure");
        if (cancelled._tag === "Failure")
          expect(Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
        expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
          status: "idle",
        });
        expect(yield* Deferred.isDone(observing)).toBe(false);
        return;
      }
      const first = yield* Effect.raceFirst(
        Effect.promise(() => pending).pipe(Effect.as("settled")),
        Deferred.await(observing).pipe(Effect.as("observing")),
      );
      if (!resumes) {
        expect(first).toBe("settled");
        const failure = yield* Effect.promise(() => pending);
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failed = registry.get(serverUpdateStateAtom(TARGET.environmentId));
        expect(failed).toMatchObject({ status: "failed" });
        if (
          loss === "track_mismatch" &&
          AsyncResult.isFailure(failure) &&
          failed.status === "failed"
        ) {
          const cause = Cause.squash(failure.cause);
          const marked = errorI18nMessage(cause);
          expect(marked).toHaveLength(2);
          expect(failed.i18nMessage).toEqual(marked);
          expect(errorDisplayMessage(cause)).toBe(trackMismatch.message);
          expect(serverUpdateFailureText(failed)).toBe(trackMismatch.message);
        }
        return;
      }
      expect(first).toBe("observing");
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
      });
      yield* Queue.offer(readyEvents, ready("0.0.30"));
      yield* Deferred.await(oldReadyObserved);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
      });
      yield* Queue.offer(readyEvents, ready("0.0.31"));
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => pending))).toBe(true);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
        status: "idle",
      });
    }),
  );
});

describe("projectHubLive capability transitions", () => {
  const makeSnapshot = (projectId: ProjectId, revision: number): ProjectHubSnapshot => ({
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

  const makeProjectHubAtomHarness = Effect.fn("makeProjectHubAtomHarness")(function* (
    initialSession: RpcSession,
    config = CONFIG,
  ) {
    const activeSession = yield* SubscriptionRef.make(Option.some(initialSession));
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: activeSession,
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const environments = EnvironmentRegistry.EnvironmentRegistry.of({
      run: (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      followStream: (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.mock(EnvironmentServers.EnvironmentServers)({ subscription: {} }),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        Layer.succeed(Persistence.EnvironmentCacheStore, {
          loadServerConfig: () => Effect.succeedNone,
        } as unknown as Persistence.EnvironmentCacheStore["Service"]),
      ),
    );
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(config),
    });
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
      Effect.sync(() => value.dispose()),
    );
    return { activeSession, atoms, registry, runtime };
  });

  const makeHome = Effect.fnUntraced(function* () {
    const environmentId = TARGET.environmentId;
    const projectId = ProjectId.make("home");
    const config = {
      ...CONFIG,
      environment: {
        ...CONFIG.environment,
        capabilities: { repositoryIdentity: false, projectHub: true, projectHubHomeV1: true },
      },
    };
    const summaries = yield* Queue.unbounded<{ summaries: [] }>();
    const closed = vi.fn();
    const read = vi.fn(() =>
      Effect.succeed({
        asOf: "2026-01-01T00:00:00.000Z",
        hubs: [{ projectId, needs: [], motion: [], nextQ: null, nextT: { seq: 1, priority: 1 } }],
      }),
    );
    const rpc = session({
      [WS_METHODS.subscribeServerConfig]: () => Stream.never,
      [WS_METHODS.projectHubHomePage]: read,
      [WS_METHODS.projectHubSummariesSubscribe]: () =>
        Stream.fromQueue(summaries).pipe(Stream.ensuring(Effect.sync(closed))),
    } as unknown as WsRpcProtocolClient);
    const { atoms, registry, runtime } = yield* makeProjectHubAtomHarness(
      { ...rpc, initialConfig: Effect.succeed(config) },
      config,
    );
    const sessionAtom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(environmentId);
    yield* AtomRegistry.mount(registry, sessionAtom);
    registry.ensureNode(sessionAtom).setInitialValue(
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "test",
        },
        scopes: ["orchestration:read"],
      }),
    );
    yield* AtomRegistry.mount(registry, atoms.projectHubHome);
    const home = registry.get(atoms.projectHubHome);
    const ready = yield* Queue.unbounded<void>();
    home.subscribe(() => {
      if (home.page(environmentId).kind === "ready") Queue.offerUnsafe(ready, undefined);
    });
    const ref = { environmentId, projectId };
    home.show([ref]);
    yield* Queue.take(ready);
    const live = atoms.projectHubSummariesLive({ environmentId, input: {} });
    return { home, ref, live, registry, summaries, read, closed, ready };
  });

  it.effect("live summaries refresh Home and mark a deeper page stale", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["performance"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const { home, ref, registry, live, summaries, read, ready } = yield* makeHome();
      const emitted = yield* Queue.unbounded<void>();
      registry.subscribe(live, (result) => {
        if (AsyncResult.isSuccess(result)) Queue.offerUnsafe(emitted, undefined);
      });
      vi.advanceTimersByTime(2000);
      yield* Queue.offer(summaries, { summaries: [] });
      yield* Queue.take(emitted);
      expect(read).toHaveBeenCalledTimes(2);
      yield* Queue.take(ready);
      home.more(ref, "motion");
      yield* Queue.take(ready);
      yield* Queue.offer(summaries, { summaries: [] });
      yield* Queue.take(emitted);
      expect(home.page(ref.environmentId)).toMatchObject({ kind: "stale", reason: "changed" });
    }),
  );

  it.effect("closes the shared summary RPC as soon as Home is the last subscriber to leave", () =>
    Effect.gen(function* () {
      const { home, registry, live, summaries, closed } = yield* makeHome();
      const unmount = registry.mount(live);
      yield* Queue.offer(summaries, { summaries: [] });
      yield* AtomRegistry.getResult(registry, live, { suspendOnWaiting: false });
      const drain = Effect.callback<void>((resume) => {
        registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      unmount();
      yield* drain;
      expect(closed).not.toHaveBeenCalled();
      home.show([]);
      yield* drain;
      expect(closed).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect(
    "keeps projectHubHome alive across unmount and remount so cached pages hydrate immediately",
    () =>
      Effect.gen(function* () {
        const environmentId = TARGET.environmentId;
        const projectId = ProjectId.make("proj-home-keepalive");
        const config = {
          ...CONFIG,
          environment: {
            ...CONFIG.environment,
            capabilities: { repositoryIdentity: false, projectHub: true, projectHubHomeV1: true },
          },
        };
        const page = {
          asOf: "2026-01-01T00:00:00.000Z",
          hubs: [{ projectId, needs: [], motion: [], nextQ: null, nextT: null }],
        };
        let call = 0;
        const secondRead = yield* Deferred.make<typeof page>();
        const read = vi.fn(() => {
          call += 1;
          return call === 1 ? Effect.succeed(page) : Deferred.await(secondRead);
        });
        const rpc = session({
          [WS_METHODS.subscribeServerConfig]: () => Stream.never,
          [WS_METHODS.projectHubHomePage]: read,
          [WS_METHODS.projectHubSummariesSubscribe]: () => Stream.never,
        } as unknown as WsRpcProtocolClient);
        const { atoms, registry, runtime } = yield* makeProjectHubAtomHarness(
          { ...rpc, initialConfig: Effect.succeed(config) },
          config,
        );
        const sessionAtom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(environmentId);
        yield* AtomRegistry.mount(registry, sessionAtom);
        registry.ensureNode(sessionAtom).setInitialValue(
          AsyncResult.success({
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "test",
            },
            scopes: ["orchestration:read"],
          }),
        );
        const drain = Effect.callback<void>((resume) => {
          registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
        });
        const unmount = registry.mount(atoms.projectHubHome);
        const firstHome = registry.get(atoms.projectHubHome);
        const ready = yield* Queue.unbounded<void>();
        firstHome.subscribe(() => {
          if (firstHome.page(environmentId).kind === "ready") Queue.offerUnsafe(ready, undefined);
        });
        const ref = { environmentId, projectId };
        firstHome.show([ref]);
        yield* Queue.take(ready);

        // Simulate leaving All Hubs: show([]) + last subscriber unmounts + scheduler drains.
        firstHome.show([]);
        unmount();
        yield* drain;

        // Returning to All Hubs reuses the keepAlive atom and hydrates the cached page immediately.
        const remount = registry.mount(atoms.projectHubHome);
        const secondHome = registry.get(atoms.projectHubHome);
        expect(secondHome).toBe(firstHome);
        secondHome.show([ref]);
        expect(secondHome.page(environmentId)).toMatchObject({ kind: "loading", page });
        yield* Deferred.succeed(secondRead, page);
        yield* Queue.take(ready);
        remount();
      }),
  );

  it.effect(
    "recovers projectHubLive atom across unsupported -> supported upgrades without caching a failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const projectId = ProjectId.make("proj-atom-upgrade");
          let unsupportedCalls = 0;
          let supportedCalls = 0;
          const snapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

          const unsupportedSession: RpcSession = {
            ...session({
              [WS_METHODS.projectHubSubscribe]: () => {
                unsupportedCalls += 1;
                return Stream.die("unsupported server must not receive projectHub.subscribe");
              },
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              ...CONFIG,
              environment: { capabilities: {} },
            } as unknown as ServerConfig),
          };
          const supportedSession: RpcSession = {
            ...session({
              [WS_METHODS.projectHubSubscribe]: () => {
                supportedCalls += 1;
                return Stream.fromQueue(snapshots);
              },
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              ...CONFIG,
              environment: { capabilities: { projectHub: true } },
            } as unknown as ServerConfig),
          };

          const { activeSession, atoms, registry } =
            yield* makeProjectHubAtomHarness(unsupportedSession);
          const hubAtom = atoms.projectHubLive({
            environmentId: TARGET.environmentId,
            input: { projectId },
          });

          const sawUnsupported = yield* Deferred.make<void>();
          const firstUnmount = registry.mount(hubAtom);
          const cancelInitialWatch = registry.subscribe(
            hubAtom,
            (result) => {
              if (AsyncResult.isSuccess(result) && result.value.status === "unsupported") {
                Deferred.doneUnsafe(sawUnsupported, Effect.void);
              }
            },
            { immediate: true },
          );
          yield* Deferred.await(sawUnsupported);
          cancelInitialWatch();
          expect(unsupportedCalls).toBe(0);

          // Simulate unmounting while unsupported, upgrading while idle within TTL, then remounting.
          firstUnmount();
          const upgraded = makeSnapshot(projectId, 1);
          yield* SubscriptionRef.set(activeSession, Option.some(supportedSession));
          yield* Queue.offer(snapshots, upgraded);

          const recovered = yield* Deferred.make<void>();
          const secondUnmount = registry.mount(hubAtom);
          const cancelRecoveredWatch = registry.subscribe(
            hubAtom,
            (result) => {
              if (
                AsyncResult.isSuccess(result) &&
                result.value.status === "supported" &&
                result.value.snapshot.revision === 1
              ) {
                Deferred.doneUnsafe(recovered, Effect.void);
              }
            },
            { immediate: true },
          );

          yield* Deferred.await(recovered);
          cancelRecoveredWatch();
          secondUnmount();

          expect(unsupportedCalls).toBe(0);
          expect(supportedCalls).toBe(1);
          const latest = registry.get(hubAtom);
          expect(AsyncResult.isSuccess(latest)).toBe(true);
          if (AsyncResult.isSuccess(latest)) {
            expect(latest.value).toEqual({ status: "supported", snapshot: upgraded });
          }
        }),
      ),
  );

  it.effect(
    "transitions projectHubLive atom across supported -> unsupported -> supported sessions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const projectId = ProjectId.make("proj-atom-cycle");
          let unsupportedCalls = 0;
          let supportedCalls = 0;
          const firstSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();
          const secondSnapshots = yield* Queue.unbounded<ProjectHubSnapshot>();

          const makeSupportedSession = (queue: Queue.Queue<ProjectHubSnapshot>): RpcSession => ({
            ...session({
              [WS_METHODS.projectHubSubscribe]: () => {
                supportedCalls += 1;
                return Stream.fromQueue(queue);
              },
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              ...CONFIG,
              environment: { capabilities: { projectHub: true } },
            } as unknown as ServerConfig),
          });
          const unsupportedSession: RpcSession = {
            ...session({
              [WS_METHODS.projectHubSubscribe]: () => {
                unsupportedCalls += 1;
                return Stream.die("unsupported server must not receive projectHub.subscribe");
              },
            } as unknown as WsRpcProtocolClient),
            initialConfig: Effect.succeed({
              ...CONFIG,
              environment: { capabilities: {} },
            } as unknown as ServerConfig),
          };

          const { activeSession, atoms, registry } = yield* makeProjectHubAtomHarness(
            makeSupportedSession(firstSnapshots),
          );
          const hubAtom = atoms.projectHubLive({
            environmentId: TARGET.environmentId,
            input: { projectId },
          });
          const unmount = registry.mount(hubAtom);

          const snap1 = makeSnapshot(projectId, 1);
          const snap2 = makeSnapshot(projectId, 2);
          const sawSnap1 = yield* Deferred.make<void>();
          const sawUnsupported = yield* Deferred.make<void>();
          const sawSnap2 = yield* Deferred.make<void>();
          const cancelWatch = registry.subscribe(hubAtom, (result) => {
            if (!AsyncResult.isSuccess(result)) return;
            if (result.value.status === "supported" && result.value.snapshot.revision === 1) {
              Deferred.doneUnsafe(sawSnap1, Effect.void);
            } else if (result.value.status === "unsupported") {
              Deferred.doneUnsafe(sawUnsupported, Effect.void);
            } else if (
              result.value.status === "supported" &&
              result.value.snapshot.revision === 2
            ) {
              Deferred.doneUnsafe(sawSnap2, Effect.void);
            }
          });

          yield* Queue.offer(firstSnapshots, snap1);
          yield* Deferred.await(sawSnap1);

          yield* SubscriptionRef.set(activeSession, Option.some(unsupportedSession));
          yield* Deferred.await(sawUnsupported);
          expect(unsupportedCalls).toBe(0);

          yield* SubscriptionRef.set(
            activeSession,
            Option.some(makeSupportedSession(secondSnapshots)),
          );
          yield* Queue.offer(secondSnapshots, snap2);
          yield* Deferred.await(sawSnap2);

          cancelWatch();
          unmount();
          expect(unsupportedCalls).toBe(0);
          expect(supportedCalls).toBe(2);
          const latest = registry.get(hubAtom);
          expect(AsyncResult.isSuccess(latest)).toBe(true);
          if (AsyncResult.isSuccess(latest)) {
            expect(latest.value).toEqual({ status: "supported", snapshot: snap2 });
          }
        }),
      ),
  );
});

const FORK = "pangramlabs/t3code-project-hub";

/** Runs one update command against a host whose UI config and session config can disagree. */
const runGuardedUpdate = Effect.fnUntraced(function* (input: {
  readonly uiRepository: string | undefined;
  readonly sessionConfig: RpcSession["initialConfig"];
  readonly releaseRepository: string | undefined;
  readonly stage?: boolean;
}) {
  const withRepository = (repository: string | undefined) =>
    ({
      ...CONFIG,
      environment: {
        ...CONFIG.environment,
        serverVersion: "0.0.30",
        ...(repository === undefined ? {} : { releaseRepository: repository }),
        capabilities: { serverSelfUpdate: "boot-service", serverSelfUpdateProgress: true },
      },
    }) as ServerConfig;
  let requested = false;
  const client = {
    [WS_METHODS.subscribeServerConfig]: () => Stream.never,
    [WS_METHODS.subscribeServerLifecycle]: () => Stream.never,
    [WS_METHODS.serverUpdateServer]: () =>
      Effect.sync(() => {
        requested = true;
      }).pipe(Effect.andThen(Effect.never)),
    [WS_METHODS.serverUpdateServerWithProgress]: () =>
      Stream.fromEffect(
        Effect.sync(() => {
          requested = true;
        }),
      ).pipe(Stream.drain, Stream.concat(Stream.never)),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(
      Option.some({ ...session(client), initialConfig: input.sessionConfig }),
    ),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
    _id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    runStream,
    // A boot-service update would read the accepting ready first; none arrives here.
    followStream: () => Stream.empty,
    stateChanges: () => Stream.never,
    retryNow: () => Effect.void,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.mock(EnvironmentServers.EnvironmentServers)({ subscription: {} }),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
      Layer.succeed(Persistence.EnvironmentCacheStore, {
        loadServerConfig: () => Effect.succeedNone,
      } as unknown as Persistence.EnvironmentCacheStore["Service"]),
    ),
  );
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => Atom.make(withRepository(input.uiRepository)),
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  yield* AtomRegistry.mount(registry, serverUpdateStateAtom(TARGET.environmentId));
  const result = yield* Effect.promise(() =>
    input.stage === true
      ? runAtomCommand(
          registry,
          atoms.stageServerUpdate,
          {
            environmentId: TARGET.environmentId,
            input: {
              targetVersion: "0.0.31",
              stageOnly: true,
              releaseRepository: input.releaseRepository,
            },
          },
          { reportFailure: false, reportDefect: false },
        )
      : runAtomCommand(
          registry,
          atoms.updateServer,
          {
            environmentId: TARGET.environmentId,
            input: { targetVersion: "0.0.31" },
            releaseRepository: input.releaseRepository,
          },
          { reportFailure: false, reportDefect: false },
        ),
  );
  return {
    requested,
    failure: AsyncResult.isFailure(result) ? Cause.squash(result.cause) : undefined,
    state: registry.get(serverUpdateStateAtom(TARGET.environmentId)),
    withRepository,
  };
});

describe("server update release repository", () => {
  it.effect.each([
    { serverRepository: FORK, releaseRepository: undefined },
    { serverRepository: undefined, releaseRepository: FORK },
  ])(
    "refuses at dispatch a host on $serverRepository for a release from $releaseRepository",
    ({ serverRepository, releaseRepository }) =>
      Effect.gen(function* () {
        const config = {
          ...CONFIG,
          environment: {
            ...CONFIG.environment,
            ...(serverRepository === undefined ? {} : { releaseRepository: serverRepository }),
          },
        } as ServerConfig;
        const { requested, failure, state } = yield* runGuardedUpdate({
          uiRepository: serverRepository,
          sessionConfig: Effect.succeed(config),
          releaseRepository,
        });
        expect(failure).toMatchObject({ _tag: "ForeignReleaseRepositoryError" });
        expect(requested).toBe(false);
        expect(state).toMatchObject({
          status: "failed",
          ...(releaseRepository === undefined ? {} : { releaseRepository }),
        });
      }),
  );

  it.effect("checks the host the session reached, not the config the UI last saw", () =>
    Effect.gen(function* () {
      // The UI still shows an upstream host; the client has since reconnected to a fork host.
      const forkConfig = {
        ...CONFIG,
        environment: { ...CONFIG.environment, releaseRepository: FORK },
      } as ServerConfig;
      const { requested, failure } = yield* runGuardedUpdate({
        uiRepository: undefined,
        sessionConfig: Effect.succeed(forkConfig),
        releaseRepository: undefined,
      });
      expect(failure).toMatchObject({
        _tag: "ForeignReleaseRepositoryError",
        message: `This server installs releases from ${FORK}; 0.0.31 comes from pingdotgg/t3code.`,
      });
      expect(requested).toBe(false);
    }),
  );

  it.effect("refuses a session that never delivered its config instead of skipping the check", () =>
    Effect.gen(function* () {
      const { requested, failure } = yield* runGuardedUpdate({
        uiRepository: undefined,
        sessionConfig: Effect.fail(
          new ConnectionTransientError({ reason: "network", detail: "no config" }),
        ),
        releaseRepository: undefined,
      });
      expect(failure).toBeDefined();
      expect(requested).toBe(false);
    }),
  );

  it.effect("checks staging the same way, before the host downloads anything", () =>
    Effect.gen(function* () {
      const forkConfig = {
        ...CONFIG,
        environment: { ...CONFIG.environment, releaseRepository: FORK },
      } as ServerConfig;
      const refused = yield* runGuardedUpdate({
        uiRepository: undefined,
        sessionConfig: Effect.succeed(forkConfig),
        releaseRepository: undefined,
        stage: true,
      });
      expect(refused.failure).toMatchObject({ _tag: "ServerSelfUpdateError" });
      expect(errorDisplayMessage(refused.failure)).toBe(
        `This server installs releases from ${FORK}; 0.0.31 comes from pingdotgg/t3code.`,
      );
      expect(refused.requested).toBe(false);
    }),
  );
});
