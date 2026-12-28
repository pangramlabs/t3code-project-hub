import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ContextTransfer,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import type { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const BASE_TIME = DateTime.makeUnsafe("2026-12-22T21:00:00.000Z");

const timeAt = (offsetSeconds: number) =>
  DateTime.makeUnsafe(DateTime.toEpochMillis(BASE_TIME) + offsetSeconds * 1_000);

interface ChildUserMessage {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly role: "user";
  readonly notification?: {
    readonly source: { readonly kind: "background_task" | "monitor" };
    readonly outcome: "updated";
    readonly summary: string;
  };
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly taskIds: ReadonlyArray<NodeId>;
  };
}

const makeRun = (
  id: RunId,
  threadId: ThreadId,
  ordinal: number,
  status: "completed" | "failed" = "completed",
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal,
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
  },
  providerThreadId: ProviderThreadId.make("pt-worker-1"),
  userMessageId: MessageId.make(`msg-${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: BASE_TIME,
  startedAt: BASE_TIME,
  completedAt: BASE_TIME,
  checkpointId: null,
  contextHandoffId: null,
  ...extra,
});

const makeProviderThreadWithBgCommand = (
  appThreadId: ThreadId,
  runId: RunId,
  taskId: string,
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("pt-worker-1"),
  driver: ProviderDriverKind.make("antigravity"),
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  providerSessionId: null,
  appThreadId,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "active",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [
    {
      taskId,
      kind: "command",
      runId,
      description: "NODE_ENV=test vp run check:changed",
      awaited: true,
    },
  ],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: BASE_TIME,
  updatedAt: BASE_TIME,
});

const makeSubagent = (
  input: {
    readonly id: NodeId;
    readonly threadId: ThreadId;
    readonly childThreadId: ThreadId;
    readonly status: OrchestrationV2Subagent["status"];
    readonly result: string | null;
  } & Partial<
    Omit<OrchestrationV2Subagent, "id" | "threadId" | "childThreadId" | "status" | "result">
  >,
): OrchestrationV2Subagent => {
  const { id, threadId, childThreadId, status, result, ...rest } = input;
  return {
    id,
    threadId,
    runId: RunId.make("run-parent-1"),
    parentNodeId: NodeId.make("node-parent-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    providerThreadId: ProviderThreadId.make("pt-worker-1"),
    childThreadId,
    nativeTaskRef: null,
    prompt: "Run delegated task",
    title: "Delegated Worker",
    model: "gemini-4-neon",
    status,
    result,
    startedAt: BASE_TIME,
    completedAt: result === null ? null : BASE_TIME,
    updatedAt: BASE_TIME,
    ...rest,
  };
};

const makeResultTransfer = (input: {
  readonly id: string;
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly sourceRunId: RunId;
}): OrchestrationV2ContextTransfer => ({
  id: ContextTransferId.make(input.id),
  type: "subagent_result",
  sourceThreadId: input.sourceThreadId,
  targetThreadId: input.targetThreadId,
  sourcePoint: {
    threadId: input.sourceThreadId,
    runId: input.sourceRunId,
  },
  basePoint: null,
  sourceProviderInstanceId: ProviderInstanceId.make("antigravity"),
  targetProviderInstanceId: ProviderInstanceId.make("antigravity"),
  targetRunId: RunId.make("run-parent-1"),
  status: "consumed",
  resolution: null,
  createdBy: "system",
  error: null,
  createdAt: BASE_TIME,
  updatedAt: BASE_TIME,
  consumedAt: BASE_TIME,
});

interface DelegatedCompletionHarness {
  readonly projectId: ProjectId;
  readonly coordinatorThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly originalTaskId: NodeId;
  readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
  parentSubagents: Array<OrchestrationV2Subagent>;
  readonly extraParentSubagents: Map<ThreadId, Array<OrchestrationV2Subagent>>;
  childRuns: Array<OrchestrationV2Run>;
  childSubagents: Array<OrchestrationV2Subagent>;
  childProviderThreads: Array<OrchestrationV2ProviderThread>;
  childTransfers: Array<OrchestrationV2ContextTransfer>;
  childMessages: Array<ChildUserMessage>;
  onParentSubagentRead: (() => void) | undefined;
  readonly publishRun: (id: string, run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly flushReactor: (tag: string) => Effect.Effect<void>;
  readonly listRecordedEvents: () => Effect.Effect<
    ReadonlyArray<{ readonly kind: string; readonly runId: string | undefined }>,
    ProjectHubStorageError
  >;
}

const withDelegatedCompletionHarness = <A, E>(
  testName: string,
  body: (harness: DelegatedCompletionHarness) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-t347-${testName}`);
      const projectId = ProjectId.make(`proj-t347-${testName}`);
      const coordinatorThreadId = ThreadId.make(`thread-t347-coord-${testName}`);
      const childThreadId = ThreadId.make(`thread-t347-child-${testName}`);
      const originalTaskId = NodeId.make(`node-t347-orig-${testName}`);

      const domainPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      const flushWaiters = new Map<ThreadId, Deferred.Deferred<void>>();

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          childThreadId,
          {
            ...McpToolAccessTestkit.liveThreadShell(childThreadId),
            projectId,
            title: "Direct Multi-Turn Child",
            lineage: {
              parentThreadId: coordinatorThreadId,
              rootThreadId: coordinatorThreadId,
              relationshipToParent: "subagent",
            },
            forkedFrom: { type: "node", nodeId: originalTaskId },
          },
        ],
      ]);

      const state = {
        parentSubagents: [
          makeSubagent({
            id: originalTaskId,
            threadId: coordinatorThreadId,
            childThreadId,
            status: "running",
            result: null,
          }),
        ] as Array<OrchestrationV2Subagent>,
        extraParentSubagents: new Map<ThreadId, Array<OrchestrationV2Subagent>>(),
        childRuns: [] as Array<OrchestrationV2Run>,
        childSubagents: [] as Array<OrchestrationV2Subagent>,
        childProviderThreads: [] as Array<OrchestrationV2ProviderThread>,
        childTransfers: [] as Array<OrchestrationV2ContextTransfer>,
        childMessages: [] as Array<ChildUserMessage>,
        onParentSubagentRead: undefined as (() => void) | undefined,
      };

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- feeds deterministic domain events into the real ProjectHubRuntime reactor
      const mockOrchestrator = Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromPubSub(domainPubSub),
      });

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- injects read-boundary projection states (reordered runs, refresh race) for the reactor
      const mockProjectionStore = Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (threadId) => {
          const waiter = flushWaiters.get(threadId);
          if (waiter !== undefined) {
            flushWaiters.delete(threadId);
            return Deferred.succeed(waiter, undefined).pipe(Effect.as(null));
          }
          return Effect.succeed(shells.get(threadId) ?? null);
        },
        getThreadRecords: ((threadId: ThreadId) => {
          if (threadId === coordinatorThreadId) {
            state.onParentSubagentRead?.();
            return Effect.succeed({
              subagents: state.parentSubagents,
              contextTransfers: [],
              runs: [],
              messages: [],
              providerThreads: [],
            });
          }
          const extraSubagents = state.extraParentSubagents.get(threadId);
          if (extraSubagents !== undefined) {
            return Effect.succeed({
              subagents: extraSubagents,
              contextTransfers: [],
              runs: [],
              messages: [],
              providerThreads: [],
            });
          }
          if (threadId === childThreadId) {
            return Effect.succeed({
              contextTransfers: state.childTransfers,
              runs: state.childRuns,
              messages: state.childMessages,
              subagents: state.childSubagents,
              providerThreads: state.childProviderThreads,
            });
          }
          return Effect.succeed({
            subagents: [],
            contextTransfers: [],
            runs: [],
            messages: [],
            providerThreads: [],
          });
        }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
      });

      let wakeCount = 0;
      const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: () =>
          Effect.sync(() => {
            wakeCount += 1;
            return { runId: RunId.make(`coord-run-${wakeCount}`) };
          }),
      });

      const env = ProjectHubLayer.layerTest(rootDir, dispatcher).pipe(
        Layer.provideMerge(mockOrchestrator),
        Layer.provideMerge(mockProjectionStore),
      );

      return yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* config.updateExisting({
          projectId,
          coordinatorThreadId,
          inboxCoalesceMs: 0,
        });
        yield* runtime.start();
        yield* Effect.yieldNow;

        const publishRun = (id: string, run: OrchestrationV2Run) =>
          PubSub.publish(domainPubSub, {
            id,
            type: "run.updated",
            threadId: run.threadId,
            runId: run.id,
            occurredAt: BASE_TIME,
            payload: run,
          } as OrchestrationV2DomainEvent).pipe(Effect.asVoid);

        const flushReactor = (tag: string) =>
          Effect.gen(function* () {
            const sentinelThreadId = ThreadId.make(`thread-t347-flush-${testName}-${tag}`);
            const sentinelRunId = RunId.make(`run-t347-flush-${testName}-${tag}`);
            const gate = yield* Deferred.make<void>();
            flushWaiters.set(sentinelThreadId, gate);
            yield* publishRun(`ev-flush-${tag}`, makeRun(sentinelRunId, sentinelThreadId, 99));
            yield* Deferred.await(gate);
          });

        const listRecordedEvents = () =>
          inbox.listRecent(projectId, 20).pipe(
            Effect.map((events) =>
              events.map((event) => ({
                kind: event.kind,
                runId: (event.payload as { runId?: string }).runId,
              })),
            ),
          );

        const harness: DelegatedCompletionHarness = {
          projectId,
          coordinatorThreadId,
          childThreadId,
          originalTaskId,
          shells,
          get parentSubagents() {
            return state.parentSubagents;
          },
          set parentSubagents(value) {
            state.parentSubagents = value;
          },
          extraParentSubagents: state.extraParentSubagents,
          get childRuns() {
            return state.childRuns;
          },
          set childRuns(value) {
            state.childRuns = value;
          },
          get childSubagents() {
            return state.childSubagents;
          },
          set childSubagents(value) {
            state.childSubagents = value;
          },
          get childProviderThreads() {
            return state.childProviderThreads;
          },
          set childProviderThreads(value) {
            state.childProviderThreads = value;
          },
          get childTransfers() {
            return state.childTransfers;
          },
          set childTransfers(value) {
            state.childTransfers = value;
          },
          get childMessages() {
            return state.childMessages;
          },
          set childMessages(value) {
            state.childMessages = value;
          },
          get onParentSubagentRead() {
            return state.onParentSubagentRead;
          },
          set onParentSubagentRead(value) {
            state.onParentSubagentRead = value;
          },
          publishRun,
          flushReactor,
          listRecordedEvents,
        };

        return yield* body(harness).pipe(
          Effect.ensuring(
            fs.remove(db.rootDir, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      }).pipe(Effect.provide(env));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect(
  "suppresses intermediate and delayed completed runs on an active original delegated task",
  () =>
    withDelegatedCompletionHarness("original-intermediate", (h) =>
      Effect.gen(function* () {
        const run1 = makeRun(RunId.make("run-orig-1"), h.childThreadId, 1, "completed", {
          completedAt: timeAt(10),
        });
        h.childRuns = [run1];
        h.childProviderThreads = [
          makeProviderThreadWithBgCommand(h.childThreadId, run1.id, "bg-cmd-1"),
        ];
        yield* h.publishRun("ev-1", run1);
        yield* h.flushReactor("1");
        expect(yield* h.listRecordedEvents()).toEqual([]);

        h.parentSubagents = h.parentSubagents.map((task) =>
          task.id === h.originalTaskId ? { ...task, status: "waiting" as const } : task,
        );
        const run2 = makeRun(RunId.make("run-orig-2"), h.childThreadId, 2, "completed", {
          completedAt: timeAt(20),
        });
        h.childRuns = [run1, run2];
        h.childMessages = [
          {
            id: run2.userMessageId,
            threadId: h.childThreadId,
            runId: run2.id,
            role: "user",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background command finished",
            },
          },
        ];
        h.childProviderThreads = [
          makeProviderThreadWithBgCommand(h.childThreadId, run2.id, "bg-cmd-2"),
        ];
        yield* h.publishRun("ev-2", run2);
        yield* h.flushReactor("2");
        expect(yield* h.listRecordedEvents()).toEqual([]);

        const run3 = makeRun(RunId.make("run-orig-3"), h.childThreadId, 3, "completed", {
          completedAt: timeAt(30),
        });
        h.childRuns = [run1, run2, run3];
        h.childProviderThreads = [];
        yield* h.publishRun("ev-3-open", run3);
        yield* h.flushReactor("3-open");
        expect(yield* h.listRecordedEvents()).toEqual([]);

        h.parentSubagents = h.parentSubagents.map((task) =>
          task.id === h.originalTaskId
            ? { ...task, status: "completed" as const, result: "Implemented and verified" }
            : task,
        );
        h.childTransfers = [
          makeResultTransfer({
            id: "ct-orig-3",
            sourceThreadId: h.childThreadId,
            targetThreadId: h.coordinatorThreadId,
            sourceRunId: run3.id,
          }),
        ];
        yield* h.publishRun("ev-3-finalized", run3);
        yield* h.publishRun("ev-1-late", run1);
        yield* h.flushReactor("3-finalized");
        expect(yield* h.listRecordedEvents()).toEqual([]);
      }),
    ),
);

