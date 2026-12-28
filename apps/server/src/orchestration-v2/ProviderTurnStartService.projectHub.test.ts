import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProjectId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectContextBuilder from "../projectHub/ProjectContextBuilder.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
// fs.realpath applies `..` and `.` before following symlinks.
const layerWorktreeLocation = (worktreesDir = managedWorktreesDir) =>
  Layer.mergeAll(
    Path.layer,
    Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(),
  );

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly driver?: "codex" | "claudeAgent" | "antigravity" | "cursor";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  /** The current provider thread already has a native conversation with this id. */
  readonly nativeThreadId?: string;
  /** The server runs on state copied from this environment. */
  readonly copiedFrom?: EnvironmentId;
  /** The provider session is already open in this process, as a shared Codex session can be. */
  readonly sessionLive?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.driver ??
        (input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode")),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef:
      input.nativeThreadId === undefined
        ? null
        : {
            driver: ProviderDriverKind.make(input.driver ?? "codex"),
            nativeId: input.nativeThreadId,
            strength: "strong" as const,
          },
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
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
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn<
    (
      _turn: ProviderAdapter.ProviderAdapterTurnInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>
  >(() => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };
  const open = vi.fn(() =>
    input.sideChat !== undefined
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                ? Effect.succeed({
                    driver: providerThread.driver,
                    providerSession,
                    ensureThread: () => Effect.succeed(providerThread),
                    resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                  } as never)
                : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ runId: targetRunId, events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === targetRunId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      omittedCompletedRuns: false,
      routableSubagents: [],
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getRuntimeRecoveryProjection = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getRuntimeRecoveryProjection"]
  >(() =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(failReadIfRunning, {
          ...projection,
          hasConversation: projection.messages.some(
            (m) =>
              m.role === "user" &&
              (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
          ),
        }),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
        StateOwnership.layerCopiedFrom(input.copiedFrom ?? null),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        BackgroundCompactionService.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending: () => Effect.void,
          setupDone: () => Effect.void,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(input.worktreesDir),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems: () => Effect.succeed([]),
          getThread: () => Effect.succeed(projection.thread),
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          isLive: () => Effect.succeed(input.sessionLive === true),
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
          recordDelegateRole: () => Effect.void,
          getDelegateRole: () => Effect.undefined,
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getRuntimeRecoveryProjection,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

// A queued message whose prompt now belongs to the run at `ordinal`.

// regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
// The filesystem is synchronous so the turn start either reaches the provider or parks on the
// lease before the restore is released; realPath models the symlink alias and missing worktrees.

// regression: #15784 superseded provider startups kept running

const originalEnvironment = EnvironmentId.make("env-original");
effectIt.effect.each([
  { name: "owns its state", copiedFrom: undefined, sessionLive: false, opens: true },
  {
    name: "runs on copied state",
    copiedFrom: originalEnvironment,
    sessionLive: false,
    opens: false,
  },
  {
    name: "runs on copied state with the shared session already live",
    copiedFrom: originalEnvironment,
    sessionLive: true,
    opens: false,
  },
])(
  "resumes a native conversation it did not open only when it $name",
  ({ copiedFrom, sessionLive, opens }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        nativeThreadId: "original-conversation",
        sessionLive,
        ...(copiedFrom === undefined ? {} : { copiedFrom }),
      });

      // This harness's open always fails; only whether start reaches it matters here.
      yield* Effect.exit(harness.start);

      if (opens) {
        expect(harness.open).toHaveBeenCalledWith(
          expect.objectContaining({ initialNativeThreadId: "original-conversation" }),
        );
        return;
      }
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("failed");
      expect(projection.turnItems).toMatchObject([
        { type: "error", title: "Copied state: conversation not resumed" },
      ]);
    }),
);

effectIt.effect("starts a fresh native conversation on copied state", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Start",
      copiedFrom: originalEnvironment,
      sessionLive: true,
    });

    yield* Effect.exit(harness.start);

    expect(harness.open).toHaveBeenCalledWith(
      expect.not.objectContaining({ initialNativeThreadId: expect.anything() }),
    );
  }),
);

