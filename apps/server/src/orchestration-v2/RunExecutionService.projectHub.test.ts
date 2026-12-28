import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectHubConfigService from "../projectHub/ProjectHubConfigService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const mockEventSink = (implementation: Partial<EventSink.EventSinkV2["Service"]>) =>
  Layer.mock(EventSink.EventSinkV2)({
    consumeProviderEvents: (source, process, after) =>
      source.pipe(
        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      ),
    ...implementation,
  });

const driver = ProviderDriverKind.make("codex");
const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerTurnItemPositionsTest = Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
  allocate: () => Effect.succeed(1),
});

it.effect("ingests new member threads of an owned child after the root turn terminalizes", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:run-execution-late-child");
    const childThreadId = ThreadId.make("thread:run-execution-late-child:child");
    const memberThreadId = ThreadId.make("thread:run-execution-late-child:member");
    const runId = RunId.make("run:run-execution-late-child");
    const attemptId = RunAttemptId.make("attempt:run-execution-late-child");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerSessionId = ProviderSessionId.make("session:run-execution-late-child");
    const providerThreadId = ProviderThreadId.make("provider-thread:run-execution-late-child");
    const childProviderThreadId = ProviderThreadId.make(
      "provider-thread:run-execution-late-child:child",
    );
    const rootProviderTurnId = ProviderTurnId.make("provider-turn:run-execution-late-child");
    const childProviderTurnId = ProviderTurnId.make("provider-turn:run-execution-late-child:child");
    const rootNodeId = NodeId.make("node:run-execution-late-child");
    const childNodeId = NodeId.make("node:run-execution-late-child:child");
    const subagentNodeId = NodeId.make("node:run-execution-late-child:subagent");
    const childMessageIngested = yield* Deferred.make<void>();
    const order = yield* Ref.make<ReadonlyArray<string>>([]);
    const origins = yield* Ref.make<ReadonlyArray<readonly [string, unknown, unknown]>>([]);
    const requests = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
          NodeServices.layer,
          Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
            runStarted: (input) =>
              Ref.update(requests, (current) => [...current, `started:${input.runId}`]),
            turnCompleted: () => Effect.void,
            runSettled: (input) =>
              Ref.update(requests, (current) => [
                ...current,
                `settled:${input.runId}:${input.status}:children-running=${input.childrenRunning}`,
              ]),
            recordDelegateRole: () => Effect.void,
            getDelegateRole: () => Effect.undefined,
          }),
          McpAppModelContext.layerEmpty,
          PreviewAgentActivity.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          layerTurnItemPositionsTest,
          mockEventSink({
            write: () => Effect.succeed([]),
            writeWithEffects: (input) =>
              Effect.gen(function* () {
                if (
                  input.events.some(
                    (event) => event.type === "run.updated" && event.runId === runId,
                  )
                ) {
                  yield* Ref.update(order, (current) => [...current, "root-finalized"]);
                }
                return [];
              }),
            writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
          ThreadCommandExecutor.layer,
          ThreadViewers.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (input) =>
              Effect.gen(function* () {
                const eventType = input.event.type;
                yield* Ref.update(origins, (current) => [
                  ...current,
                  [
                    eventType,
                    input.analyticsContext?.origin,
                    input.analyticsContext?.segment,
                  ] as const,
                ]);
                if (
                  input.event.type === "app_thread.created" &&
                  input.event.appThread.id === memberThreadId
                ) {
                  yield* Ref.update(order, (current) => [...current, "member-thread"]);
                }
                if (
                  input.event.type === "message.updated" &&
                  input.event.message.threadId === memberThreadId
                ) {
                  yield* Ref.update(order, (current) => [...current, "child-message"]);
                  yield* Deferred.succeed(childMessageIngested, undefined).pipe(Effect.ignore);
                }
                return [];
              }),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    const events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
      {
        type: "app_thread.created",
        driver,
        appThread: {
          id: childThreadId,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "provider_thread.updated",
        driver,
        providerThread: {
          id: childProviderThreadId,
          appThreadId: childThreadId,
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "subagent.updated",
        driver,
        subagent: {
          ...makeRunOwnedSubagentFixture({
            ids: backgroundScenarioIds("run-execution-late-child"),
            providerInstanceId,
            childThreadId,
            driver,
            status: "running",
          }),
          workflow: {
            phases: [],
            agents: [
              { index: 0, label: "Reviewer", state: "running", childThreadId: memberThreadId },
            ],
          },
        },
      },
      {
        type: "provider_turn.updated",
        driver,
        threadId: childThreadId,
        providerTurn: {
          id: childProviderTurnId,
          providerThreadId: childProviderThreadId,
          nodeId: childNodeId,
          runAttemptId: null,
          status: "running",
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "turn.terminal",
        driver,
        providerThreadId,
        providerTurnId: rootProviderTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
      {
        type: "app_thread.created",
        driver,
        appThread: {
          id: memberThreadId,
          lineage: {
            parentThreadId: childThreadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "message.updated",
        driver,
        message: {
          id: MessageId.make("message:run-execution-late-child:child"),
          threadId: memberThreadId,
          runId: null,
          nodeId: childNodeId,
          role: "assistant",
          text: "Hello.",
          streaming: false,
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "provider_turn.updated",
        driver,
        threadId: childThreadId,
        providerTurn: {
          id: childProviderTurnId,
          providerThreadId: childProviderThreadId,
          nodeId: childNodeId,
          runAttemptId: null,
          status: "completed",
        },
      } as ProviderAdapter.ProviderAdapterEvent,
      {
        type: "subagent.updated",
        driver,
        subagent: {
          id: subagentNodeId,
          threadId,
          runId,
          status: "completed",
        },
      } as ProviderAdapter.ProviderAdapterEvent,
    ];

    yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      yield* runExecution.startRootRun({
        commandId: CommandId.make("command:run-execution-late-child"),
        appThread: rootAppThread(threadId),
        providerSessionId,
        session: {
          events: Stream.fromIterable(events),
          startTurn: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: { id: rootNodeId } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make("checkpoint-scope:run-execution-late-child"),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: providerThreadId,
          driver,
        } as OrchestrationV2ProviderThread,
        attempt: {
          id: attemptId,
          providerTurnId: rootProviderTurnId,
          reason: "initial",
        } as OrchestrationV2RunAttempt,
        attemptId,
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make("message:run-execution-late-child:user"),
          text: "Spawn a child and finish.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
    }).pipe(Effect.provide(layerTest));

    const observed = yield* Deferred.await(childMessageIngested).pipe(
      Effect.timeoutOption("2 seconds"),
    );
    assert.isTrue(Option.isSome(observed), "child message was not ingested after root terminal");
    assert.deepEqual(yield* Ref.get(order), ["root-finalized", "member-thread", "child-message"]);
    // The run's message started the root; the parent agent started the child's turn.
    const recorded = yield* Ref.get(origins);
    assert.deepEqual(recorded[0]?.slice(0, 2), [
      "app_thread.created",
      { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
    ]);
    assert.deepEqual(
      recorded.find(([type]) => type === "provider_turn.updated"),
      [
        "provider_turn.updated",
        { createdBy: "agent", creationSource: "provider", scheduled: false, subagent: true },
        "native_child",
      ],
    );
    // The child outlives the root, so the request summary says its later turns are missing.
    assert.deepEqual(yield* Ref.get(requests), [
      `started:${runId}`,
      `settled:${runId}:completed:children-running=true`,
    ]);
  }),
);

// The handover event is not this run's, yet it is what settles the run's agent turns.

// The server browser keeps an agent's tab focused for exactly this span.

// Background commands keep the consumer alive for the whole session; only the agent's own
// turn and the children it drives should hold the browser tab focused.

interface BackgroundScenarioIds {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly rootProviderTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly itemId: TurnItemId;
  readonly childItemId: TurnItemId;
  readonly subagentNodeId: NodeId;
}

function backgroundScenarioIds(key: string): BackgroundScenarioIds {
  return {
    threadId: ThreadId.make(`thread:${key}`),
    childThreadId: ThreadId.make(`thread:${key}:child`),
    runId: RunId.make(`run:${key}`),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
    rootProviderTurnId: ProviderTurnId.make(`provider-turn:${key}`),
    rootNodeId: NodeId.make(`node:${key}`),
    itemId: TurnItemId.make(`turn-item:${key}`),
    childItemId: TurnItemId.make(`turn-item:${key}:child`),
    subagentNodeId: NodeId.make(`node:${key}:subagent`),
  };
}

function makeRunOwnedSubagentFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    origin: "provider_native",
    createdBy: "agent",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    prompt: "hold",
    title: "Live-test subagent hold",
    model: null,
    status: input.status,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
}

// Feeds a held child snapshot, then waits until ingestion has read past it.

it.effect(
  "attaches closed hubRole and delegateRole across root runs, multi-turn follow-ups, restart fallback, and native_child turns",
  () =>
    Effect.gen(function* () {
      const store = new ProviderUsageAnalytics.DelegateRoleStore();
      const startedContexts = yield* Ref.make<
        ReadonlyArray<ProviderUsageAnalytics.ProviderTurnAnalyticsContext>
      >([]);
      const ingestedContexts = yield* Ref.make<
        ReadonlyArray<
          readonly [string, ProviderUsageAnalytics.ProviderTurnAnalyticsContext | undefined]
        >
      >([]);
      const settledSignals = new Map<RunId, Deferred.Deferred<void>>();
      const providerInstanceId = ProviderInstanceId.make("codex");

      const coordId = ThreadId.make("thread:project:mcp%3Ahub-1:coord");
      const ordinaryProjectThreadId = ThreadId.make("thread:project:mcp%3Ahub-1:scheduled-1");
      const ordinaryProjectChildId = ThreadId.make("thread:delegated-task:ordinary-project-child");
      const linkedDelegateId = ThreadId.make("thread:project:mcp%3Ahub-1:linked-delegate-1");
      const dreamId = ThreadId.make("thread:dream:run-1");
      const regularId = ThreadId.make("thread:regular-1");
      const recordedWorkerId = ThreadId.make("thread:delegated-task:recorded");
      const restartedWorkerId = ThreadId.make("thread:delegated-task:restarted");
      const nestedWorkerId = ThreadId.make("thread:delegated-task:nested");
      const regularChildId = ThreadId.make("thread:delegated-task:regular-child");

      const layerTest = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
            NodeServices.layer,
            Layer.mock(ProjectHubConfigService.ProjectHubConfigService)({
              findEnabledProjectByCoordinatorThreadSync: (threadId) =>
                threadId === coordId ? ProjectId.make("project-hub-1") : null,
              isEnabledSync: () => true,
              getHubExposureStateSync: () => "enabled",
              getMaxWakesPerHourSync: () => 50,
              getLifecycleVersionSync: () => 1,
            }),
            Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
              runStarted: (input) =>
                Ref.update(startedContexts, (current) => [...current, input.context]),
              turnCompleted: () => Effect.void,
              runSettled: (report) => {
                const signal = settledSignals.get(report.runId);
                return signal === undefined
                  ? Effect.void
                  : Deferred.succeed(signal, undefined).pipe(Effect.asVoid);
              },
              recordDelegateRole: (threadId, role) =>
                Effect.sync(() => store.record(threadId, role)),
              getDelegateRole: (threadId) => Effect.sync(() => store.get(threadId)),
            }),
            McpAppModelContext.layerEmpty,
            PreviewAgentActivity.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            layerTurnItemPositionsTest,
            mockEventSink({
              write: () => Effect.succeed([]),
              writeWithEffects: () => Effect.succeed([]),
              writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
            }),
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            ThreadCommandExecutor.layer,
            ThreadViewers.layer,
            Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
              ingestNormalized: (input) =>
                Ref.update(ingestedContexts, (current) => [
                  ...current,
                  [input.event.type, input.analyticsContext] as const,
                ]).pipe(Effect.as([])),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );

      const runScenario = (input: {
        readonly key: string;
        readonly appThread: OrchestrationV2AppThread;
        readonly text: string;
        readonly includeNativeChild?: boolean;
      }) =>
        Effect.gen(function* () {
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const runId = RunId.make(`run:${input.key}`);
          const settled = yield* Deferred.make<void>();
          settledSignals.set(runId, settled);
          const attemptId = RunAttemptId.make(`attempt:${input.key}`);
          const rootNodeId = NodeId.make(`node:${input.key}`);
          const providerSessionId = ProviderSessionId.make(`provider-session:${input.key}`);
          const providerThreadId = ProviderThreadId.make(`provider-thread:${input.key}`);
          const rootProviderTurnId = ProviderTurnId.make(`provider-turn:${input.key}:root`);
          const childThreadId = ThreadId.make(`thread:${input.key}:native`);
          const childProviderThreadId = ProviderThreadId.make(
            `provider-thread:${input.key}:native`,
          );
          const childProviderTurnId = ProviderTurnId.make(`provider-turn:${input.key}:native`);
          const events: Array<ProviderAdapter.ProviderAdapterEvent> = [
            {
              type: "provider_turn.updated",
              driver,
              threadId: input.appThread.id,
              providerTurn: {
                id: rootProviderTurnId,
                providerThreadId,
                nodeId: rootNodeId,
                runAttemptId: attemptId,
                status: "completed",
              },
            } as ProviderAdapter.ProviderAdapterEvent,
            ...(input.includeNativeChild === true
              ? [
                  {
                    type: "app_thread.created",
                    driver,
                    appThread: {
                      id: childThreadId,
                      lineage: {
                        parentThreadId: input.appThread.id,
                        relationshipToParent: "subagent",
                        rootThreadId: input.appThread.lineage.rootThreadId,
                      },
                    },
                  } as ProviderAdapter.ProviderAdapterEvent,
                  {
                    type: "provider_thread.updated",
                    driver,
                    providerThread: {
                      id: childProviderThreadId,
                      appThreadId: childThreadId,
                    },
                  } as ProviderAdapter.ProviderAdapterEvent,
                  {
                    type: "provider_turn.updated",
                    driver,
                    threadId: childThreadId,
                    providerTurn: {
                      id: childProviderTurnId,
                      providerThreadId: childProviderThreadId,
                      nodeId: NodeId.make(`node:${input.key}:native`),
                      runAttemptId: null,
                      status: "completed",
                    },
                  } as ProviderAdapter.ProviderAdapterEvent,
                ]
              : []),
            {
              type: "turn.terminal",
              driver,
              providerThreadId,
              providerTurnId: rootProviderTurnId,
              runOrdinal: 1,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ];
          yield* runExecution.startRootRun({
            commandId: CommandId.make(`command:${input.key}`),
            appThread: input.appThread,
            providerSessionId,
            session: {
              events: Stream.fromIterable(events),
              startTurn: () => Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
            run: {
              id: runId,
              threadId: input.appThread.id,
              ordinal: 1,
              providerInstanceId,
            } as OrchestrationV2Run,
            rootNode: { id: rootNodeId } as OrchestrationV2ExecutionNode,
            checkpointScope: {
              id: CheckpointScopeId.make(`checkpoint:${input.key}`),
            } as OrchestrationV2CheckpointScope,
            providerThread: {
              id: providerThreadId,
              driver,
            } as OrchestrationV2ProviderThread,
            attempt: {
              id: attemptId,
              providerTurnId: rootProviderTurnId,
              reason: "initial",
            } as OrchestrationV2RunAttempt,
            attemptId,
            providerTurnOrdinal: 1,
            message: {
              messageId: MessageId.make(`message:${input.key}`),
              text: input.text,
              attachments: [],
              createdBy:
                input.appThread.lineage.relationshipToParent === "subagent" ? "agent" : "user",
              creationSource:
                input.appThread.lineage.relationshipToParent === "subagent" ? "mcp" : "web",
            },
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
              approvalPolicy: "never",
              sandboxPolicy: {
                type: "readOnly",
                access: { type: "fullAccess" },
                networkAccess: false,
              },
            },
          });
          yield* Deferred.await(settled);
        });

      // Simulate OrchestratorMcpService recording the role at delegation dispatch time.
      store.record(recordedWorkerId, "research");

      yield* Effect.gen(function* () {
        // 1. Assigned Coordinator with native_child turn -> hubRole: "coordinator", no delegateRole.
        yield* runScenario({
          key: "coord",
          appThread: rootAppThread(coordId),
          text: "Plan sprint",
          includeNativeChild: true,
        });
        // 2. Ordinary project thread with the same `thread:project:` prefix -> hubRole: "regular", no delegateRole.
        yield* runScenario({
          key: "ordinary-project",
          appThread: rootAppThread(ordinaryProjectThreadId),
          text: "Scheduled task in a regular thread",
        });
        // 3. Subagent of an ordinary `thread:project:` thread -> hubRole: "regular", delegateRole: "design".
        yield* runScenario({
          key: "ordinary-project-child",
          appThread: {
            id: ordinaryProjectChildId,
            lineage: {
              parentThreadId: ordinaryProjectThreadId,
              relationshipToParent: "subagent",
              rootThreadId: ordinaryProjectThreadId,
            },
          } as OrchestrationV2AppThread,
          text: taskPrompt({ task: "Sketch schema", role: "design" }),
        });
        // 4. Linked-environment delegate (top-level lineage + delegatedFrom) -> hubRole: "regular", delegateRole: "review", subagent: false.
        yield* runScenario({
          key: "linked-delegate",
          appThread: {
            ...rootAppThread(linkedDelegateId),
            delegatedFrom: {
              environmentId: EnvironmentId.make("env-remote"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote Coordinator",
            },
          } as OrchestrationV2AppThread,
          text: taskPrompt({ task: "Review linked PR", role: "review" }),
        });
        // 5. Dream run -> hubRole: "dream", no delegateRole.
        yield* runScenario({
          key: "dream",
          appThread: rootAppThread(dreamId),
          text: "Consolidate memory",
        });
        // 6. Recorded Hub worker on follow-up turn (no prefix) + native_child -> keeps "research".
        yield* runScenario({
          key: "worker-followup",
          appThread: {
            id: recordedWorkerId,
            lineage: {
              parentThreadId: coordId,
              relationshipToParent: "subagent",
              rootThreadId: coordId,
            },
          } as OrchestrationV2AppThread,
          text: "Follow-up via t3_thread_send without role prefix.",
          includeNativeChild: true,
        });
        // 7. Restart fallback from taskPrompt wrapped in sender note -> parses "implementation" and caches it.
        const wrappedPrompt = withMessageSenderNote(
          {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: coordId,
          },
          taskPrompt({ task: "Implement feature", role: "implementation" }),
        );
        yield* runScenario({
          key: "worker-restarted",
          appThread: {
            id: restartedWorkerId,
            lineage: {
              parentThreadId: coordId,
              relationshipToParent: "subagent",
              rootThreadId: coordId,
            },
          } as OrchestrationV2AppThread,
          text: wrappedPrompt,
        });
        // 8. Follow-up after restart fallback uses cached "implementation".
        yield* runScenario({
          key: "worker-restarted-followup",
          appThread: {
            id: restartedWorkerId,
            lineage: {
              parentThreadId: coordId,
              relationshipToParent: "subagent",
              rootThreadId: coordId,
            },
          } as OrchestrationV2AppThread,
          text: "Address review feedback.",
        });
        // 9. Nested Hub worker with no recorded role and no prefix -> hubRole: "worker", delegateRole: "general".
        yield* runScenario({
          key: "nested-worker-general",
          appThread: {
            id: nestedWorkerId,
            lineage: {
              parentThreadId: recordedWorkerId,
              relationshipToParent: "subagent",
              rootThreadId: coordId,
            },
          } as OrchestrationV2AppThread,
          text: "Run a general helper check.",
        });
        // 10. Subagent of a regular thread -> hubRole: "regular", delegateRole: "test".
        yield* runScenario({
          key: "regular-subagent",
          appThread: {
            id: regularChildId,
            lineage: {
              parentThreadId: regularId,
              relationshipToParent: "subagent",
              rootThreadId: regularId,
            },
          } as OrchestrationV2AppThread,
          text: taskPrompt({ task: "Write unit tests", role: "test" }),
        });
      }).pipe(Effect.provide(layerTest));

      const started = yield* Ref.get(startedContexts);
      assert.deepEqual(
        started.map((ctx) => ({
          hubRole: ctx.hubRole,
          delegateRole: ctx.delegateRole,
          subagent: ctx.origin?.subagent,
        })),
        [
          { hubRole: "coordinator", delegateRole: undefined, subagent: false },
          { hubRole: "regular", delegateRole: undefined, subagent: false },
          { hubRole: "regular", delegateRole: "design", subagent: true },
          { hubRole: "regular", delegateRole: "review", subagent: false },
          { hubRole: "dream", delegateRole: undefined, subagent: false },
          { hubRole: "worker", delegateRole: "research", subagent: true },
          { hubRole: "worker", delegateRole: "implementation", subagent: true },
          { hubRole: "worker", delegateRole: "implementation", subagent: true },
          { hubRole: "worker", delegateRole: "general", subagent: true },
          { hubRole: "regular", delegateRole: "test", subagent: true },
        ],
      );

      const nativeChildTurns = (yield* Ref.get(ingestedContexts))
        .filter(([, ctx]) => ctx?.segment === "native_child")
        .map(([, ctx]) => ({ hubRole: ctx?.hubRole, delegateRole: ctx?.delegateRole }));
      assert.deepEqual(nativeChildTurns, [
        { hubRole: "coordinator", delegateRole: undefined },
        { hubRole: "worker", delegateRole: "research" },
      ]);
    }),
);