it.effect(
  "suppresses delayed reordered original-task completions via runRanAfter while preserving later manual wakes",
  () =>
    withDelegatedCompletionHarness("reordered-run-ran-after", (h) =>
      Effect.gen(function* () {
        const run1 = makeRun(RunId.make("run-reord-1"), h.childThreadId, 1, "completed", {
          completedAt: timeAt(10),
        });
        // Queue reordering finishes ordinal:3 before ordinal:2; native delivery comes from run2.
        const run3 = makeRun(RunId.make("run-reord-3"), h.childThreadId, 3, "completed", {
          completedAt: timeAt(20),
        });
        const run2 = makeRun(RunId.make("run-reord-2"), h.childThreadId, 2, "completed", {
          completedAt: timeAt(30),
        });
        h.childRuns = [run1, run2, run3];
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "completed",
            result: "Delivered by run2",
          }),
        ];
        h.childTransfers = [
          makeResultTransfer({
            id: "ct-reord-2",
            sourceThreadId: h.childThreadId,
            targetThreadId: h.coordinatorThreadId,
            sourceRunId: run2.id,
          }),
        ];

        yield* h.publishRun("ev-reord-3-late", run3);
        yield* h.flushReactor("late-reord-3");
        expect(yield* h.listRecordedEvents()).toEqual([]);

        const manualRun = makeRun(RunId.make("run-reord-manual"), h.childThreadId, 4, "completed", {
          completedAt: timeAt(40),
        });
        h.childRuns = [run1, run2, run3, manualRun];
        yield* h.publishRun("ev-reord-manual", manualRun);
        yield* h.flushReactor("manual");
        expect(yield* h.listRecordedEvents()).toEqual([
          { kind: "thread_completed", runId: manualRun.id },
        ]);
      }),
    ),
);

