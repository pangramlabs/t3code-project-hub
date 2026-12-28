import {
  CommandId,
  MessageId,
  type ProjectId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Actor,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
  DEFAULT_PROJECT_HUB_MODEL_DEFAULTS,
  type ProjectBoardTask,
  type ProjectHubConfig,
  type ProjectHubRotateCoordinatorResult,
  type ProjectHubWorkerModelPreferences,
  type ProjectInboxEvent,
} from "@t3tools/contracts/projectHub";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { modelSelectionsEqual } from "@t3tools/shared/model";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import {
  contextBoundaryOrdinal,
  isScheduledFreshRun,
} from "../orchestration-v2/contextBoundary.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import {
  type ProjectHubDomainError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import {
  isOpenUserRequestsHeading,
  makeUuidGenerator,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const ROTATION_PROMPT_TAG = "<project_coordinator_session_rotation>";
const INBOX_BATCH_PROMPT_TAG = "<project_inbox_batch>";
const ROTATION_COMMAND_ID_PREFIX = "project-hub-rotation:";
const ROTATION_MESSAGE_ID_PREFIX = "project-hub-rotation-msg:";
const SYNTHETIC_PROMPT_TAGS = [
  ROTATION_PROMPT_TAG,
  INBOX_BATCH_PROMPT_TAG,
  "<project_board_comment>",
  "<project_peer_notice>",
] as const;
const SYNTHETIC_MESSAGE_ID_PREFIXES = [
  ROTATION_MESSAGE_ID_PREFIX,
  "message:project-hub:inbox:",
  "project-hub:worker-comment-msg:",
  "project-hub:peer-msg:",
] as const;
const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const MS_PER_HOUR = 60 * 60_000;
const FAILURE_OUTBOX_PRODUCER = "coordinator-failure";
const FALLBACK_UNAVAILABLE_DEDUPE_PREFIX = "coordinator-fallback-unavailable:";
/** How Outbox alerts that the Coordinator failed are marked: a failed turn, or a fallback it could not switch to. */
export const COORDINATOR_FAILURE_ALERT = {
  idPrefix: `system:${FAILURE_OUTBOX_PRODUCER}:`,
  dedupeKeyPrefix: FALLBACK_UNAVAILABLE_DEDUPE_PREFIX,
} as const;
const SWITCH_TO_FALLBACK_OPTION_ID = "switch_fallback";
const WAIT_OPTION_ID = "wait";
// Older failures predate anything a person could still act on, so they never alert.
const FAILURE_ALERT_LOOKBACK_MS = 24 * MS_PER_HOUR;
const FAILURE_SCAN_RUN_LIMIT = 8;
// Startup also covers failures whose alert never landed; still bounded, run rows only.
const STARTUP_FAILURE_SCAN_RUN_LIMIT = 64;
const MAX_EXTRACTED_MESSAGES = 16;
const MAX_RAW_MESSAGE_CHARS = 1_200;
const MAX_USER_DIRECTIVES = 4;
const MAX_ASSISTANT_DECISIONS = 5;
const MAX_OPEN_FOLLOWUPS = 5;
const MAX_DIRECTIVE_ITEM_CHARS = 220;
const MAX_DECISION_ITEM_CHARS = 260;
const MAX_FOLLOWUP_ITEM_CHARS = 220;
const MAX_CONVERSATION_SUMMARY_CHARS = 2_400;
const MAX_OPEN_USER_REQUESTS_CHARS = 2_400;

const BULLET_PREFIX_PATTERN = /^(?:[-•]|\*(?!\*)|\d+[.)])\s+/;
const DECISION_HEADING_PATTERN =
  /^(?:decisions?(?:\s*(?:&|and)\s*conclusions?)?|conclusions?|resolved|completed|shipped|agreed|summary|outcomes?|verdicts?)$/i;
const OPEN_FOLLOWUP_HEADING_PATTERN =
  /^(?:next(?:\s+step)?s?|todos?|to-?dos?|follow[\s-]?ups?|remaining(?:\s+(?:work|items?|tasks?))?|pending(?:\s+(?:work|items?|tasks?))?|blocked(?:\s+(?:items?|tasks?))?|open\s+(?:item|question|work|issue|task)s?|action\s+items?)$/i;
const DECISION_LINE_PATTERN =
  /^(?:(?:[-•]|\*(?!\*)|\d+[.)])\s*)?(?:decisions?|conclusions?|resolved|completed|shipped|agreed|summary|chosen|implemented|outcome|verdict)\b/i;
const OPEN_FOLLOWUP_LINE_PATTERN =
  /^\s*[-*•]\s*\[\s*\]|\b(?:next(?:\s+step)?s?|todo|follow[\s-]?ups?|remaining|pending|still\s+need(?:s|ed)?|blocked|open\s+(?:item|question|work|issue|task)s?|waiting\s+(?:on|for)|needs?\s+(?:follow[\s-]?up|review|testing|verification))\b/i;

export const rotationCommandId = (attemptId: string): CommandId =>
  CommandId.make(`${ROTATION_COMMAND_ID_PREFIX}${attemptId}`);

export const rotationMessageId = (attemptId: string): MessageId =>
  MessageId.make(`${ROTATION_MESSAGE_ID_PREFIX}${attemptId}`);

const rotationAttemptMarker = (attemptId: string): string =>
  `<!-- rotation-attempt:${attemptId} -->`;

export interface CoordinatorConversationTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt?: string | null;
  readonly createdBy?: OrchestrationV2Actor;
}

export interface CoordinatorSessionStats {
  readonly turnsSinceBoundary: number;
  readonly hasActiveRun: boolean;
  readonly sessionStartedAt: string | null;
  readonly recentMessages?: ReadonlyArray<CoordinatorConversationTurn>;
  readonly completedAttemptRunId?: RunId | null;
  readonly completedAttemptModelSelection?: ModelSelection | null;
  /** Every active run is queued and none is executing, so it may be held (e.g. by a usage limit). */
  readonly onlyQueuedRunsActive?: boolean;
}

export interface CoordinatorFailedRun {
  readonly runId: RunId;
  readonly modelSelection: ModelSelection;
  /** The run's own root failure, never a later run's. */
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly completedAt: string | null;
}

export class CoordinatorSessionRotationPort extends Context.Service<
  CoordinatorSessionRotationPort,
  {
    readonly inspectSession: (input: {
      readonly projectId: ProjectId;
      readonly coordinatorThreadId: ThreadId;
      readonly pendingAttemptId?: string | null;
    }) => Effect.Effect<CoordinatorSessionStats, ProjectHubStorageError>;
    readonly resetSession: (input: {
      readonly projectId: ProjectId;
      readonly coordinatorThreadId: ThreadId;
      readonly handoffPrompt: string;
      readonly attemptId: string;
      /** The fresh session boots on this model; null keeps the thread's. */
      readonly modelSelection: ModelSelection | null;
    }) => Effect.Effect<
      { readonly runId: RunId | null; readonly modelSelection?: ModelSelection | null },
      ProjectHubStorageError
    >;
    /**
     * The Coordinator's failed runs: those named in `runIds`, else those among its newest
     * `latestRunLimit`. A run of another thread is never returned.
     */
    readonly listFailedRuns: (input: {
      readonly coordinatorThreadId: ThreadId;
      readonly runIds?: ReadonlyArray<RunId>;
      readonly latestRunLimit?: number;
      /** Skips runs that completed before this, before their turn items are read. */
      readonly completedSinceMs?: number;
    }) => Effect.Effect<ReadonlyArray<CoordinatorFailedRun>, ProjectHubStorageError>;
    /** The project's fallback model, else the built-in default, when its provider is enabled. */
    readonly resolveFallbackModelSelection: (
      projectId: ProjectId,
    ) => Effect.Effect<ModelSelection | null>;
    /** The project's inherited default model (project override, environment default, else ready Coordinator default). */
    readonly resolveDefaultModelSelection?: (
      projectId: ProjectId,
    ) => Effect.Effect<ModelSelection | null>;
    /** Reads the message that triggered a Coordinator run so human composer switches can be distinguished from system/fallback runs. */
    readonly getRunUserMessage?: (input: {
      readonly coordinatorThreadId: ThreadId;
      readonly userMessageId: MessageId;
    }) => Effect.Effect<
      Pick<
        OrchestrationV2ConversationMessage,
        | "id"
        | "createdBy"
        | "text"
        | "context"
        | "delegatedCompletion"
        | "notification"
        | "scheduledTaskId"
        | "senderThreadId"
        | "linkedSender"
        | "idleCompaction"
        | "workflowScript"
      > | null,
      ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectCoordinatorRotationService/CoordinatorSessionRotationPort") {}

const isRotationBootRun = (
  run: OrchestrationV2Run,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean => {
  if (run.freshContext !== true) return false;
  if (run.userMessageId.startsWith(ROTATION_MESSAGE_ID_PREFIX)) {
    return true;
  }
  for (const item of turnItems) {
    if (item.type !== "user_message") continue;
    if (item.runId === run.id || item.messageId === run.userMessageId) {
      if (item.text.trimStart().startsWith(ROTATION_PROMPT_TAG)) {
        return true;
      }
    }
  }
  return false;
};

const isSyntheticCoordinatorPrompt = (text: string, messageId?: string): boolean => {
  if (
    messageId !== undefined &&
    SYNTHETIC_MESSAGE_ID_PREFIXES.some((prefix) => messageId.startsWith(prefix))
  ) {
    return true;
  }
  const trimmed = text.trimStart();
  return SYNTHETIC_PROMPT_TAGS.some((tag) => trimmed.startsWith(tag));
};

const isGenuineHumanUserMessage = (input: {
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly text: string;
  readonly messageId?: string | undefined;
  readonly context?: Pick<OrchestrationMessageContext, "guest"> | undefined;
  readonly delegatedCompletion?: unknown;
  readonly notification?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly idleCompaction?: unknown;
  readonly workflowScript?: boolean | undefined;
}): boolean => {
  if (input.createdBy !== "user") return false;
  if (
    input.context?.guest !== undefined ||
    input.delegatedCompletion !== undefined ||
    input.notification !== undefined ||
    input.scheduledTaskId !== undefined ||
    input.senderThreadId !== undefined ||
    input.linkedSender !== undefined ||
    input.idleCompaction !== undefined ||
    input.workflowScript === true
  ) {
    return false;
  }
  return !isSyntheticCoordinatorPrompt(input.text, input.messageId);
};

export function extractOpenUserRequestsSection(
  memoryMarkdown: string | null | undefined,
): string | null {
  if (memoryMarkdown == null || memoryMarkdown.trim().length === 0) return null;
  const lines = memoryMarkdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let sectionLevel: number | null = null;
  let sectionHeading = "";
  const collected: Array<string> = [];

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!inFence) {
        if (char !== "`" || !rest.includes("`")) {
          inFence = true;
          fenceChar = char;
          fenceLength = marker.length;
        }
      } else if (fenceChar === char && marker.length >= fenceLength && rest.trim().length === 0) {
        inFence = false;
        fenceChar = null;
        fenceLength = 0;
      }
      if (sectionLevel !== null) {
        collected.push(line);
      }
      continue;
    }

    if (!inFence) {
      const headingMatch = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (headingMatch !== null) {
        const level = headingMatch[1]!.length;
        const headingText = headingMatch[2]!.trim();
        if (sectionLevel === null) {
          if (isOpenUserRequestsHeading(headingText)) {
            sectionLevel = level;
            sectionHeading = headingText;
          }
          continue;
        }
        if (level <= sectionLevel) {
          break;
        }
      }
    }

    if (sectionLevel !== null) {
      collected.push(line);
    }
  }

  if (sectionLevel === null) return null;
  const body = collected.join("\n").trim();
  if (body.length === 0) return null;
  if (body.length <= MAX_OPEN_USER_REQUESTS_CHARS) return body;
  const pointer = `...[truncated] Read the full \`${sectionHeading}\` section in \`MEMORY.md\` before acting.`;
  return `${body.slice(0, MAX_OPEN_USER_REQUESTS_CHARS - pointer.length - 1).trimEnd()}\n${pointer}`;
}