const makeStatefulStubContextBuilder = (initialRevision = 7) => {
  let revision = initialRevision;
  const cache = new Map<string, ProjectContextBuilder.MarkInstructionsDeliveredInput>();
  const buildCalls: Array<ProjectContextBuilder.ProjectTurnContextBuildInput> = [];
  const markCalls: Array<ProjectContextBuilder.MarkInstructionsDeliveredInput> = [];
  const clearCalls: Array<ProjectContextBuilder.ClearDeliveredInstructionsInput> = [];
  const keyOf = (threadId: ThreadId, providerThreadId: string) =>
    `${threadId}::${providerThreadId}`;

  const layer = Layer.succeed(
    ProjectContextBuilder.ProjectContextBuilder,
    ProjectContextBuilder.ProjectContextBuilder.of({
      hasEnabledHub: () => true,
      buildTurnContext: () => Effect.succeed(""),
      buildTurnContextWithMeta: (buildInput) =>
        Effect.gen(function* () {
          buildCalls.push(buildInput);
          const sess = buildInput.instructionsSession;
          if (sess !== undefined && sess.nativeThreadId !== null) {
            const key = keyOf(buildInput.threadId, sess.providerThreadId);
            const cached = cache.get(key);
            if (
              cached !== undefined &&
              cached.revision === revision &&
              cached.nativeThreadId === sess.nativeThreadId &&
              cached.lastCompactionId === sess.lastCompactionId
            ) {
              if (yield* sess.isDeliveredRunActive(cached.deliveredRunId)) {
                return {
                  text: `<t3_project_context>\nSTUB_INSTRUCTIONS_REV_${revision}\n</t3_project_context>`,
                  fullInstructionsRevision: null,
                };
              }
              cache.delete(key);
            }
          }
          return {
            text: `<t3_project_context>\nFULL_INSTRUCTIONS_REV_${revision}\n</t3_project_context>`,
            fullInstructionsRevision: revision,
          };
        }),
      markInstructionsDelivered: (markInput) =>
        Effect.sync(() => {
          markCalls.push(markInput);
          cache.set(keyOf(markInput.threadId, markInput.providerThreadId), markInput);
        }),
      clearDeliveredInstructions: (clearInput) =>
        Effect.sync(() => {
          clearCalls.push(clearInput);
          cache.delete(keyOf(clearInput.threadId, clearInput.providerThreadId));
        }),
      attachRuntimeDeps: () => Effect.void,
    }),
  );

  return {
    layer,
    buildCalls,
    markCalls,
    clearCalls,
    setRevision: (next: number) => {
      revision = next;
    },
  };
};