it.effect(
  "refreshes child runs alongside transfers when a final run lands between child and parent reads",
  () =>
    withDelegatedCompletionHarness("refresh-runs-and-transfers", (h) =>
      Effect.gen(function* () {
        const run1 = makeRun(RunId.make("run-race-1"), h.childThreadId, 1, "completed", {
          completedAt: timeAt(10),
        });
        const run2 = makeRun(RunId.make("run-race-2"), h.childThreadId, 2, "completed", {
          completedAt: timeAt(20),
        });
        // Initial child read sees only run1 and no transfers.
        h.childRuns = [run1];
        h.childTransfers = [];
        let raceTriggered = false;
        h.onParentSubagentRead = () => {
          if (raceTriggered) return;
          raceTriggered = true;
          // Between the initial child read and parent read, run2 completes and finalizes the task.
          h.childRuns = [run1, run2];
          h.childTransfers = [
            makeResultTransfer({
              id: "ct-race-2",
              sourceThreadId: h.childThreadId,
              targetThreadId: h.coordinatorThreadId,
              sourceRunId: run2.id,
            }),
          ];
          h.parentSubagents = [
            makeSubagent({
              id: h.originalTaskId,
              threadId: h.coordinatorThreadId,
              childThreadId: h.childThreadId,
              status: "completed",
              result: "Finalized between reads",
            }),
          ];
        };

        yield* h.publishRun("ev-race-1", run1);
        yield* h.flushReactor("race");
        expect(raceTriggered).toBe(true);
        expect(yield* h.listRecordedEvents()).toEqual([]);
      }),
    ),
);