const extractOutgoingConversationTurns = (
  projection: OrchestrationV2ThreadProjection,
  conversationRunIds: ReadonlySet<RunId>,
  boundary: number,
): ReadonlyArray<CoordinatorConversationTurn> => {
  const messages = projection.messages ?? [];
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const seenMessageIds = new Set<string>();
  const orderedFromTurnItems: Array<{
    readonly ordinal: number;
    readonly turn: CoordinatorConversationTurn;
  }> = [];

  for (const item of projection.turnItems) {
    if (item.runId === null || !conversationRunIds.has(item.runId)) continue;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;

    const linkedMessage = messageById.get(item.messageId);
    const resolvedText =
      item.textOmitted === true || item.text.length === 0
        ? (linkedMessage?.text ?? item.text)
        : item.text;
    const trimmed = resolvedText.trim();
    if (trimmed.length === 0) continue;

    seenMessageIds.add(item.messageId);
    if (item.type === "user_message") {
      if (
        !isGenuineHumanUserMessage({
          createdBy: linkedMessage?.createdBy ?? item.createdBy,
          text: trimmed,
          messageId: item.messageId,
          delegatedCompletion: linkedMessage?.delegatedCompletion,
          notification: linkedMessage?.notification,
          scheduledTaskId: linkedMessage?.scheduledTaskId ?? item.scheduledTaskId,
          senderThreadId: linkedMessage?.senderThreadId ?? item.senderThreadId,
          linkedSender: linkedMessage?.linkedSender ?? item.linkedSender,
          idleCompaction: linkedMessage?.idleCompaction ?? item.idleCompaction,
          workflowScript: linkedMessage?.workflowScript ?? item.workflowScript,
        })
      ) {
        continue;
      }
    }

    orderedFromTurnItems.push({
      ordinal: item.ordinal,
      turn: {
        role: item.type === "user_message" ? "user" : "assistant",
        text: trimmed.slice(0, MAX_RAW_MESSAGE_CHARS),
        createdAt:
          linkedMessage?.createdAt !== undefined
            ? DateTime.formatIso(linkedMessage.createdAt)
            : null,
        ...(item.type === "user_message" ? { createdBy: "user" as const } : {}),
      },
    });
  }

  orderedFromTurnItems.sort((a, b) => a.ordinal - b.ordinal);
  const collected: Array<CoordinatorConversationTurn> = orderedFromTurnItems.map(
    (entry) => entry.turn,
  );

  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (seenMessageIds.has(message.id)) continue;
    const belongsToSession =
      message.runId !== null ? conversationRunIds.has(message.runId) : boundary === 0;
    if (!belongsToSession) continue;

    const trimmed = message.text.trim();
    if (trimmed.length === 0) continue;
    if (
      message.role === "user" &&
      !isGenuineHumanUserMessage({
        createdBy: message.createdBy,
        text: trimmed,
        messageId: message.id,
        delegatedCompletion: message.delegatedCompletion,
        notification: message.notification,
        scheduledTaskId: message.scheduledTaskId,
        senderThreadId: message.senderThreadId,
        linkedSender: message.linkedSender,
        idleCompaction: message.idleCompaction,
        workflowScript: message.workflowScript,
      })
    ) {
      continue;
    }

    collected.push({
      role: message.role,
      text: trimmed.slice(0, MAX_RAW_MESSAGE_CHARS),
      createdAt: message.createdAt !== undefined ? DateTime.formatIso(message.createdAt) : null,
      ...(message.role === "user" ? { createdBy: "user" as const } : {}),
    });
  }

  if (collected.length <= MAX_EXTRACTED_MESSAGES) {
    return collected;
  }
  const tailStart = collected.length - MAX_EXTRACTED_MESSAGES;
  const tail = collected.slice(tailStart);
  const tailUserCount = tail.filter((turn) => turn.role === "user").length;
  if (tailUserCount >= MAX_USER_DIRECTIVES) {
    return tail;
  }
  const earlierUsers = collected
    .slice(0, tailStart)
    .filter((turn) => turn.role === "user")
    .slice(-(MAX_USER_DIRECTIVES - tailUserCount));
  if (earlierUsers.length === 0) {
    return tail;
  }
  return [...earlierUsers, ...tail.slice(earlierUsers.length)];
};