effectIt.effect(
  "ProviderTurnStartService marks Project Hub INSTRUCTIONS.md delivered only after acceptance and passes compaction and delivered-run state",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
      const harness = makeLocalCommandHarness({
        text: "Proceed",
        sideChat: { contextRun: "current" },
      });
      const stub = makeStatefulStubContextBuilder(7);
      const activeRunId = harness.projection().runs.at(-1)!.id;

      // 1. Failed startTurn: must NOT call markInstructionsDelivered.
      harness.startTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: ProviderDriverKind.make("codex"),
            threadId: harness.projection().thread.id,
            providerThreadId: harness.projection().providerThreads[0]!.id,
            runId: activeRunId,
            cause: "temporary rejection",
          }),
        ),
      );
      yield* Effect.exit(
        Effect.gen(function* () {
          yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
            threadId: harness.projection().thread.id,
            runId: activeRunId,
          });
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer))),
      );
      expect(stub.buildCalls).toHaveLength(1);
      expect(stub.buildCalls[0]!.instructionsSession).toMatchObject({
        providerThreadId: harness.projection().providerThreads[0]!.id,
        nativeThreadId: "side-chat-native",
        lastCompactionId: null,
      });
      expect(stub.markCalls).toHaveLength(0);

      // 2. Accepted turn 1: marks delivered with revision 7, lastCompactionId null, and deliveredRunId.
      const baseProj = harness.projection();
      const run1 = {
        ...baseProj.runs.at(-1)!,
        id: RunId.make("run-1"),
        ordinal: 1,
        status: "starting" as const,
      };
      harness.setProjection({
        ...baseProj,
        runs: [run1],
        attempts: baseProj.attempts.map((a) => ({
          ...a,
          runId: run1.id,
          status: "pending" as const,
        })),
        nodes: baseProj.nodes.map((n) => ({ ...n, runId: run1.id, status: "pending" as const })),
        messages: baseProj.messages.map((m) => ({ ...m, runId: run1.id })),
        checkpointScopes: baseProj.checkpointScopes.map((s) => ({ ...s, runId: run1.id })),
        contextHandoffs: baseProj.contextHandoffs.map((h) => ({ ...h, targetRunId: run1.id })),
      });
      yield* Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
          threadId: harness.projection().thread.id,
          runId: run1.id,
        });
      }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));
      expect(stub.markCalls).toHaveLength(1);
      expect(stub.markCalls[0]).toEqual({
        threadId: harness.projection().thread.id,
        providerThreadId: harness.projection().providerThreads[0]!.id,
        nativeThreadId: "side-chat-native",
        revision: 7,
        lastCompactionId: null,
        deliveredRunId: run1.id,
      });

      // 3. Turn 2 with completed run-1: isDeliveredRunActive returns true and emits stub.
      const currentProj = harness.projection();
      const run2 = {
        ...run1,
        id: RunId.make("run-2"),
        ordinal: 2,
        status: "starting" as const,
      };
      harness.setProjection({
        ...currentProj,
        runs: [{ ...run1, status: "completed" as const, completedAt: now }, run2],
        attempts: currentProj.attempts.map((a) => ({
          ...a,
          runId: run2.id,
          status: "pending" as const,
        })),
        nodes: currentProj.nodes.map((n) => ({ ...n, runId: run2.id, status: "pending" as const })),
        messages: currentProj.messages.map((m) => ({ ...m, runId: run2.id })),
        checkpointScopes: currentProj.checkpointScopes.map((s) => ({ ...s, runId: run2.id })),
        contextHandoffs: currentProj.contextHandoffs.map((h) => ({ ...h, targetRunId: run2.id })),
      });
      yield* Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
          threadId: harness.projection().thread.id,
          runId: run2.id,
        });
      }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));
      expect(stub.markCalls).toHaveLength(1);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "STUB_INSTRUCTIONS_REV_7",
      );

      // 4. Compaction item appears: passes lastCompactionId, re-injects full, and marks delivered with new compaction id.
      const compactionId = TurnItemId.make("compaction-item-42");
      const projAfterCompaction = harness.projection();
      const run3 = {
        ...run2,
        id: RunId.make("run-3"),
        ordinal: 3,
        status: "starting" as const,
      };
      harness.setProjection({
        ...projAfterCompaction,
        runs: [
          { ...run1, status: "completed" as const, completedAt: now },
          { ...run2, status: "completed" as const, completedAt: now },
          run3,
        ],
        attempts: projAfterCompaction.attempts.map((a) => ({
          ...a,
          runId: run3.id,
          status: "pending" as const,
        })),
        nodes: projAfterCompaction.nodes.map((n) => ({
          ...n,
          runId: run3.id,
          status: "pending" as const,
        })),
        messages: projAfterCompaction.messages.map((m) => ({ ...m, runId: run3.id })),
        checkpointScopes: projAfterCompaction.checkpointScopes.map((s) => ({
          ...s,
          runId: run3.id,
        })),
        contextHandoffs: projAfterCompaction.contextHandoffs.map((h) => ({
          ...h,
          targetRunId: run3.id,
        })),
        turnItems: [
          {
            id: compactionId,
            threadId: projAfterCompaction.thread.id,
            runId: run1.id,
            nodeId: run3.rootNodeId!,
            providerThreadId: run3.providerThreadId!,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "compaction",
            status: "completed",
            title: null,
            driver: ProviderDriverKind.make("codex"),
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        ],
      });
      yield* Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
          threadId: harness.projection().thread.id,
          runId: run3.id,
        });
      }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));
      expect(stub.buildCalls.at(-1)!.instructionsSession?.lastCompactionId).toBe(compactionId);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_7",
      );
      expect(stub.markCalls).toHaveLength(2);
      expect(stub.markCalls[1]!.lastCompactionId).toBe(compactionId);
      expect(stub.markCalls[1]!.deliveredRunId).toBe(run3.id);
    }),
);