it.effect(
  "suppresses completed tagged, notification, and restart-continuation runs while a follow-up task is open",
  () =>
    withDelegatedCompletionHarness("followup-completed-intermediates", (h) =>
      Effect.gen(function* () {
        const followUpTaskId = NodeId.make("node-followup-open");
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "completed",
            result: "Original done",
          }),
          makeSubagent({
            id: followUpTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "idle",
            result: null,
          }),
        ];
        const followUpRun1 = makeRun(RunId.make("run-fu-1"), h.childThreadId, 2, "completed", {
          delegatedTaskId: followUpTaskId,
        });
        const followUpBgRun = makeRun(RunId.make("run-fu-bg"), h.childThreadId, 3, "completed");
        const followUpRestartRun = makeRun(
          RunId.make("run-fu-restart"),
          h.childThreadId,
          4,
          "completed",
          { restartContinuationOfRunId: followUpRun1.id },
        );
        h.childRuns = [followUpRun1, followUpBgRun, followUpRestartRun];
        h.childMessages = [
          {
            id: followUpBgRun.userMessageId,
            threadId: h.childThreadId,
            runId: followUpBgRun.id,
            role: "user",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Follow-up background command finished",
            },
          },
        ];
        h.childProviderThreads = [
          makeProviderThreadWithBgCommand(h.childThreadId, followUpRun1.id, "bg-cmd-fu"),
        ];

        yield* h.publishRun("ev-fu-1", followUpRun1);
        yield* h.publishRun("ev-fu-bg", followUpBgRun);
        yield* h.publishRun("ev-fu-restart", followUpRestartRun);
        yield* h.flushReactor("fu-intermediates");
        expect(yield* h.listRecordedEvents()).toEqual([]);
      }),
    ),
);