export const layerDefaultCoordinatorSessionRotationPort = Layer.effect(
  CoordinatorSessionRotationPort,
  Effect.gen(function* () {
    const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const threadManagementOpt = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const serverSettingsOpt = yield* Effect.serviceOption(ServerSettingsService);
    const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
    const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

    return CoordinatorSessionRotationPort.of({
      inspectSession: Effect.fn("CoordinatorSessionRotationPort.inspectSession")(function* (input) {
        if (Option.isNone(projectionStoreOpt)) {
          return {
            turnsSinceBoundary: 0,
            hasActiveRun: false,
            sessionStartedAt: null,
            recentMessages: [],
            completedAttemptRunId: null,
          };
        }
        const projectionStore = projectionStoreOpt.value;
        const shell = yield* projectionStore
          .getThreadShell(input.coordinatorThreadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "coordinator.inspectShell", cause }),
            ),
          );
        if (shell === null || shell.deletedAt !== null) {
          return {
            turnsSinceBoundary: 0,
            hasActiveRun: false,
            sessionStartedAt: null,
            recentMessages: [],
            completedAttemptRunId: null,
          };
        }

        const projection = yield* projectionStore
          .getThreadProjection(input.coordinatorThreadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "coordinator.inspectProjection", cause }),
            ),
          );

        const activeRuns = projection.runs.filter((run) => ACTIVE_RUN_STATUSES.has(run.status));
        const hasActiveRun = shell.activeRunId !== null || activeRuns.length > 0;
        const onlyQueuedRunsActive =
          shell.activeRunId === null &&
          activeRuns.length > 0 &&
          activeRuns.every((run) => run.status === "queued");
        const boundary = contextBoundaryOrdinal(projection);
        const messagesById = new Map(
          projection.messages.map((message) => [message.id, message] as const),
        );
        let latestQueuedFreshRun: OrchestrationV2Run | undefined;
        for (const run of projection.runs) {
          const isQueuedScheduled =
            run.userMessageId !== null &&
            messagesById.get(run.userMessageId)?.scheduledTaskId !== undefined;
          if (
            run.freshContext === true &&
            run.status === "queued" &&
            run.ordinal > boundary &&
            !isQueuedScheduled &&
            !isScheduledFreshRun(run, projection.turnItems) &&
            (latestQueuedFreshRun === undefined || run.ordinal > latestQueuedFreshRun.ordinal)
          ) {
            latestQueuedFreshRun = run;
          }
        }
        const postBoundaryRuns =
          latestQueuedFreshRun !== undefined
            ? []
            : projection.runs.filter(
                (run) =>
                  run.ordinal >= boundary &&
                  run.status !== "queued" &&
                  run.status !== "cancelled" &&
                  run.status !== "rolled_back",
              );
        const sessionRuns = postBoundaryRuns.filter(
          (run) => !isRotationBootRun(run, projection.turnItems),
        );
        // Include rotation boot runs when extracting conversation turns so user steering
        // and assistant decisions produced on the boot run are preserved (the synthetic
        // rotation prompt itself is filtered out in extractOutgoingConversationTurns).
        const conversationRunIds = new Set(postBoundaryRuns.map((run) => run.id));
        const boundaryRun =
          boundary > 0
            ? projection.runs.find((run) => run.ordinal === boundary)
            : (sessionRuns[0] ?? projection.runs[0]);
        const sessionStartedAt =
          latestQueuedFreshRun !== undefined
            ? DateTime.formatIso(latestQueuedFreshRun.requestedAt)
            : boundaryRun !== undefined
              ? DateTime.formatIso(boundaryRun.startedAt ?? boundaryRun.requestedAt)
              : DateTime.formatIso(projection.thread.createdAt);

        const pendingMessageId =
          input.pendingAttemptId != null && input.pendingAttemptId.trim().length > 0
            ? rotationMessageId(input.pendingAttemptId.trim())
            : null;
        const completedAttemptRun =
          pendingMessageId === null
            ? undefined
            : projection.runs.find(
                (run) =>
                  run.userMessageId === pendingMessageId &&
                  run.status !== "cancelled" &&
                  run.status !== "rolled_back",
              );

        return {
          turnsSinceBoundary: sessionRuns.length,
          hasActiveRun,
          onlyQueuedRunsActive,
          sessionStartedAt,
          recentMessages:
            latestQueuedFreshRun !== undefined
              ? []
              : extractOutgoingConversationTurns(projection, conversationRunIds, boundary),
          completedAttemptRunId: completedAttemptRun?.id ?? null,
          completedAttemptModelSelection: completedAttemptRun?.modelSelection ?? null,
        };
      }),

      resetSession: Effect.fn("CoordinatorSessionRotationPort.resetSession")(function* (input) {
        if (Option.isNone(threadManagementOpt)) {
          return { runId: null };
        }
        // `freshContext: true` with `mode: "queue"` cleanly detaches the previous provider
        // session without steering or interrupting an in-flight turn. Deterministic command/message
        // IDs derived from `attemptId` ensure retries replay the Orchestrator receipt idempotently.
        const sent = yield* threadManagementOpt.value
          .sendToThread({
            projectId: input.projectId,
            commandId: rotationCommandId(input.attemptId),
            threadId: input.coordinatorThreadId,
            messageId: rotationMessageId(input.attemptId),
            text: input.handoffPrompt,
            attachments: [],
            ...(input.modelSelection === null ? {} : { modelSelection: input.modelSelection }),
            mode: "queue",
            freshContext: true,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "coordinator.resetSession", cause }),
            ),
          );
        return { runId: sent.run.id, modelSelection: sent.run.modelSelection };
      }),

      listFailedRuns: Effect.fn("CoordinatorSessionRotationPort.listFailedRuns")(function* (input) {
        if (Option.isNone(projectionStoreOpt)) return [];
        const projectionStore = projectionStoreOpt.value;
        const readError = (cause: unknown) =>
          new ProjectHubStorageError({ operation: "coordinator.listFailedRuns", cause });
        const latest = yield* projectionStore
          .getThreadRecords(
            input.coordinatorThreadId,
            ["runs"],
            input.runIds !== undefined
              ? { runIds: input.runIds }
              : { latestRunLimit: input.latestRunLimit ?? FAILURE_SCAN_RUN_LIMIT },
          )
          .pipe(Effect.mapError(readError));
        const sinceMs = input.completedSinceMs ?? null;
        const failedRuns = latest.runs.filter(
          (run) =>
            run.status === "failed" &&
            (sinceMs === null ||
              (run.completedAt !== null && DateTime.toEpochMillis(run.completedAt) >= sinceMs)),
        );
        if (failedRuns.length === 0) return [];
        const records = yield* projectionStore
          .getThreadRecords(input.coordinatorThreadId, ["turnItems"], {
            turnItemRunIds: failedRuns.map((run) => run.id),
            turnItemTypes: ["error"],
          })
          .pipe(Effect.mapError(readError));
        return failedRuns.map((run) => ({
          runId: run.id,
          modelSelection: run.modelSelection,
          failure: latestRootProviderFailure(run, records.turnItems),
          completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
        }));
      }),

      resolveFallbackModelSelection: Effect.fn(
        "CoordinatorSessionRotationPort.resolveFallbackModelSelection",
      )(function* (projectId) {
        const settings = Option.isNone(serverSettingsOpt)
          ? null
          : yield* serverSettingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null));
        const configured =
          settings === null
            ? null
            : resolveProjectSettings(settings, projectId).settings.fallbackModelSelection;
        for (const candidate of [configured, DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL]) {
          if (candidate === null) continue;
          const enabled = Option.isNone(threadManagementOpt)
            ? true
            : yield* threadManagementOpt.value.isProviderInstanceEnabledForProject({
                projectId,
                instanceId: candidate.instanceId,
              });
          if (enabled) return candidate;
        }
        return null;
      }),

      resolveDefaultModelSelection: Effect.fn(
        "CoordinatorSessionRotationPort.resolveDefaultModelSelection",
      )(function* (projectId) {
        const settings = Option.isNone(serverSettingsOpt)
          ? null
          : yield* serverSettingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null));
        const project = Option.isNone(projectServiceOpt)
          ? null
          : Option.getOrNull(
              yield* projectServiceOpt.value
                .getById(projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
        const configuredDefault =
          settings !== null
            ? resolveProjectSettings(settings, projectId, project).settings.defaultModelSelection
            : (project?.defaultModelSelection ?? null);
        if (configuredDefault !== null) {
          const enabled = Option.isNone(threadManagementOpt)
            ? true
            : yield* threadManagementOpt.value.isProviderInstanceEnabledForProject({
                projectId,
                instanceId: configuredDefault.instanceId,
              });
          if (enabled) return configuredDefault;
        }
        if (Option.isSome(providerRegistryOpt)) {
          const providers = yield* providerRegistryOpt.value.getProviders.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProvider>),
          );
          const isReadyAndEnabled = Effect.fn("CoordinatorSessionRotationPort.isReadyAndEnabled")(
            function* (selection: ModelSelection) {
              const ready = providers.some(
                (p) =>
                  p.instanceId === selection.instanceId &&
                  p.enabled &&
                  p.status === "ready" &&
                  p.models.some((m) => m.slug === selection.model),
              );
              if (!ready) return false;
              return Option.isNone(threadManagementOpt)
                ? true
                : yield* threadManagementOpt.value.isProviderInstanceEnabledForProject({
                    projectId,
                    instanceId: selection.instanceId,
                  });
            },
          );
          if (yield* isReadyAndEnabled(DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator)) {
            return DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator;
          }
          for (const provider of providers) {
            if (!provider.enabled || provider.status !== "ready" || provider.models.length === 0) {
              continue;
            }
            const firstModel = provider.models[0];
            if (firstModel === undefined) continue;
            const candidate: ModelSelection = {
              instanceId: provider.instanceId,
              model: firstModel.slug,
            };
            const enabled = Option.isNone(threadManagementOpt)
              ? true
              : yield* threadManagementOpt.value.isProviderInstanceEnabledForProject({
                  projectId,
                  instanceId: candidate.instanceId,
                });
            if (enabled) return candidate;
          }
        }
        return null;
      }),

      getRunUserMessage: Effect.fn("CoordinatorSessionRotationPort.getRunUserMessage")(
        function* (input) {
          if (Option.isNone(projectionStoreOpt)) return null;
          const messages = yield* projectionStoreOpt.value
            .getMessagesById(input.coordinatorThreadId, [input.userMessageId])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "coordinator.getRunUserMessage", cause }),
              ),
            );
          return messages.get(input.userMessageId) ?? null;
        },
      ),
    });
  }),
);

type RotationTrigger = ProjectHubConfigService.PendingCoordinatorRotationAttempt["trigger"];

const describeModel = (selection: ModelSelection): string =>
  `${selection.instanceId}/${selection.model}`;

const sameModel = (left: ModelSelection | null, right: ModelSelection | null): boolean =>
  left === null || right === null ? left === right : modelSelectionsEqual(left, right);

/**
 * Why the Coordinator's session is on the wrong model, or null when it matches the Hub config.
 * A fallback session matches while the config still names the model it replaced.
 */
const sessionModelDrift = (
  config: ProjectHubConfig,
  state: ProjectHubConfigService.CoordinatorSessionState,
): { readonly trigger: "model_change" | "fallback"; readonly reason: string } | null => {
  if (state.fallbackRequest !== null) {
    return { trigger: "fallback", reason: state.fallbackRequest.reason };
  }
  const configured = config.coordinatorModelSelection;
  const session = state.session;
  if (session === null) return null;
  if (configured === null) {
    if (session.exitFallbackToDefault === true) {
      return {
        trigger: "model_change",
        reason: "Coordinator model cleared to inherit project default.",
      };
    }
    return null;
  }
  const current = session.fallbackFor ?? session.model;
  if (current !== null && modelSelectionsEqual(current, configured)) return null;
  return {
    trigger: "model_change",
    reason: `Coordinator model changed to ${describeModel(configured)}.`,
  };
};

interface RotationEvaluation {
  readonly shouldRotate: boolean;
  readonly trigger: RotationTrigger | null;
  readonly reason: string;
}

export function evaluateRotationThreshold(input: {
  readonly config: ProjectHubConfig;
  readonly stats: CoordinatorSessionStats;
  readonly nowIso: string;
  readonly deferredReason?: string | null;
}): RotationEvaluation {
  if (input.deferredReason != null && input.deferredReason.trim().length > 0) {
    return {
      shouldRotate: true,
      trigger: "manual",
      reason: input.deferredReason.trim(),
    };
  }
  if (
    !input.config.enabled ||
    input.config.coordinatorThreadId === null ||
    !input.config.rotationConfig.enabled
  ) {
    return {
      shouldRotate: false,
      trigger: null,
      reason: "Automatic rotation disabled or coordinator thread unavailable.",
    };
  }

  const { maxTurnsBeforeRotate, maxHoursBeforeRotate, lastRotatedAt } = input.config.rotationConfig;
  if (input.stats.turnsSinceBoundary >= maxTurnsBeforeRotate) {
    return {
      shouldRotate: true,
      trigger: "max_turns",
      reason: `Turn threshold reached (${input.stats.turnsSinceBoundary}/${maxTurnsBeforeRotate} turns).`,
    };
  }

  // Only rotate on age once at least one turn has occurred in the current session,
  // so idle threads do not cycle empty sessions on every interval. Use the newest valid
  // timestamp among lastRotatedAt and the live Orchestrator context boundary so a manual
  // /clear resets the age clock cleanly.
  if (input.stats.turnsSinceBoundary > 0) {
    const nowMs = parseIsoEpochMs(input.nowIso);
    const candidateStarts: number[] = [];
    if (lastRotatedAt !== null) {
      const rotatedMs = parseIsoEpochMs(lastRotatedAt);
      if (rotatedMs !== null) candidateStarts.push(rotatedMs);
    }
    if (input.stats.sessionStartedAt !== null) {
      const boundaryMs = parseIsoEpochMs(input.stats.sessionStartedAt);
      if (boundaryMs !== null) candidateStarts.push(boundaryMs);
    }
    const refMs =
      candidateStarts.length > 0
        ? Math.max(...candidateStarts)
        : parseIsoEpochMs(input.config.createdAt);

    if (nowMs !== null && refMs !== null) {
      const elapsedMs = nowMs - refMs;
      const maxAgeMs = maxHoursBeforeRotate * MS_PER_HOUR;
      if (elapsedMs >= maxAgeMs) {
        const elapsedHours = Math.floor(elapsedMs / MS_PER_HOUR);
        return {
          shouldRotate: true,
          trigger: "max_age",
          reason: `Session age threshold reached (${elapsedHours}h/${maxHoursBeforeRotate}h).`,
        };
      }
    }
  }

  return {
    shouldRotate: false,
    trigger: null,
    reason: "Within rotation thresholds.",
  };
}

function formatTaskList(tasks: ReadonlyArray<ProjectBoardTask>, limit: number): string {
  if (tasks.length === 0) return "none";
  const shown = tasks
    .slice(0, limit)
    .map((task) => `#${task.seq} ${task.title}`)
    .join("; ");
  const overflow = tasks.length - Math.min(tasks.length, limit);
  return overflow > 0 ? `${shown} (+${overflow} more)` : shown;
}

