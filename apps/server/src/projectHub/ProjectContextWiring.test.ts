import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import * as BackgroundCompactionService from "../orchestration-v2/BackgroundCompactionService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const makeTurnProjection = (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly worktreePath: string;
  readonly createdBy?: "user" | "system";
  readonly freshContext?: boolean;
}): OrchestrationV2ThreadProjection => {
  const now = DateTime.makeUnsafe("2026-12-06T12:00:00Z");
  const rootNodeId = NodeId.make(`node:${input.runId}`);
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.runId}`);
  const providerSessionId = ProviderSessionId.make(`provider-session:${input.runId}`);
  const instanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make(`scope:${input.runId}`);

  return {
    thread: {
      id: input.threadId,
      activeProviderThreadId: providerThreadId,
      projectId: input.projectId,
      title: `Thread ${input.threadId}`,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/test",
      worktreePath: input.worktreePath,
      taskFolderId: null,
      latestTurn: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    runs: [
      {
        id: input.runId,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId,
        userMessageId: input.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        ...(input.freshContext === true ? { freshContext: true } : {}),
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId: input.threadId,
        runId: input.runId,
        parentNodeId: null,
        kind: "root_run",
        providerThreadId,
        checkpointScopeId,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    ],
    attempts: [
      {
        id: attemptId,
        threadId: input.threadId,
        runId: input.runId,
        rootNodeId,
        providerThreadId,
        attemptOrdinal: 1,
        reason: "initial",
        status: "starting",
        startedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: input.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [
      {
        id: input.messageId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        role: "user",
        text: input.text,
        attachments: [],
        streaming: false,
        createdBy: input.createdBy ?? "user",
        creationSource: input.createdBy === "system" ? "server" : "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: input.worktreePath,
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
};

const makeServerTopologyHarness = (input: {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly projectId: ProjectId;
  readonly coordThreadId: ThreadId;
  readonly workerShells?: ReadonlyMap<
    ThreadId,
    ReturnType<typeof McpToolAccessTestkit.liveThreadShell>
  >;
}) => {
  const hubEnvId = EnvironmentId.make("env-server-wiring");
  const projectionsByThread = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const rawSessionsByRun = new Map<RunId, unknown>();
  const capturedTurns: Array<{
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
    readonly directSession: boolean;
  }> = [];
  const sentRotationPrompts: Array<string> = [];
  let getRunCalls = 0;

  const layerProjectionStore = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (threadId) =>
      Effect.succeed(
        threadId === input.coordThreadId
          ? ({
              id: input.coordThreadId,
              projectId: input.projectId,
              title: "Coordinator",
              activeRunId: null,
              deletedAt: null,
              settledAt: null,
              createdAt: DateTime.makeUnsafe("2026-12-06T11:00:00Z"),
              updatedAt: DateTime.makeUnsafe("2026-12-06T11:30:00Z"),
            } as never)
          : null,
      ),
    getThreadProjection: (threadId) => {
      const existing = projectionsByThread.get(threadId);
      if (existing !== undefined) return Effect.succeed(existing);
      return Effect.succeed(
        makeTurnProjection({
          projectId: input.projectId,
          threadId,
          runId: RunId.make(`run:empty:${threadId}`),
          messageId: MessageId.make(`msg:empty:${threadId}`),
          text: "Initial",
          worktreePath: input.workspaceRoot,
        }),
      );
    },
    getTurnStartContext: (threadId) => {
      const projection = projectionsByThread.get(threadId);
      if (projection === undefined) {
        return Effect.die(`Missing test projection for ${threadId}`);
      }
      return Effect.succeed({
        ...projection,
        routableSubagents: [],
        hasConversation: false,
      } as never);
    },
    getRun: (threadId, runId) =>
      Effect.sync(() => {
        getRunCalls += 1;
        return projectionsByThread.get(threadId)?.runs.find((candidate) => candidate.id === runId);
      }),
    getInheritedBackgroundTurnItems: () => Effect.succeed([]),
    getThread: (threadId) => Effect.succeed(projectionsByThread.get(threadId)!.thread),
    getThreadRecords: (threadId) => Effect.succeed(projectionsByThread.get(threadId)!),
    getForkSourceRunIds: () => Effect.succeed([]),
    getTurnItem: () => Effect.succeed(null),
    getTurnStartHistory: () => Effect.succeed([]),
  });

  const layerEventSink = Layer.mock(EventSink.EventSinkV2)({
    writeIfRunCurrent: ({ threadId, runId, activeAttemptId, expectedStatus, events }) =>
      Effect.sync(() => {
        let current = projectionsByThread.get(threadId);
        const run = current?.runs.find((candidate) => candidate.id === runId);
        const committed =
          current !== undefined &&
          run !== undefined &&
          run.activeAttemptId === activeAttemptId &&
          run.status === expectedStatus;
        if (committed && current !== undefined) {
          for (const event of events) {
            current = ProjectionStore.applyToProjection(current, event);
          }
          projectionsByThread.set(threadId, current);
        }
        return { committed, storedEvents: [] };
      }),
    write: ({ events }) =>
      Effect.sync(() => {
        for (const event of events) {
          const current = projectionsByThread.get(event.threadId);
          if (current !== undefined) {
            projectionsByThread.set(
              event.threadId,
              ProjectionStore.applyToProjection(current, event),
            );
          }
        }
        return [];
      }),
  });

  let lastStartUsedDirectSession = false;
  const layerProviderSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
    open: (openInput) => {
      const projection = projectionsByThread.get(openInput.threadId)!;
      const providerThread = projection.providerThreads[0]!;
      const run = projection.runs[0]!;
      const providerSession = {
        id: openInput.providerSessionId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        status: "ready",
        cwd: input.workspaceRoot,
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: projection.updatedAt,
        updatedAt: projection.updatedAt,
        lastError: null,
      };
      const startTurn = vi.fn((turn: ProviderAdapter.ProviderAdapterTurnInput) =>
        Effect.sync(() => {
          capturedTurns.push({
            threadId: projection.thread.id,
            runId: run.id,
            text: turn.message.text,
            directSession: lastStartUsedDirectSession,
          });
        }),
      );
      const rawSession = {
        driver: providerThread.driver,
        providerSession,
        events: Stream.empty,
        ensureThread: () => Effect.succeed(providerThread),
        resumeThread: () => Effect.succeed(providerThread),
        startTurn,
      };
      rawSessionsByRun.set(run.id, rawSession);
      return Effect.succeed(rawSession as never);
    },
    isLive: () => Effect.succeed(false),
    get: () => Effect.succeedNone,
  });

  const layerRunExecution = Layer.mock(RunExecutionService.RunExecutionServiceV2)({
    forkBaseline: () => Effect.succeed(Effect.void),
    startRootRun: (runInput) =>
      Effect.suspend(() => {
        lastStartUsedDirectSession = runInput.session === rawSessionsByRun.get(runInput.run.id);
        return runInput.session.startTurn(runInput as never);
      }).pipe(Effect.orDie),
  });

  const workerShells = input.workerShells ?? new Map();
  const layerThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(workerShells.get(id) ?? null),
    listProjectThreads: ({ projectId: targetProjectId }) =>
      Effect.succeed(
        [...workerShells.values()].filter((shell) => shell.projectId === targetProjectId),
      ),
    sendToThread: (sendInput) =>
      Effect.sync(() => {
        sentRotationPrompts.push(sendInput.text);
        return {
          run: {
            id: RunId.make("run:coord-rotation-boot"),
            modelSelection: sendInput.modelSelection ?? {
              instanceId: ProviderInstanceId.make("codex-personal"),
              model: "gpt-5.4",
            },
          },
        } as never;
      }),
  });

  const layerProviderTurnStartProvided = ProviderTurnStartService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        BackgroundCompactionService.layer,
        layerNoTaskFolders,
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ workspaceRoot: input.workspaceRoot } as never),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerProjectionStore,
        layerProviderSessions,
        layerRunExecution,
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: ({ thread }) =>
            Effect.succeed({
              cwd: thread.worktreePath ?? input.workspaceRoot,
              runtimeMode: thread.runtimeMode,
            } as never),
        }),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          pendingSetup: () => Effect.undefined,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
        }),
      ),
    ),
  );

  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

  const layerOrchestrationApplication = Layer.mergeAll(
    EffectWorker.layerWithOptions({ maxAttempts: 1 }).pipe(
      Layer.provideMerge(
        Layer.merge(
          EffectWorker.layerExecutor.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerProviderTurnStartProvided,
                layerProviderSessions,
                Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
                Layer.mock(RunFinalizationService.RunFinalizationService)({}),
                Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
                Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
                Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
                layerThreadManagement,
                layerProjectionStore,
                Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              ),
            ),
          ),
          layerEffectOutbox,
        ),
      ),
    ),
    layerThreadManagement,
    layerProjectionStore,
  );

  // Mirrors server.ts: startRuntime + ProjectHubLayer.layer sit above orchestration,
  // while layerWorkflowBridge sits below orchestration and above ServerEnvironment/Config.
  const serverTopologyLayer = Layer.effectDiscard(ProjectHubLayer.startRuntime).pipe(
    Layer.provide(
      Layer.mock(CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher)({
        start: () => Effect.void,
      }),
    ),
    Layer.provideMerge(ProjectHubLayer.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed([]) }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({}),
        layerProjectionStore,
        layerEffectOutbox,
        Layer.mock(TextGeneration.TextGeneration)({}),
      ),
    ),
    Layer.provideMerge(layerOrchestrationApplication),
    Layer.provideMerge(ProjectHubLayer.layerWorkflowBridge),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(hubEnvId),
        }),
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
        StateOwnership.layerOwned,
        ServerSettings.layerTest(),
        Layer.mock(ServerConfig.ServerConfig)({
          stateDir: input.stateDir,
          worktreesDir: `${input.stateDir}/worktrees`,
        } as ServerConfig.ServerConfig["Service"]),
        NodeServices.layer,
      ),
    ),
  );

  return {
    serverTopologyLayer,
    projectionsByThread,
    capturedTurns,
    sentRotationPrompts,
    resetGetRunCalls: () => {
      getRunCalls = 0;
    },
    getRunCalls: () => getRunCalls,
  };
};

it.effect(
  "server layer topology injects <t3_project_context> into Coordinator, rotation boot, and worker turns without caller-provided ProjectContextBuilder",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-ctx-wiring-" });
        const workspaceRoot = path.join(stateDir, "repo");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const projectId = ProjectId.make("proj-server-wiring");
        const coordThreadId = ThreadId.make("thread:wiring-coord");
        const workerAThreadId = ThreadId.make("thread:wiring-worker-a");
        const workerBThreadId = ThreadId.make("thread:wiring-worker-b");
        const workerCThreadId = ThreadId.make("thread:wiring-worker-c-unclaimed");

        const workerShells = new Map([
          [
            workerAThreadId,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerAThreadId),
              projectId,
              title: "Worker A implementing wiring",
              branch: GitRefName.make("t3/worker-a"),
            },
          ],
          [
            workerBThreadId,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerBThreadId),
              projectId,
              title: "Worker B verifying rotation",
              branch: GitRefName.make("t3/worker-b"),
            },
          ],
          [
            workerCThreadId,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerCThreadId),
              projectId,
              title: "Worker C explorer (thread-only)",
              branch: GitRefName.make("t3/worker-c"),
            },
          ],
        ]);

        const harness = makeServerTopologyHarness({
          stateDir,
          workspaceRoot,
          projectId,
          coordThreadId,
          workerShells,
        });

        // Build the layer into a Context instead of Effect.provide-ing it onto this test fiber,
        // so worker.drain() executes with NO ProjectContextBuilder in caller context (like server.ts).
        const services = yield* Layer.build(harness.serverTopologyLayer);
        expect(
          Option.isNone(yield* Effect.serviceOption(ProjectContextBuilder.ProjectContextBuilder)),
        ).toBe(true);

        const hub = Context.get(services, ProjectHubService.ProjectHubService);
        const config = Context.get(services, ProjectHubConfigService.ProjectHubConfigService);
        const board = Context.get(services, ProjectBoardService.ProjectBoardService);
        const memory = Context.get(services, ProjectMemoryService.ProjectMemoryService);
        const rotation = Context.get(
          services,
          ProjectCoordinatorRotationService.ProjectCoordinatorRotationService,
        );
        const outbox = Context.get(services, EffectOutbox.EffectOutboxV2);
        const worker = Context.get(services, EffectWorker.OrchestrationEffectWorkerV2);

        yield* hub.enable({
          projectId,
          goal: "Prove live server context wiring across turns and rotations",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* config.updateExisting({
          projectId,
          coordinatorThreadId: coordThreadId,
        });
        const seededInstr = yield* memory.read(projectId, "INSTRUCTIONS.md");
        yield* memory.write({
          projectId,
          relPath: "INSTRUCTIONS.md",
          content: "# Standing Rules\nAlways create Board tasks before delegating.",
          expectedRevision: seededInstr.revision,
          actorKind: "coordinator",
        });
        const seededMemory = yield* memory.read(projectId, "MEMORY.md");
        yield* memory.write({
          projectId,
          relPath: "MEMORY.md",
          content: "# Memory Index\n- Context wiring verified.",
          expectedRevision: seededMemory.revision,
          actorKind: "coordinator",
        });

        const taskA = yield* board.createTask({
          projectId,
          title: "Verify wiring in server topology",
        });
        yield* board.claimTask({
          projectId,
          taskId: taskA.id,
          claimedByThreadId: workerAThreadId,
        });
        // Task B deliberately omits linkedBranch on the Board so `branch: t3/worker-b` can
        // only appear if startRuntime attached ThreadManagementService to the memoized builder.
        const taskB = yield* board.createTask({
          projectId,
          title: "Verify sibling visibility",
        });
        yield* board.claimTask({
          projectId,
          taskId: taskB.id,
          claimedByThreadId: workerBThreadId,
        });

        // 1. Coordinator regular turn started through EffectWorker -> ProviderTurnStartServiceV2.
        const coordRunId = RunId.make("run:coord-regular");
        harness.projectionsByThread.set(
          coordThreadId,
          makeTurnProjection({
            projectId,
            threadId: coordThreadId,
            runId: coordRunId,
            messageId: MessageId.make("msg:coord-regular"),
            text: "Investigate our caching spike and plan the rollout.",
            worktreePath: workspaceRoot,
          }),
        );
        yield* outbox.enqueue([
          {
            id: "effect:coord-regular",
            commandId: CommandId.make("cmd:coord-regular"),
            threadId: coordThreadId,
            request: { type: "provider-turn.start", runId: coordRunId },
          },
        ]);
        yield* worker.drain();
        const coordEffect = yield* outbox
          .get("effect:coord-regular")
          .pipe(Effect.map(Option.getOrThrow));
        expect(coordEffect).toMatchObject({ status: "succeeded" });

        const coordTurn = harness.capturedTurns.find((turn) => turn.runId === coordRunId);
        expect(coordTurn).toBeDefined();
        expect(coordTurn!.text).toContain("<t3_project_context>");
        expect(coordTurn!.text).toContain(ProjectContextBuilder.PROJECT_COORDINATOR_ROLE);
        expect(coordTurn!.text).toContain(
          'overrides generic "Ordinary coding tasks need no T3 tools"',
        );
        expect(coordTurn!.text).toContain("### Project Board Summary");
        expect(coordTurn!.text).toContain("### Instructions (INSTRUCTIONS.md");
        expect(coordTurn!.text).toContain("Always create Board tasks before delegating.");
        expect(coordTurn!.text).toContain("### Memory Index (MEMORY.md");
        expect(coordTurn!.text).toContain("Investigate our caching spike and plan the rollout.");

        // Settle the Coordinator's regular run so rotation sees an idle Coordinator thread.
        const currentCoordProjection = harness.projectionsByThread.get(coordThreadId)!;
        harness.projectionsByThread.set(coordThreadId, {
          ...currentCoordProjection,
          runs: currentCoordProjection.runs.map((run) => ({
            ...run,
            status: "completed" as const,
          })),
        });

        // 2. Coordinator rotation boot turn: real rotation handoff prompt delivered via EffectWorker.
        const rotated = yield* rotation.rotateCoordinator({
          projectId,
          reason: "verify rotation boot context injection",
          nowIso: "2026-12-06T12:00:00.000Z",
        });
        expect(rotated.rotated).toBe(true);
        expect(harness.sentRotationPrompts.length).toBe(1);
        const rotationPrompt = harness.sentRotationPrompts[0]!;

        const rotationRunId = RunId.make("run:coord-rotation");
        harness.projectionsByThread.set(
          coordThreadId,
          makeTurnProjection({
            projectId,
            threadId: coordThreadId,
            runId: rotationRunId,
            messageId: MessageId.make("msg:coord-rotation"),
            text: rotationPrompt,
            worktreePath: workspaceRoot,
            createdBy: "system",
            freshContext: true,
          }),
        );
        yield* outbox.enqueue([
          {
            id: "effect:coord-rotation",
            commandId: CommandId.make("cmd:coord-rotation"),
            threadId: coordThreadId,
            request: { type: "provider-turn.start", runId: rotationRunId },
          },
        ]);
        yield* worker.drain();

        const rotationTurn = harness.capturedTurns.find((turn) => turn.runId === rotationRunId);
        expect(rotationTurn).toBeDefined();
        expect(rotationTurn!.text).toContain("<t3_project_context>");
        expect(rotationTurn!.text).toContain(ProjectContextBuilder.PROJECT_COORDINATOR_ROLE);
        expect(rotationTurn!.text).toContain("### Project Board Summary");
        expect(rotationTurn!.text).toContain("<project_coordinator_session_rotation>");
        expect(rotationTurn!.text).toContain(
          'Coordinator charter (overrides generic "Ordinary coding tasks need no T3 tools" guidance):',
        );

        // 3. Worker turn after startRuntime attached ThreadManagementService above layerWorkflowBridge:
        //    asserts ThreadManagementService-only fields (t3/worker-b branch and unclaimed worker C).
        const workerRunId = RunId.make("run:worker-a-turn");
        harness.projectionsByThread.set(
          workerAThreadId,
          makeTurnProjection({
            projectId,
            threadId: workerAThreadId,
            runId: workerRunId,
            messageId: MessageId.make("msg:worker-a-turn"),
            text: "Continue implementing task #1.",
            worktreePath: workspaceRoot,
          }),
        );
        yield* outbox.enqueue([
          {
            id: "effect:worker-a-turn",
            commandId: CommandId.make("cmd:worker-a-turn"),
            threadId: workerAThreadId,
            request: { type: "provider-turn.start", runId: workerRunId },
          },
        ]);
        yield* worker.drain();

        const workerTurn = harness.capturedTurns.find((turn) => turn.runId === workerRunId);
        expect(workerTurn).toBeDefined();
        expect(workerTurn!.text).toContain("<t3_project_context>");
        expect(workerTurn!.text).toContain("Role: Project Worker Thread");
        expect(workerTurn!.text).toContain("### Active Sibling Workers");
        expect(workerTurn!.text).toContain(workerBThreadId);
        expect(workerTurn!.text).toContain("branch: t3/worker-b");
        expect(workerTurn!.text).toContain(workerCThreadId);
        expect(workerTurn!.text).toContain("branch: t3/worker-c");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps ordinary non-Hub turns on the direct session.startTurn path and toggles immediately on Hub enable and disable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-direct-path-" });
        const workspaceRoot = path.join(stateDir, "repo");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const projectId = ProjectId.make("proj-non-hub-toggle");
        const threadId = ThreadId.make("thread:ordinary-project");
        const harness = makeServerTopologyHarness({
          stateDir,
          workspaceRoot,
          projectId,
          coordThreadId: ThreadId.make("thread:unused-coord"),
        });

        const services = yield* Layer.build(harness.serverTopologyLayer);
        const hub = Context.get(services, ProjectHubService.ProjectHubService);
        const outbox = Context.get(services, EffectOutbox.EffectOutboxV2);
        const worker = Context.get(services, EffectWorker.OrchestrationEffectWorkerV2);

        const enqueueAndDrain = (runId: RunId, text: string) =>
          Effect.gen(function* () {
            harness.resetGetRunCalls();
            harness.projectionsByThread.set(
              threadId,
              makeTurnProjection({
                projectId,
                threadId,
                runId,
                messageId: MessageId.make(`msg:${runId}`),
                text,
                worktreePath: workspaceRoot,
              }),
            );
            yield* outbox.enqueue([
              {
                id: `effect:${runId}`,
                commandId: CommandId.make(`cmd:${runId}`),
                threadId,
                request: { type: "provider-turn.start", runId },
              },
            ]);
            yield* worker.drain();
            return harness.capturedTurns.find((turn) => turn.runId === runId);
          });

        // 1. Before enabling Project Hub: direct session.startTurn path (no startWithHandoffs wrapper).
        const beforeTurn = yield* enqueueAndDrain(
          RunId.make("run:non-hub-before"),
          "Plain non-Hub task.",
        );
        const beforeGetRunCalls = harness.getRunCalls();
        expect(beforeTurn).toBeDefined();
        expect(beforeTurn!.directSession).toBe(true);
        expect(beforeTurn!.text).toBe("Plain non-Hub task.");

        // 2. After enabling Project Hub: subsequent turn immediately routes through startWithHandoffs.
        yield* hub.enable({
          projectId,
          goal: "Enable Hub mid-session",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        const enabledTurn = yield* enqueueAndDrain(
          RunId.make("run:hub-enabled"),
          "Now Hub is active.",
        );
        const enabledGetRunCalls = harness.getRunCalls();
        expect(enabledTurn).toBeDefined();
        expect(enabledTurn!.directSession).toBe(false);
        expect(enabledGetRunCalls).toBeGreaterThan(beforeGetRunCalls);
        expect(enabledTurn!.text).toContain("<t3_project_context>");
        expect(enabledTurn!.text).toContain("Enable Hub mid-session");

        // 3. After disabling Project Hub: returns immediately to the direct session.startTurn path.
        yield* hub.disable({ projectId });
        const disabledTurn = yield* enqueueAndDrain(
          RunId.make("run:hub-disabled"),
          "After disabling Hub.",
        );
        expect(disabledTurn).toBeDefined();
        expect(disabledTurn!.directSession).toBe(true);
        expect(harness.getRunCalls()).toBe(beforeGetRunCalls);
        expect(disabledTurn!.text).toBe("After disabling Hub.");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "bounds remote sibling peer enrichment so a stalled linked environment degrades to local siblings without stalling worker turns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-remote-timeout-" });

        const projectId = ProjectId.make("proj-remote-timeout");
        const coordId = ThreadId.make("thread:timeout-coord");
        const workerLocalA = ThreadId.make("thread:timeout-local-a");
        const workerLocalB = ThreadId.make("thread:timeout-local-b");
        const workerRemoteFast = ThreadId.make("thread:timeout-remote-fast");
        const workerRemoteStalled = ThreadId.make("thread:timeout-remote-stalled");
        const hubEnvId = EnvironmentId.make("env-local-hub");
        const remoteFastEnvId = EnvironmentId.make("env-remote-fast");
        const remoteStalledEnvId = EnvironmentId.make("env-remote-stalled");

        const localShells = new Map([
          [
            workerLocalA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerLocalA),
              projectId,
              title: "Local Worker A",
              branch: GitRefName.make("t3/local-a"),
            },
          ],
          [
            workerLocalB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerLocalB),
              projectId,
              title: "Local Worker B",
              branch: GitRefName.make("t3/local-sibling"),
            },
          ],
        ]);

        const peerLink = (environmentId: EnvironmentId, label: string) => ({
          environmentId,
          label,
          urls: [`https://${label}.example.test`],
          access: "full-access" as const,
          linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          lastReachedAt: null,
          lastError: null,
        });

        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(hubEnvId),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(localShells.get(id) ?? null),
                listProjectThreads: ({ projectId: targetProjectId }) =>
                  Effect.succeed(
                    [...localShells.values()].filter(
                      (shell) => shell.projectId === targetProjectId,
                    ),
                  ),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: (envId) =>
                  Effect.succeed(
                    envId === remoteFastEnvId
                      ? Option.some(peerLink(remoteFastEnvId, "remote-fast"))
                      : envId === remoteStalledEnvId
                        ? Option.some(peerLink(remoteStalledEnvId, "remote-stalled"))
                        : Option.none(),
                  ),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (callInput) => {
                  const targetThreadId = String(callInput.arguments.threadId ?? "");
                  if (callInput.environmentId === remoteStalledEnvId) {
                    return Effect.never;
                  }
                  return Effect.succeed({
                    thread: {
                      threadId: targetThreadId,
                      projectId,
                      title: "Fast Remote Worker",
                      createdBy: "agent",
                      creationSource: "mcp",
                      status: "running",
                      latestRunId: RunId.make("run:remote-fast"),
                      activeRunId: RunId.make("run:remote-fast"),
                      providerInstanceId: ProviderInstanceId.make("codex-personal"),
                      model: "gpt-5.4",
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      linkedPullRequest: null,
                      titleRegeneration: null,
                      branch: "t3/remote-fast",
                      worktreePath: null,
                      parentThreadId: null,
                      relationshipToParent: null,
                      delegatedFrom: {
                        environmentId: hubEnvId,
                        threadId: coordId,
                        title: "Project Coordinator",
                      },
                      runCount: NonNegativeInt.make(1),
                      itemCount: NonNegativeInt.make(1),
                      pendingRequestCount: NonNegativeInt.make(0),
                      archived: false,
                      settled: false,
                      settledAt: null,
                      snoozed: false,
                      snoozedUntil: null,
                      createdAt: IsoDateTime.make("2026-12-06T11:00:00.000Z"),
                      updatedAt: IsoDateTime.make("2026-12-06T11:30:00.000Z"),
                    },
                    recentRuns: [],
                    items: [],
                    nextPosition: null,
                    hasMore: false,
                  } as never);
                },
              }),
            ),
          ),
        );

        const services = yield* Layer.build(envLayer);
        const hub = Context.get(services, ProjectHubService.ProjectHubService);
        const config = Context.get(services, ProjectHubConfigService.ProjectHubConfigService);
        const board = Context.get(services, ProjectBoardService.ProjectBoardService);
        const contextBuilder = Context.get(services, ProjectContextBuilder.ProjectContextBuilder);

        yield* hub.enable({
          projectId,
          goal: "Keep worker turn starts fast when linked peers stall",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

        const taskA = yield* board.createTask({ projectId, title: "Local worker A task" });
        yield* board.claimTask({
          projectId,
          taskId: taskA.id,
          claimedByThreadId: workerLocalA,
        });
        const taskB = yield* board.createTask({ projectId, title: "Local sibling B task" });
        yield* board.claimTask({
          projectId,
          taskId: taskB.id,
          claimedByThreadId: workerLocalB,
        });
        const taskFast = yield* board.createTask({
          projectId,
          title: "Fast remote sibling task",
          targetEnvironmentId: remoteFastEnvId,
        });
        yield* board.claimTask({
          projectId,
          taskId: taskFast.id,
          claimedByThreadId: workerRemoteFast,
        });
        const taskStalled = yield* board.createTask({
          projectId,
          title: "Stalled remote sibling task",
          targetEnvironmentId: remoteStalledEnvId,
        });
        yield* board.claimTask({
          projectId,
          taskId: taskStalled.id,
          claimedByThreadId: workerRemoteStalled,
        });

        const fiber = yield* Effect.forkChild(
          contextBuilder.buildTurnContext({ projectId, threadId: workerLocalA }),
        );
        yield* TestClock.adjust(
          `${ProjectContextBuilder.REMOTE_SIBLING_ENRICHMENT_TIMEOUT_MS - 1} millis`,
        );
        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 millis");
        const ctx = yield* Fiber.join(fiber);

        expect(ctx).toContain("<t3_project_context>");
        expect(ctx).toContain("Role: Project Worker Thread");
        expect(ctx).toContain("### Project Board Summary");
        expect(ctx).toContain("### Active Sibling Workers");
        expect(ctx).toContain(workerLocalB);
        expect(ctx).toContain("branch: t3/local-sibling");
        expect(ctx).toContain(workerRemoteFast);
        expect(ctx).toContain("branch: t3/remote-fast");
        expect(ctx).not.toContain(workerRemoteStalled);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes hasEnabledHub before post-commit bootstrap analytics cancellation and refreshes cache on receipt replay",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bootstrap-cache-r2-" });
        const projectId = ProjectId.make("project-bootstrap-cache-r2");
        const analyticsEntered = yield* Deferred.make<void>();
        const releaseAnalytics = yield* Deferred.make<void>();

        const analyticsLayer = Layer.mock(AnalyticsService.AnalyticsService)({
          record: (event) =>
            event === "project_hub.enabled"
              ? Deferred.succeed(analyticsEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseAnalytics)),
                  Effect.as(true),
                )
              : Effect.succeed(false),
          flush: Effect.void,
        });

        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(analyticsLayer),
          Layer.provide(NodeServices.layer),
        );
        const services = yield* Layer.build(envLayer);
        const hub = Context.get(services, ProjectHubService.ProjectHubService);
        const config = Context.get(services, ProjectHubConfigService.ProjectHubConfigService);
        const contextBuilder = Context.get(services, ProjectContextBuilder.ProjectContextBuilder);

        expect(contextBuilder.hasEnabledHub(projectId)).toBe(false);

        const bootstrapFiber = yield* Effect.forkChild(
          hub.bootstrapProject({
            projectId,
            bootstrapKey: "r2-bootstrap-cancel-key",
            goal: "Publish cache immediately on SQLite commit",
            createCoordinatorThread: false,
            sourceThreadId: null,
          }),
        );
        yield* Deferred.await(analyticsEntered);
        yield* Fiber.interrupt(bootstrapFiber);
        const exit = yield* Fiber.await(bootstrapFiber);
        expect(Exit.isFailure(exit)).toBe(true);

        // Even though bootstrap was interrupted inside post-commit analytics, SQLite committed
        // and the turn-start cache must already see the Hub as enabled.
        expect((yield* config.get(projectId))?.enabled).toBe(true);
        expect(contextBuilder.hasEnabledHub(projectId)).toBe(true);

        // Replaying the committed receipt with createCoordinatorThread: false also keeps the cache fresh.
        yield* Deferred.succeed(releaseAnalytics, undefined);
        const replayed = yield* hub.bootstrapProject({
          projectId,
          bootstrapKey: "r2-bootstrap-cancel-key",
          goal: "Publish cache immediately on SQLite commit",
          createCoordinatorThread: false,
          sourceThreadId: null,
        });
        expect(replayed.config.enabled).toBe(true);
        expect(contextBuilder.hasEnabledHub(projectId)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