it.effect(
  "does not swallow failed untagged notification or restart-continuation runs while a tagged follow-up task is open",
  () =>
    withDelegatedCompletionHarness("failed-untagged-notification", (h) =>
      Effect.gen(function* () {
        const followUpTaskId = NodeId.make("node-followup-failed-notif");
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "completed",
            result: "Original done",
          }),
          makeSubagent({
            id: followUpTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "running",
            result: null,
          }),
        ];
        const followUpRun1 = makeRun(RunId.make("run-fu-tagged"), h.childThreadId, 2, "completed", {
          delegatedTaskId: followUpTaskId,
          completedAt: timeAt(10),
        });
        const failedMonitorRun = makeRun(
          RunId.make("run-untagged-monitor-failed"),
          h.childThreadId,
          3,
          "failed",
          { completedAt: timeAt(20) },
        );
        const failedRestartRun = makeRun(
          RunId.make("run-untagged-restart-failed"),
          h.childThreadId,
          4,
          "failed",
          {
            restartContinuationOfRunId: followUpRun1.id,
            completedAt: timeAt(30),
          },
        );
        // No pending background work: native finalization for followUpTaskId only inspects
        // delegatedTaskRuns (which excludes both untagged runs), so neither failure is delivered natively.
        h.childRuns = [followUpRun1, failedMonitorRun, failedRestartRun];
        h.childMessages = [
          {
            id: failedMonitorRun.userMessageId,
            threadId: h.childThreadId,
            runId: failedMonitorRun.id,
            role: "user",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Monitor tick failed",
            },
          },
        ];

        yield* h.publishRun("ev-monitor-failed", failedMonitorRun);
        yield* h.publishRun("ev-restart-failed", failedRestartRun);
        yield* h.flushReactor("failed-untagged");

        const recorded = yield* h.listRecordedEvents();
        expect(recorded).toEqual(
          expect.arrayContaining([
            { kind: "thread_failed", runId: failedMonitorRun.id },
            { kind: "thread_failed", runId: failedRestartRun.id },
          ]),
        );
        expect(recorded).toHaveLength(2);
      }),
    ),
);

it.effect(
  "emits thread_failed for a tagged follow-up failure while awaiting work, and suppresses it once natively deliverable",
  () =>
    withDelegatedCompletionHarness("tagged-followup-failures", (h) =>
      Effect.gen(function* () {
        const followUpTaskId = NodeId.make("node-followup-tagged-fail");
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "completed",
            result: "Original done",
          }),
          makeSubagent({
            id: followUpTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "running",
            result: null,
          }),
        ];
        const followUpRun1 = makeRun(RunId.make("run-fu-ok-1"), h.childThreadId, 2, "completed", {
          delegatedTaskId: followUpTaskId,
          completedAt: timeAt(10),
        });
        const intermediateFailed = makeRun(
          RunId.make("run-fu-failed-intermediate"),
          h.childThreadId,
          3,
          "failed",
          {
            delegatedTaskId: followUpTaskId,
            completedAt: timeAt(20),
          },
        );
        h.childRuns = [followUpRun1, intermediateFailed];
        h.childProviderThreads = [
          makeProviderThreadWithBgCommand(h.childThreadId, followUpRun1.id, "bg-cmd-still-active"),
        ];

        yield* h.publishRun("ev-fu-failed-intermediate", intermediateFailed);
        yield* h.flushReactor("intermediate-fail");
        expect(yield* h.listRecordedEvents()).toEqual([
          { kind: "thread_failed", runId: intermediateFailed.id },
        ]);

        // Once pending work settles and a final tagged failure is the native result run, suppress it.
        const finalFailed = makeRun(
          RunId.make("run-fu-failed-final"),
          h.childThreadId,
          4,
          "failed",
          {
            delegatedTaskId: followUpTaskId,
            completedAt: timeAt(30),
          },
        );
        h.childRuns = [followUpRun1, intermediateFailed, finalFailed];
        h.childProviderThreads = [];
        yield* h.publishRun("ev-fu-failed-final", finalFailed);
        yield* h.flushReactor("final-fail");
        expect(yield* h.listRecordedEvents()).toEqual([
          { kind: "thread_failed", runId: intermediateFailed.id },
        ]);
      }),
    ),
);

