import * as Scheduler from "../scheduling/Scheduler.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";

import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectHubConfigService from "../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubEventFeeders from "../projectHub/ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

it.effect("a task bound to a disabled Hub's Coordinator thread does not dispatch", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const coordinator = ThreadId.make("thread:coordinator");
    const hubDisabled = yield* Ref.make(true);
    const sends = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () => Ref.update(sends, (n) => n + 1).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
            waitForThread: () => Effect.never,
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ProjectHubEventFeeders.ProjectHubEventFeeders)({
            isEnabledFast: () => false,
            isDisabledHubCoordinator: (threadId) =>
              Ref.get(hubDisabled).pipe(
                Effect.map((disabled) => disabled && threadId === coordinator),
              ),
            getCoordinatorHubDisableState: (threadId) =>
              Ref.get(hubDisabled).pipe(
                Effect.map((disabled) =>
                  disabled && threadId === coordinator
                    ? ("handed_off" as const)
                    : ("enabled" as const),
                ),
              ),
            listPausedCoordinatorThreads: () => Effect.succeed([]),
            withCoordinatorLifecycleGuard: (threadId, run) =>
              Ref.get(hubDisabled).pipe(
                Effect.map((disabled) =>
                  disabled && threadId === coordinator
                    ? ("handed_off" as const)
                    : ("enabled" as const),
                ),
                Effect.flatMap(run),
              ),
            getCoordinatorLifecycleVersionSync: () => 0,
            coordinatorLifecycleChanges: Stream.empty,
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:coordinator"),
        title: "Morning check-in",
        prompt: "Check the board",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: coordinator,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.include(refused.message, "Coordinator of a Project Hub");

      const skipped = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "failed"),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(skipped);
      yield* TestClock.adjust("2 minutes");
      const after = Option.getOrThrow(yield* Fiber.join(recorded));
      assert.include(after?.lastRunError ?? "", "Coordinator of a Project Hub");
      assert.strictEqual(yield* Ref.get(sends), 0);

      yield* Ref.set(hubDisabled, false);
      yield* service.runNow({ id: task.id });
      assert.strictEqual(yield* Ref.get(sends), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a one-time scheduled task bound to a reversibly disabled Hub Coordinator is preserved until re-enable while recurring tasks advance",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const projectId = ProjectId.make("project:test");
      const coordinator = ThreadId.make("thread:coordinator");
      const hubState = yield* Ref.make<"enabled" | "disabled" | "handed_off">("disabled");
      const lifecycleChanges = yield* PubSub.unbounded<void>();
      let lifecycleVersion = 0;
      const sentPrompts = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              sendToThread: (input) =>
                Ref.update(sentPrompts, (prompts) => [...prompts, input.text]).pipe(
                  Effect.as({} as never),
                ),
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
              getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
              waitForThread: () => Effect.never,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ProjectHubEventFeeders.ProjectHubEventFeeders)({
              isEnabledFast: () => false,
              isDisabledHubCoordinator: (threadId) =>
                Ref.get(hubState).pipe(
                  Effect.map((state) => state !== "enabled" && threadId === coordinator),
                ),
              getCoordinatorHubDisableState: (threadId) =>
                Ref.get(hubState).pipe(
                  Effect.map((state) => (threadId === coordinator ? state : ("enabled" as const))),
                ),
              listPausedCoordinatorThreads: () =>
                Ref.get(hubState).pipe(
                  Effect.map((state) => (state === "disabled" ? [coordinator] : [])),
                ),
              withCoordinatorLifecycleGuard: (threadId, run) =>
                Ref.get(hubState).pipe(
                  Effect.map((state) => (threadId === coordinator ? state : ("enabled" as const))),
                  Effect.flatMap(run),
                ),
              getCoordinatorLifecycleVersionSync: () => lifecycleVersion,
              coordinatorLifecycleChanges: Stream.fromPubSub(lifecycleChanges),
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const onceDueAt = "2026-11-01T07:01:00.000Z";
        const { task: onceTask } = yield* service.upsert({
          id: ScheduledTaskId.make("task:coordinator-once"),
          title: "One-time release reminder",
          prompt: "Run one-time release check",
          enabled: true,
          schedule: { type: "once", runAt: onceDueAt },
          projectId,
          threadId: coordinator,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        const { task: recurringTask } = yield* service.upsert({
          id: ScheduledTaskId.make("task:coordinator-recurring"),
          title: "Recurring check",
          prompt: "Run recurring check",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: coordinator,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        // Advance past the one-time task's deadline while the Hub is reversibly disabled.
        yield* TestClock.adjust("2 minutes");
        yield* Effect.yieldNow;
        assert.deepEqual(yield* Ref.get(sentPrompts), []);

        const listedWhileDisabled = yield* service.list();
        const onceAfterPause = listedWhileDisabled.tasks.find((t) => t.id === onceTask.id)!;
        const recurringAfterPause = listedWhileDisabled.tasks.find(
          (t) => t.id === recurringTask.id,
        )!;
        // One-time task keeps its pending occurrence (nextRunAt is NOT nulled out).
        assert.strictEqual(onceAfterPause.nextRunAt, onceDueAt);
        assert.strictEqual(onceAfterPause.lastRunStatus, "never");
        // Recurring task advances its nextRunAt cleanly without dispatching.
        assert.notStrictEqual(recurringAfterPause.nextRunAt, null);
        assert.isAbove(Date.parse(recurringAfterPause.nextRunAt!), Date.parse(onceDueAt));

        // Re-enable the Hub: invalidating the lifecycle stream wakes the preserved one-time task on the next tick.
        yield* Ref.set(hubState, "enabled");
        lifecycleVersion += 1;
        yield* PubSub.publish(lifecycleChanges, undefined);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("10 seconds");
        yield* Effect.yieldNow;
        const promptsAfterEnable = yield* Ref.get(sentPrompts);
        assert.include(promptsAfterEnable, "Run one-time release check");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a due one-time Coordinator task coordinates dispatch with Hub disable across both race orderings",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-sched-hub-disable-race-" });
      }).pipe(Effect.provide(NodeServices.layer));

      const projectId = ProjectId.make("project:sched-race");
      const coordinator = ThreadId.make("thread:sched-race-coord");

      let gateBeforeGuard = true;
      const beforeGuardEntered = yield* Deferred.make<void>();
      const releaseBeforeGuard = yield* Deferred.make<void>();

      let gateSendToThread = false;
      const sendEntered = yield* Deferred.make<void>();
      const releaseSend = yield* Deferred.make<void>();

      const sentPrompts: Array<string> = [];
      const interruptedRunIds: Array<RunId> = [];
      let activeCoordinatorRunId: RunId | null = null;

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Effect.gen(function* () {
            if (gateSendToThread) {
              gateSendToThread = false;
              yield* Deferred.succeed(sendEntered, undefined).pipe(Effect.ignore);
              yield* Deferred.await(releaseSend);
            }
            sentPrompts.push(input.text);
            const runId = RunId.make(`run-sched-${sentPrompts.length}`);
            activeCoordinatorRunId = runId;
            return { run: { id: runId } } as never;
          }),
        interruptThread: () =>
          Effect.sync(() => {
            if (activeCoordinatorRunId === null) {
              return { type: "no_active_run" as const };
            }
            const target = activeCoordinatorRunId;
            activeCoordinatorRunId = null;
            interruptedRunIds.push(target);
            return {
              type: "interrupt_requested" as const,
              run: { id: target } as never,
              dispatch: { sequence: interruptedRunIds.length } as never,
            };
          }),
        waitForThread: (input) =>
          Effect.succeed({
            threadId: input.threadId,
            run: { id: input.runId ?? RunId.make("run-sched-1"), status: "interrupted" } as never,
            timedOut: false,
          }),
        resumeQueuedRunsForThread: () => Effect.succeed(false),
        getThreadShell: () => Effect.succeed(threadShell(projectId)),
        getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
      });

      const realHubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(threadManagementLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const wrappedFeedersLayer = Layer.effect(
        ProjectHubEventFeeders.ProjectHubEventFeeders,
        Effect.gen(function* () {
          const real = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
          return ProjectHubEventFeeders.ProjectHubEventFeeders.of({
            ...real,
            withCoordinatorLifecycleGuard: (threadId, run) =>
              Effect.gen(function* () {
                if (gateBeforeGuard && threadId === coordinator) {
                  gateBeforeGuard = false;
                  yield* Deferred.succeed(beforeGuardEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseBeforeGuard);
                }
                return yield* real.withCoordinatorLifecycleGuard(threadId, run);
              }),
          });
        }),
      ).pipe(Layer.provide(realHubLayer));

      const schedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            threadManagementLayer,
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            wrappedFeedersLayer,
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
        Layer.provideMerge(realHubLayer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          yield* hub.enable({
            projectId,
            goal: "Coordinate scheduled task dispatch with Hub disable",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordinator });

          const onceDueAt = "2026-11-01T07:01:00.000Z";
          const { task: onceTask } = yield* service.upsert({
            id: ScheduledTaskId.make("task:coord-race-once"),
            title: "One-time release check",
            prompt: "Run release check",
            enabled: true,
            schedule: { type: "once", runAt: onceDueAt },
            projectId,
            threadId: coordinator,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });

          // Race 1: task is selected as due while Hub is enabled, then Hub disables BEFORE dispatch guard runs.
          yield* TestClock.adjust("65 seconds");
          yield* Deferred.await(beforeGuardEntered);

          yield* hub.disable({ projectId });
          yield* Deferred.succeed(releaseBeforeGuard, undefined);
          yield* Effect.yieldNow;

          // Zero dispatches happened, and the one-time task kept its deadline untouched.
          assert.deepEqual(sentPrompts, []);
          assert.deepEqual(interruptedRunIds, []);
          const afterRace1 = (yield* service.list()).tasks.find((t) => t.id === onceTask.id)!;
          assert.strictEqual(afterRace1.nextRunAt, onceDueAt);
          assert.strictEqual(afterRace1.lastRunStatus, "never");

          // Race 2: re-enable so the preserved task enters sendToThread under the lifecycle lock;
          // a concurrent hub.disable must wait until sendToThread finishes and then interrupt that run.
          gateSendToThread = true;
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.await(sendEntered);

          const disableFiber = yield* Effect.forkScoped(hub.disable({ projectId }));
          yield* Effect.yieldNow;
          assert.strictEqual(disableFiber.pollUnsafe(), undefined);

          yield* Deferred.succeed(releaseSend, undefined);
          const disabled = yield* Fiber.join(disableFiber);
          assert.strictEqual(disabled.enabled, false);
          assert.deepEqual(sentPrompts, ["Run release check"]);
          assert.deepEqual(interruptedRunIds, [RunId.make("run-sched-1")]);
        }).pipe(Effect.scoped, Effect.provide(schedLayer)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a preserved overdue one-time Coordinator task stays in the scheduler idle fast path while disabled and fires on re-enable",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-sched-idle-fast-path-" });
      }).pipe(Effect.provide(NodeServices.layer));

      const projectId = ProjectId.make("project:sched-idle");
      const coordinator = ThreadId.make("thread:sched-idle-coord");
      let scanCount = 0;
      const sentToCoordinator: Array<string> = [];
      const launchedNewThreads: Array<string> = [];

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Effect.sync(() => {
            sentToCoordinator.push(input.text);
            return { run: { id: RunId.make(`run-idle-${sentToCoordinator.length}`) } } as never;
          }),
        interruptThread: () => Effect.succeed({ type: "no_active_run" as const }),
        waitForThread: () => Effect.never,
        resumeQueuedRunsForThread: () => Effect.succeed(false),
        getThreadShell: () => Effect.succeed(threadShell(projectId)),
        getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
      });

      const realHubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(threadManagementLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const countingFeedersLayer = Layer.effect(
        ProjectHubEventFeeders.ProjectHubEventFeeders,
        Effect.gen(function* () {
          const real = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
          return ProjectHubEventFeeders.ProjectHubEventFeeders.of({
            ...real,
            listPausedCoordinatorThreads: () =>
              Effect.sync(() => {
                scanCount += 1;
              }).pipe(Effect.andThen(real.listPausedCoordinatorThreads())),
          });
        }),
      ).pipe(Layer.provide(realHubLayer));

      const schedLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Effect.sync(() => {
                  launchedNewThreads.push(input.title);
                  return { threadId: ThreadId.make("thread:launched-non-hub") } as never;
                }),
            }),
            threadManagementLayer,
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            countingFeedersLayer,
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
        Layer.provideMerge(realHubLayer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const service = yield* ScheduledTaskService.ScheduledTaskService;

          yield* hub.enable({
            projectId,
            goal: "Keep scheduler idle while Hub is reversibly disabled",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordinator });
          yield* hub.disable({ projectId });

          const coordDueAt = "2026-11-01T07:01:00.000Z";
          const nonHubDueAt = "2026-11-01T07:01:30.000Z";
          const { task: coordOnce } = yield* service.upsert({
            id: ScheduledTaskId.make("task:idle-coord-once"),
            title: "Paused Hub one-time task",
            prompt: "Run paused Hub task",
            enabled: true,
            schedule: { type: "once", runAt: coordDueAt },
            projectId,
            threadId: coordinator,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          yield* service.upsert({
            id: ScheduledTaskId.make("task:idle-non-hub-once"),
            title: "Regular one-time task",
            prompt: "Run regular task",
            enabled: true,
            schedule: { type: "once", runAt: nonHubDueAt },
            projectId,
            threadId: null,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });

          // Past coordDueAt (07:01:05): paused Coordinator task is excluded, so MIN(next_run_at)
          // caches 07:01:30 and subsequent 5s ticks stay on the idle fast path until 07:01:30.
          yield* TestClock.adjust("65 seconds");
          yield* Effect.yieldNow;
          assert.deepEqual(sentToCoordinator, []);
          assert.deepEqual(launchedNewThreads, []);
          const scansBeforeNonHubDue = scanCount;
          yield* TestClock.adjust("20 seconds"); // 07:01:25 (4 ticks)
          yield* Effect.yieldNow;
          assert.strictEqual(scanCount, scansBeforeNonHubDue);

          // At 07:01:35, the non-Coordinator (thread_id IS NULL) one-time task still fires cleanly.
          yield* TestClock.adjust("10 seconds");
          yield* Effect.yieldNow;
          assert.deepEqual(launchedNewThreads, ["Regular one-time task"]);
          assert.deepEqual(sentToCoordinator, []);

          // Next tick sees no eligible tasks (only the paused Coordinator task remains) and enters Infinity idle.
          yield* TestClock.adjust("5 seconds");
          yield* Effect.yieldNow;
          const scansAtIdle = scanCount;

          // Two full minutes (24 five-second ticks) while Hub stays disabled produce ZERO rescans.
          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          assert.strictEqual(scanCount, scansAtIdle);
          assert.deepEqual(sentToCoordinator, []);
          const preserved = (yield* service.list()).tasks.find((t) => t.id === coordOnce.id)!;
          assert.strictEqual(preserved.nextRunAt, coordDueAt);
          assert.strictEqual(preserved.lastRunStatus, "never");

          // Re-enabling the Hub invalidates the idle cache and dispatches the preserved overdue one-time task.
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          yield* Effect.yieldNow;
          assert.deepEqual(sentToCoordinator, ["Run paused Hub task"]);
        }).pipe(Effect.scoped, Effect.provide(schedLayer)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