effectIt.effect(
  "partial rollback of the run that delivered rev 2 forces full rev 2 on T3 even while T1 remains completed",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
      const harness = makeLocalCommandHarness({
        text: "Proceed",
        sideChat: { contextRun: "current" },
      });
      const stub = makeStatefulStubContextBuilder(1);
      const baseProj = harness.projection();
      const templateRun = baseProj.runs.at(-1)!;
      const run1 = { ...templateRun, id: RunId.make("rb-run-1"), ordinal: 1 };
      const run2 = { ...templateRun, id: RunId.make("rb-run-2"), ordinal: 2 };
      const run3 = { ...templateRun, id: RunId.make("rb-run-3"), ordinal: 3 };

      const setActiveRun = (
        priorRuns: ReadonlyArray<typeof templateRun>,
        active: typeof templateRun,
      ) => {
        const current = harness.projection();
        harness.setProjection({
          ...current,
          runs: [...priorRuns, { ...active, status: "starting" as const }],
          attempts: current.attempts.map((a) => ({
            ...a,
            runId: active.id,
            status: "pending" as const,
          })),
          nodes: current.nodes.map((n) => ({ ...n, runId: active.id, status: "pending" as const })),
          messages: current.messages.map((m) => ({ ...m, runId: active.id })),
          checkpointScopes: current.checkpointScopes.map((s) => ({ ...s, runId: active.id })),
          contextHandoffs: current.contextHandoffs.map((h) => ({ ...h, targetRunId: active.id })),
        });
      };

      const startRun = (id: RunId) =>
        Effect.gen(function* () {
          yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
            threadId: harness.projection().thread.id,
            runId: id,
          });
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));

      // T1 completes delivering rev 1.
      setActiveRun([], run1);
      yield* startRun(run1.id);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_1",
      );

      // User edits INSTRUCTIONS.md to rev 2; T2 delivers rev 2 and is accepted.
      stub.setRevision(2);
      setActiveRun([{ ...run1, status: "completed" as const, completedAt: now }], run2);
      yield* startRun(run2.id);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_2",
      );
      expect(stub.markCalls.at(-1)?.deliveredRunId).toBe(run2.id);

      // T2 is rolled back while T1 remains completed on the same providerThreadId & nativeThreadId.
      setActiveRun(
        [
          { ...run1, status: "completed" as const, completedAt: now },
          { ...run2, status: "rolled_back" as const, completedAt: now },
        ],
        run3,
      );
      yield* startRun(run3.id);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_2",
      );
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).not.toContain(
        "STUB_INSTRUCTIONS",
      );
      expect(stub.markCalls.at(-1)?.deliveredRunId).toBe(run3.id);
    }),
);

effectIt.effect(
  "post-acceptance prompt drop via loadDroppedInlineHandoffs clears delivered instructions so T3 injects full",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
      const harness = makeLocalCommandHarness({
        text: "Proceed",
        sideChat: { contextRun: "current" },
      });
      const stub = makeStatefulStubContextBuilder(2);
      const baseProj = harness.projection();
      const templateRun = baseProj.runs.at(-1)!;
      const run2 = { ...templateRun, id: RunId.make("drop-run-2"), ordinal: 2 };
      const run3 = { ...templateRun, id: RunId.make("drop-run-3"), ordinal: 3 };

      const setActiveRun = (
        priorRuns: ReadonlyArray<typeof templateRun>,
        active: typeof templateRun,
      ) => {
        const current = harness.projection();
        harness.setProjection({
          ...current,
          runs: [...priorRuns, { ...active, status: "starting" as const }],
          attempts: current.attempts.map((a) => ({
            ...a,
            runId: active.id,
            status: "pending" as const,
          })),
          nodes: current.nodes.map((n) => ({ ...n, runId: active.id, status: "pending" as const })),
          messages: current.messages.map((m) => ({ ...m, runId: active.id })),
          checkpointScopes: current.checkpointScopes.map((s) => ({ ...s, runId: active.id })),
          contextHandoffs: current.contextHandoffs.map((h) => ({ ...h, targetRunId: active.id })),
        });
      };

      const startRun = (id: RunId) =>
        Effect.gen(function* () {
          yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
            threadId: harness.projection().thread.id,
            runId: id,
          });
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));

      // T2 delivers rev 2 and acceptance marks it delivered.
      setActiveRun([], run2);
      yield* startRun(run2.id);
      expect(stub.markCalls).toHaveLength(1);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_2",
      );

      // Terminal reports dropped prompt via loadDroppedInlineHandoffs.
      const loadDropped = harness.startRootRun.mock.calls.at(-1)?.[0]?.loadDroppedInlineHandoffs;
      expect(loadDropped).toBeDefined();
      yield* loadDropped!();
      expect(stub.clearCalls).toHaveLength(1);

      // Even if T2 were still recorded as completed, clearing delivery forces T3 to inject FULL rev 2.
      setActiveRun([{ ...run2, status: "completed" as const, completedAt: now }], run3);
      yield* startRun(run3.id);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_2",
      );
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).not.toContain(
        "STUB_INSTRUCTIONS",
      );
    }),
);