it.effect(
  "preserves legitimate thread_completed wakes for manual, regular, rotated, grandchild, cancelled, and disposed runs",
  () =>
    withDelegatedCompletionHarness("preserved-wakes", (h) =>
      Effect.gen(function* () {
        const rotatedCoordinatorThreadId = ThreadId.make("thread-t347-coord-previous");
        const rotatedChildThreadId = ThreadId.make("thread-t347-rotated-child");
        const grandchildThreadId = ThreadId.make("thread-t347-grandchild");
        const regularThreadId = ThreadId.make("thread-t347-regular");
        const cancelledChildThreadId = ThreadId.make("thread-t347-cancelled-child");
        const disposedChildThreadId = ThreadId.make("thread-t347-disposed-child");

        const rotatedTaskId = NodeId.make("node-t347-rotated");
        const grandchildTaskId = NodeId.make("node-t347-grandchild");
        const cancelledTaskId = NodeId.make("node-t347-cancelled");
        const disposedTaskId = NodeId.make("node-t347-disposed");

        h.shells.set(rotatedChildThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(rotatedChildThreadId),
          projectId: h.projectId,
          title: "Previous Coordinator Child",
          lineage: {
            parentThreadId: rotatedCoordinatorThreadId,
            rootThreadId: rotatedCoordinatorThreadId,
            relationshipToParent: "subagent",
          },
          forkedFrom: { type: "node", nodeId: rotatedTaskId },
        });
        h.shells.set(grandchildThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(grandchildThreadId),
          projectId: h.projectId,
          title: "Nested Grandchild",
          lineage: {
            parentThreadId: h.childThreadId,
            rootThreadId: h.coordinatorThreadId,
            relationshipToParent: "subagent",
          },
          forkedFrom: { type: "node", nodeId: grandchildTaskId },
        });
        h.shells.set(regularThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(regularThreadId),
          projectId: h.projectId,
          title: "Regular Project Thread",
          lineage: {
            parentThreadId: null,
            rootThreadId: regularThreadId,
            relationshipToParent: null,
          },
          forkedFrom: null,
        });
        h.shells.set(cancelledChildThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(cancelledChildThreadId),
          projectId: h.projectId,
          title: "Cancelled Task Child",
          lineage: {
            parentThreadId: h.coordinatorThreadId,
            rootThreadId: h.coordinatorThreadId,
            relationshipToParent: "subagent",
          },
          forkedFrom: { type: "node", nodeId: cancelledTaskId },
        });
        h.shells.set(disposedChildThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(disposedChildThreadId),
          projectId: h.projectId,
          title: "Disposed Task Child",
          lineage: {
            parentThreadId: h.coordinatorThreadId,
            rootThreadId: h.coordinatorThreadId,
            relationshipToParent: "subagent",
          },
          forkedFrom: { type: "node", nodeId: disposedTaskId },
        });

        const origFinalRun = makeRun(
          RunId.make("run-orig-final"),
          h.childThreadId,
          1,
          "completed",
          {
            completedAt: timeAt(10),
          },
        );
        const manualRun = makeRun(RunId.make("run-manual"), h.childThreadId, 2, "completed", {
          completedAt: timeAt(20),
        });
        h.childRuns = [origFinalRun, manualRun];
        h.childTransfers = [
          makeResultTransfer({
            id: "ct-orig-final",
            sourceThreadId: h.childThreadId,
            targetThreadId: h.coordinatorThreadId,
            sourceRunId: origFinalRun.id,
          }),
        ];
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "completed",
            result: "Done",
          }),
          makeSubagent({
            id: cancelledTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: cancelledChildThreadId,
            status: "running",
            result: null,
            cancelledRunId: RunId.make("run-cancelled-1"),
          }),
          makeSubagent({
            id: disposedTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: disposedChildThreadId,
            status: "running",
            result: null,
            completionDelivery: { state: "disposed", observedByRunId: null },
          }),
        ];
        h.extraParentSubagents.set(rotatedCoordinatorThreadId, [
          makeSubagent({
            id: rotatedTaskId,
            threadId: rotatedCoordinatorThreadId,
            childThreadId: rotatedChildThreadId,
            status: "running",
            result: null,
          }),
        ]);

        const regularRun = makeRun(RunId.make("run-regular"), regularThreadId, 1);
        const rotatedRun = makeRun(RunId.make("run-rotated"), rotatedChildThreadId, 1);
        const grandchildRun = makeRun(RunId.make("run-grandchild"), grandchildThreadId, 1);
        const cancelledRun = makeRun(RunId.make("run-cancelled-1"), cancelledChildThreadId, 1);
        const disposedRun = makeRun(RunId.make("run-disposed-1"), disposedChildThreadId, 1);

        yield* h.publishRun("ev-manual", manualRun);
        yield* h.publishRun("ev-regular", regularRun);
        yield* h.publishRun("ev-rotated", rotatedRun);
        yield* h.publishRun("ev-grandchild", grandchildRun);
        yield* h.publishRun("ev-cancelled", cancelledRun);
        yield* h.publishRun("ev-disposed", disposedRun);
        yield* h.flushReactor("preserved");

        const recorded = yield* h.listRecordedEvents();
        expect(recorded).toEqual(
          expect.arrayContaining([
            { kind: "thread_completed", runId: manualRun.id },
            { kind: "thread_completed", runId: regularRun.id },
            { kind: "thread_completed", runId: rotatedRun.id },
            { kind: "thread_completed", runId: grandchildRun.id },
            { kind: "thread_completed", runId: cancelledRun.id },
            { kind: "thread_completed", runId: disposedRun.id },
          ]),
        );
        expect(recorded).toHaveLength(6);
      }),
    ),
);