function normalizeInlineText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isBulletLine(trimmed: string): boolean {
  return BULLET_PREFIX_PATTERN.test(trimmed);
}

function stripBulletPrefix(trimmed: string): string {
  return trimmed.replace(BULLET_PREFIX_PATTERN, "").trim();
}

function stripHeadingDecorators(trimmed: string): string {
  return trimmed
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[*_]+|[*_]+$/g, "")
    .replace(/:$/, "")
    .replace(/^[*_]+|[*_]+$/g, "")
    .trim();
}

function isStructuralHeading(trimmed: string): boolean {
  if (trimmed.length === 0 || isBulletLine(trimmed)) return false;
  if (/^#{1,6}\s+\S/.test(trimmed)) return true;
  return /^[*_]{0,2}[^*_:\n]+:[*_]{0,2}$/.test(trimmed);
}

function isRecognizedSectionHeading(candidate: string): boolean {
  return DECISION_HEADING_PATTERN.test(candidate) || OPEN_FOLLOWUP_HEADING_PATTERN.test(candidate);
}

function extractInlineSectionPrefix(trimmed: string): string | null {
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return null;
  const prefix = stripHeadingDecorators(trimmed.slice(0, colonIdx));
  return prefix.length > 0 ? prefix : null;
}

function extractConversationSectionItems(
  text: string,
  headingPattern: RegExp,
  linePattern: RegExp,
): ReadonlyArray<string> {
  const results: Array<string> = [];
  let collectingSection = false;
  let collectedInSection = false;
  let sawBlankAfterContent = false;
  let activeItemIndex: number | null = null;
  let standaloneItemIndex: number | null = null;

  const closeSection = () => {
    collectingSection = false;
    collectedInSection = false;
    sawBlankAfterContent = false;
    activeItemIndex = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (collectingSection && collectedInSection) {
        sawBlankAfterContent = true;
      }
      standaloneItemIndex = null;
      continue;
    }

    const isIndented = rawLine.length > rawLine.trimStart().length;
    const bullet = isBulletLine(trimmed);
    const isMarkdownHeading = /^#{1,6}\s+\S/.test(trimmed);
    const headingCandidate = !bullet ? stripHeadingDecorators(trimmed) : "";
    const structuralHeading = isMarkdownHeading || (!isIndented && isStructuralHeading(trimmed));
    const isExactBareHeading =
      !bullet &&
      !isIndented &&
      headingCandidate.length > 0 &&
      headingPattern.test(headingCandidate);
    const isMatchingStructuralHeading =
      structuralHeading &&
      headingCandidate.length > 0 &&
      (headingPattern.test(headingCandidate) || linePattern.test(headingCandidate));
    const isOtherRecognizedHeading =
      !bullet &&
      !isIndented &&
      headingCandidate.length > 0 &&
      !headingPattern.test(headingCandidate) &&
      isRecognizedSectionHeading(headingCandidate);

    if (isExactBareHeading || isMatchingStructuralHeading) {
      collectingSection = true;
      collectedInSection = false;
      sawBlankAfterContent = false;
      activeItemIndex = null;
      standaloneItemIndex = null;
      continue;
    }

    if (structuralHeading || isOtherRecognizedHeading) {
      closeSection();
      standaloneItemIndex = null;
      continue;
    }

    if (collectingSection) {
      if (bullet) {
        const content = stripBulletPrefix(trimmed);
        if (content.length > 0) {
          results.push(content);
          activeItemIndex = results.length - 1;
          collectedInSection = true;
          sawBlankAfterContent = false;
        }
        continue;
      }

      if (isIndented && activeItemIndex !== null) {
        results[activeItemIndex] = `${results[activeItemIndex]} ${trimmed}`;
        sawBlankAfterContent = false;
        continue;
      }

      const inlinePrefix = !isIndented ? extractInlineSectionPrefix(trimmed) : null;
      if (
        sawBlankAfterContent ||
        (inlinePrefix !== null && isRecognizedSectionHeading(inlinePrefix))
      ) {
        closeSection();
      } else if (activeItemIndex !== null) {
        results[activeItemIndex] = `${results[activeItemIndex]} ${trimmed}`;
        continue;
      } else {
        results.push(trimmed);
        activeItemIndex = results.length - 1;
        collectedInSection = true;
        sawBlankAfterContent = false;
        continue;
      }
    }

    if (isIndented && !bullet && standaloneItemIndex !== null) {
      results[standaloneItemIndex] = `${results[standaloneItemIndex]} ${trimmed}`;
      continue;
    }

    standaloneItemIndex = null;
    if (linePattern.test(trimmed)) {
      const content = bullet ? stripBulletPrefix(trimmed) : trimmed;
      if (content.length > 0) {
        results.push(content);
        standaloneItemIndex = results.length - 1;
      }
    }
  }

  return results;
}

function collectNewestUnique(
  candidatesInOrder: ReadonlyArray<string>,
  maxChars: number,
  limit: number,
): ReadonlyArray<string> {
  const collected: Array<string> = [];
  const seen = new Set<string>();
  for (
    let index = candidatesInOrder.length - 1;
    index >= 0 && collected.length < limit;
    index -= 1
  ) {
    const normalized = normalizeInlineText(candidatesInOrder[index]!, maxChars);
    if (normalized.length === 0) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    collected.push(normalized);
  }
  collected.reverse();
  return collected;
}

function isHumanConversationTurn(turn: CoordinatorConversationTurn): boolean {
  if (turn.role !== "user") return false;
  if (turn.createdBy !== undefined && turn.createdBy !== "user") return false;
  return !isSyntheticCoordinatorPrompt(turn.text);
}

function collectHumanUserDirectives(
  recentMessages: ReadonlyArray<CoordinatorConversationTurn>,
): ReadonlyArray<string> {
  const userCandidates: Array<string> = [];
  for (const turn of recentMessages) {
    if (isHumanConversationTurn(turn)) {
      userCandidates.push(turn.text);
    }
  }
  return collectNewestUnique(userCandidates, MAX_DIRECTIVE_ITEM_CHARS, MAX_USER_DIRECTIVES);
}

function formatOutgoingConversationSummary(
  recentMessages: ReadonlyArray<CoordinatorConversationTurn>,
): ReadonlyArray<string> {
  if (recentMessages.length === 0) return [];

  const userCandidates: Array<string> = [];
  const decisionCandidates: Array<string> = [];
  const followUpCandidates: Array<string> = [];

  for (const turn of recentMessages) {
    if (turn.role === "user") {
      if (!isHumanConversationTurn(turn)) {
        continue;
      }
      userCandidates.push(turn.text);
    } else {
      const explicitDecisionLines = extractConversationSectionItems(
        turn.text,
        DECISION_HEADING_PATTERN,
        DECISION_LINE_PATTERN,
      );
      if (explicitDecisionLines.length > 0) {
        decisionCandidates.push(...explicitDecisionLines);
      } else {
        decisionCandidates.push(turn.text);
      }
    }

    const followUpLines = extractConversationSectionItems(
      turn.text,
      OPEN_FOLLOWUP_HEADING_PATTERN,
      OPEN_FOLLOWUP_LINE_PATTERN,
    );
    if (followUpLines.length > 0) {
      followUpCandidates.push(...followUpLines);
    }
  }

  const userDirectives = collectNewestUnique(
    userCandidates,
    MAX_DIRECTIVE_ITEM_CHARS,
    MAX_USER_DIRECTIVES,
  );
  const assistantDecisions = collectNewestUnique(
    decisionCandidates,
    MAX_DECISION_ITEM_CHARS,
    MAX_ASSISTANT_DECISIONS,
  );
  const openFollowUps = collectNewestUnique(
    followUpCandidates,
    MAX_FOLLOWUP_ITEM_CHARS,
    MAX_OPEN_FOLLOWUPS,
  );

  if (
    userDirectives.length === 0 &&
    assistantDecisions.length === 0 &&
    openFollowUps.length === 0
  ) {
    return [];
  }

  const sections: Array<{ readonly heading: string; readonly items: ReadonlyArray<string> }> = [
    { heading: "#### Recent User Directives", items: userDirectives },
    { heading: "#### Assistant Decisions & Conclusions", items: assistantDecisions },
    { heading: "#### Open Follow-Ups", items: openFollowUps },
  ];

  const output: Array<string> = ["", "### Outgoing Session Context"];
  let usedChars = output.join("\n").length;

  for (const section of sections) {
    if (section.items.length === 0) continue;
    const headingLine = section.heading;
    if (usedChars + headingLine.length + 1 >= MAX_CONVERSATION_SUMMARY_CHARS) break;

    const sectionBullets: Array<string> = [];
    let sectionChars = headingLine.length + 1;
    // Budget newest-first so long older items never crowd out the latest directive/decision/follow-up.
    for (let index = section.items.length - 1; index >= 0; index -= 1) {
      const item = section.items[index]!;
      const bullet = `- ${item}`;
      if (usedChars + sectionChars + bullet.length + 1 > MAX_CONVERSATION_SUMMARY_CHARS) {
        if (sectionBullets.length === 0) {
          const remaining = MAX_CONVERSATION_SUMMARY_CHARS - (usedChars + sectionChars) - 3;
          if (remaining >= 24) {
            const clipped = `- ${normalizeInlineText(item, remaining)}`;
            sectionBullets.push(clipped);
            sectionChars += clipped.length + 1;
          }
        }
        break;
      }
      sectionBullets.push(bullet);
      sectionChars += bullet.length + 1;
    }

    if (sectionBullets.length > 0) {
      sectionBullets.reverse();
      output.push(headingLine, ...sectionBullets);
      usedChars += sectionChars;
    }
  }

  return output.length > 2 ? output : [];
}