effectIt.effect.each([
  { driver: "claudeAgent" as const, expectsStubOnTurn2: true },
  { driver: "codex" as const, expectsStubOnTurn2: true },
  { driver: "antigravity" as const, expectsStubOnTurn2: false },
  { driver: "cursor" as const, expectsStubOnTurn2: false },
])(
  "driver $driver stubbing follows DRIVERS_REPORTING_ALL_COMPACTIONS allowlist",
  ({ driver, expectsStubOnTurn2 }) =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
      const harness = makeLocalCommandHarness({
        text: "Proceed",
        driver,
        sideChat: { contextRun: "current" },
      });
      const stub = makeStatefulStubContextBuilder(3);
      const baseProj = harness.projection();
      const templateRun = baseProj.runs.at(-1)!;
      const run1 = { ...templateRun, id: RunId.make(`drv-${driver}-1`), ordinal: 1 };
      const run2 = { ...templateRun, id: RunId.make(`drv-${driver}-2`), ordinal: 2 };

      const setActiveRun = (
        priorRuns: ReadonlyArray<typeof templateRun>,
        active: typeof templateRun,
      ) => {
        const current = harness.projection();
        harness.setProjection({
          ...current,
          runs: [...priorRuns, { ...active, status: "starting" as const }],
          attempts: current.attempts.map((a) => ({
            ...a,
            runId: active.id,
            status: "pending" as const,
          })),
          nodes: current.nodes.map((n) => ({ ...n, runId: active.id, status: "pending" as const })),
          messages: current.messages.map((m) => ({ ...m, runId: active.id })),
          checkpointScopes: current.checkpointScopes.map((s) => ({ ...s, runId: active.id })),
          contextHandoffs: current.contextHandoffs.map((h) => ({ ...h, targetRunId: active.id })),
        });
      };

      const startRun = (id: RunId) =>
        Effect.gen(function* () {
          yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
            threadId: harness.projection().thread.id,
            runId: id,
          });
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer, stub.layer)));

      // Turn 1: always injects full.
      setActiveRun([], run1);
      yield* startRun(run1.id);
      expect(harness.startTurn.mock.calls.at(-1)?.[0]?.message.text).toContain(
        "FULL_INSTRUCTIONS_REV_3",
      );

      // Turn 2 on same nativeThreadId with completed T1.
      setActiveRun([{ ...run1, status: "completed" as const, completedAt: now }], run2);
      yield* startRun(run2.id);

      const turn2Text = harness.startTurn.mock.calls.at(-1)?.[0]?.message.text ?? "";
      if (expectsStubOnTurn2) {
        expect(stub.buildCalls.at(-1)?.instructionsSession).toBeDefined();
        expect(stub.markCalls).toHaveLength(1);
        expect(turn2Text).toContain("STUB_INSTRUCTIONS_REV_3");
      } else {
        expect(stub.buildCalls.at(-1)?.instructionsSession).toBeUndefined();
        expect(stub.markCalls).toHaveLength(0);
        expect(turn2Text).toContain("FULL_INSTRUCTIONS_REV_3");
        expect(turn2Text).not.toContain("STUB_INSTRUCTIONS");
      }
    }),
);