it.effect(
  "suppresses intermediate completed turns while threads await monitors or subagents (including pre-rotation and disposed children), while preserving final completions, unawaited dev servers, and failures",
  () =>
    withDelegatedCompletionHarness("awaited-monitors", (h) =>
      Effect.gen(function* () {
        const rotatedCoordinatorThreadId = ThreadId.make("thread-t356-coord-previous");
        const rotatedChildThreadId = ThreadId.make("thread-t356-rotated-monitor");
        const monitorWakeWorkerId = ThreadId.make("thread-t356-monitor-wake");
        const devServerWorkerId = ThreadId.make("thread-t356-dev-server");
        const rotatedTaskId = NodeId.make("node-t356-rotated");

        // 1. Pre-rotation child with an awaited monitor on its shell stays quiet on intermediate turns.
        h.shells.set(rotatedChildThreadId, {
          ...McpToolAccessTestkit.liveThreadShell(rotatedChildThreadId),
          projectId: h.projectId,
          title: "Pre-Rotation Monitor Child",
          lineage: {
            parentThreadId: rotatedCoordinatorThreadId,
            rootThreadId: rotatedCoordinatorThreadId,
            relationshipToParent: "subagent",
          },
          forkedFrom: { type: "node", nodeId: rotatedTaskId },
          pendingBackgroundTasks: [
            {
              taskId: "monitor-ci-1",
              kind: "monitor",
              description: "Wait for CI suite",
              awaited: true,
            },
          ],
        });
        const rotatedIntermediateRun = makeRun(
          RunId.make("run-t356-rot-mid"),
          rotatedChildThreadId,
          1,
          "completed",
        );
        yield* h.publishRun("ev-t356-rot-mid", rotatedIntermediateRun);

        // 2. Disposed direct child whose shell pendingBackgroundTasks was cleared by an already-started
        //    next wake still has the awaited monitor on providerThreads -> suppressed!
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "running",
            result: null,
            completionDelivery: { state: "disposed", observedByRunId: null },
          }),
        ];
        const disposedMonitorRun = makeRun(
          RunId.make("run-t356-disposed-mid"),
          h.childThreadId,
          1,
          "completed",
        );
        h.childRuns = [disposedMonitorRun];
        h.childProviderThreads = [
          {
            ...makeProviderThreadWithBgCommand(h.childThreadId, disposedMonitorRun.id, "mon-2"),
            pendingBackgroundTasks: [
              {
                taskId: "mon-2",
                kind: "monitor",
                runId: disposedMonitorRun.id,
                description: "Long-running monitor",
                awaited: true,
              },
            ],
          },
        ];
        yield* h.publishRun("ev-t356-disposed-mid", disposedMonitorRun);

        // 3. Standalone worker on a non-awaited monitor progress wake stays quiet while monitor runs.
        const monitorWakeRun = makeRun(
          RunId.make("run-t356-mon-wake"),
          monitorWakeWorkerId,
          1,
          "completed",
        );
        h.shells.set(monitorWakeWorkerId, {
          ...McpToolAccessTestkit.liveThreadShell(monitorWakeWorkerId),
          projectId: h.projectId,
          title: "Monitor Progress Worker",
          latestRunId: monitorWakeRun.id,
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: [
            {
              taskId: "mon-stream-1",
              kind: "monitor",
              description: "Stream build output",
            },
          ],
        });
        yield* h.publishRun("ev-t356-mon-wake", monitorWakeRun);

        // 4. Child with an active grandchild subagent stays quiet on intermediate turns.
        const subagentParentRun = makeRun(
          RunId.make("run-t356-sub-parent"),
          h.childThreadId,
          2,
          "completed",
        );
        h.childProviderThreads = [];
        h.childSubagents = [
          makeSubagent({
            id: NodeId.make("node-t356-grandchild-active"),
            threadId: h.childThreadId,
            childThreadId: ThreadId.make("thread-t356-grandchild-active"),
            status: "running",
            result: null,
          }),
        ];
        yield* h.publishRun("ev-t356-sub-parent", subagentParentRun);

        yield* h.flushReactor("t356-suppressed");
        expect(yield* h.listRecordedEvents()).toEqual([]);

        // 5. Failures while awaiting a monitor STILL emit thread_failed.
        const rotatedFailedRun = makeRun(
          RunId.make("run-t356-rot-failed"),
          rotatedChildThreadId,
          2,
          "failed",
        );
        yield* h.publishRun("ev-t356-rot-failed", rotatedFailedRun);

        // 6. Unawaited background command (dev server) does NOT suppress thread_completed.
        h.shells.set(devServerWorkerId, {
          ...McpToolAccessTestkit.liveThreadShell(devServerWorkerId),
          projectId: h.projectId,
          title: "Dev Server Worker",
          pendingBackgroundTasks: [
            {
              taskId: "cmd-dev-server",
              kind: "command",
              description: "vp run dev",
            },
          ],
        });
        const devServerRun = makeRun(
          RunId.make("run-t356-dev-server"),
          devServerWorkerId,
          1,
          "completed",
        );
        yield* h.publishRun("ev-t356-dev-server", devServerRun);

        // 7. Once the pre-rotation child's awaited monitor finishes, its final turn emits thread_completed.
        h.shells.set(rotatedChildThreadId, {
          ...h.shells.get(rotatedChildThreadId)!,
          pendingBackgroundTasks: [],
        });
        const rotatedFinalRun = makeRun(
          RunId.make("run-t356-rot-final"),
          rotatedChildThreadId,
          3,
          "completed",
        );
        yield* h.publishRun("ev-t356-rot-final", rotatedFinalRun);

        yield* h.flushReactor("t356-emitted");
        const recorded = yield* h.listRecordedEvents();
        expect(recorded).toEqual(
          expect.arrayContaining([
            { kind: "thread_failed", runId: rotatedFailedRun.id },
            { kind: "thread_completed", runId: devServerRun.id },
            { kind: "thread_completed", runId: rotatedFinalRun.id },
          ]),
        );
        expect(recorded).toHaveLength(3);
      }),
    ),
);