function formatEpisodicCheckpoint(input: {
  readonly attemptId: string;
  readonly timestampIso: string;
  readonly trigger: RotationTrigger;
  readonly reason: string;
  readonly rotationNumber: number;
  readonly stats: CoordinatorSessionStats;
  readonly readyTasks: ReadonlyArray<ProjectBoardTask>;
  readonly claimedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly blockedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly inReviewTasks: ReadonlyArray<ProjectBoardTask>;
  readonly recentInbox: ReadonlyArray<ProjectInboxEvent>;
  readonly pendingInboxCount: number;
}): string {
  const lines = [
    `## Coordinator Session Rotation (${input.timestampIso})`,
    rotationAttemptMarker(input.attemptId),
    "",
    `- **Trigger:** ${input.trigger}`,
    `- **Reason:** ${input.reason}`,
    `- **Rotation #:** ${input.rotationNumber}`,
    `- **Session turns before reset:** ${input.stats.turnsSinceBoundary}`,
    `- **Board state:** ${input.readyTasks.length} ready | ${input.claimedTasks.length} claimed | ${input.blockedTasks.length} blocked | ${input.inReviewTasks.length} in review`,
    `- **Pending inbox events preserved:** ${input.pendingInboxCount}`,
    "",
    "### Active Board Snapshot",
    `- **Claimed:** ${formatTaskList(input.claimedTasks, 8)}`,
    `- **Ready:** ${formatTaskList(input.readyTasks, 8)}`,
    `- **Blocked:** ${formatTaskList(input.blockedTasks, 6)}`,
    `- **In review (not on trunk yet):** ${formatTaskList(input.inReviewTasks, 6)}`,
  ];

  const conversationLines = formatOutgoingConversationSummary(input.stats.recentMessages ?? []);
  if (conversationLines.length > 0) {
    lines.push(...conversationLines);
  }

  if (input.recentInbox.length > 0) {
    lines.push("", "### Recent Inbox Events");
    for (const event of input.recentInbox.slice(0, 8)) {
      const source = event.sourceId ? `${event.sourceType}:${event.sourceId}` : event.sourceType;
      lines.push(`- [${event.status}] \`${event.kind}\` (${source}, at ${event.createdAt})`);
    }
  }

  return lines.join("\n");
}

const MAX_WORKER_PREF_ENTRY_CHARS = 160;

function formatRotationWorkerPrefSelection(selection: ModelSelection): string {
  const sanitize = (raw: string) =>
    raw
      .replace(/<\/?project_coordinator_session_rotation>/gi, "")
      .replace(/[`\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
      .trim();
  const base = `${sanitize(selection.instanceId)}/${sanitize(selection.model)}`;
  const optionParts = (selection.options ?? [])
    .filter(
      (option) =>
        typeof option.id === "string" &&
        option.id.length > 0 &&
        (typeof option.value === "string" || typeof option.value === "boolean"),
    )
    .map((option) => `${sanitize(option.id)}=${sanitize(String(option.value))}`);
  const full = optionParts.length > 0 ? `${base} (${optionParts.join(", ")})` : base;
  return full.length <= MAX_WORKER_PREF_ENTRY_CHARS
    ? full
    : `${full.slice(0, MAX_WORKER_PREF_ENTRY_CHARS - 1).trimEnd()}…`;
}

function formatRotationWorkerPreferencesLine(
  prefs: ProjectHubWorkerModelPreferences | undefined,
): string | null {
  if (prefs === undefined) return null;
  const parts: Array<string> = [];
  if (prefs.implementation !== null) {
    parts.push(
      `default/implementation=\`${formatRotationWorkerPrefSelection(prefs.implementation)}\``,
    );
  }
  if (prefs.review !== null) {
    parts.push(`review=\`${formatRotationWorkerPrefSelection(prefs.review)}\``);
  }
  if (parts.length === 0) return null;
  return `Worker model defaults (auto-applied by \`delegate_task\` \`role\`; omit \`target\` unless overriding): ${parts.join("; ")}.`;
}

function formatHandoffPrompt(input: {
  readonly trigger: RotationTrigger;
  readonly reason: string;
  readonly rotationNumber: number;
  readonly checkpointRelPath: string;
  readonly readyCount: number;
  readonly claimedCount: number;
  readonly blockedCount: number;
  readonly pendingInboxCount: number;
  readonly pinnedOpenUserRequests?: string | null;
  readonly recentHumanDirectives?: ReadonlyArray<string>;
  readonly workerModelPreferences?: ProjectHubWorkerModelPreferences | undefined;
}): string {
  const inboxNote =
    input.pendingInboxCount > 0
      ? `${input.pendingInboxCount} pending inbox event${input.pendingInboxCount === 1 ? "" : "s"} remain queued and will be delivered into this fresh session next.`
      : "No pending inbox events are queued right now; acknowledge briefly and remain idle until the next event.";
  const workerPrefsLine = formatRotationWorkerPreferencesLine(input.workerModelPreferences);
  const pinnedSection = input.pinnedOpenUserRequests?.trim() ?? "";
  const humanDirectives = input.recentHumanDirectives ?? [];
  const openUserRequestsLines: Array<string> = [];
  if (pinnedSection.length > 0) {
    openUserRequestsLines.push("", "## Open User Requests", pinnedSection);
    const normalizedPinned = pinnedSection.toLowerCase();
    const unsavedDirectives = humanDirectives.filter(
      (directive) => !normalizedPinned.includes(directive.toLowerCase()),
    );
    if (unsavedDirectives.length > 0) {
      openUserRequestsLines.push(
        "",
        "### Recent Human Directives (not yet recorded in MEMORY.md)",
        ...unsavedDirectives.map((directive) => `- ${directive}`),
      );
    }
  } else if (humanDirectives.length > 0) {
    openUserRequestsLines.push(
      "",
      "## Open User Requests",
      ...humanDirectives.map((directive) => `- ${directive}`),
    );
  }
  return [
    ROTATION_PROMPT_TAG,
    `Your Coordinator session has rotated to a fresh context boundary (rotation #${input.rotationNumber}, trigger: ${input.trigger}, reason: ${input.reason}).`,
    `Pre-rotation checkpoint saved to \`${input.checkpointRelPath}\`.`,
    `Re-anchor from \`<t3_project_context>\`, \`MEMORY.md\`, and the active Project Board (${input.readyCount} ready, ${input.claimedCount} claimed, ${input.blockedCount} blocked).`,
    'Coordinator charter (overrides generic "Ordinary coding tasks need no T3 tools" guidance): track multi-step work, spikes, and investigations as `project_board` tasks and delegate to worktree workers via `delegate_task` rather than running them inline.',
    ...(workerPrefsLine === null ? [] : [workerPrefsLine]),
    ...openUserRequestsLines,
    inboxNote,
    "</project_coordinator_session_rotation>",
  ].join("\n");
}

export interface SweptProjectRotation {
  readonly projectId: ProjectId;
  readonly result: ProjectHubRotateCoordinatorResult;
}