it.effect(
  "does not suppress thread_completed when an awaited background task requires user action",
  () =>
    withDelegatedCompletionHarness("awaited-needs-user-action", (h) =>
      Effect.gen(function* () {
        const userActionWorkerId = ThreadId.make("thread-t356-needs-user-action");
        const userActionRun = makeRun(
          RunId.make("run-t356-needs-user-action"),
          userActionWorkerId,
          1,
          "completed",
        );
        h.shells.set(userActionWorkerId, {
          ...McpToolAccessTestkit.liveThreadShell(userActionWorkerId),
          projectId: h.projectId,
          title: "OAuth Sign-In Worker",
          pendingBackgroundTasks: [
            {
              taskId: "bg-signin-1",
              kind: "command",
              description: "Wait for user OAuth sign-in",
              awaited: true,
              needsUserAction: true,
            },
          ],
        });
        yield* h.publishRun("ev-t356-needs-user-action", userActionRun);

        // Also verify providerThreads path when shell.pendingBackgroundTasks is empty.
        h.parentSubagents = [
          makeSubagent({
            id: h.originalTaskId,
            threadId: h.coordinatorThreadId,
            childThreadId: h.childThreadId,
            status: "running",
            result: null,
            completionDelivery: { state: "disposed", observedByRunId: null },
          }),
        ];
        const providerUserActionRun = makeRun(
          RunId.make("run-t356-provider-user-action"),
          h.childThreadId,
          1,
          "completed",
        );
        h.childRuns = [providerUserActionRun];
        h.childProviderThreads = [
          {
            ...makeProviderThreadWithBgCommand(
              h.childThreadId,
              providerUserActionRun.id,
              "bg-signin-2",
            ),
            pendingBackgroundTasks: [
              {
                taskId: "bg-signin-2",
                kind: "command",
                runId: providerUserActionRun.id,
                description: "Wait for user confirmation",
                awaited: true,
                needsUserAction: true,
              },
            ],
          },
        ];
        yield* h.publishRun("ev-t356-provider-user-action", providerUserActionRun);

        yield* h.flushReactor("t356-needs-user-action");
        expect(yield* h.listRecordedEvents()).toEqual(
          expect.arrayContaining([
            { kind: "thread_completed", runId: userActionRun.id },
            { kind: "thread_completed", runId: providerUserActionRun.id },
          ]),
        );
      }),
    ),
);