export class ProjectCoordinatorRotationService extends Context.Service<
  ProjectCoordinatorRotationService,
  {
    readonly withProjectLock: <A, E, R>(
      projectId: ProjectId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly rotateCoordinator: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<ProjectHubRotateCoordinatorResult, ProjectHubDomainError>;
    readonly maybeRotateUnlocked: (
      projectId: ProjectId,
      overrideNowIso?: string,
    ) => Effect.Effect<ProjectHubRotateCoordinatorResult | null, ProjectHubDomainError>;
    readonly maybeRotateProject: (
      projectId: ProjectId,
      overrideNowIso?: string,
    ) => Effect.Effect<ProjectHubRotateCoordinatorResult | null, ProjectHubDomainError>;
    readonly sweepDueRotations: (
      overrideNowIso?: string,
    ) => Effect.Effect<ReadonlyArray<SweptProjectRotation>>;
    /**
     * Publishes one urgent Outbox alert per recent failed Coordinator run that lacks one. Alerts
     * are durable per run, so repeating this (each settle, each startup) never duplicates them.
     */
    readonly alertCoordinatorFailures: (
      projectId: ProjectId,
      input?: {
        /** A run that just failed; it alerts even when newer runs push it out of the scan. */
        readonly failedRunId?: RunId | undefined;
        readonly startup?: boolean | undefined;
      },
    ) => Effect.Effect<void>;
    /**
     * Applies the user's answers to failure alerts, under the project lock: "Switch to fallback
     * model" requests a fallback session, "Wait" withdraws a request not yet booted. The answers
     * are consumed so they never wake the Coordinator on the model that just failed.
     */
    readonly applyFailureAlertAnswersUnlocked: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ProjectHubDomainError>;
    /**
     * Syncs a manual human composer model switch from a settled Coordinator run (e.g. a queued
     * turn whose provider/model changed) so subsequent rotations stay on the user's chosen model.
     */
    readonly syncCoordinatorModelFromSettledRun: (input: {
      readonly projectId: ProjectId;
      readonly coordinatorThreadId: ThreadId;
      readonly run: Pick<
        OrchestrationV2Run,
        "status" | "startedAt" | "requestedAt" | "userMessageId" | "modelSelection"
      >;
    }) => Effect.Effect<boolean>;
    readonly hasDeferredRotation: (projectId: ProjectId) => boolean;
    readonly clearDeferredRotation: (projectId: ProjectId) => void;
    readonly onRotationCompleted: (
      listener: (event: SweptProjectRotation) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/projectHub/ProjectCoordinatorRotationService") {}

const make = Effect.gen(function* () {
  const analyticsOpt = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
  const boardService = yield* ProjectBoardService.ProjectBoardService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const rotationPort = yield* CoordinatorSessionRotationPort;
  const nextUuid = yield* makeUuidGenerator;

  const deferredRotations = new Map<
    ProjectId,
    { readonly reason: string; readonly requestedAt: string }
  >();
  const rotationCompletedListeners = new Set<
    (event: SweptProjectRotation) => Effect.Effect<void>
  >();

  // Delegate to ProjectHubConfigService so Hub lifecycle, rotations, drains, and scheduled tasks share one lock.
  const withProjectLock: ProjectCoordinatorRotationService["Service"]["withProjectLock"] = (
    projectId,
    effect,
  ) => configService.withProjectLock(projectId, effect);

  const appendCheckpointWithRetry = Effect.fn("ProjectCoordinatorRotationService.appendCheckpoint")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly text: string;
      readonly reason: string;
      readonly coordinatorThreadId: ThreadId;
    }) {
      const attempt = () =>
        memoryService.append({
          projectId: input.projectId,
          relPath: input.relPath,
          text: input.text,
          reason: input.reason,
          actorThreadId: input.coordinatorThreadId,
          actorKind: "system",
        });
      return yield* attempt().pipe(
        Effect.catchTags({
          ProjectHubConflictError: () => attempt(),
        }),
      );
    },
  );

  const checkpointAlreadyContainsAttempt = Effect.fn(
    "ProjectCoordinatorRotationService.checkpointAlreadyContainsAttempt",
  )(function* (projectId: ProjectId, relPath: string, attemptId: string) {
    const existing = yield* memoryService.read(projectId, relPath).pipe(
      Effect.catchTags({
        ProjectHubNotFoundError: () => Effect.succeed(null),
      }),
    );
    return existing !== null && existing.content.includes(rotationAttemptMarker(attemptId));
  });

  const buildCheckpointPayload = Effect.fn(
    "ProjectCoordinatorRotationService.buildCheckpointPayload",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly attemptId: string;
    readonly timestampIso: string;
    readonly trigger: RotationTrigger;
    readonly reason: string;
    readonly rotationNumber: number;
    readonly stats: CoordinatorSessionStats;
    readonly workerModelPreferences?: ProjectHubWorkerModelPreferences | undefined;
  }) {
    const [tasks, recentInbox, pendingInboxCount] = yield* Effect.all([
      boardService.listTasks(input.projectId),
      inboxService.listRecent(input.projectId, 12),
      inboxService.countPending(input.projectId),
    ]);
    const memoryIndexFile = yield* memoryService.read(input.projectId, "MEMORY.md").pipe(
      Effect.catchTags({
        ProjectHubNotFoundError: () => Effect.succeed(null),
      }),
    );

    const readyTasks = tasks.filter((task) => task.status === "ready");
    const claimedTasks = tasks.filter(
      (task) => task.status === "claimed" && task.review === undefined,
    );
    const blockedTasks = tasks.filter((task) => task.status === "blocked");
    const inReviewTasks = tasks.filter((task) => task.review !== undefined);
    // Closed `- [x] R-n` lines wait for the archive; the fresh session only needs open ones.
    const pinnedOpenUserRequests =
      extractOpenUserRequestsSection(memoryIndexFile?.content)
        ?.split("\n")
        .filter((line) => !/^- \[[xX]\] R-\d+\b/.test(line))
        .join("\n") ?? null;
    const recentHumanDirectives = collectHumanUserDirectives(input.stats.recentMessages ?? []);

    const dateStamp = input.timestampIso.slice(0, 10);
    const checkpointRelPath = `episodic/${dateStamp}.md`;
    const checkpointText = formatEpisodicCheckpoint({
      attemptId: input.attemptId,
      timestampIso: input.timestampIso,
      trigger: input.trigger,
      reason: input.reason,
      rotationNumber: input.rotationNumber,
      stats: input.stats,
      readyTasks,
      claimedTasks,
      blockedTasks,
      inReviewTasks,
      recentInbox,
      pendingInboxCount,
    });
    const handoffPrompt = formatHandoffPrompt({
      trigger: input.trigger,
      reason: input.reason,
      rotationNumber: input.rotationNumber,
      checkpointRelPath,
      readyCount: readyTasks.length,
      claimedCount: claimedTasks.length,
      blockedCount: blockedTasks.length,
      pendingInboxCount,
      pinnedOpenUserRequests,
      recentHumanDirectives,
      workerModelPreferences: input.workerModelPreferences,
    });

    return { checkpointRelPath, checkpointText, handoffPrompt };
  });

  const makeStaleCoordinatorResult = Effect.fn(
    "ProjectCoordinatorRotationService.makeStaleCoordinatorResult",
  )(function* (projectId: ProjectId) {
    const latest = yield* configService.get(projectId);
    const pendingInboxCount = yield* inboxService.countPending(projectId);
    return {
      rotated: false,
      deferred: false,
      reason: "Coordinator thread changed before rotation completed.",
      checkpointRelPath: null,
      runId: null,
      rotationCount: latest?.rotationConfig.rotationCount ?? 0,
      lastRotatedAt: latest?.rotationConfig.lastRotatedAt ?? null,
      pendingInboxCount,
    } satisfies ProjectHubRotateCoordinatorResult;
  });

  const assignedCoordinatorConfig = Effect.fn(
    "ProjectCoordinatorRotationService.assignedCoordinatorConfig",
  )(function* (projectId: ProjectId, expectedCoordinatorThreadId: ThreadId) {
    const current = yield* configService.get(projectId);
    return current !== null &&
      current.enabled &&
      current.coordinatorThreadId === expectedCoordinatorThreadId
      ? current
      : null;
  });

  const isCoordinatorStillAssigned = (
    projectId: ProjectId,
    expectedCoordinatorThreadId: ThreadId,
  ) =>
    assignedCoordinatorConfig(projectId, expectedCoordinatorThreadId).pipe(
      Effect.map((current) => current !== null),
    );

  const publishFallbackUnavailable = (
    projectId: ProjectId,
    runId: string,
    body = "No fallback model is enabled for this project, or it is the model that failed. The Coordinator stays on its model. Choose an enabled Fallback model in Settings, then answer the alert again.",
  ) =>
    outboxService
      .publish({
        projectId,
        level: "urgent",
        title: "Coordinator couldn't switch to a fallback model",
        body,
        dedupeKey: `${FALLBACK_UNAVAILABLE_DEDUPE_PREFIX}${runId}`,
      })
      .pipe(Effect.asVoid);

  const publishSwitchWaitingOnQueue = (projectId: ProjectId, runId: string) =>
    outboxService
      .publish({
        projectId,
        level: "attention",
        title: "Coordinator switch pending: waiting for a queued turn",
        body: "The switch to the fallback model starts the Coordinator's next session once its queued turn starts or ends. A turn held behind a usage limit may never start: clear the Coordinator's queue to switch now.",
        dedupeKey: runId,
        // Checked on every drain while the switch waits, so one row per switch, never one per check.
        permanentDedupe: { producer: "coordinator-fallback-queued" },
      })
      .pipe(Effect.asVoid);

  /**
   * The model a fresh session boots on: the requested fallback, else the Hub config model, else
   * (for a Hub with no model) the model a fallback session replaced.
   */
  const resolveBootModel = Effect.fn("ProjectCoordinatorRotationService.resolveBootModel")(
    function* (config: ProjectHubConfig) {
      const state = yield* configService.getCoordinatorSessionState(config.projectId);
      const request = state.fallbackRequest;
      if (request === null) {
        if (config.coordinatorModelSelection !== null) {
          return {
            model: config.coordinatorModelSelection,
            fallbackFor: undefined,
            request,
            fallbackUnavailable: false,
          };
        }
        if (state.session?.exitFallbackToDefault === true) {
          const inheritedDefault =
            rotationPort.resolveDefaultModelSelection === undefined
              ? null
              : yield* rotationPort.resolveDefaultModelSelection(config.projectId);
          return {
            model: inheritedDefault,
            fallbackFor: undefined,
            request,
            fallbackUnavailable: false,
          };
        }
        return {
          model: state.session?.fallbackFor ?? null,
          fallbackFor: undefined,
          request,
          fallbackUnavailable: false,
        };
      }
      const primary = config.coordinatorModelSelection ?? request.runModel;
      const fallback = yield* rotationPort.resolveFallbackModelSelection(config.projectId);
      return fallback === null || modelSelectionsEqual(fallback, primary)
        ? { model: primary, fallbackFor: undefined, request, fallbackUnavailable: true }
        : { model: fallback, fallbackFor: primary, request, fallbackUnavailable: false };
    },
  );

  const executeAttemptUnlocked = Effect.fn(
    "ProjectCoordinatorRotationService.executeAttemptUnlocked",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly attempt: ProjectHubConfigService.PendingCoordinatorRotationAttempt;
    readonly stats: CoordinatorSessionStats;
    readonly prebuiltCheckpointText?: string;
  }) {
    let attempt = input.attempt;

    if (!attempt.checkpointWritten) {
      if (!(yield* isCoordinatorStillAssigned(input.projectId, input.coordinatorThreadId))) {
        return yield* makeStaleCoordinatorResult(input.projectId);
      }

      const alreadyWritten = yield* checkpointAlreadyContainsAttempt(
        input.projectId,
        attempt.checkpointRelPath,
        attempt.attemptId,
      );
      if (!alreadyWritten) {
        const checkpointText =
          input.prebuiltCheckpointText ??
          (yield* buildCheckpointPayload({
            projectId: input.projectId,
            attemptId: attempt.attemptId,
            timestampIso: attempt.requestedAt,
            trigger: attempt.trigger,
            reason: attempt.reason,
            rotationNumber: attempt.targetRotationCount,
            stats: input.stats,
          })).checkpointText;

        yield* appendCheckpointWithRetry({
          projectId: input.projectId,
          relPath: attempt.checkpointRelPath,
          text: checkpointText,
          reason: `Pre-rotation checkpoint (${attempt.trigger})`,
          coordinatorThreadId: input.coordinatorThreadId,
        });
      }

      attempt = { ...attempt, checkpointWritten: true };
      const saved = yield* configService.savePendingRotationAttempt({
        projectId: input.projectId,
        expectedCoordinatorThreadId: input.coordinatorThreadId,
        attempt,
      });
      if (!saved.applied) {
        return yield* makeStaleCoordinatorResult(input.projectId);
      }
    }

    // Re-verify coordinator ownership right before emitting resetSession so a stale retry
    // cannot reset the old thread after reassignment.
    const current = yield* assignedCoordinatorConfig(input.projectId, input.coordinatorThreadId);
    if (input.stats.completedAttemptRunId == null && current === null) {
      return yield* makeStaleCoordinatorResult(input.projectId);
    }
    if (current !== null && input.stats.completedAttemptRunId == null) {
      // The latest failure-alert answer decides the boot model; answers take the project lock too.
      yield* applyFailureAlertAnswersUnlocked(input.projectId);
    }
    const boot = current === null ? null : yield* resolveBootModel(current);

    let runId: RunId | null;
    let bootedModel: ModelSelection | null;
    if (input.stats.completedAttemptRunId != null) {
      // An earlier try already booted; it counts as the fallback only if it booted on it.
      runId = input.stats.completedAttemptRunId;
      bootedModel = input.stats.completedAttemptModelSelection ?? null;
    } else {
      const reset = yield* rotationPort.resetSession({
        projectId: input.projectId,
        coordinatorThreadId: input.coordinatorThreadId,
        handoffPrompt: attempt.handoffPrompt,
        attemptId: attempt.attemptId,
        modelSelection: boot?.model ?? null,
      });
      runId = reset.runId;
      bootedModel = reset.modelSelection ?? boot?.model ?? null;
    }
    const bootedAsPlanned = boot !== null && sameModel(bootedModel, boot.model);
    const fallbackFor = bootedAsPlanned ? boot.fallbackFor : undefined;

    const completed = yield* configService.completeRotationAttempt({
      projectId: input.projectId,
      expectedCoordinatorThreadId: input.coordinatorThreadId,
      attemptId: attempt.attemptId,
      rotatedAt: attempt.requestedAt,
      rotationCount: attempt.targetRotationCount,
      session: { model: bootedModel, ...(fallbackFor === undefined ? {} : { fallbackFor }) },
      clearFallbackRequest: bootedAsPlanned && boot.request !== null,
    });
    if (!completed.applied) {
      return yield* makeStaleCoordinatorResult(input.projectId);
    }
    if (bootedAsPlanned && boot.request !== null && boot.fallbackUnavailable) {
      yield* publishFallbackUnavailable(input.projectId, boot.request.runId).pipe(Effect.ignore);
    }

    deferredRotations.delete(input.projectId);
    const preservedPendingCount = yield* inboxService.countPending(input.projectId);
    if (Option.isSome(analyticsOpt)) {
      yield* analyticsOpt.value
        .record("project_hub.coordinator.rotated", {
          trigger: attempt.trigger,
        })
        .pipe(Effect.ignoreCause);
    }

    return {
      rotated: true,
      deferred: false,
      reason: attempt.reason,
      checkpointRelPath: attempt.checkpointRelPath,
      runId,
      rotationCount: completed.config.rotationConfig.rotationCount,
      lastRotatedAt: completed.config.rotationConfig.lastRotatedAt,
      pendingInboxCount: preservedPendingCount,
    } satisfies ProjectHubRotateCoordinatorResult;
  });

  const startNewRotationUnlocked = Effect.fn(
    "ProjectCoordinatorRotationService.startNewRotationUnlocked",
  )(function* (input: {
    readonly config: ProjectHubConfig;
    readonly coordinatorThreadId: ThreadId;
    readonly stats: CoordinatorSessionStats;
    readonly trigger: RotationTrigger;
    readonly reason: string;
    readonly currentIso: string;
  }) {
    const projectId = input.config.projectId;
    const attemptId = yield* nextUuid();
    const targetRotationCount = input.config.rotationConfig.rotationCount + 1;
    const { checkpointRelPath, checkpointText, handoffPrompt } = yield* buildCheckpointPayload({
      projectId,
      attemptId,
      timestampIso: input.currentIso,
      trigger: input.trigger,
      reason: input.reason,
      rotationNumber: targetRotationCount,
      stats: input.stats,
      workerModelPreferences: input.config.workerModelPreferences,
    });

    const attempt: ProjectHubConfigService.PendingCoordinatorRotationAttempt = {
      attemptId,
      coordinatorThreadId: input.coordinatorThreadId,
      trigger: input.trigger,
      reason: input.reason,
      checkpointRelPath,
      handoffPrompt,
      requestedAt: input.currentIso,
      targetRotationCount,
      checkpointWritten: false,
    };

    // Persist the durable attempt ID BEFORE writing the checkpoint or resetting the session
    // so retries reuse the exact same idempotent attempt/command ID without duplicating work.
    const saved = yield* configService.savePendingRotationAttempt({
      projectId,
      expectedCoordinatorThreadId: input.coordinatorThreadId,
      attempt,
    });
    if (!saved.applied) {
      return yield* makeStaleCoordinatorResult(projectId);
    }

    return yield* executeAttemptUnlocked({
      projectId,
      coordinatorThreadId: input.coordinatorThreadId,
      attempt,
      stats: input.stats,
      prebuiltCheckpointText: checkpointText,
    });
  });

  const resumePendingAttemptUnlocked = Effect.fn(
    "ProjectCoordinatorRotationService.resumePendingAttemptUnlocked",
  )(function* (input: {
    readonly config: ProjectHubConfig;
    readonly coordinatorThreadId: ThreadId;
    readonly pendingAttempt: ProjectHubConfigService.PendingCoordinatorRotationAttempt;
  }) {
    const stats = yield* rotationPort.inspectSession({
      projectId: input.config.projectId,
      coordinatorThreadId: input.coordinatorThreadId,
      pendingAttemptId: input.pendingAttempt.attemptId,
    });
    if (!(yield* isCoordinatorStillAssigned(input.config.projectId, input.coordinatorThreadId))) {
      return yield* makeStaleCoordinatorResult(input.config.projectId);
    }
    if (stats.completedAttemptRunId == null && stats.hasActiveRun) {
      const pendingInboxCount = yield* inboxService.countPending(input.config.projectId);
      return {
        rotated: false,
        deferred: true,
        reason: input.pendingAttempt.reason,
        checkpointRelPath: null,
        runId: null,
        rotationCount: input.config.rotationConfig.rotationCount,
        lastRotatedAt: input.config.rotationConfig.lastRotatedAt,
        pendingInboxCount,
      } satisfies ProjectHubRotateCoordinatorResult;
    }
    return yield* executeAttemptUnlocked({
      projectId: input.config.projectId,
      coordinatorThreadId: input.coordinatorThreadId,
      attempt: input.pendingAttempt,
      stats,
    });
  });

  const rotateCoordinator: ProjectCoordinatorRotationService["Service"]["rotateCoordinator"] =
    Effect.fn("ProjectCoordinatorRotationService.rotateCoordinator")(function* (input) {
      const result = yield* withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          const config = yield* configService.get(input.projectId);
          if (config === null) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectHubConfig",
              id: input.projectId,
            });
          }
          if (!config.enabled) {
            return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
          }
          if (config.coordinatorThreadId === null) {
            return yield* new ProjectHubValidationError({
              field: "coordinatorThreadId",
              reason: "No coordinator thread is configured for this project.",
            });
          }

          const pendingAttempt = yield* configService.getPendingRotationAttempt(input.projectId);
          if (pendingAttempt !== null) {
            if (pendingAttempt.coordinatorThreadId === config.coordinatorThreadId) {
              return yield* resumePendingAttemptUnlocked({
                config,
                coordinatorThreadId: config.coordinatorThreadId,
                pendingAttempt,
              });
            }
            // Coordinator thread changed since the failed attempt; discard the stale attempt so we
            // never replay an old CommandId receipt against a different thread.
            yield* configService.clearPendingRotationAttempt({
              projectId: input.projectId,
              attemptId: pendingAttempt.attemptId,
              expectedCoordinatorThreadId: config.coordinatorThreadId,
            });
          }

          const currentIso = input.nowIso ?? (yield* nowIso);
          const reason =
            input.reason !== undefined && input.reason.trim().length > 0
              ? input.reason.trim()
              : "Manual session rotation requested.";
          const stats = yield* rotationPort.inspectSession({
            projectId: input.projectId,
            coordinatorThreadId: config.coordinatorThreadId,
          });

          if (!(yield* isCoordinatorStillAssigned(input.projectId, config.coordinatorThreadId))) {
            return yield* makeStaleCoordinatorResult(input.projectId);
          }

          if (stats.hasActiveRun) {
            deferredRotations.set(input.projectId, { reason, requestedAt: currentIso });
            const pendingInboxCount = yield* inboxService.countPending(input.projectId);
            return {
              rotated: false,
              deferred: true,
              reason,
              checkpointRelPath: null,
              runId: null,
              rotationCount: config.rotationConfig.rotationCount,
              lastRotatedAt: config.rotationConfig.lastRotatedAt,
              pendingInboxCount,
            } satisfies ProjectHubRotateCoordinatorResult;
          }

          return yield* startNewRotationUnlocked({
            config,
            coordinatorThreadId: config.coordinatorThreadId,
            stats,
            trigger: "manual",
            reason,
            currentIso,
          });
        }),
      );

      if (result.rotated) {
        const event: SweptProjectRotation = { projectId: input.projectId, result };
        for (const listener of rotationCompletedListeners) {
          yield* listener(event).pipe(Effect.ignore);
        }
      }

      return result;
    });

  const maybeRotateUnlocked: ProjectCoordinatorRotationService["Service"]["maybeRotateUnlocked"] =
    Effect.fn("ProjectCoordinatorRotationService.maybeRotateUnlocked")(
      function* (projectId, overrideNowIso) {
        // Every rotation decision (drain, settle, sweep) sees the latest failure-alert answer first.
        yield* applyFailureAlertAnswersUnlocked(projectId);
        const config = yield* configService.get(projectId);
        if (config === null || !config.enabled || config.coordinatorThreadId === null) {
          return null;
        }

        const pendingAttempt = yield* configService.getPendingRotationAttempt(projectId);
        if (pendingAttempt !== null) {
          if (pendingAttempt.coordinatorThreadId === config.coordinatorThreadId) {
            const resumed = yield* resumePendingAttemptUnlocked({
              config,
              coordinatorThreadId: config.coordinatorThreadId,
              pendingAttempt,
            });
            return resumed.rotated || resumed.deferred ? resumed : null;
          }
          // Coordinator thread changed since the failed attempt; discard the stale attempt so we
          // re-evaluate and mint a new attemptId for the newly assigned thread.
          yield* configService.clearPendingRotationAttempt({
            projectId,
            attemptId: pendingAttempt.attemptId,
            expectedCoordinatorThreadId: config.coordinatorThreadId,
          });
        }

        const currentIso = overrideNowIso ?? (yield* nowIso);
        const stats = yield* rotationPort.inspectSession({
          projectId,
          coordinatorThreadId: config.coordinatorThreadId,
        });
        if (!(yield* isCoordinatorStillAssigned(projectId, config.coordinatorThreadId))) {
          return null;
        }
        const deferred = deferredRotations.get(projectId);
        const sessionState = yield* configService.getCoordinatorSessionState(projectId);
        // A model change or fallback request is durable state, so it outlives a restart.
        const drift = deferred === undefined ? sessionModelDrift(config, sessionState) : null;
        const evaluation =
          drift === null
            ? evaluateRotationThreshold({
                config,
                stats,
                nowIso: currentIso,
                deferredReason: deferred?.reason ?? null,
              })
            : { shouldRotate: true, trigger: drift.trigger, reason: drift.reason };

        if (!evaluation.shouldRotate || evaluation.trigger === null) {
          return null;
        }

        if (stats.hasActiveRun) {
          // A queued turn may be held behind the failed provider's usage limit, so say why.
          if (sessionState.fallbackRequest !== null && stats.onlyQueuedRunsActive === true) {
            yield* publishSwitchWaitingOnQueue(projectId, sessionState.fallbackRequest.runId).pipe(
              Effect.ignore,
            );
          }
          const pendingInboxCount = yield* inboxService.countPending(projectId);
          return {
            rotated: false,
            deferred: true,
            reason: evaluation.reason,
            checkpointRelPath: null,
            runId: null,
            rotationCount: config.rotationConfig.rotationCount,
            lastRotatedAt: config.rotationConfig.lastRotatedAt,
            pendingInboxCount,
          } satisfies ProjectHubRotateCoordinatorResult;
        }

        const started = yield* startNewRotationUnlocked({
          config,
          coordinatorThreadId: config.coordinatorThreadId,
          stats,
          trigger: evaluation.trigger,
          reason: evaluation.reason,
          currentIso,
        });
        return started.rotated || started.deferred ? started : null;
      },
    );

  const maybeRotateProject: ProjectCoordinatorRotationService["Service"]["maybeRotateProject"] =
    Effect.fn("ProjectCoordinatorRotationService.maybeRotateProject")(
      function* (projectId, overrideNowIso) {
        return yield* withProjectLock(projectId, maybeRotateUnlocked(projectId, overrideNowIso));
      },
    );

  const sweepDueRotations: ProjectCoordinatorRotationService["Service"]["sweepDueRotations"] =
    Effect.fn("ProjectCoordinatorRotationService.sweepDueRotations")(function* (overrideNowIso) {
      const currentIso = overrideNowIso ?? (yield* nowIso);
      const projectIds = yield* configService
        .listEnabledProjectIds()
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectId>));
      const rotated: SweptProjectRotation[] = [];

      for (const projectId of projectIds) {
        const result = yield* maybeRotateProject(projectId, currentIso).pipe(
          Effect.catch((error) =>
            Effect.logWarning("ProjectHub coordinator auto-rotation check failed", {
              projectId,
              error: String(error),
            }).pipe(Effect.as(null)),
          ),
        );
        if (result !== null && result.rotated) {
          rotated.push({ projectId, result });
        }
      }

      return rotated;
    });

  const failureAlertPrefix = (projectId: ProjectId): string =>
    `system:${FAILURE_OUTBOX_PRODUCER}:${projectId}:`;

  const alertCoordinatorFailures: ProjectCoordinatorRotationService["Service"]["alertCoordinatorFailures"] =
    Effect.fn("ProjectCoordinatorRotationService.alertCoordinatorFailures")(
      function* (projectId, input) {
        yield* Effect.gen(function* () {
          const config = yield* configService.get(projectId);
          if (config === null || !config.enabled || config.coordinatorThreadId === null) return;
          const coordinatorThreadId = config.coordinatorThreadId;
          const nowMs = parseIsoEpochMs(yield* nowIso) ?? 0;
          const completedSinceMs = nowMs - FAILURE_ALERT_LOOKBACK_MS;
          const failed = new Map<string, CoordinatorFailedRun>();
          if (input?.failedRunId !== undefined) {
            for (const run of yield* rotationPort.listFailedRuns({
              coordinatorThreadId,
              runIds: [input.failedRunId],
              completedSinceMs,
            })) {
              failed.set(run.runId, run);
            }
          }
          // Rescans recent runs too, so an alert whose publish failed earlier lands now.
          for (const run of yield* rotationPort.listFailedRuns({
            coordinatorThreadId,
            latestRunLimit:
              input?.startup === true ? STARTUP_FAILURE_SCAN_RUN_LIMIT : FAILURE_SCAN_RUN_LIMIT,
            completedSinceMs,
          })) {
            failed.set(run.runId, run);
          }
          if (failed.size === 0) return;
          const fallback = yield* rotationPort.resolveFallbackModelSelection(projectId);
          for (const run of failed.values()) {
            const completedMs = run.completedAt === null ? null : parseIsoEpochMs(run.completedAt);
            if (completedMs === null || nowMs - completedMs > FAILURE_ALERT_LOOKBACK_MS) continue;
            const message = run.failure?.message.trim().slice(0, 500) ?? "";
            const detail = `${run.failure?.class ?? "unknown error"} on ${describeModel(run.modelSelection)}${message.length > 0 ? `: ${message}` : ""}`;
            const canSwitch =
              fallback !== null && !modelSelectionsEqual(fallback, run.modelSelection);
            yield* outboxService.publish({
              projectId,
              level: "urgent",
              title: "Coordinator turn failed",
              body: canSwitch
                ? `The Coordinator's turn failed (${detail}). "Switch to fallback model" starts its next session on ${describeModel(fallback)}, and it returns to its configured model at its next ordinary rotation. "Wait" keeps its model; it runs again with the next event.`
                : `The Coordinator's turn failed (${detail}). No other fallback model is enabled, so it keeps its model and runs again with the next event. Choose an enabled Fallback model in Settings to switch.`,
              dedupeKey: run.runId,
              permanentDedupe: { producer: FAILURE_OUTBOX_PRODUCER },
              sourceRunId: run.runId,
              ...(canSwitch
                ? {
                    options: [
                      { id: SWITCH_TO_FALLBACK_OPTION_ID, label: "Switch to fallback model" },
                      { id: WAIT_OPTION_ID, label: "Wait" },
                    ],
                  }
                : {}),
            });
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("ProjectHub coordinator failure alert failed", {
              projectId,
              error: error.message,
            }),
          ),
        );
      },
    );

  const applyFailureAlertAnswersUnlocked: ProjectCoordinatorRotationService["Service"]["applyFailureAlertAnswersUnlocked"] =
    Effect.fn("ProjectCoordinatorRotationService.applyFailureAlertAnswersUnlocked")(
      function* (projectId) {
        const prefix = failureAlertPrefix(projectId);
        const events = yield* inboxService.listPendingFromSource(projectId, {
          kind: "user_message",
          sourceIdPrefix: prefix,
        });
        if (events.length === 0) return;
        const config = yield* configService.get(projectId);
        const coordinatorThreadId = config?.coordinatorThreadId ?? null;
        // Only the newest revision of each alert's answer stands.
        const latest = new Map<string, ProjectOutboxService.OutboxAnswerPayload>();
        for (const event of events) {
          const answer = ProjectOutboxService.readOutboxAnswer(event.payload);
          if (answer === null) continue;
          const standing = latest.get(answer.messageId);
          if (standing === undefined || answer.revision > standing.revision) {
            latest.set(answer.messageId, answer);
          }
        }
        if (config?.enabled === true && coordinatorThreadId !== null) {
          const switchRunIds = [...latest.values()]
            .filter((answer) => answer.optionId === SWITCH_TO_FALLBACK_OPTION_ID)
            .map((answer) => RunId.make(answer.messageId.slice(prefix.length)));
          // Looked up by the alert's own run, so a Switch long after the failure still applies.
          const failed = new Map(
            (switchRunIds.length === 0
              ? []
              : yield* rotationPort.listFailedRuns({ coordinatorThreadId, runIds: switchRunIds })
            ).map((run) => [run.runId as string, run]),
          );
          for (const answer of latest.values()) {
            const runId = answer.messageId.slice(prefix.length);
            if (answer.optionId === WAIT_OPTION_ID) {
              yield* configService.updateFallbackRequest({
                projectId,
                expectedCoordinatorThreadId: coordinatorThreadId,
                update: (current) => (current?.runId === runId ? null : current),
              });
              continue;
            }
            if (answer.optionId !== SWITCH_TO_FALLBACK_OPTION_ID) continue;
            const run = failed.get(runId);
            if (run === undefined) {
              yield* publishFallbackUnavailable(
                projectId,
                runId,
                "That failure was on an earlier Coordinator thread, so the switch doesn't apply. The Coordinator stays on its model.",
              );
              continue;
            }
            if ((yield* rotationPort.resolveFallbackModelSelection(projectId)) === null) {
              yield* publishFallbackUnavailable(projectId, runId);
              continue;
            }
            yield* configService.updateFallbackRequest({
              projectId,
              expectedCoordinatorThreadId: coordinatorThreadId,
              update: () => ({
                runId,
                runModel: run.modelSelection,
                reason: `The user switched the Coordinator to its fallback model after a failed turn on ${describeModel(run.modelSelection)}. That turn's work may be unfinished: re-check recent inbox events and claimed tasks.`,
              }),
            });
          }
        }
        yield* inboxService.completePendingEvents(
          projectId,
          events.map((event) => event.id),
        );
      },
    );

  const syncCoordinatorModelFromSettledRun: ProjectCoordinatorRotationService["Service"]["syncCoordinatorModelFromSettledRun"] =
    Effect.fn("ProjectCoordinatorRotationService.syncCoordinatorModelFromSettledRun")(
      function* (input) {
        if (input.run.status === "cancelled" && input.run.startedAt === null) {
          return false;
        }
        if (rotationPort.getRunUserMessage === undefined) {
          return false;
        }
        const message = yield* rotationPort
          .getRunUserMessage({
            coordinatorThreadId: input.coordinatorThreadId,
            userMessageId: input.run.userMessageId,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (
          message === null ||
          !isGenuineHumanUserMessage({
            createdBy: message.createdBy,
            text: message.text,
            messageId: message.id,
            context: message.context,
            delegatedCompletion: message.delegatedCompletion,
            notification: message.notification,
            scheduledTaskId: message.scheduledTaskId,
            senderThreadId: message.senderThreadId,
            linkedSender: message.linkedSender,
            idleCompaction: message.idleCompaction,
            workflowScript: message.workflowScript,
          })
        ) {
          return false;
        }
        const outcome = yield* withProjectLock(
          input.projectId,
          configService
            .syncCoordinatorModelFromComposer({
              projectId: input.projectId,
              expectedCoordinatorThreadId: input.coordinatorThreadId,
              modelSelection: input.run.modelSelection,
              runRequestedAtMs: DateTime.toEpochMillis(input.run.requestedAt),
            })
            .pipe(Effect.orElseSucceed(() => ({ updated: false, config: null }))),
        );
        return outcome.updated;
      },
    );

  const hasDeferredRotation = (projectId: ProjectId): boolean => deferredRotations.has(projectId);

  const clearDeferredRotation = (projectId: ProjectId): void => {
    deferredRotations.delete(projectId);
  };

  const onRotationCompleted: ProjectCoordinatorRotationService["Service"]["onRotationCompleted"] = (
    listener,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        rotationCompletedListeners.add(listener);
      }),
      () =>
        Effect.sync(() => {
          rotationCompletedListeners.delete(listener);
        }),
    );

  return ProjectCoordinatorRotationService.of({
    withProjectLock,
    rotateCoordinator,
    maybeRotateUnlocked,
    maybeRotateProject,
    sweepDueRotations,
    alertCoordinatorFailures,
    applyFailureAlertAnswersUnlocked,
    syncCoordinatorModelFromSettledRun,
    hasDeferredRotation,
    clearDeferredRotation,
    onRotationCompleted,
  });
});

export const layer = Layer.effect(ProjectCoordinatorRotationService, make);
