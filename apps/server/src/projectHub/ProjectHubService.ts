import type {
  AnalyticsProjectHubDisableSource,
  AnalyticsProjectHubEnableSource,
} from "@t3tools/contracts/analytics";
import {
  CommandId,
  EnvironmentId,
  type ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  computeDndPauseUntilIso,
  DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES,
  DEFAULT_CATCHUP_WINDOW_MS,
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_MODEL_DEFAULTS,
  DEFAULT_PROJECT_HUB_PR_STACK_CLI,
  DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
  DEFAULT_PROJECT_OUTBOX_COUNTS,
  evaluateAttentionSuppression,
  MAX_CROSS_PROJECT_HOP_COUNT,
  MAX_PROJECT_HUB_REVIEW_GRANT_ROUNDS,
  resolveSystemIanaTimezone,
  type ProjectArtifactCommentAnchor,
  isValidArtifactCommentAnchor,
  type ProjectArtifactCommentThread,
  type ProjectArtifactContent,
  type ProjectArtifactKind,
  type ProjectArtifactMeta,
  type ProjectArtifactVersion,
  type ProjectBoardAuthorKind,
  type ProjectBoardChannel,
  type ProjectBoardClaimResult,
  type ProjectBoardLandIntent,
  type ProjectBoardPeer,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskStatus,
  type ProjectDreamRun,
  type ProjectHubAcknowledgeVisitResult,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubBootstrapArtifactInput,
  type ProjectHubBootstrapResult,
  type ProjectHubBootstrapTaskInput,
  type ProjectHubCatchUpBrief,
  type ProjectHubCatchUpMergedPrItem,
  type ProjectHubConfig,
  type ProjectHubCrossProjectMessageResult,
  type ProjectHubDevOpsPolicy,
  type ProjectHubDirectoryEntry,
  type ProjectHubGrantReviewRoundResult,
  type ProjectHubProvisionalHabitPromoteResult,
  type ProjectHubProvisionalHabitPruneStaleResult,
  type ProjectHubRegisterRemoteThreadInput,
  type ProjectHubRemoteThread,
  type ProjectHubResetCircuitBreakerResult,
  type ProjectHubReviewPolicyPatch,
  type ProjectHubRotateCoordinatorResult,
  type ProjectHubSettleRemoteThreadInput,
  type ProjectHubScheduleUpstreamWatchdogInput,
  type ProjectHubScheduleUpstreamWatchdogResult,
  type ProjectHubSnapshot,
  type ProjectHubHomeInput,
  type ProjectHubHomePage,
  DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG,
  type ProjectHubPrStackCli,
  type ProjectHubPrStacksConfig,
  type ProjectHubPrStacksConfigUpdateInput,
  type ProjectHubPrStacksInput,
  type ProjectHubPrStacksRecategorizeInput,
  type ProjectHubPrStacksResponse,
  type ProjectHubSummary,
  type ProjectHubTimer,
  type ProjectHubTimerKind,
  type ProjectHubTimerSchedule,
  type ProjectHubUpdateDevOpsPolicyInput,
  type ProjectHubDreamConfigPatch,
  type ProjectHubWorkerModelPreferences,
  type ProjectHubWorkerModelPreferencesPatch,
  type ProjectInboxEvent,
  type ProjectMemoryActorKind,
  type ProjectMemoryFile,
  type ProjectMemoryRevision,
  type ProjectMemorySearchHit,
  type ProjectOutboxAnswerActor,
  type ProjectOutboxAnswerChannel,
  type ProjectProvisionalHabit,
  type ProjectProvisionalHabitSource,
  type ProjectOutboxLevel,
  type ProjectOutboxMessage,
  type ProjectOutboxStatus,
  isProjectHubMaintainerReviewOutboxMessage,
} from "@t3tools/contracts/projectHub";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { artifactLiveDataMode } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import { detectBoardGrooming, summarizeBoardGrooming } from "./ProjectBoardGrooming.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubDevOpsLoops from "./ProjectHubDevOpsLoops.ts";
import {
  ProjectHubConflictError,
  ProjectHubCrossProjectDeniedError,
  type ProjectHubDomainError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubReviewRoundCapError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { homePage } from "./ProjectHubHome.ts";
import * as ProjectHubPrStacksService from "./ProjectHubPrStacksService.ts";
import * as ProjectHubRemoteThreadService from "./ProjectHubRemoteThreadService.ts";
import { resolveReviewScope } from "./projectReviewCap.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { listActiveProjectPeers } from "./projectHubPeers.ts";
import {
  decodeJson,
  encodeJson,
  isoFromEpochMs,
  makeSha256Hasher,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const CROSS_PROJECT_CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CATCHUP_SECTION_LIMIT = 8;
const CATCHUP_PREVIEW_MAX_CHARS = 240;

const truncateCatchUpPreview = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length <= CATCHUP_PREVIEW_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, CATCHUP_PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
};

const parseMergedPrInboxPayload = (payloadJson: string): Record<string, unknown> | null => {
  try {
    const candidate = decodeJson<unknown>(payloadJson);
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
};

const isProjectHubConflictError = Schema.is(ProjectHubConflictError);
const isProjectHubCrossProjectDeniedError = Schema.is(ProjectHubCrossProjectDeniedError);
const isProjectHubNotEnabledError = Schema.is(ProjectHubNotEnabledError);
const isProjectHubNotFoundError = Schema.is(ProjectHubNotFoundError);
const isProjectHubValidationError = Schema.is(ProjectHubValidationError);
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const isProjectHubDomainError = (error: unknown): error is ProjectHubDomainError =>
  isProjectHubConflictError(error) ||
  isProjectHubCrossProjectDeniedError(error) ||
  isProjectHubNotEnabledError(error) ||
  isProjectHubNotFoundError(error) ||
  isProjectHubValidationError(error) ||
  isProjectHubStorageError(error);

const normalizeCrossProjectChannelName = (raw: string): string | null => {
  const normalized = raw.replace(/^#+/, "").trim().toLowerCase();
  return CROSS_PROJECT_CHANNEL_NAME_PATTERN.test(normalized) ? normalized : null;
};

const encodeBootstrapReceiptPayload = (
  result: ProjectHubBootstrapResult,
  sourceThreadId: ThreadId | null,
): string =>
  sourceThreadId === null
    ? encodeJson(result)
    : encodeJson({ ...result, __receiptSourceThreadId: sourceThreadId });

const decodeBootstrapReceiptPayload = (
  raw: string,
): {
  readonly result: ProjectHubBootstrapResult;
  readonly sourceThreadId: ThreadId | null;
} => {
  const decoded = decodeJson<
    ProjectHubBootstrapResult & { readonly __receiptSourceThreadId?: string | null }
  >(raw);
  const { __receiptSourceThreadId, ...result } = decoded;
  return {
    result,
    sourceThreadId:
      typeof __receiptSourceThreadId === "string" && __receiptSourceThreadId.length > 0
        ? ThreadId.make(__receiptSourceThreadId)
        : null,
  };
};

export interface ProjectHubSnapshotOptions {
  readonly includeCrossProjectEvents?: boolean | undefined;
  readonly includeAwaitingInputEvents?: boolean | undefined;
}

export type ProjectHubDispatchModeLimit = {
  readonly maxRuntimeMode: RuntimeMode;
  readonly maxInteractionMode: ProviderInteractionMode;
};

export const projectInboxEventForCompatibility = (
  event: ProjectInboxEvent,
  options?: ProjectHubSnapshotOptions,
): ProjectInboxEvent =>
  (options?.includeCrossProjectEvents === false && event.kind === "cross_project_message") ||
  (options?.includeAwaitingInputEvents === false && event.kind === "thread_awaiting_input")
    ? {
        ...event,
        kind: "manual_wake" as const,
      }
    : event;

export const projectInboxEventsForCompatibility = (
  events: ReadonlyArray<ProjectInboxEvent>,
  options?: ProjectHubSnapshotOptions,
): ReadonlyArray<ProjectInboxEvent> => {
  if (
    options?.includeCrossProjectEvents !== false &&
    options?.includeAwaitingInputEvents !== false
  ) {
    return events;
  }
  return events.map((event) => projectInboxEventForCompatibility(event, options));
};

export type ConsumeReviewRoundResult =
  | { readonly enforced: false }
  | {
      readonly enforced: true;
      readonly scopeKey: string;
      readonly taskId: string | null;
      readonly roundNumber: number;
      readonly effectiveCap: number;
      readonly isFinalRound: boolean;
    };

export class ProjectHubService extends Context.Service<
  ProjectHubService,
  {
    readonly isEnabled: (projectId: ProjectId) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly getHubExposureStateSync: (
      projectId: ProjectId,
    ) => "unconfigured" | "enabled" | "disabled";
    readonly getConfig: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig | null, ProjectHubStorageError>;
    readonly enable: (input: {
      readonly projectId: ProjectId;
      readonly goal?: string | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      /** A new Hub starts from NEW_HUB_DREAM_CONFIG; this patch applies on top of it. */
      readonly dreamConfig?: ProjectHubDreamConfigPatch | undefined;
      readonly allowCrossProjectMessages?: boolean | undefined;
      readonly maxWakesPerHour?: number | undefined;
      readonly prStackCli?: ProjectHubPrStackCli | undefined;
      readonly createCoordinatorThread?: boolean | undefined;
      readonly confirmMovedTo?: string | undefined;
      readonly analyticsSource?: AnalyticsProjectHubEnableSource | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly disable: (input: {
      readonly projectId: ProjectId;
      readonly callerThreadId?: ThreadId | null | undefined;
      readonly analyticsSource?: AnalyticsProjectHubDisableSource | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly updateConfig: (
      input: {
        readonly projectId: ProjectId;
        readonly enabled?: boolean | undefined;
        readonly goal?: string | undefined;
        readonly coordinatorThreadId?: ThreadId | null | undefined;
        readonly coordinatorModelSelection?: ModelSelection | null | undefined;
        readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
        readonly attentionPolicy?: ProjectHubAttentionPolicyPatch | undefined;
        readonly dreamConfig?: ProjectHubDreamConfigPatch | undefined;
        readonly nightlyDreamTime?: string | undefined;
        readonly rotationConfig?: ProjectHubConfig["rotationConfig"] | undefined;
        readonly voiceAutoRun?: boolean | undefined;
        readonly voiceCallMinutes?: number | undefined;
        readonly voiceCallUsd?: number | undefined;
        readonly reviewPolicy?: ProjectHubReviewPolicyPatch | undefined;
        readonly allowCrossProjectMessages?: boolean | undefined;
        readonly maxWakesPerHour?: number | undefined;
        readonly prStackCli?: ProjectHubPrStackCli | undefined;
        readonly inboxCoalesceMs?: number | undefined;
        readonly confirmMovedTo?: string | undefined;
        readonly analyticsSource?: AnalyticsProjectHubDisableSource | undefined;
      },
      session?: Pick<
        import("../auth/EnvironmentAuth.ts").AuthenticatedSession,
        "subject" | "deviceType"
      >,
    ) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly syncCoordinatorModelFromComposer: (input: {
      readonly threadId: ThreadId;
      readonly modelSelection: ModelSelection;
      readonly eventSequence?: number | undefined;
      readonly occurredAtMs?: number | undefined;
    }) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly acknowledgeUserVisit: (input: {
      readonly projectId: ProjectId;
      readonly dismissBrief?: boolean | undefined;
    }) => Effect.Effect<ProjectHubAcknowledgeVisitResult, ProjectHubDomainError>;
    readonly resumeAttentionSuppression: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly listHubs: (options?: {
      readonly environmentId?: EnvironmentId | undefined;
    }) => Effect.Effect<ReadonlyArray<ProjectHubDirectoryEntry>, ProjectHubStorageError>;
    readonly bootstrapProject: <E = never>(input: {
      readonly projectId: ProjectId;
      readonly goal?: string | undefined;
      readonly instructions?: string | undefined;
      readonly memory?: string | undefined;
      readonly allowCrossProjectMessages?: boolean | undefined;
      readonly channels?: ReadonlyArray<string> | undefined;
      readonly artifacts?: ReadonlyArray<ProjectHubBootstrapArtifactInput> | undefined;
      readonly tasks?: ReadonlyArray<ProjectHubBootstrapTaskInput> | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubAttentionPolicyPatch | undefined;
      readonly dreamConfig?: ProjectHubDreamConfigPatch | undefined;
      readonly nightlyDreamTime?: string | undefined;
      readonly prStackCli?: ProjectHubPrStackCli | undefined;
      readonly createCoordinatorThread?: boolean | undefined;
      readonly handoffPrompt?: string | undefined;
      readonly hopCount?: number | undefined;
      readonly dispatchModeLimit?: ProjectHubDispatchModeLimit | undefined;
      readonly bootstrapKey?: string | undefined;
      readonly sourceProjectId?: ProjectId | undefined;
      readonly sourceProjectTitle?: string | undefined;
      readonly sourceEnvironmentId?: EnvironmentId | undefined;
      readonly sourceThreadId?: ThreadId | null | undefined;
      readonly beforeCommit?: Effect.Effect<void, E> | undefined;
      readonly onReplay?: (() => void) | undefined;
    }) => Effect.Effect<ProjectHubBootstrapResult, ProjectHubDomainError | E>;
    readonly replayBootstrapReceipt: <E = never>(input: {
      readonly projectId: ProjectId;
      readonly bootstrapKey: string;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly createCoordinatorThread?: boolean | undefined;
      readonly sourceProjectId?: ProjectId | undefined;
      readonly sourceEnvironmentId?: EnvironmentId | undefined;
      readonly sourceThreadId?: ThreadId | null | undefined;
      readonly beforeCommit?: Effect.Effect<void, E> | undefined;
    }) => Effect.Effect<ProjectHubBootstrapResult | null, ProjectHubDomainError | E>;
    readonly sendCrossProjectMessage: (input: {
      readonly targetProjectId: ProjectId;
      readonly sourceProjectId: ProjectId;
      readonly sourceProjectTitle: string;
      readonly sourceThreadId: ThreadId | null;
      readonly sourceEnvironmentId?: EnvironmentId | undefined;
      readonly channelName?: string | undefined;
      readonly subject?: string | undefined;
      readonly body: string;
      readonly kind?: ProjectBoardPostKind | undefined;
      readonly hopCount?: number | undefined;
      readonly dispatchModeLimit?: ProjectHubDispatchModeLimit | undefined;
      readonly dedupeKey?: string | undefined;
      readonly priority?: number | undefined;
    }) => Effect.Effect<ProjectHubCrossProjectMessageResult, ProjectHubDomainError>;
    readonly wake: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectInboxEvent, ProjectHubDomainError>;
    /** Launches an enabled Hub's missing Coordinator, which then handles any pending inbox (such as a held bootstrap handoff). */
    readonly startCoordinator: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>;
    readonly resetCircuitBreaker: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectHubResetCircuitBreakerResult, ProjectHubDomainError>;
    readonly consumeReviewRound: (input: {
      readonly projectId: ProjectId;
      readonly title?: string | undefined;
      readonly taskPrompt: string;
    }) => Effect.Effect<ConsumeReviewRoundResult, ProjectHubDomainError>;
    readonly refundReviewRound: (input: {
      readonly projectId: ProjectId;
      readonly scopeKey: string;
      readonly taskId: string | null;
      readonly expectedRound: number;
    }) => Effect.Effect<void, ProjectHubStorageError>;
    readonly grantReviewRound: (input: {
      readonly projectId: ProjectId;
      readonly taskId?: string | undefined;
      readonly scopeKey?: string | undefined;
      readonly rounds?: number | undefined;
    }) => Effect.Effect<ProjectHubGrantReviewRoundResult, ProjectHubDomainError>;
    readonly rotateCoordinator: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectHubRotateCoordinatorResult, ProjectHubDomainError>;
    readonly registerRemoteThread: (
      input: ProjectHubRegisterRemoteThreadInput,
    ) => Effect.Effect<ProjectHubRemoteThread, ProjectHubDomainError>;
    readonly settleRemoteThread: (
      input: ProjectHubSettleRemoteThreadInput,
    ) => Effect.Effect<ProjectHubRemoteThread, ProjectHubDomainError>;
    readonly getSnapshot: (
      projectId: ProjectId,
      options?: ProjectHubSnapshotOptions,
    ) => Effect.Effect<ProjectHubSnapshot, ProjectHubStorageError>;
    readonly watchSnapshot: (
      projectId: ProjectId,
      options?: ProjectHubSnapshotOptions,
    ) => Stream.Stream<ProjectHubSnapshot, ProjectHubStorageError>;
    readonly homePage: (
      input: ProjectHubHomeInput,
    ) => Effect.Effect<ProjectHubHomePage, ProjectHubDomainError>;
    readonly prStacks: (
      input: ProjectHubPrStacksInput,
    ) => Effect.Effect<ProjectHubPrStacksResponse, ProjectHubDomainError>;
    readonly prStacksRecategorize: (
      input: ProjectHubPrStacksRecategorizeInput,
    ) => Effect.Effect<ProjectHubPrStacksResponse, ProjectHubDomainError>;
    readonly prStacksConfigGet: () => Effect.Effect<
      ProjectHubPrStacksConfig,
      ProjectHubDomainError
    >;
    readonly prStacksConfigUpdate: (
      input: ProjectHubPrStacksConfigUpdateInput,
    ) => Effect.Effect<ProjectHubPrStacksConfig, ProjectHubDomainError>;
    readonly listSummaries: () => Effect.Effect<
      ReadonlyArray<ProjectHubSummary>,
      ProjectHubStorageError
    >;
    readonly watchSummaries: Stream.Stream<
      { readonly summaries: ReadonlyArray<ProjectHubSummary> },
      ProjectHubStorageError
    >;
    readonly memory: ProjectMemoryService.ProjectMemoryService["Service"];
    readonly artifacts: ProjectArtifactService.ProjectArtifactService["Service"];
    readonly board: ProjectBoardService.ProjectBoardService["Service"];
    readonly inbox: ProjectInboxService.ProjectInboxService["Service"];
    readonly timers: ProjectTimerService.ProjectTimerService["Service"];
    readonly outbox: ProjectOutboxService.ProjectOutboxService["Service"];
    readonly transfer: ProjectHubTransferService.ProjectHubTransferService["Service"];
    readonly exportBundle: (
      projectId: ProjectId,
      options?: ProjectHubTransferService.ProjectHubExportOptions,
    ) => Effect.Effect<ProjectHubTransferService.ProjectHubTransferBundle, ProjectHubDomainError>;
    readonly importBundle: (
      targetProjectId: ProjectId,
      bundle: unknown,
      options?: ProjectHubTransferService.ProjectHubImportOptions,
    ) => Effect.Effect<ProjectHubTransferService.ProjectHubImportSummary, ProjectHubDomainError>;
    readonly dreams: ProjectDreamService.ProjectDreamService["Service"];
    readonly devOpsLoops: ProjectHubDevOpsLoops.ProjectHubDevOpsLoops["Service"] | null;
    readonly getDevOpsPolicy: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubDevOpsPolicy, ProjectHubDomainError>;
    readonly updateDevOpsPolicy: (
      input: ProjectHubUpdateDevOpsPolicyInput,
    ) => Effect.Effect<ProjectHubDevOpsPolicy, ProjectHubDomainError>;
    readonly scheduleUpstreamWatchdog: (
      input: ProjectHubScheduleUpstreamWatchdogInput,
    ) => Effect.Effect<ProjectHubScheduleUpstreamWatchdogResult, ProjectHubDomainError>;
    readonly writeMemoryAsUser: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly content: string;
      readonly summary?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly expectedRevision?: number | undefined;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly revertMemoryAsUser: (input: {
      readonly projectId: ProjectId;
      readonly relPath: string;
      readonly targetRevision: number;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly readMemory: (
      projectId: ProjectId,
      relPath: string,
    ) => Effect.Effect<ProjectMemoryFile, ProjectHubDomainError>;
    readonly memoryHistory: (
      projectId: ProjectId,
      relPath: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemoryRevision>, ProjectHubDomainError>;
    readonly memorySearch: (
      projectId: ProjectId,
      query: string,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectMemorySearchHit>, ProjectHubStorageError>;
    readonly listProvisionalHabits: (
      projectId: ProjectId,
      options?: {
        readonly includeClosed?: boolean | undefined;
        readonly nowIso?: string | undefined;
        readonly staleAfterDays?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectProvisionalHabit>, ProjectHubStorageError>;
    readonly proposeProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly ruleText: string;
      readonly rationale?: string | undefined;
      readonly source: ProjectProvisionalHabitSource;
      readonly sourceModelKey?: string | null | undefined;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<ProjectProvisionalHabit, ProjectHubDomainError>;
    readonly promoteProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
    }) => Effect.Effect<ProjectHubProvisionalHabitPromoteResult, ProjectHubDomainError>;
    readonly keepProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
    }) => Effect.Effect<ProjectProvisionalHabit, ProjectHubDomainError>;
    readonly dismissProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
    }) => Effect.Effect<ProjectProvisionalHabit, ProjectHubDomainError>;
    readonly restoreProvisionalHabit: (input: {
      readonly projectId: ProjectId;
      readonly habitId: string;
    }) => Effect.Effect<ProjectProvisionalHabit, ProjectHubDomainError>;
    readonly pruneStaleProvisionalHabits: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectHubProvisionalHabitPruneStaleResult, ProjectHubStorageError>;
    readonly readArtifact: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
      options?: {
        readonly maxBytes?: number | undefined;
      },
    ) => Effect.Effect<ProjectArtifactContent, ProjectHubDomainError>;
    readonly resolveArtifactVersion: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
    ) => Effect.Effect<
      { readonly artifact: ProjectArtifactMeta; readonly version: ProjectArtifactVersion },
      ProjectHubDomainError
    >;
    readonly publishArtifact: (input: {
      readonly projectId: ProjectId;
      readonly slug: string;
      readonly title: string;
      readonly kind: ProjectArtifactKind;
      readonly mimeType?: string | undefined;
      readonly summary?: string | undefined;
      readonly tags?: ReadonlyArray<string> | undefined;
      readonly pinned?: boolean | undefined;
      readonly content: string;
      readonly changeNote?: string | undefined;
      readonly sourceThreadId?: ThreadId | null | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly sourcePath?: string | null | undefined;
      readonly createIfAbsent?: boolean | undefined;
      readonly createOnly?: boolean | undefined;
      readonly expectedVersion?: number | undefined;
    }) => Effect.Effect<ProjectArtifactContent, ProjectHubDomainError>;
    readonly listArtifacts: ProjectArtifactService.ProjectArtifactService["Service"]["list"];
    readonly pinArtifact: (
      projectId: ProjectId,
      artifactId: string,
      pinned: boolean,
    ) => Effect.Effect<ProjectArtifactMeta, ProjectHubDomainError>;
    readonly archiveArtifact: ProjectArtifactService.ProjectArtifactService["Service"]["archive"];
    readonly artifactHistory: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<ReadonlyArray<ProjectArtifactVersion>, ProjectHubDomainError>;
    readonly listArtifactComments: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      options?: {
        readonly includeResolved?: boolean | undefined;
        readonly includeHidden?: boolean | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectArtifactCommentThread>, ProjectHubDomainError>;
    readonly createArtifactComment: (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly artifactVersion: number;
      readonly anchorKind?: ProjectArtifactCommentAnchor["anchorKind"];
      readonly elementSelector?: string | undefined;
      readonly quote?: string | undefined;
      readonly prefixContext?: string | undefined;
      readonly suffixContext?: string | undefined;
      readonly startOffset?: number | undefined;
      readonly endOffset?: number | undefined;
      readonly body: string;
      readonly channelName?: string | undefined;
      readonly mentions?: ReadonlyArray<string> | undefined;
      readonly authorKind: ProjectBoardAuthorKind;
      readonly authorThreadId?: ThreadId | null | undefined;
      readonly authorLabel: string;
      readonly peerDeliveryContext?:
        | ProjectBoardService.ProjectBoardPostPeerDeliveryContext
        | undefined;
    }) => Effect.Effect<ProjectArtifactCommentThread, ProjectHubDomainError>;
    readonly replyArtifactComment: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly body: string;
      readonly mentions?: ReadonlyArray<string> | undefined;
      readonly authorKind: ProjectBoardAuthorKind;
      readonly authorThreadId?: ThreadId | null | undefined;
      readonly authorLabel: string;
      readonly peerDeliveryContext?:
        | ProjectBoardService.ProjectBoardPostPeerDeliveryContext
        | undefined;
    }) => Effect.Effect<ProjectArtifactCommentThread, ProjectHubDomainError>;
    readonly resolveArtifactComment: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly resolved: boolean;
      readonly resolvedBy?: string | null | undefined;
      readonly includeHidden?: boolean | undefined;
    }) => Effect.Effect<ProjectArtifactCommentThread, ProjectHubDomainError>;
    readonly createChannel: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
      readonly description?: string | undefined;
    }) => Effect.Effect<ProjectBoardChannel, ProjectHubDomainError>;
    readonly createPost: (input: {
      readonly projectId: ProjectId;
      readonly channelId?: string | undefined;
      readonly channelName?: string | undefined;
      readonly taskId?: string | null | undefined;
      readonly authorKind: ProjectBoardAuthorKind;
      readonly authorThreadId?: ThreadId | null | undefined;
      readonly authorLabel: string;
      readonly kind?: ProjectBoardPostKind | undefined;
      readonly body: string;
      readonly artifactIds?: ReadonlyArray<string> | undefined;
      readonly mentions?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<ProjectBoardPost, ProjectHubDomainError>;
    readonly listPosts: (
      projectId: ProjectId,
      options?: {
        readonly postId?: string | undefined;
        readonly channelId?: string | undefined;
        readonly taskId?: string | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectBoardPost>, ProjectHubStorageError>;
    readonly listPostsPage: ProjectBoardService.ProjectBoardService["Service"]["listPostsPage"];
    readonly listPeers: (
      projectId: ProjectId,
      options?: {
        readonly excludeThreadId?: ThreadId | null | undefined;
        readonly excludeEnvironmentId?: EnvironmentId | null | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectBoardPeer>, ProjectHubStorageError>;
    readonly createTask: (input: {
      readonly projectId: ProjectId;
      readonly channelName?: string | undefined;
      readonly title: string;
      readonly description?: string | undefined;
      readonly priority?: number | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly updateTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly title?: string | undefined;
      readonly description?: string | undefined;
      readonly status?: ProjectBoardTaskStatus | undefined;
      readonly priority?: number | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly resultArtifactIds?: ReadonlyArray<string> | undefined;
      readonly linkedPrUrl?: string | null | undefined;
      readonly linkedBranch?: string | null | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly reviewRound?: number | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly claimTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId?: string | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly claimedByThreadId?: ThreadId | null | undefined;
      readonly leaseMs?: number | undefined;
    }) => Effect.Effect<ProjectBoardClaimResult | null, ProjectHubDomainError>;
    readonly completeTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly resultArtifactIds?: ReadonlyArray<string> | undefined;
      readonly linkedPrUrl?: string | null | undefined;
      readonly linkedBranch?: string | null | undefined;
      readonly reviewRound?: number | undefined;
      readonly headSha?: string | undefined;
      readonly deliveryId?: string | undefined;
      readonly land?: ProjectBoardLandIntent | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly failTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly force?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly blocked?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly releaseLease: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<ProjectBoardTask, ProjectHubDomainError>;
    readonly previewBoardGrooming: ProjectBoardService.ProjectBoardService["Service"]["previewGrooming"];
    readonly applyBoardGrooming: ProjectBoardService.ProjectBoardService["Service"]["applyGrooming"];
    readonly createTimer: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectHubTimerKind;
      readonly title: string;
      readonly promptHint: string;
      readonly schedule: ProjectHubTimerSchedule;
      readonly cancelOnEventKey?: string | null | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectHubTimer, ProjectHubDomainError>;
    readonly updateTimer: ProjectTimerService.ProjectTimerService["Service"]["update"];
    readonly cancelTimer: (
      projectId: ProjectId,
      timerId: string,
    ) => Effect.Effect<void, ProjectHubDomainError>;
    readonly resumeTimer: ProjectTimerService.ProjectTimerService["Service"]["resume"];
    readonly listOutboxPage: ProjectOutboxService.ProjectOutboxService["Service"]["listPage"];
    readonly publishOutbox: (input: {
      readonly projectId: ProjectId;
      readonly level: ProjectOutboxLevel;
      readonly title: string;
      readonly body: string;
      readonly dedupeKey?: string | null | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly relatedTaskId?: string | null | undefined;
      readonly relatedArtifactId?: string | null | undefined;
    }) => Effect.Effect<ProjectOutboxMessage, ProjectHubStorageError>;
    readonly markOutboxRead: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubDomainError>;
    readonly markAllOutboxRead: (
      projectId: ProjectId,
    ) => Effect.Effect<{ readonly markedCount: number }, ProjectHubDomainError>;
    readonly dismissOutbox: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubDomainError>;
    readonly answerOutbox: (input: {
      readonly projectId: ProjectId;
      readonly messageId: string;
      readonly optionId: string;
      readonly customText?: string | undefined;
      readonly expectedRevision?: number | undefined;
      readonly answerChannel?: ProjectOutboxAnswerChannel | undefined;
      readonly actor?: ProjectOutboxAnswerActor | undefined;
    }) => Effect.Effect<ProjectOutboxMessage, ProjectHubDomainError>;
    readonly triggerDream: (input: {
      readonly projectId: ProjectId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
    readonly listDreamRuns: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectDreamRun>, ProjectHubStorageError>;
    readonly revertDreamRun: (input: {
      readonly projectId: ProjectId;
      readonly dreamRunId: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<ProjectDreamRun, ProjectHubDomainError>;
  }
>()("t3/projectHub/ProjectHubService") {}

const make = Effect.gen(function* () {
  const analyticsOpt = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
  const db = yield* ProjectHubDb.ProjectHubDb;

  const recordHubAnalytics = (event: string, properties: Readonly<Record<string, unknown>>) =>
    Option.isSome(analyticsOpt)
      ? analyticsOpt.value.record(event, properties).pipe(Effect.ignoreCause, Effect.asVoid)
      : Effect.void;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const board = yield* ProjectBoardService.ProjectBoardService;
  const inbox = yield* ProjectInboxService.ProjectInboxService;
  const timers = yield* ProjectTimerService.ProjectTimerService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
  const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
  const dreams = yield* ProjectDreamService.ProjectDreamService;

  // Optional so isolated ProjectHub unit tests run without full Orchestrator V2 layers.
  const circuitBreakerOpt = yield* Effect.serviceOption(
    ProjectCircuitBreakerService.ProjectCircuitBreakerService,
  );
  const devOpsLoopsOpt = yield* Effect.serviceOption(ProjectHubDevOpsLoops.ProjectHubDevOpsLoops);
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const threadManagementOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const serverEnvironmentOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClientOpt = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettingsService);
  const prStacksOpt = yield* Effect.serviceOption(
    ProjectHubPrStacksService.ProjectHubPrStacksService,
  );
  const remoteThreadsOpt = yield* Effect.serviceOption(
    ProjectHubRemoteThreadService.ProjectHubRemoteThreadService,
  );
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;

  const snapshotRevisionRef = yield* Ref.make(0);
  const visitLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; waiters: number }
  >();

  const withVisitLock = <A, E, R>(
    projectId: ProjectId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const key = String(projectId);
        let entry = visitLocks.get(key);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
          visitLocks.set(key, entry);
        }
        entry.waiters += 1;
        return { key, entry };
      }),
      ({ entry }) => entry.semaphore.withPermits(1)(effect),
      ({ key, entry }) =>
        Effect.sync(() => {
          entry.waiters -= 1;
          if (entry.waiters <= 0 && visitLocks.get(key) === entry) {
            visitLocks.delete(key);
          }
        }),
    );

  const readyProviders = Option.isSome(providerRegistryOpt)
    ? providerRegistryOpt.value.getProviders.pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>,
        ),
      )
    : Effect.succeed([] as ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>);

  const isModelReady = (
    providers: ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>,
    selection: ModelSelection,
  ): boolean =>
    providers.some(
      (p) =>
        p.instanceId === selection.instanceId &&
        p.enabled &&
        p.status === "ready" &&
        p.models.some((m) => m.slug === selection.model),
    );

  // Opinionated worker defaults for a new Hub; a role whose model is not ready stays unset.
  const defaultWorkerModelPreferences = Effect.fn(
    "ProjectHubService.defaultWorkerModelPreferences",
  )(function* (patch?: ProjectHubWorkerModelPreferencesPatch) {
    const providers = yield* readyProviders;
    const pick = (selection: ModelSelection) =>
      isModelReady(providers, selection) ? selection : null;
    return {
      implementation:
        patch?.implementation !== undefined
          ? patch.implementation
          : pick(DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.implementation),
      review:
        patch?.review !== undefined
          ? patch.review
          : pick(DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review),
    } satisfies ProjectHubWorkerModelPreferences;
  });

  const pickDefaultModelSelection = Effect.fn("ProjectHubService.pickDefaultModelSelection")(
    function* (projectId: ProjectId, explicit?: ModelSelection | null) {
      if (explicit != null) return explicit;
      if (Option.isSome(projectServiceOpt)) {
        const projectOpt = yield* projectServiceOpt.value
          .getById(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const project = Option.getOrNull(projectOpt);
        if (project?.defaultModelSelection != null) {
          return project.defaultModelSelection;
        }
      }
      if (Option.isSome(providerRegistryOpt)) {
        const providers = yield* readyProviders;
        if (isModelReady(providers, DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator)) {
          return DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator;
        }
        const available = providers.find(
          (p) => p.enabled && p.status === "ready" && p.models.length > 0,
        );
        const firstModel = available?.models[0];
        if (available !== undefined && firstModel !== undefined) {
          return {
            instanceId: available.instanceId,
            model: firstModel.slug,
          } satisfies ModelSelection;
        }
      }
      return null;
    },
  );

  // A saved Coordinator model is applied by a rotation; one already running picks it up as it ends.
  const applyCoordinatorModel = (projectId: ProjectId) =>
    rotation.maybeRotateProject(projectId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("ProjectHub coordinator model-change rotation failed", {
          projectId,
          error: error.message,
        }),
      ),
    );

  // Tracks a Coordinator thread launched before its config save succeeds so retries adopt it.
  const pendingLaunchedCoordinators = new Map<ProjectId, ThreadId>();

  const isPendingCoordinatorReusable = (threadId: ThreadId) =>
    Option.isNone(threadManagementOpt)
      ? Effect.succeed(true)
      : threadManagementOpt.value.getThreadShell(threadId).pipe(
          Effect.map(
            (shell) => shell === null || (shell.deletedAt === null && shell.archivedAt === null),
          ),
          Effect.orElseSucceed(() => true),
        );

  const launchOrAdoptCoordinator = Effect.fn("ProjectHubService.launchOrAdoptCoordinator")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly modelSelection: ModelSelection | null;
      readonly commandId: CommandId;
    }): Effect.fn.Return<ThreadId | null> {
      const pendingThreadId = pendingLaunchedCoordinators.get(input.projectId);
      if (pendingThreadId !== undefined) {
        if (yield* isPendingCoordinatorReusable(pendingThreadId)) {
          return pendingThreadId;
        }
        pendingLaunchedCoordinators.delete(input.projectId);
      }
      if (Option.isNone(threadLaunchOpt) || input.modelSelection === null) {
        return null;
      }
      const launched = yield* threadLaunchOpt.value
        .launch({
          commandId: input.commandId,
          projectId: input.projectId,
          title: "Project Coordinator",
          titleRenamed: true,
          modelSelection: input.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (launched === null) {
        return null;
      }
      pendingLaunchedCoordinators.set(input.projectId, launched.threadId);
      return launched.threadId;
    },
  );

  const DISABLE_COORDINATOR_QUIESCE_TIMEOUT_MS = 10_000;

  const quiesceOnDisable = Effect.fn("ProjectHubService.quiesceOnDisable")(function* (
    projectId: ProjectId,
    coordinatorThreadId: ThreadId | null,
    callerThreadId?: ThreadId | null,
    snapshottedActiveRunId?: RunId | null,
  ) {
    yield* dreams.cancelActiveDream(projectId);
    // Drain any pre-disable memory write whose SQLite commit already won before returning.
    yield* memory.withWriteLock(() => Effect.void).pipe(Effect.ignore);
    if (
      coordinatorThreadId === null ||
      Option.isNone(threadManagementOpt) ||
      configService.isEnabledSync(projectId) ||
      snapshottedActiveRunId === null
    ) {
      return;
    }
    const threadManagement = threadManagementOpt.value;
    const interruptResult = yield* threadManagement
      .interruptThread({
        projectId,
        commandId: CommandId.make(yield* nextUuid()),
        threadId: coordinatorThreadId,
        ...(snapshottedActiveRunId === undefined ? {} : { runId: snapshottedActiveRunId }),
        reason: "Project Hub was turned off.",
      })
      .pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const squashed = Cause.squash(cause);
          const tag =
            typeof squashed === "object" && squashed !== null && "_tag" in squashed
              ? (squashed as { readonly _tag?: unknown })._tag
              : undefined;
          if (
            tag === "ThreadManagementThreadNotFoundError" ||
            tag === "ThreadManagementThreadNotInterruptibleError" ||
            tag === "ThreadManagementRunNotFoundError"
          ) {
            return Effect.succeed({ type: "no_active_run" as const });
          }
          return Effect.logWarning(
            "ProjectHubService failed to interrupt in-flight Coordinator turn on disable",
            {
              projectId,
              coordinatorThreadId,
              cause: Cause.pretty(cause),
            },
          ).pipe(Effect.as({ type: "no_active_run" as const }));
        }),
      );
    // Wait for the interrupted Coordinator turn to settle before reporting the Hub off, unless
    // the Coordinator itself invoked disable from inside its own active turn.
    if (interruptResult.type === "interrupt_requested" && callerThreadId !== coordinatorThreadId) {
      const waited = yield* threadManagement
        .waitForThread({
          projectId,
          threadId: coordinatorThreadId,
          runId: interruptResult.run.id,
          timeoutMs: DISABLE_COORDINATOR_QUIESCE_TIMEOUT_MS,
        })
        .pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "ProjectHubService failed while waiting for Coordinator turn to stop on disable",
              {
                projectId,
                coordinatorThreadId,
                runId: interruptResult.run.id,
                cause: Cause.pretty(cause),
              },
            ).pipe(Effect.as({ timedOut: true } as const));
          }),
        );
      if (waited?.timedOut === true) {
        return yield* new ProjectHubConflictError({
          entity: "ProjectHubConfig",
          id: projectId,
          reason:
            "Project Hub was turned off, but the Coordinator turn did not settle before timeout.",
        });
      }
    }
  });

  /**
   * Commits a disable transition and snapshots any active Coordinator run under the Coordinator's
   * thread lock so Orchestrator queue promotion cannot slip in between checking `enabled` and
   * committing a new run. Releases the thread lock before callers interrupt or await settlement.
   */
  const commitDisableAndSnapshotRun = Effect.fn("ProjectHubService.commitDisableAndSnapshotRun")(
    function* (
      projectId: ProjectId,
      existingCoordinatorThreadId: ThreadId | null,
      applyDisable: () => Effect.Effect<ProjectHubConfig, ProjectHubDomainError>,
    ) {
      if (
        existingCoordinatorThreadId === null ||
        Option.isNone(threadManagementOpt) ||
        !Object.hasOwn(threadManagementOpt.value, "withThreadLock") ||
        !Object.hasOwn(threadManagementOpt.value, "getActiveRunId")
      ) {
        const next = yield* applyDisable();
        return { next, activeRunId: undefined as RunId | null | undefined };
      }
      const threadManagement = threadManagementOpt.value;
      return yield* threadManagement.withThreadLock(
        existingCoordinatorThreadId,
        Effect.gen(function* () {
          const next = yield* applyDisable();
          if (next.enabled || next.coordinatorThreadId !== existingCoordinatorThreadId) {
            return { next, activeRunId: undefined as RunId | null | undefined };
          }
          const activeRunId = yield* threadManagement
            .getActiveRunId({ projectId, threadId: existingCoordinatorThreadId })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.undefined,
              ),
            );
          return { next, activeRunId };
        }),
      );
    },
  );

  const nudgePendingWorkOnEnable = Effect.fn("ProjectHubService.nudgePendingWorkOnEnable")(
    function* (
      projectId: ProjectId,
      coordinatorThreadId: ThreadId | null,
      options: {
        readonly nudgeInbox: boolean;
        readonly nudgeDreams: boolean;
        readonly resumeQueuedRuns: boolean;
      },
    ) {
      if (options.nudgeInbox && coordinatorThreadId !== null) {
        if ((yield* inbox.countPending(projectId)) > 0) {
          yield* inbox.notifyEnqueued(projectId, 0);
        }
      }
      if (
        options.resumeQueuedRuns &&
        coordinatorThreadId !== null &&
        Option.isSome(threadManagementOpt)
      ) {
        yield* threadManagementOpt.value.resumeQueuedRunsForThread(coordinatorThreadId).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "ProjectHubService failed to resume queued Coordinator runs on enable",
                  {
                    projectId,
                    coordinatorThreadId,
                    cause: Cause.pretty(cause),
                  },
                ),
          ),
        );
      }
      if (options.nudgeDreams) {
        const queuedProjects = yield* dreams
          .listProjectsWithQueued()
          .pipe(Effect.orElseSucceed((): ReadonlyArray<ProjectId> => []));
        if (queuedProjects.includes(projectId)) {
          yield* configService.notifyChange({ projectId, area: "dreams" });
        }
      }
    },
  );

  const enable: ProjectHubService["Service"]["enable"] = Effect.fn("ProjectHubService.enable")(
    function* (input) {
      let launchedCoordinator = false;
      let wasEnabled = false;
      let existedBefore = false;
      const saved = yield* rotation.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          const existing = yield* configService.get(input.projectId);
          existedBefore = existing !== null;
          wasEnabled = existing?.enabled ?? false;
          // Refuse before launching a Coordinator thread that the guarded upsert would orphan.
          yield* ProjectHubConfigService.assertHandoffReenableConfirmed({
            projectId: input.projectId,
            tombstone: existing?.handoffTombstone,
            confirmMovedTo: input.confirmMovedTo,
          });
          const modelSelection = yield* pickDefaultModelSelection(
            input.projectId,
            input.coordinatorModelSelection ?? existing?.coordinatorModelSelection,
          );

          let coordinatorThreadId = existing?.coordinatorThreadId ?? null;
          if (coordinatorThreadId === null && input.createCoordinatorThread !== false) {
            const commandId =
              existing !== null
                ? CommandId.make(`hub-enable-coordinator:${input.projectId}:${existing.updatedAt}`)
                : CommandId.make(yield* nextUuid());
            const launchedThreadId = yield* launchOrAdoptCoordinator({
              projectId: input.projectId,
              modelSelection,
              commandId,
            });
            if (launchedThreadId !== null) {
              coordinatorThreadId = launchedThreadId;
              launchedCoordinator = true;
            }
          }

          // Defaults apply to a new Hub only; an existing Hub keeps its stored config.
          const isNew = existing === null;
          const workerModelPreferences = isNew
            ? yield* defaultWorkerModelPreferences(input.workerModelPreferences)
            : input.workerModelPreferences;
          const upserted = yield* configService.upsert({
            projectId: input.projectId,
            enabled: true,
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            coordinatorThreadId,
            coordinatorModelSelection: modelSelection,
            ...(workerModelPreferences === undefined ? {} : { workerModelPreferences }),
            ...(isNew
              ? {
                  dreamConfig: ProjectHubConfigService.mergeDreamConfig(
                    ProjectHubConfigService.NEW_HUB_DREAM_CONFIG,
                    input.dreamConfig,
                  ),
                }
              : input.dreamConfig === undefined
                ? {}
                : { dreamConfig: input.dreamConfig }),
            ...(input.allowCrossProjectMessages === undefined
              ? {}
              : { allowCrossProjectMessages: input.allowCrossProjectMessages }),
            ...(input.maxWakesPerHour === undefined
              ? {}
              : { maxWakesPerHour: input.maxWakesPerHour }),
            ...(input.prStackCli === undefined ? {} : { prStackCli: input.prStackCli }),
            ...(input.confirmMovedTo === undefined ? {} : { confirmMovedTo: input.confirmMovedTo }),
          });
          if (upserted.coordinatorThreadId !== null) {
            pendingLaunchedCoordinators.delete(input.projectId);
          }
          if (existing !== null && existing.coordinatorThreadId !== upserted.coordinatorThreadId) {
            rotation.clearDeferredRotation(input.projectId);
          }
          return upserted;
        }),
      );

      // Every enable reconciles, so a retry repairs a timer write that failed after the config save.
      yield* timers.reconcileNightlyDream({ projectId: input.projectId });
      yield* memory.seedDefaults(input.projectId, saved.goal);
      yield* board.seedDefaultChannels(input.projectId);
      if (input.maxWakesPerHour !== undefined && Option.isSome(circuitBreakerOpt)) {
        yield* circuitBreakerOpt.value.onConfigUpdated(input.projectId);
      }
      if (input.coordinatorModelSelection != null) {
        yield* applyCoordinatorModel(input.projectId);
      }
      // Wake pending inbox work and queued dreams immediately on re-enable (or when a new
      // Coordinator is launched for held work), and always attempt queued-run resume so a retry
      // on an already-enabled Hub rescues preserved queued runs after a transient resume failure.
      yield* nudgePendingWorkOnEnable(input.projectId, saved.coordinatorThreadId, {
        nudgeInbox: launchedCoordinator || !wasEnabled,
        nudgeDreams: !wasEnabled,
        resumeQueuedRuns: saved.enabled,
      });
      if (!wasEnabled && saved.enabled) {
        yield* recordHubAnalytics("project_hub.enabled", {
          source: input.analyticsSource ?? "ui",
          bootstrapped: false,
          isReenable: existedBefore,
        });
      }

      return saved;
    },
  );

  const disable: ProjectHubService["Service"]["disable"] = Effect.fn("ProjectHubService.disable")(
    function* (input) {
      let wasEnabled = false;
      const disabled = yield* rotation.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          const existing = yield* configService.get(input.projectId);
          wasEnabled = existing?.enabled ?? false;
          const { next, activeRunId } = yield* commitDisableAndSnapshotRun(
            input.projectId,
            existing?.coordinatorThreadId ?? null,
            () =>
              configService.updateExisting({
                projectId: input.projectId,
                enabled: false,
              }),
          );
          rotation.clearDeferredRotation(input.projectId);
          yield* quiesceOnDisable(
            input.projectId,
            next.coordinatorThreadId,
            input.callerThreadId,
            activeRunId,
          );
          return next;
        }),
      );
      if (wasEnabled && !disabled.enabled) {
        yield* recordHubAnalytics("project_hub.disabled", {
          source: input.analyticsSource ?? "ui",
        });
      }
      return disabled;
    },
  );

  const updateConfig: ProjectHubService["Service"]["updateConfig"] = Effect.fn(
    "ProjectHubService.updateConfig",
  )(function* (input, session) {
    if (
      (input.voiceAutoRun !== undefined ||
        input.voiceCallMinutes !== undefined ||
        input.voiceCallUsd !== undefined) &&
      // Pairing is the trust boundary. Operators who can mint and consume links
      // can also pair as an interactive client.
      ((session?.deviceType !== "desktop" &&
        session?.deviceType !== "mobile" &&
        session?.deviceType !== "tablet") ||
        !session.subject ||
        session.subject === "mcp-client" ||
        session.subject.startsWith("agent") ||
        session.subject.startsWith("guest") ||
        input.analyticsSource === "mcp")
    ) {
      return yield* new ProjectHubValidationError({
        field:
          input.voiceCallMinutes !== undefined
            ? "voiceCallMinutes"
            : input.voiceCallUsd !== undefined
              ? "voiceCallUsd"
              : "voiceAutoRun",
        reason: "Only an interactive client can change voice policy.",
      });
    }
    if (input.nightlyDreamTime !== undefined) {
      // Reject a bad time before any config change lands.
      yield* ProjectTimerService.computeNextFireAt(
        { type: "fixed_time", timeOfDay: input.nightlyDreamTime },
        0,
      );
    }
    let wasEnabled: boolean | null = null;
    const updated =
      input.coordinatorThreadId !== undefined ||
      input.enabled !== undefined ||
      input.voiceAutoRun !== undefined ||
      input.voiceCallMinutes !== undefined ||
      input.voiceCallUsd !== undefined ||
      input.coordinatorModelSelection !== undefined
        ? yield* rotation.withProjectLock(
            input.projectId,
            Effect.gen(function* () {
              const existing = yield* configService.get(input.projectId);
              wasEnabled = existing?.enabled ?? false;
              const { next, activeRunId } =
                input.enabled === false
                  ? yield* commitDisableAndSnapshotRun(
                      input.projectId,
                      existing?.coordinatorThreadId ?? null,
                      () => configService.updateExisting(input),
                    )
                  : {
                      next: yield* configService.updateExisting(input),
                      activeRunId: undefined as RunId | null | undefined,
                    };
              if (input.coordinatorThreadId !== undefined) {
                pendingLaunchedCoordinators.delete(input.projectId);
              }
              if (
                !next.enabled ||
                (existing !== null && existing.coordinatorThreadId !== next.coordinatorThreadId)
              ) {
                rotation.clearDeferredRotation(input.projectId);
              }
              if (input.enabled === false && !next.enabled) {
                yield* quiesceOnDisable(
                  input.projectId,
                  next.coordinatorThreadId,
                  undefined,
                  activeRunId,
                );
              }
              return next;
            }),
          )
        : yield* configService.updateExisting(input);
    yield* timers.reconcileNightlyDream({
      projectId: input.projectId,
      timeOfDay: input.nightlyDreamTime,
    });
    if (input.attentionPolicy?.quietHours !== undefined) {
      // Fixed-time timers without their own timezone follow the Quiet Hours timezone.
      yield* timers.reconcileFixedTimeDeadlines(input.projectId);
    }
    if (input.maxWakesPerHour !== undefined && Option.isSome(circuitBreakerOpt)) {
      yield* circuitBreakerOpt.value.onConfigUpdated(input.projectId);
    }
    if (input.coordinatorModelSelection != null) {
      yield* applyCoordinatorModel(input.projectId);
    } else if (input.coordinatorModelSelection === null) {
      const sessionState = yield* configService.getCoordinatorSessionState(input.projectId);
      if (sessionState.session?.exitFallbackToDefault === true) {
        yield* applyCoordinatorModel(input.projectId);
      }
    }
    if (updated.enabled && (wasEnabled === false || input.enabled === true)) {
      yield* nudgePendingWorkOnEnable(input.projectId, updated.coordinatorThreadId, {
        nudgeInbox: wasEnabled === false,
        nudgeDreams: wasEnabled === false,
        resumeQueuedRuns: true,
      });
    }
    if (wasEnabled === false && updated.enabled) {
      yield* recordHubAnalytics("project_hub.enabled", {
        source: input.analyticsSource ?? "ui",
        bootstrapped: false,
        isReenable: true,
      });
    } else if (wasEnabled === true && !updated.enabled) {
      yield* recordHubAnalytics("project_hub.disabled", {
        source: input.analyticsSource ?? "ui",
      });
    }
    return updated;
  });

  const syncCoordinatorModelFromComposer: ProjectHubService["Service"]["syncCoordinatorModelFromComposer"] =
    Effect.fn("ProjectHubService.syncCoordinatorModelFromComposer")(function* (input) {
      const projectId = configService.findEnabledProjectByCoordinatorThreadSync(input.threadId);
      if (projectId === null) return false;
      const outcome = yield* rotation.withProjectLock(
        projectId,
        configService.syncCoordinatorModelFromComposer({
          projectId,
          expectedCoordinatorThreadId: input.threadId,
          modelSelection: input.modelSelection,
          ...(input.eventSequence === undefined ? {} : { eventSequence: input.eventSequence }),
          ...(input.occurredAtMs === undefined ? {} : { occurredAtMs: input.occurredAtMs }),
        }),
      );
      return outcome.updated;
    });

  const buildCatchUpBrief = Effect.fn("ProjectHubService.buildCatchUpBrief")(function* (input: {
    readonly projectId: ProjectId;
    readonly sinceIso: string;
    readonly generatedAt: string;
    readonly triggeredBy: ProjectHubCatchUpBrief["triggeredBy"];
    readonly pausedUntil: string;
  }) {
    interface CatchUpTaskRow {
      readonly id: string;
      readonly seq: number;
      readonly title: string;
      readonly status: ProjectBoardTaskStatus;
      readonly result_summary: string | null;
      readonly linked_pr_url: string | null;
      readonly activity_at: string;
    }
    interface CatchUpOutboxRow {
      readonly id: string;
      readonly level: ProjectOutboxLevel;
      readonly title: string;
      readonly body: string;
      readonly status: ProjectOutboxStatus;
      readonly created_at: string;
    }
    interface CatchUpPostRow {
      readonly id: string;
      readonly kind: ProjectBoardPostKind;
      readonly author_label: string;
      readonly body: string;
      readonly task_id: string | null;
      readonly created_at: string;
    }
    interface CatchUpMergedPrRow {
      readonly id: string;
      readonly source_id: string | null;
      readonly payload_json: string;
      readonly created_at: string;
    }
    interface CountRow {
      readonly count: number;
    }

    const [
      completedRows,
      completedCountRows,
      blockedOrFailedRows,
      blockedOrFailedCountRows,
      outboxRows,
      outboxCountRows,
      postRows,
      postCountRows,
      mergedPrRows,
    ] = yield* Effect.all([
      db.sql<CatchUpTaskRow>`
        SELECT
          id,
          seq,
          title,
          status,
          result_summary,
          linked_pr_url,
          COALESCE(completed_at, updated_at) AS activity_at
        FROM hub_tasks
        WHERE project_id = ${input.projectId}
          AND status = 'completed'
          AND COALESCE(completed_at, updated_at) >= ${input.sinceIso}
        ORDER BY COALESCE(completed_at, updated_at) DESC, seq DESC
        LIMIT ${CATCHUP_SECTION_LIMIT}
      `,
      db.sql<CountRow>`
        SELECT COUNT(*) AS count
        FROM hub_tasks
        WHERE project_id = ${input.projectId}
          AND status = 'completed'
          AND COALESCE(completed_at, updated_at) >= ${input.sinceIso}
      `,
      db.sql<CatchUpTaskRow>`
        SELECT
          id,
          seq,
          title,
          status,
          result_summary,
          linked_pr_url,
          updated_at AS activity_at
        FROM hub_tasks
        WHERE project_id = ${input.projectId}
          AND (
            status = 'blocked'
            OR (status = 'failed' AND updated_at >= ${input.sinceIso})
          )
        ORDER BY CASE status WHEN 'blocked' THEN 0 ELSE 1 END ASC, updated_at DESC, seq DESC
        LIMIT ${CATCHUP_SECTION_LIMIT}
      `,
      db.sql<CountRow>`
        SELECT COUNT(*) AS count
        FROM hub_tasks
        WHERE project_id = ${input.projectId}
          AND (
            status = 'blocked'
            OR (status = 'failed' AND updated_at >= ${input.sinceIso})
          )
      `,
      db.sql<CatchUpOutboxRow>`
        SELECT id, level, title, body, status, created_at
        FROM hub_outbox_messages
        WHERE project_id = ${input.projectId}
          AND status IN ('delivered', 'pending')
          AND level != 'silent'
          AND (
            created_at >= ${input.sinceIso}
            OR (delivered_at IS NOT NULL AND delivered_at >= ${input.sinceIso})
          )
        ORDER BY
          CASE level WHEN 'urgent' THEN 0 WHEN 'attention' THEN 1 ELSE 2 END ASC,
          COALESCE(delivered_at, created_at) DESC,
          rowid DESC
        LIMIT ${CATCHUP_SECTION_LIMIT}
      `,
      db.sql<CountRow>`
        SELECT COUNT(*) AS count
        FROM hub_outbox_messages
        WHERE project_id = ${input.projectId}
          AND status IN ('delivered', 'pending')
          AND level != 'silent'
          AND (
            created_at >= ${input.sinceIso}
            OR (delivered_at IS NOT NULL AND delivered_at >= ${input.sinceIso})
          )
      `,
      db.sql<CatchUpPostRow>`
        SELECT id, kind, author_label, body, task_id, created_at
        FROM hub_posts
        WHERE project_id = ${input.projectId}
          AND kind IN ('decision', 'review')
          AND created_at >= ${input.sinceIso}
        ORDER BY created_at DESC, rowid DESC
        LIMIT ${CATCHUP_SECTION_LIMIT}
      `,
      db.sql<CountRow>`
        SELECT COUNT(*) AS count
        FROM hub_posts
        WHERE project_id = ${input.projectId}
          AND kind IN ('decision', 'review')
          AND created_at >= ${input.sinceIso}
      `,
      db.sql<CatchUpMergedPrRow>`
        SELECT id, source_id, payload_json, created_at
        FROM hub_inbox_events
        WHERE project_id = ${input.projectId}
          AND kind = 'pr_status_changed'
          AND created_at >= ${input.sinceIso}
          AND json_extract(payload_json, '$.state') = 'merged'
          AND (coalesced_into_batch_id IS NULL OR coalesced_into_batch_id != '__track_state_marker__')
        ORDER BY created_at DESC, rowid DESC
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "hub.buildCatchUpBrief", cause }),
      ),
    );

    const seenMergedPrKeys = new Set<string>();
    const allMergedPullRequests: Array<ProjectHubCatchUpMergedPrItem> = [];
    for (const row of mergedPrRows) {
      const parsed = parseMergedPrInboxPayload(row.payload_json);
      if (parsed === null || parsed.state !== "merged") continue;
      const rawPrKey =
        typeof parsed.prKey === "string" && parsed.prKey.trim().length > 0
          ? parsed.prKey.trim()
          : row.source_id !== null && row.source_id.trim().length > 0
            ? row.source_id.trim()
            : row.id;
      const rawUrl =
        typeof parsed.url === "string" && parsed.url.trim().length > 0 ? parsed.url.trim() : null;
      const dedupeKey = rawPrKey || rawUrl || row.id;
      if (seenMergedPrKeys.has(dedupeKey)) continue;
      seenMergedPrKeys.add(dedupeKey);
      const rawNumber =
        typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number >= 1
          ? parsed.number
          : null;
      const rawRepo =
        typeof parsed.repository === "string" && parsed.repository.trim().length > 0
          ? parsed.repository.trim()
          : null;
      const rawTitle =
        typeof parsed.title === "string" && parsed.title.trim().length > 0
          ? truncateCatchUpPreview(parsed.title)
          : null;
      const rawBaseBranch =
        typeof parsed.baseBranch === "string" && parsed.baseBranch.trim().length > 0
          ? parsed.baseBranch.trim()
          : null;
      const rawMergedBy =
        typeof parsed.mergedBy === "string" && parsed.mergedBy.trim().length > 0
          ? parsed.mergedBy.trim()
          : null;
      allMergedPullRequests.push({
        id: row.id,
        prKey: rawPrKey,
        number: rawNumber,
        repository: rawRepo,
        title: rawTitle,
        url: rawUrl,
        baseBranch: rawBaseBranch,
        mergedBy: rawMergedBy,
        mergedAt: row.created_at,
      });
    }

    return {
      since: input.sinceIso,
      generatedAt: input.generatedAt,
      triggeredBy: input.triggeredBy,
      pausedUntil: input.pausedUntil,
      completedTasks: completedRows.map((row) => ({
        id: row.id,
        seq: Number(row.seq),
        title: row.title,
        status: row.status,
        resultSummary:
          row.result_summary !== null && row.result_summary.trim().length > 0
            ? truncateCatchUpPreview(row.result_summary)
            : null,
        linkedPrUrl: row.linked_pr_url,
        updatedAt: row.activity_at,
      })),
      completedTasksTotal: Number(completedCountRows[0]?.count ?? 0),
      blockedOrFailedTasks: blockedOrFailedRows.map((row) => ({
        id: row.id,
        seq: Number(row.seq),
        title: row.title,
        status: row.status,
        resultSummary:
          row.result_summary !== null && row.result_summary.trim().length > 0
            ? truncateCatchUpPreview(row.result_summary)
            : null,
        linkedPrUrl: row.linked_pr_url,
        updatedAt: row.activity_at,
      })),
      blockedOrFailedTasksTotal: Number(blockedOrFailedCountRows[0]?.count ?? 0),
      unreadOutbox: outboxRows.map((row) => ({
        id: row.id,
        level: row.level,
        title: row.title,
        body: truncateCatchUpPreview(row.body),
        status: row.status,
        createdAt: row.created_at,
      })),
      unreadOutboxTotal: Number(outboxCountRows[0]?.count ?? 0),
      recentDecisionsAndReviews: postRows.map((row) => ({
        id: row.id,
        kind: row.kind,
        authorLabel: row.author_label,
        body: truncateCatchUpPreview(row.body),
        taskId: row.task_id,
        createdAt: row.created_at,
      })),
      recentDecisionsAndReviewsTotal: Number(postCountRows[0]?.count ?? 0),
      mergedPullRequests: allMergedPullRequests.slice(0, CATCHUP_SECTION_LIMIT),
      mergedPullRequestsTotal: allMergedPullRequests.length,
    } satisfies ProjectHubCatchUpBrief;
  });

  const acknowledgeUserVisit: ProjectHubService["Service"]["acknowledgeUserVisit"] = Effect.fn(
    "ProjectHubService.acknowledgeUserVisit",
  )(function* (input) {
    return yield* withVisitLock(
      input.projectId,
      Effect.gen(function* () {
        const serverTimeZone = resolveSystemIanaTimezone();
        if (input.dismissBrief === true) {
          return yield* configService.dismissActiveCatchUpBrief(input.projectId, serverTimeZone);
        }

        const state = yield* configService.inspectUserVisitState(input.projectId);
        const now = yield* nowIso;
        const nowMs = parseIsoEpochMs(now) ?? (yield* nowEpochMs);
        const suppression = evaluateAttentionSuppression(
          nowMs,
          state.config.attentionPolicy,
          serverTimeZone,
        );

        if (suppression.paused && state.activeCatchUpBriefReceipt !== null) {
          return {
            wasSuppressed: false,
            dndPaused: true,
            pausedUntil: suppression.pausedUntil,
            lastUserVisitAt:
              state.lastUserVisitAt ?? state.activeCatchUpBriefReceipt.brief.generatedAt,
            previousVisitAt: state.activeCatchUpBriefReceipt.previousVisitAt,
            brief: state.activeCatchUpBriefReceipt.brief,
            config: state.config,
          } satisfies ProjectHubAcknowledgeVisitResult;
        }

        if (suppression.suppressed && suppression.activeReason !== null) {
          const pausedUntil = computeDndPauseUntilIso(
            nowMs,
            state.config.attentionPolicy,
            undefined,
            serverTimeZone,
          );
          const prevMs =
            state.lastUserVisitAt !== null ? parseIsoEpochMs(state.lastUserVisitAt) : null;
          const sinceIso =
            prevMs !== null && prevMs <= nowMs && state.lastUserVisitAt !== null
              ? state.lastUserVisitAt
              : isoFromEpochMs(nowMs - DEFAULT_CATCHUP_WINDOW_MS);

          yield* outbox.flushPendingDigests(now, input.projectId, { ignoreSuppression: true });
          const brief = yield* buildCatchUpBrief({
            projectId: input.projectId,
            sinceIso,
            generatedAt: now,
            triggeredBy: suppression.activeReason,
            pausedUntil,
          });

          return yield* configService.commitUserVisitPause({
            projectId: input.projectId,
            visitAt: now,
            serverTimeZone,
            receipt: {
              brief,
              previousVisitAt: state.lastUserVisitAt,
            },
          });
        }

        return yield* configService.recordNonSuppressedUserVisit(
          input.projectId,
          now,
          serverTimeZone,
        );
      }),
    );
  });

  const resumeAttentionSuppression: ProjectHubService["Service"]["resumeAttentionSuppression"] =
    Effect.fn("ProjectHubService.resumeAttentionSuppression")(function* (input) {
      return yield* configService.resumeAttentionSuppression(input.projectId);
    });

  const assertLiveProject = Effect.fn("ProjectHubService.assertLiveProject")(function* (
    projectId: ProjectId,
    operation: string,
  ) {
    if (Option.isNone(projectServiceOpt)) {
      return;
    }
    const projectOpt = yield* projectServiceOpt.value
      .getById(projectId)
      .pipe(Effect.mapError((cause) => new ProjectHubStorageError({ operation, cause })));
    if (Option.isNone(projectOpt) || projectOpt.value.deletedAt != null) {
      return yield* new ProjectHubNotFoundError({
        entity: "Project",
        id: projectId,
      });
    }
  });

  const listHubs: ProjectHubService["Service"]["listHubs"] = Effect.fn(
    "ProjectHubService.listHubs",
  )(function* (options) {
    const enabledConfigs = yield* configService.listEnabledConfigs();
    const environmentId =
      options?.environmentId ??
      (Option.isSome(serverEnvironmentOpt)
        ? yield* serverEnvironmentOpt.value.getEnvironmentId.pipe(
            Effect.orElseSucceed(() => EnvironmentId.make("local")),
          )
        : EnvironmentId.make("local"));

    const shellsById = new Map<
      ProjectId,
      { readonly title: string; readonly workspaceRoot: string }
    >();
    let filterToLiveProjects = false;
    if (enabledConfigs.length > 0 && Option.isSome(projectServiceOpt)) {
      filterToLiveProjects = true;
      const shells = yield* projectServiceOpt.value
        .listShells({ projectIds: enabledConfigs.map((cfg) => cfg.projectId) })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "listHubs.listShells", cause }),
          ),
        );
      for (const shell of shells) {
        shellsById.set(shell.id, {
          title: shell.title,
          workspaceRoot: shell.workspaceRoot,
        });
      }
    }

    const liveConfigs = filterToLiveProjects
      ? enabledConfigs.filter((cfg) => shellsById.has(cfg.projectId))
      : enabledConfigs;

    return yield* Effect.forEach(liveConfigs, (cfg) =>
      Effect.gen(function* () {
        const channels = yield* board.listChannels(cfg.projectId);
        const shell = shellsById.get(cfg.projectId);
        return {
          projectId: cfg.projectId,
          title: shell?.title ?? cfg.projectId,
          workspaceRoot: shell?.workspaceRoot ?? null,
          goal: cfg.goal,
          coordinatorThreadId: cfg.coordinatorThreadId,
          channels: channels.map((channel) => channel.name),
          allowCrossProjectMessages: cfg.allowCrossProjectMessages,
          environmentId,
        } satisfies ProjectHubDirectoryEntry;
      }),
    );
  });

  const ensureCoordinatorAfterBootstrapCommit = Effect.fn(
    "ProjectHubService.bootstrap.ensureCoordinator",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly bootstrapKey: string | null;
    readonly currentConfig: ProjectHubConfig;
    readonly modelSelection: ModelSelection | null;
    readonly shouldCreateCoordinator: boolean;
  }): Effect.fn.Return<ProjectHubConfig, ProjectHubDomainError> {
    if (
      input.currentConfig.coordinatorThreadId !== null ||
      !input.shouldCreateCoordinator ||
      input.modelSelection === null
    ) {
      return input.currentConfig;
    }
    const commandId =
      input.bootstrapKey !== null
        ? CommandId.make(`hub-bootstrap:${input.projectId}:${input.bootstrapKey}`)
        : CommandId.make(yield* nextUuid());
    const coordinatorThreadId = yield* launchOrAdoptCoordinator({
      projectId: input.projectId,
      modelSelection: input.modelSelection,
      commandId,
    });
    if (coordinatorThreadId === null) {
      return input.currentConfig;
    }
    const updated = yield* configService.updateExisting({
      projectId: input.projectId,
      coordinatorThreadId,
    });
    pendingLaunchedCoordinators.delete(input.projectId);
    return updated;
  });

  const replayBootstrapReceiptLocked = Effect.fn("ProjectHubService.replayBootstrapReceiptLocked")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly bootstrapKey: string;
      readonly sourceEnvironmentId: EnvironmentId | null;
      readonly sourceProjectId: ProjectId | null;
      readonly sourceThreadId: ThreadId | null;
      readonly requestedCreateCoordinator: boolean;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
    }): Effect.fn.Return<ProjectHubBootstrapResult | null, ProjectHubDomainError> {
      const receiptRows = yield* db.sql<{
        readonly source_environment_id: string | null;
        readonly source_project_id: string | null;
        readonly create_coordinator_thread: number;
        readonly result_json: string;
      }>`
        SELECT source_environment_id, source_project_id, create_coordinator_thread, result_json
        FROM hub_bootstrap_receipts
        WHERE project_id = ${input.projectId} AND bootstrap_key = ${input.bootstrapKey}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "bootstrap.readReceipt", cause }),
        ),
      );
      const receiptRow = receiptRows[0];
      if (receiptRow === undefined) {
        return null;
      }
      const { result: storedResult, sourceThreadId: storedSourceThreadId } =
        decodeBootstrapReceiptPayload(receiptRow.result_json);
      const expectedSourceThreadId =
        input.sourceEnvironmentId === null && input.sourceProjectId === null
          ? input.sourceThreadId
          : null;
      if (
        receiptRow.source_environment_id !== input.sourceEnvironmentId ||
        receiptRow.source_project_id !== input.sourceProjectId ||
        storedSourceThreadId !== expectedSourceThreadId
      ) {
        return yield* new ProjectHubConflictError({
          entity: "ProjectHubBootstrap",
          id: `${input.projectId}:${input.bootstrapKey}`,
          reason:
            storedSourceThreadId !== expectedSourceThreadId
              ? "Bootstrap key belongs to a different caller thread or client."
              : "Bootstrap key belongs to a different source project or environment.",
        });
      }
      const currentConfig = yield* configService.refreshProjectCache(input.projectId);
      if (currentConfig === null || currentConfig.handoffTombstone != null) {
        return yield* new ProjectHubConflictError({
          entity: "ProjectHubBootstrap",
          id: `${input.projectId}:${input.bootstrapKey}`,
          reason:
            currentConfig?.handoffTombstone != null
              ? `Project Hub has been handed off to '${currentConfig.handoffTombstone.movedTo}'; bootstrap receipts cannot be replayed on a handed-off Hub.`
              : "Project Hub is no longer configured; bootstrap receipts cannot be replayed.",
        });
      }
      if (!currentConfig.enabled) {
        if (storedSourceThreadId !== null) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubBootstrap",
            id: `${input.projectId}:${input.bootstrapKey}`,
            reason:
              "Project Hub is disabled; self-bootstrap receipts cannot be replayed on a disabled Hub.",
          });
        }
        // Replaying a committed cross-project/client receipt on a reversibly disabled Hub returns
        // the stored result read-only without launching a Coordinator or reconciling disk/timers.
        return {
          ...storedResult,
          config: currentConfig,
          channels: yield* board.listChannels(input.projectId),
        } satisfies ProjectHubBootstrapResult;
      }
      const persistedCreateCoordinator = receiptRow.create_coordinator_thread === 1;
      const hasCrossProjectHandoff =
        storedResult.handoffEvent !== null &&
        storedResult.handoffEvent.kind === "cross_project_message";
      const allowReplayLaunch =
        persistedCreateCoordinator &&
        input.requestedCreateCoordinator &&
        currentConfig.enabled &&
        (!hasCrossProjectHandoff || currentConfig.allowCrossProjectMessages);
      const modelSelection = yield* pickDefaultModelSelection(
        input.projectId,
        input.coordinatorModelSelection ?? currentConfig.coordinatorModelSelection,
      );
      const finalConfig = yield* ensureCoordinatorAfterBootstrapCommit({
        projectId: input.projectId,
        bootstrapKey: input.bootstrapKey,
        currentConfig,
        modelSelection,
        shouldCreateCoordinator: allowReplayLaunch,
      });
      yield* memory.reconcileProjectDisk(input.projectId);
      yield* timers.reconcileNightlyDream({ projectId: input.projectId });
      return {
        ...storedResult,
        config: finalConfig,
        channels: yield* board.listChannels(input.projectId),
      } satisfies ProjectHubBootstrapResult;
    },
  );

  const replayBootstrapReceipt: ProjectHubService["Service"]["replayBootstrapReceipt"] = Effect.fn(
    "ProjectHubService.replayBootstrapReceipt",
  )(function* <E = never>(
    input: Parameters<ProjectHubService["Service"]["replayBootstrapReceipt"]>[0] & {
      readonly beforeCommit?: Effect.Effect<void, E> | undefined;
    },
  ) {
    const bootstrapKey = input.bootstrapKey.trim();
    if (bootstrapKey.length === 0) return null;
    return yield* rotation.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        if (input.beforeCommit !== undefined) {
          yield* input.beforeCommit;
        }
        return yield* replayBootstrapReceiptLocked({
          projectId: input.projectId,
          bootstrapKey,
          sourceEnvironmentId: input.sourceEnvironmentId ?? null,
          sourceProjectId: input.sourceProjectId ?? null,
          sourceThreadId: input.sourceThreadId ?? null,
          requestedCreateCoordinator: input.createCoordinatorThread !== false,
          coordinatorModelSelection: input.coordinatorModelSelection,
        });
      }),
    );
  });

  const bootstrapProject: ProjectHubService["Service"]["bootstrapProject"] = Effect.fn(
    "ProjectHubService.bootstrapProject",
  )(function* (input) {
    yield* assertLiveProject(input.projectId, "bootstrap.lookupProject");

    // Validate the full payload upfront before mutating any DB, filesystem, or thread state.
    if (input.nightlyDreamTime !== undefined) {
      yield* ProjectTimerService.computeNextFireAt(
        { type: "fixed_time", timeOfDay: input.nightlyDreamTime },
        0,
      );
    }
    const allowCrossProjectMessages =
      input.allowCrossProjectMessages ?? DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES;
    const trimmedHandoff = input.handoffPrompt?.trim() ?? "";
    const handoffHopCount = input.hopCount ?? 1;
    if (
      (trimmedHandoff.length > 0 && input.sourceProjectId !== undefined) ||
      input.hopCount !== undefined
    ) {
      if (!Number.isInteger(handoffHopCount) || handoffHopCount < 1) {
        return yield* new ProjectHubValidationError({
          field: "hopCount",
          reason: "hopCount must be a positive integer.",
        });
      }
      if (handoffHopCount > MAX_CROSS_PROJECT_HOP_COUNT) {
        return yield* new ProjectHubValidationError({
          field: "hopCount",
          reason: `Cross-project bootstrap handoff hopCount (${handoffHopCount}) exceeds the maximum hop depth of ${MAX_CROSS_PROJECT_HOP_COUNT}. Handle locally or notify the user instead of extending the chain.`,
        });
      }
    }
    if (
      !allowCrossProjectMessages &&
      trimmedHandoff.length > 0 &&
      input.sourceProjectId !== undefined
    ) {
      return yield* new ProjectHubCrossProjectDeniedError({
        projectId: input.projectId,
        reason: "Cannot enqueue a cross-project handoff when allowCrossProjectMessages is false.",
      });
    }

    const requestedChannelSet = new Set<string>();
    const normalizedChannels: Array<string> = [];
    for (const rawChannel of input.channels ?? []) {
      const normalized = normalizeCrossProjectChannelName(rawChannel);
      if (normalized === null) {
        return yield* new ProjectHubValidationError({
          field: "channels",
          reason: `Invalid channel name '${rawChannel}' (use lowercase alphanumeric, '-' or '_').`,
        });
      }
      if (!requestedChannelSet.has(normalized)) {
        requestedChannelSet.add(normalized);
        normalizedChannels.push(normalized);
      }
    }

    const normalizedTasks: Array<{
      readonly title: string;
      readonly description: string;
      readonly channelName: string;
      readonly priority: number;
      readonly labels: ReadonlyArray<string>;
    }> = [];
    for (const task of input.tasks ?? []) {
      const trimmedTitle = task.title.trim();
      if (trimmedTitle.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "tasks.title",
          reason: "Task title must not be empty.",
        });
      }
      let channelName = "tasks";
      if (task.channelName !== undefined) {
        const normalized = normalizeCrossProjectChannelName(task.channelName);
        if (normalized === null) {
          return yield* new ProjectHubValidationError({
            field: "tasks.channelName",
            reason: `Invalid channel name '${task.channelName}' (use lowercase alphanumeric, '-' or '_').`,
          });
        }
        channelName = normalized;
      }
      if (task.priority !== undefined && (!Number.isInteger(task.priority) || task.priority < 0)) {
        return yield* new ProjectHubValidationError({
          field: "tasks.priority",
          reason: "Task priority must be a non-negative integer.",
        });
      }
      const priority = Math.max(0, Math.min(task.priority ?? 50, 1000));
      const labels = Array.from(new Set((task.labels ?? []).map((l) => l.trim()).filter(Boolean)));
      normalizedTasks.push({
        title: trimmedTitle,
        description: task.description ?? "",
        channelName,
        priority,
        labels,
      });
    }

    if (
      input.instructions !== undefined &&
      Buffer.byteLength(input.instructions, "utf8") > ProjectMemoryService.MAX_MEMORY_FILE_BYTES
    ) {
      return yield* new ProjectHubValidationError({
        field: "instructions",
        reason: `exceeds maximum memory file size of ${ProjectMemoryService.MAX_MEMORY_FILE_BYTES} bytes`,
      });
    }
    if (
      input.memory !== undefined &&
      Buffer.byteLength(input.memory, "utf8") > ProjectMemoryService.MAX_MEMORY_FILE_BYTES
    ) {
      return yield* new ProjectHubValidationError({
        field: "memory",
        reason: `exceeds maximum memory file size of ${ProjectMemoryService.MAX_MEMORY_FILE_BYTES} bytes`,
      });
    }

    const seenArtifactSlugs = new Set<string>();
    const validatedArtifacts: Array<{
      readonly slug: string;
      readonly title: string;
      readonly kind: ProjectArtifactKind;
      readonly mimeType: string;
      readonly preparedContent: string;
      readonly byteSize: number;
      readonly summary: string;
      readonly tags: ReadonlyArray<string>;
      readonly pinned: boolean;
    }> = [];
    for (const artifactInput of input.artifacts ?? []) {
      const validated = yield* artifacts.validatePublishInput({
        slug: artifactInput.slug,
        title: artifactInput.title,
        kind: artifactInput.kind ?? "markdown",
        content: artifactInput.content,
      });
      if (seenArtifactSlugs.has(validated.slug)) {
        return yield* new ProjectHubValidationError({
          field: "artifacts.slug",
          reason: `Duplicate artifact slug '${validated.slug}' in bootstrap payload.`,
        });
      }
      seenArtifactSlugs.add(validated.slug);
      validatedArtifacts.push({
        ...validated,
        summary: artifactInput.summary ?? "",
        tags: Array.from(new Set((artifactInput.tags ?? []).map((t) => t.trim()).filter(Boolean))),
        pinned: artifactInput.pinned ?? true,
      });
    }

    const rawBootstrapKey = input.bootstrapKey?.trim();
    const bootstrapKey =
      rawBootstrapKey !== undefined && rawBootstrapKey.length > 0 ? rawBootstrapKey : null;
    const callerSourceEnvironmentId = input.sourceEnvironmentId ?? null;
    const callerSourceProjectId = input.sourceProjectId ?? null;
    const expectedReceiptSourceThreadId =
      callerSourceEnvironmentId === null && callerSourceProjectId === null
        ? (input.sourceThreadId ?? null)
        : null;
    const requestedCreateCoordinator = input.createCoordinatorThread !== false;

    const matchesBootstrapReceiptOwner = (
      row: {
        readonly source_environment_id: string | null;
        readonly source_project_id: string | null;
      },
      storedSourceThreadId: ThreadId | null,
    ): boolean =>
      row.source_environment_id === callerSourceEnvironmentId &&
      row.source_project_id === callerSourceProjectId &&
      storedSourceThreadId === expectedReceiptSourceThreadId;

    const ensureCoordinatorAfterCommit = (
      currentConfig: ProjectHubConfig,
      modelSelection: ModelSelection | null,
      shouldCreateCoordinator: boolean,
    ) =>
      ensureCoordinatorAfterBootstrapCommit({
        projectId: input.projectId,
        bootstrapKey,
        currentConfig,
        modelSelection,
        shouldCreateCoordinator,
      });

    // Runs on the first commit and on every replay, so an interrupted bootstrap still gets one.
    const ensureNightlyDream = () =>
      timers.reconcileNightlyDream({
        projectId: input.projectId,
        ...(input.nightlyDreamTime === undefined ? {} : { timeOfDay: input.nightlyDreamTime }),
      });

    return yield* rotation.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        if (input.beforeCommit !== undefined) {
          yield* input.beforeCommit;
        }
        if (bootstrapKey !== null) {
          const replayed = yield* replayBootstrapReceiptLocked({
            projectId: input.projectId,
            bootstrapKey,
            sourceEnvironmentId: callerSourceEnvironmentId,
            sourceProjectId: callerSourceProjectId,
            sourceThreadId: expectedReceiptSourceThreadId,
            requestedCreateCoordinator,
            coordinatorModelSelection: input.coordinatorModelSelection,
          });
          if (replayed !== null) {
            input.onReplay?.();
            return replayed;
          }
        }

        const existingConfig = yield* configService.get(input.projectId);
        if (existingConfig !== null) {
          if (!existingConfig.allowCrossProjectMessages) {
            return yield* new ProjectHubCrossProjectDeniedError({
              projectId: input.projectId,
              reason:
                "Target project has disabled incoming cross-project messages and already has a configured Project Hub.",
            });
          }
          return yield* new ProjectHubConflictError({
            entity: "ProjectHub",
            id: input.projectId,
            reason:
              "Project Hub is already configured for this project; bootstrap_project only initializes unconfigured Hubs. Change an existing Hub with `project_hub update_config`.",
          });
        }

        const modelSelection = yield* pickDefaultModelSelection(
          input.projectId,
          input.coordinatorModelSelection,
        );
        const workerModelPreferences = yield* defaultWorkerModelPreferences(
          input.workerModelPreferences,
        );
        const dreamConfig = ProjectHubConfigService.mergeDreamConfig(
          ProjectHubConfigService.NEW_HUB_DREAM_CONFIG,
          input.dreamConfig,
        );
        const attentionPolicy =
          input.attentionPolicy !== undefined
            ? ProjectHubConfigService.mergeAttentionPolicy(
                input.attentionPolicy,
                ProjectHubConfigService.DEFAULT_ATTENTION_POLICY,
              )
            : ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
        const prStackCli = input.prStackCli ?? DEFAULT_PROJECT_HUB_PR_STACK_CLI;
        const now = yield* nowIso;
        const goal = input.goal ?? "";
        const sourceThreadId = input.sourceThreadId ?? null;

        // Prepare channels: defaults + requested channels + task channels (deduplicated).
        const channelDefs: Array<{
          readonly id: string;
          readonly name: string;
          readonly description: string;
        }> = [];
        const channelNamesSeen = new Set<string>();
        for (const def of ProjectBoardService.DEFAULT_BOARD_CHANNELS) {
          channelNamesSeen.add(def.name);
          channelDefs.push({ id: yield* nextUuid(), name: def.name, description: def.description });
        }
        for (const name of normalizedChannels) {
          if (channelNamesSeen.has(name)) continue;
          channelNamesSeen.add(name);
          channelDefs.push({
            id: yield* nextUuid(),
            name,
            description:
              name === "friction"
                ? "Cross-project friction reports, bugs, and ergonomics feedback"
                : `Project channel #${name}`,
          });
        }
        for (const task of normalizedTasks) {
          if (channelNamesSeen.has(task.channelName)) continue;
          channelNamesSeen.add(task.channelName);
          channelDefs.push({
            id: yield* nextUuid(),
            name: task.channelName,
            description: `Project channel #${task.channelName}`,
          });
        }
        const channelIdByName = new Map(channelDefs.map((c) => [c.name, c.id]));

        // Prepare memory files (INSTRUCTIONS.md, MEMORY.md, decisions.md).
        const seededMemoryPaths: Array<string> = [];
        if (input.instructions !== undefined) seededMemoryPaths.push("INSTRUCTIONS.md");
        if (input.memory !== undefined) seededMemoryPaths.push("MEMORY.md");

        const memorySeeds = [
          {
            relPath: "INSTRUCTIONS.md",
            content: input.instructions ?? ProjectMemoryService.defaultInstructionsContent(goal),
            summary:
              input.instructions !== undefined
                ? "Project-wide instructions seeded during Hub bootstrap"
                : "Static project mission and operating rules",
            pinned: true,
            reason:
              input.instructions !== undefined
                ? "Bootstrap INSTRUCTIONS.md"
                : "Initial Project Hub seed",
            actorKind: (input.instructions !== undefined
              ? "coordinator"
              : "system") satisfies ProjectMemoryActorKind,
            actorThreadId: input.instructions !== undefined ? sourceThreadId : null,
          },
          {
            relPath: "MEMORY.md",
            content: input.memory ?? ProjectMemoryService.defaultMemoryContent(goal),
            summary:
              input.memory !== undefined
                ? "Project memory index seeded during Hub bootstrap"
                : "Compact pointer index to project knowledge",
            pinned: true,
            reason: input.memory !== undefined ? "Bootstrap MEMORY.md" : "Initial Project Hub seed",
            actorKind: (input.memory !== undefined
              ? "coordinator"
              : "system") satisfies ProjectMemoryActorKind,
            actorThreadId: input.memory !== undefined ? sourceThreadId : null,
          },
          {
            relPath: "decisions.md",
            content: ProjectMemoryService.DEFAULT_DECISIONS_CONTENT,
            summary: "Chronological architectural decision log",
            pinned: false,
            reason: "Initial Project Hub seed",
            actorKind: "system" satisfies ProjectMemoryActorKind,
            actorThreadId: null,
          },
        ];
        const preparedMemories = yield* Effect.forEach(memorySeeds, (seed) =>
          Effect.gen(function* () {
            const revisionId = yield* nextUuid();
            const sha256 = yield* sha256Hex(seed.content);
            const byteSize = Buffer.byteLength(seed.content, "utf8");
            return { ...seed, revisionId, sha256, byteSize };
          }),
        );

        // Prepare artifacts with per-attempt unique paths so cleanup exclusively owns its staged files.
        const preparedArtifacts = yield* Effect.forEach(validatedArtifacts, (art) =>
          Effect.gen(function* () {
            const artifactId = yield* nextUuid();
            const versionId = yield* nextUuid();
            const sha256 = yield* sha256Hex(art.preparedContent);
            const storageRelPath = `${artifactId}/v1-${versionId}.${ProjectArtifactService.EXT_BY_KIND[art.kind]}`;
            const absPath = path.join(db.artifactsDir(input.projectId), storageRelPath);
            return { ...art, artifactId, versionId, sha256, storageRelPath, absPath };
          }),
        );

        // Prepare tasks and optional handoff event.
        const preparedTasks = yield* Effect.forEach(normalizedTasks, (task, index) =>
          Effect.gen(function* () {
            const id = yield* nextUuid();
            const channelId = channelIdByName.get(task.channelName)!;
            const seq = index + 1;
            const record: ProjectBoardTask = {
              id,
              projectId: input.projectId,
              channelId,
              seq,
              title: task.title,
              description: task.description,
              status: "ready",
              priority: task.priority,
              labels: task.labels,
              dependsOn: [],
              claimedByThreadId: null,
              leaseExpiresAt: null,
              resultSummary: null,
              resultArtifactIds: [],
              linkedPrUrl: null,
              linkedBranch: null,
              targetEnvironmentId: null,
              reviewRound: 0,
              reviewBonusRounds: 0,
              createdByThreadId: sourceThreadId,
              createdAt: now,
              updatedAt: now,
              completedAt: null,
            };
            return record;
          }),
        );

        const handoffEventId = trimmedHandoff.length > 0 ? yield* nextUuid() : null;
        const handoffPayload =
          trimmedHandoff.length > 0
            ? {
                bootstrap: true,
                hopCount: handoffHopCount,
                ...(input.sourceProjectId === undefined
                  ? {}
                  : { sourceProjectId: input.sourceProjectId }),
                ...(input.sourceProjectTitle === undefined
                  ? {}
                  : { sourceProjectTitle: input.sourceProjectTitle }),
                ...(input.sourceEnvironmentId === undefined
                  ? {}
                  : { sourceEnvironmentId: input.sourceEnvironmentId }),
                ...(input.sourceThreadId === undefined
                  ? {}
                  : { sourceThreadId: input.sourceThreadId }),
                ...(input.dispatchModeLimit === undefined
                  ? {}
                  : { dispatchModeLimit: input.dispatchModeLimit }),
                prompt: trimmedHandoff,
              }
            : null;
        const handoffEventRecord: ProjectInboxEvent | null =
          handoffEventId !== null && handoffPayload !== null
            ? {
                id: handoffEventId,
                projectId: input.projectId,
                kind: input.sourceProjectId !== undefined ? "cross_project_message" : "manual_wake",
                sourceType: "system",
                sourceId: input.sourceProjectId ?? null,
                dedupeKey:
                  bootstrapKey !== null ? `bootstrap:${input.projectId}:${bootstrapKey}` : null,
                priority: 5,
                payload: handoffPayload,
                status: "pending",
                coalescedIntoBatchId: null,
                coordinatorRunId: null,
                createdAt: now,
                processedAt: null,
              }
            : null;

        const initialConfig: ProjectHubConfig = {
          projectId: input.projectId,
          enabled: true,
          goal,
          coordinatorThreadId: null,
          coordinatorModelSelection: modelSelection,
          workerModelPreferences,
          attentionPolicy,
          dreamConfig,
          rotationConfig: ProjectHubConfigService.DEFAULT_ROTATION_CONFIG,
          reviewPolicy: ProjectHubConfigService.DEFAULT_REVIEW_POLICY,
          allowCrossProjectMessages,
          maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
          prStackCli,
          inboxCoalesceMs: ProjectHubConfigService.DEFAULT_INBOX_COALESCE_MS,
          createdAt: now,
          updatedAt: now,
        };

        const publishedArtifacts: Array<ProjectArtifactMeta> = preparedArtifacts.map((art) => ({
          id: art.artifactId,
          projectId: input.projectId,
          slug: art.slug,
          title: art.title,
          kind: art.kind,
          mimeType: art.mimeType,
          summary: art.summary,
          tags: art.tags,
          pinned: art.pinned,
          currentVersion: 1,
          sourceThreadId,
          sourceRunId: null,
          sourcePath: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
        }));

        const committedResult: ProjectHubBootstrapResult = {
          config: initialConfig,
          seededMemoryPaths,
          publishedArtifacts,
          createdTasks: preparedTasks,
          handoffEvent: handoffEventRecord,
        };

        // Record each owned staged path before writing so partial writes, errors, and fiber
        // interruptions always remove staged blobs while preserving committed files.
        const ownedBlobPaths: Array<string> = [];
        const cleanupOwnedBlobs = () =>
          Effect.forEach(
            ownedBlobPaths,
            (blobPath) =>
              fs
                .remove(blobPath, { force: true })
                .pipe(
                  Effect.andThen(
                    fs.remove(path.dirname(blobPath), { recursive: false, force: false }),
                  ),
                  Effect.ignore,
                ),
            { discard: true },
          );

        let txEntered = false;
        let txCommitted = false;

        const txOutcome = yield* Effect.gen(function* () {
          for (const art of preparedArtifacts) {
            ownedBlobPaths.push(art.absPath);
            yield* fs
              .makeDirectory(path.dirname(art.absPath), { recursive: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "bootstrap.artifact.mkdir", cause }),
                ),
              );
            yield* fs.writeFileString(art.absPath, art.preparedContent).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "bootstrap.artifact.writeBlob",
                    cause,
                  }),
              ),
            );
          }

          // Commit ALL DB seeds atomically in a single SQLite transaction.
          txEntered = true;
          const outcome = yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                if (bootstrapKey !== null) {
                  const existingReceipt = yield* db.sql<{
                    readonly source_environment_id: string | null;
                    readonly source_project_id: string | null;
                    readonly create_coordinator_thread: number;
                    readonly result_json: string;
                  }>`
                    SELECT source_environment_id, source_project_id, create_coordinator_thread, result_json
                    FROM hub_bootstrap_receipts
                    WHERE project_id = ${input.projectId} AND bootstrap_key = ${bootstrapKey}
                    LIMIT 1
                  `;
                  if (existingReceipt[0] !== undefined) {
                    const receiptPayload = decodeBootstrapReceiptPayload(
                      existingReceipt[0].result_json,
                    );
                    if (
                      !matchesBootstrapReceiptOwner(
                        existingReceipt[0],
                        receiptPayload.sourceThreadId,
                      )
                    ) {
                      return yield* new ProjectHubConflictError({
                        entity: "ProjectHubBootstrap",
                        id: `${input.projectId}:${bootstrapKey}`,
                        reason:
                          receiptPayload.sourceThreadId !== expectedReceiptSourceThreadId
                            ? "Bootstrap key belongs to a different caller thread or client."
                            : "Bootstrap key belongs to a different source project or environment.",
                      });
                    }
                    const currentHubRows = yield* db.sql<{
                      readonly enabled: number;
                      readonly handoff_tombstone_json: string | null;
                    }>`
                      SELECT enabled, handoff_tombstone_json
                      FROM hub_projects
                      WHERE project_id = ${input.projectId}
                      LIMIT 1
                    `;
                    const currentHubRow = currentHubRows[0];
                    if (
                      currentHubRow === undefined ||
                      currentHubRow.handoff_tombstone_json !== null ||
                      (currentHubRow.enabled !== 1 && receiptPayload.sourceThreadId !== null)
                    ) {
                      return yield* new ProjectHubConflictError({
                        entity: "ProjectHubBootstrap",
                        id: `${input.projectId}:${bootstrapKey}`,
                        reason:
                          currentHubRow?.handoff_tombstone_json !== null &&
                          currentHubRow?.handoff_tombstone_json !== undefined
                            ? "Project Hub has been handed off; bootstrap receipts cannot be replayed on a handed-off Hub."
                            : "Project Hub is disabled; self-bootstrap receipts cannot be replayed on a disabled Hub.",
                      });
                    }
                    return {
                      replayed: true as const,
                      persistedCreateCoordinator:
                        existingReceipt[0].create_coordinator_thread === 1,
                      result: receiptPayload.result,
                    };
                  }
                }

                const existingRows = yield* db.sql<{
                  readonly project_id: string;
                  readonly allow_cross_project_messages: number | null;
                }>`
                  SELECT project_id, allow_cross_project_messages
                  FROM hub_projects
                  WHERE project_id = ${input.projectId}
                  LIMIT 1
                `;
                if (existingRows[0] !== undefined) {
                  if (existingRows[0].allow_cross_project_messages === 0) {
                    return yield* new ProjectHubCrossProjectDeniedError({
                      projectId: input.projectId,
                      reason:
                        "Target project has disabled incoming cross-project messages and already has a configured Project Hub.",
                    });
                  }
                  return yield* new ProjectHubConflictError({
                    entity: "ProjectHub",
                    id: input.projectId,
                    reason:
                      "Project Hub is already configured for this project; bootstrap_project only initializes unconfigured Hubs. Change an existing Hub with `project_hub update_config`.",
                  });
                }

                yield* db.sql`
                  INSERT INTO hub_projects (
                    project_id,
                    enabled,
                    goal,
                    coordinator_thread_id,
                    coordinator_model_json,
                    worker_model_preferences_json,
                    attention_policy_json,
                    dream_config_json,
                    rotation_config_json,
                    review_policy_json,
                    allow_cross_project_messages,
                    max_wakes_per_hour,
                    pr_stack_cli,
                    inbox_coalesce_ms,
                    created_at,
                    updated_at
                  ) VALUES (
                    ${input.projectId},
                    1,
                    ${goal},
                    ${null},
                    ${modelSelection === null ? null : encodeJson(modelSelection)},
                    ${
                      workerModelPreferences.implementation === null &&
                      workerModelPreferences.review === null
                        ? null
                        : encodeJson(workerModelPreferences)
                    },
                    ${encodeJson(attentionPolicy)},
                    ${encodeJson(dreamConfig)},
                    ${encodeJson(ProjectHubConfigService.DEFAULT_ROTATION_CONFIG)},
                    ${encodeJson(ProjectHubConfigService.DEFAULT_REVIEW_POLICY)},
                    ${allowCrossProjectMessages ? 1 : 0},
                    ${DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR},
                    ${prStackCli},
                    ${ProjectHubConfigService.DEFAULT_INBOX_COALESCE_MS},
                    ${now},
                    ${now}
                  )
                `;

                for (const channel of channelDefs) {
                  yield* db.sql`
                    INSERT INTO hub_channels (id, project_id, name, description, created_at)
                    VALUES (${channel.id}, ${input.projectId}, ${channel.name}, ${channel.description}, ${now})
                  `;
                }

                for (const mem of preparedMemories) {
                  yield* db.sql`
                    INSERT INTO hub_memory_files (
                      project_id,
                      rel_path,
                      revision,
                      sha256,
                      byte_size,
                      summary,
                      pinned,
                      updated_by_thread_id,
                      updated_by_actor,
                      updated_at
                    ) VALUES (
                      ${input.projectId},
                      ${mem.relPath},
                      1,
                      ${mem.sha256},
                      ${mem.byteSize},
                      ${mem.summary},
                      ${mem.pinned ? 1 : 0},
                      ${mem.actorThreadId},
                      ${mem.actorKind},
                      ${now}
                    )
                  `;
                  yield* db.sql`
                    INSERT INTO hub_memory_revisions (
                      id,
                      project_id,
                      rel_path,
                      revision,
                      content,
                      summary,
                      pinned,
                      reason,
                      actor_thread_id,
                      actor_kind,
                      created_at
                    ) VALUES (
                      ${mem.revisionId},
                      ${input.projectId},
                      ${mem.relPath},
                      1,
                      ${mem.content},
                      ${mem.summary},
                      ${mem.pinned ? 1 : 0},
                      ${mem.reason},
                      ${mem.actorThreadId},
                      ${mem.actorKind},
                      ${now}
                    )
                  `;
                  yield* db.sql`
                    INSERT INTO hub_memory_fts (project_id, rel_path, content)
                    VALUES (${input.projectId}, ${mem.relPath}, ${mem.content})
                  `;
                }

                for (const art of preparedArtifacts) {
                  yield* db.sql`
                    INSERT INTO hub_artifacts (
                      id,
                      project_id,
                      slug,
                      title,
                      kind,
                      mime_type,
                      summary,
                      tags_json,
                      pinned,
                      current_version,
                      source_thread_id,
                      source_run_id,
                      source_path,
                      created_at,
                      updated_at,
                      archived_at
                    ) VALUES (
                      ${art.artifactId},
                      ${input.projectId},
                      ${art.slug},
                      ${art.title},
                      ${art.kind},
                      ${art.mimeType},
                      ${art.summary},
                      ${encodeJson(art.tags)},
                      ${art.pinned ? 1 : 0},
                      1,
                      ${sourceThreadId},
                      ${null},
                      ${null},
                      ${now},
                      ${now},
                      ${null}
                    )
                  `;
                  yield* db.sql`
                    INSERT INTO hub_artifact_versions (
                      id,
                      artifact_id,
                      version,
                      sha256,
                      byte_size,
                      storage_rel_path,
                      change_note,
                      created_by_thread_id,
                      created_by_run_id,
                      created_at
                    ) VALUES (
                      ${art.versionId},
                      ${art.artifactId},
                      1,
                      ${art.sha256},
                      ${art.byteSize},
                      ${art.storageRelPath},
                      'Seeded during Project Hub bootstrap',
                      ${sourceThreadId},
                      ${null},
                      ${now}
                    )
                  `;
                }

                for (const task of preparedTasks) {
                  yield* db.sql`
                    INSERT INTO hub_tasks (
                      id,
                      project_id,
                      channel_id,
                      seq,
                      title,
                      description,
                      status,
                      priority,
                      labels_json,
                      target_environment_id,
                      created_by_thread_id,
                      created_at,
                      updated_at
                    ) VALUES (
                      ${task.id},
                      ${input.projectId},
                      ${task.channelId},
                      ${task.seq},
                      ${task.title},
                      ${task.description},
                      ${task.status},
                      ${task.priority},
                      ${encodeJson(task.labels)},
                      ${null},
                      ${sourceThreadId},
                      ${now},
                      ${now}
                    )
                  `;
                }

                if (handoffEventRecord !== null) {
                  yield* db.sql`
                    INSERT INTO hub_inbox_events (
                      id,
                      project_id,
                      kind,
                      source_type,
                      source_id,
                      dedupe_key,
                      priority,
                      payload_json,
                      status,
                      created_at
                    ) VALUES (
                      ${handoffEventRecord.id},
                      ${input.projectId},
                      ${handoffEventRecord.kind},
                      ${handoffEventRecord.sourceType},
                      ${handoffEventRecord.sourceId},
                      ${handoffEventRecord.dedupeKey},
                      ${handoffEventRecord.priority},
                      ${encodeJson(handoffEventRecord.payload)},
                      'pending',
                      ${now}
                    )
                  `;
                }

                if (bootstrapKey !== null) {
                  yield* db.sql`
                    INSERT INTO hub_bootstrap_receipts (
                      project_id,
                      bootstrap_key,
                      source_environment_id,
                      source_project_id,
                      create_coordinator_thread,
                      result_json,
                      created_at
                    ) VALUES (
                      ${input.projectId},
                      ${bootstrapKey},
                      ${callerSourceEnvironmentId},
                      ${callerSourceProjectId},
                      ${requestedCreateCoordinator ? 1 : 0},
                      ${encodeBootstrapReceiptPayload(committedResult, expectedReceiptSourceThreadId)},
                      ${now}
                    )
                  `;
                }

                return {
                  replayed: false as const,
                  persistedCreateCoordinator: requestedCreateCoordinator,
                  result: committedResult,
                };
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isProjectHubDomainError(cause)
                  ? cause
                  : new ProjectHubStorageError({ operation: "bootstrap.commitTx", cause }),
              ),
            );

          txCommitted = true;
          const refreshedConfig = yield* Effect.uninterruptible(
            configService.refreshProjectCache(input.projectId),
          );
          if (outcome.replayed) {
            yield* cleanupOwnedBlobs();
          }
          return { ...outcome, refreshedConfig };
        }).pipe(
          Effect.onExit((exit) => {
            const refreshOnTxExit =
              Exit.isFailure(exit) && txEntered
                ? Effect.uninterruptible(
                    configService.refreshProjectCache(input.projectId).pipe(Effect.ignore),
                  )
                : Effect.void;
            if (!Exit.isFailure(exit) || txCommitted || ownedBlobPaths.length === 0) {
              return refreshOnTxExit;
            }
            if (!txEntered || preparedArtifacts.length === 0) {
              return cleanupOwnedBlobs().pipe(Effect.andThen(refreshOnTxExit));
            }
            // If cancellation arrived during an uninterruptible SQLite COMMIT, check whether the
            // staged artifact versions durably committed before deleting any blob files.
            const sentinelVersionId = preparedArtifacts[0]!.versionId;
            return Effect.uninterruptible(
              db.sql<{ readonly id: string }>`
                SELECT id FROM hub_artifact_versions
                WHERE id = ${sentinelVersionId}
                LIMIT 1
              `.pipe(
                Effect.flatMap((rows) => (rows.length > 0 ? Effect.void : cleanupOwnedBlobs())),
                Effect.ignore,
                Effect.andThen(
                  configService.refreshProjectCache(input.projectId).pipe(Effect.ignore),
                ),
              ),
            );
          }),
        );

        if (!txOutcome.replayed) {
          const isCrossProject =
            (input.sourceProjectId !== undefined && input.sourceProjectId !== input.projectId) ||
            input.sourceEnvironmentId !== undefined ||
            handoffHopCount > 0;
          yield* recordHubAnalytics("project_hub.enabled", {
            source: isCrossProject ? "cross_project" : "mcp",
            bootstrapped: true,
            isReenable: false,
          });
          for (const _task of preparedTasks) {
            yield* recordHubAnalytics("project_hub.board.task_event", {
              action: "created",
              hasDependencies: false,
            });
          }
        }

        const baseConfig = txOutcome.refreshedConfig ?? txOutcome.result.config;
        if (txOutcome.replayed && (!baseConfig.enabled || baseConfig.handoffTombstone != null)) {
          return {
            ...txOutcome.result,
            config: baseConfig,
            channels: yield* board.listChannels(input.projectId),
          } satisfies ProjectHubBootstrapResult;
        }
        yield* memory.reconcileProjectDisk(input.projectId);

        const hasCrossProjectHandoff =
          txOutcome.result.handoffEvent !== null &&
          txOutcome.result.handoffEvent.kind === "cross_project_message";
        const allowPostCommitLaunch =
          txOutcome.persistedCreateCoordinator &&
          requestedCreateCoordinator &&
          baseConfig.enabled &&
          (!hasCrossProjectHandoff || baseConfig.allowCrossProjectMessages);
        const finalConfig = yield* ensureCoordinatorAfterCommit(
          baseConfig,
          modelSelection,
          allowPostCommitLaunch,
        );
        yield* ensureNightlyDream();

        if (!txOutcome.replayed) {
          yield* configService.notifyChange({ projectId: input.projectId, area: "config" });
          yield* configService.notifyChange({ projectId: input.projectId, area: "memory" });
          yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
          if (publishedArtifacts.length > 0) {
            yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
          }
          if (handoffEventRecord !== null) {
            yield* inbox.notifyEnqueued(input.projectId, handoffEventRecord.priority);
          }
        }

        return {
          ...txOutcome.result,
          config: finalConfig,
          channels: yield* board.listChannels(input.projectId),
        } satisfies ProjectHubBootstrapResult;
      }),
    );
  });

  const sendCrossProjectMessage: ProjectHubService["Service"]["sendCrossProjectMessage"] =
    Effect.fn("ProjectHubService.sendCrossProjectMessage")(function* (input) {
      const trimmedBody = input.body.trim();
      if (trimmedBody.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "body",
          reason: "Message body must not be empty.",
        });
      }

      const hopCount = input.hopCount ?? 1;
      if (!Number.isInteger(hopCount) || hopCount < 1) {
        return yield* new ProjectHubValidationError({
          field: "hopCount",
          reason: "hopCount must be a positive integer.",
        });
      }
      if (hopCount > MAX_CROSS_PROJECT_HOP_COUNT) {
        return yield* new ProjectHubValidationError({
          field: "hopCount",
          reason: `Cross-project message hopCount (${hopCount}) exceeds the maximum hop depth of ${MAX_CROSS_PROJECT_HOP_COUNT}. Handle locally or notify the user instead of bouncing back.`,
        });
      }

      let normalizedChannel: string | null = null;
      if (input.channelName !== undefined) {
        normalizedChannel = normalizeCrossProjectChannelName(input.channelName);
        if (normalizedChannel === null) {
          return yield* new ProjectHubValidationError({
            field: "channelName",
            reason: `Invalid channel name '${input.channelName}' (use lowercase alphanumeric, '-' or '_').`,
          });
        }
      }

      yield* assertLiveProject(input.targetProjectId, "crossProjectMessage.lookupProject");

      const trimmedSubject = input.subject?.trim();
      const explicitDedupeKey = input.dedupeKey?.trim();
      const dedupeKey =
        explicitDedupeKey && explicitDedupeKey.length > 0
          ? `cross-project:${input.sourceProjectId}:${explicitDedupeKey}`
          : null;

      const postId = normalizedChannel !== null ? yield* nextUuid() : null;
      // Keep routing metadata ahead of body so any fallback serialization preserves hopCount.
      const payload = {
        hopCount,
        sourceProjectId: input.sourceProjectId,
        sourceProjectTitle: input.sourceProjectTitle,
        sourceThreadId: input.sourceThreadId,
        ...(input.sourceEnvironmentId === undefined
          ? {}
          : { sourceEnvironmentId: input.sourceEnvironmentId }),
        ...(input.dispatchModeLimit === undefined
          ? {}
          : { dispatchModeLimit: input.dispatchModeLimit }),
        ...(normalizedChannel === null ? {} : { channelName: normalizedChannel }),
        ...(postId === null ? {} : { postId }),
        ...(trimmedSubject ? { subject: trimmedSubject } : {}),
        body: trimmedBody,
      };
      const payloadJson = encodeJson(payload);
      const priority = Math.max(0, Math.min(input.priority ?? 20, 1000));
      const now = yield* nowIso;
      const inboxEventId = yield* nextUuid();
      const channelCandidateId = normalizedChannel !== null ? yield* nextUuid() : null;
      const postKind = input.kind ?? "handoff";
      const authorLabel = `Coordinator (${input.sourceProjectTitle})`;
      const formattedBody =
        normalizedChannel !== null
          ? [
              ...(trimmedSubject ? [`**${trimmedSubject}**`, ""] : []),
              trimmedBody,
              "",
              `_Cross-project message from ${input.sourceProjectTitle} (\`${input.sourceProjectId}\`, hop ${hopCount}/${MAX_CROSS_PROJECT_HOP_COUNT})_`,
            ].join("\n")
          : null;
      const mentions =
        formattedBody !== null ? ProjectBoardService.extractBoardMentions(formattedBody) : [];

      const txResult = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const targetRows = yield* db.sql<{
              readonly enabled: number;
              readonly allow_cross_project_messages: number | null;
            }>`
              SELECT enabled, allow_cross_project_messages
              FROM hub_projects
              WHERE project_id = ${input.targetProjectId}
              LIMIT 1
            `;
            const targetRow = targetRows[0];
            if (targetRow === undefined || targetRow.enabled === 0) {
              return yield* new ProjectHubNotEnabledError({ projectId: input.targetProjectId });
            }
            if (targetRow.allow_cross_project_messages === 0) {
              return yield* new ProjectHubCrossProjectDeniedError({
                projectId: input.targetProjectId,
                reason: "Target project has disabled incoming cross-project messages.",
              });
            }

            if (dedupeKey !== null) {
              const existing = yield* db.sql<{ readonly id: string }>`
                SELECT id FROM hub_inbox_events
                WHERE project_id = ${input.targetProjectId}
                  AND dedupe_key = ${dedupeKey}
                  AND status IN ('pending', 'processing', 'completed')
                LIMIT 1
              `;
              if (existing[0] !== undefined) {
                return { deduplicated: true as const, post: null, inboxEvent: null };
              }
            }

            let createdPost: ProjectBoardPost | null = null;
            if (
              normalizedChannel !== null &&
              postId !== null &&
              channelCandidateId !== null &&
              formattedBody !== null
            ) {
              const channelDescription =
                normalizedChannel === "friction"
                  ? "Cross-project friction reports, bugs, and ergonomics feedback"
                  : `Cross-project channel #${normalizedChannel}`;
              yield* db.sql`
                INSERT OR IGNORE INTO hub_channels (id, project_id, name, description, created_at)
                VALUES (${channelCandidateId}, ${input.targetProjectId}, ${normalizedChannel}, ${channelDescription}, ${now})
              `;
              const channelRows = yield* db.sql<{ readonly id: string }>`
                SELECT id FROM hub_channels
                WHERE project_id = ${input.targetProjectId} AND name = ${normalizedChannel}
                LIMIT 1
              `;
              const resolvedChannelId = channelRows[0]?.id ?? channelCandidateId;
              yield* db.sql`
                INSERT INTO hub_posts (
                  id,
                  project_id,
                  channel_id,
                  task_id,
                  author_kind,
                  author_thread_id,
                  author_label,
                  kind,
                  body,
                  artifact_ids_json,
                  mentions_json,
                  created_at
                ) VALUES (
                  ${postId},
                  ${input.targetProjectId},
                  ${resolvedChannelId},
                  ${null},
                  'coordinator',
                  ${null},
                  ${authorLabel},
                  ${postKind},
                  ${formattedBody},
                  '[]',
                  ${encodeJson(mentions)},
                  ${now}
                )
              `;
              createdPost = {
                id: postId,
                projectId: input.targetProjectId,
                channelId: resolvedChannelId,
                taskId: null,
                authorKind: "coordinator",
                authorThreadId: null,
                authorLabel,
                kind: postKind,
                body: formattedBody,
                artifactIds: [],
                mentions,
                createdAt: now,
              };
            }

            yield* db.sql`
              INSERT INTO hub_inbox_events (
                id,
                project_id,
                kind,
                source_type,
                source_id,
                dedupe_key,
                priority,
                payload_json,
                status,
                created_at
              ) VALUES (
                ${inboxEventId},
                ${input.targetProjectId},
                'cross_project_message',
                'system',
                ${input.sourceProjectId},
                ${dedupeKey},
                ${priority},
                ${payloadJson},
                'pending',
                ${now}
              )
            `;

            const createdInboxEvent: ProjectInboxEvent = {
              id: inboxEventId,
              projectId: input.targetProjectId,
              kind: "cross_project_message",
              sourceType: "system",
              sourceId: input.sourceProjectId,
              dedupeKey,
              priority,
              payload,
              status: "pending",
              coalescedIntoBatchId: null,
              coordinatorRunId: null,
              createdAt: now,
              processedAt: null,
            };

            return {
              deduplicated: false as const,
              post: createdPost,
              inboxEvent: createdInboxEvent,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectHubDomainError(cause)
              ? cause
              : new ProjectHubStorageError({ operation: "crossProjectMessage.commitTx", cause }),
          ),
        );

      if (txResult.deduplicated) {
        return {
          targetProjectId: input.targetProjectId,
          post: null,
          inboxEvent: null,
          deduplicated: true,
          hopCount,
        } satisfies ProjectHubCrossProjectMessageResult;
      }

      if (txResult.post !== null) {
        yield* board.notifyPostCreated(txResult.post);
      }
      yield* inbox.notifyEnqueued(input.targetProjectId, txResult.inboxEvent.priority);

      return {
        targetProjectId: input.targetProjectId,
        post: txResult.post,
        inboxEvent: txResult.inboxEvent,
        deduplicated: false,
        hopCount,
      } satisfies ProjectHubCrossProjectMessageResult;
    });

  const wake: ProjectHubService["Service"]["wake"] = Effect.fn("ProjectHubService.wake")(
    function* (input) {
      return yield* inbox.enqueue({
        projectId: input.projectId,
        kind: "manual_wake",
        sourceType: "user",
        priority: 0,
        payload: { reason: input.reason ?? "Manual coordinator wake requested by user." },
      });
    },
  );

  const startCoordinator: ProjectHubService["Service"]["startCoordinator"] = Effect.fn(
    "ProjectHubService.startCoordinator",
  )(function* (input) {
    let launchedCoordinator = false;
    const saved = yield* rotation.withProjectLock(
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
        if (config.coordinatorThreadId !== null) {
          pendingLaunchedCoordinators.delete(input.projectId);
          return config;
        }
        const modelSelection = yield* pickDefaultModelSelection(
          input.projectId,
          config.coordinatorModelSelection,
        );
        const coordinatorThreadId = yield* launchOrAdoptCoordinator({
          projectId: input.projectId,
          modelSelection,
          commandId: CommandId.make(`hub-start-coordinator:${input.projectId}:${config.updatedAt}`),
        });
        if (coordinatorThreadId === null) {
          return yield* new ProjectHubValidationError({
            field: "coordinatorModelSelection",
            reason:
              "no ready provider model can run the Coordinator; set coordinatorModelSelection with update_config, then retry",
          });
        }
        const latest = yield* configService.get(input.projectId);
        const updated = yield* configService.updateExisting({
          projectId: input.projectId,
          coordinatorThreadId,
          ...(latest?.coordinatorModelSelection != null
            ? {}
            : { coordinatorModelSelection: modelSelection }),
        });
        pendingLaunchedCoordinators.delete(input.projectId);
        rotation.clearDeferredRotation(input.projectId);
        launchedCoordinator = true;
        return updated;
      }),
    );
    if (launchedCoordinator && (yield* inbox.countPending(input.projectId)) > 0) {
      yield* inbox.notifyEnqueued(input.projectId, 0);
    }
    return saved;
  });

  const resetCircuitBreaker: ProjectHubService["Service"]["resetCircuitBreaker"] = Effect.fn(
    "ProjectHubService.resetCircuitBreaker",
  )(function* (input) {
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
    if (Option.isNone(circuitBreakerOpt)) {
      return {
        circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
        resumedDrain: false,
      };
    }
    return yield* circuitBreakerOpt.value.reset(input.projectId);
  });

  const consumeReviewRound: ProjectHubService["Service"]["consumeReviewRound"] = Effect.fn(
    "ProjectHubService.consumeReviewRound",
  )(function* (input) {
    const now = yield* nowIso;
    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const projectRows = yield* db.sql<{
            readonly enabled: number;
            readonly review_policy_json: string | null;
          }>`
            SELECT enabled, review_policy_json
            FROM hub_projects
            WHERE project_id = ${input.projectId}
            LIMIT 1
          `;
          const projectRow = projectRows[0];
          if (projectRow === undefined || Number(projectRow.enabled) !== 1) {
            return { result: { enforced: false as const }, taskUpdated: false };
          }

          const reviewPolicy = ProjectHubConfigService.decodeReviewPolicy(
            projectRow.review_policy_json,
          );
          const taskRows = yield* db.sql<{
            readonly id: string;
            readonly seq: number;
            readonly status: ProjectBoardTaskStatus;
            readonly linked_pr_url: string | null;
            readonly linked_branch: string | null;
            readonly review_round: number | null;
            readonly updated_at: string;
          }>`
            SELECT id, seq, status, linked_pr_url, linked_branch, review_round, updated_at
            FROM hub_tasks
            WHERE project_id = ${input.projectId}
          `;
          const resolved = resolveReviewScope({
            tasks: taskRows.map((row) => ({
              id: row.id,
              seq: Number(row.seq),
              status: row.status,
              linkedPrUrl: row.linked_pr_url,
              linkedBranch: row.linked_branch,
              reviewRound: Math.max(0, Math.trunc(Number(row.review_round ?? 0))),
              updatedAt: row.updated_at,
            })),
            title: input.title,
            taskPrompt: input.taskPrompt,
          });

          const roundRows = yield* db.sql<{
            readonly dispatched_count: number;
            readonly bonus_rounds: number;
          }>`
            SELECT dispatched_count, bonus_rounds
            FROM hub_review_rounds
            WHERE project_id = ${input.projectId} AND scope_key = ${resolved.scopeKey}
            LIMIT 1
          `;
          const existing = roundRows[0];
          const dispatchedCount = Math.max(0, Math.trunc(Number(existing?.dispatched_count ?? 0)));
          const bonusRounds = Math.max(0, Math.trunc(Number(existing?.bonus_rounds ?? 0)));
          // hub_review_rounds.dispatched_count is the sole authoritative count of dispatched
          // reviews; manual reviewRound edits on hub_tasks must not double-count or block launches.
          const current = dispatchedCount;
          const effectiveCap = reviewPolicy.maxRounds + bonusRounds;

          if (current >= effectiveCap) {
            return yield* new ProjectHubReviewRoundCapError({
              projectId: input.projectId,
              scopeKey: resolved.scopeKey,
              scopeLabel: resolved.scopeLabel,
              dispatchedCount: current,
              effectiveCap,
              escalateUnresolvedP1: reviewPolicy.escalateUnresolvedP1,
            });
          }

          const nextRound = current + 1;
          yield* db.sql`
            INSERT INTO hub_review_rounds (
              project_id,
              scope_key,
              dispatched_count,
              bonus_rounds,
              updated_at
            )
            VALUES (
              ${input.projectId},
              ${resolved.scopeKey},
              ${nextRound},
              ${bonusRounds},
              ${now}
            )
            ON CONFLICT(project_id, scope_key) DO UPDATE SET
              dispatched_count = excluded.dispatched_count,
              updated_at = excluded.updated_at
          `;

          let taskUpdated = false;
          if (resolved.taskId !== null && nextRound > resolved.taskReviewRound) {
            yield* db.sql`
              UPDATE hub_tasks
              SET review_round = MAX(review_round, ${nextRound}), updated_at = ${now}
              WHERE project_id = ${input.projectId} AND id = ${resolved.taskId}
            `;
            taskUpdated = true;
          }

          return {
            result: {
              enforced: true as const,
              scopeKey: resolved.scopeKey,
              taskId: resolved.taskId,
              roundNumber: nextRound,
              effectiveCap,
              isFinalRound: nextRound === effectiveCap,
            },
            taskUpdated,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "ProjectHubReviewRoundCapError"
            ? error
            : new ProjectHubStorageError({ operation: "reviewRounds.consume", cause: error }),
        ),
      );

    if (outcome.taskUpdated) {
      yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    }
    return outcome.result;
  });

  const refundReviewRound: ProjectHubService["Service"]["refundReviewRound"] = Effect.fn(
    "ProjectHubService.refundReviewRound",
  )(function* (input) {
    const now = yield* nowIso;
    const taskUpdated = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const updated = yield* db.sql<{ readonly dispatched_count: number }>`
            UPDATE hub_review_rounds
            SET dispatched_count = MAX(0, dispatched_count - 1), updated_at = ${now}
            WHERE project_id = ${input.projectId}
              AND scope_key = ${input.scopeKey}
              AND dispatched_count > 0
            RETURNING dispatched_count
          `;
          if (updated.length === 0) {
            return false;
          }
          const nextDispatched = Math.max(0, Math.trunc(Number(updated[0]!.dispatched_count)));
          if (input.taskId !== null) {
            yield* db.sql`
              UPDATE hub_tasks
              SET review_round = ${nextDispatched}, updated_at = ${now}
              WHERE project_id = ${input.projectId}
                AND id = ${input.taskId}
                AND review_round = ${input.expectedRound}
            `;
            return true;
          }
          return false;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "reviewRounds.refund", cause }),
        ),
      );
    if (taskUpdated) {
      yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    }
  });

  const grantReviewRound: ProjectHubService["Service"]["grantReviewRound"] = Effect.fn(
    "ProjectHubService.grantReviewRound",
  )(function* (input) {
    const trimmedTaskId = input.taskId?.trim();
    const trimmedScopeKey = input.scopeKey?.trim();
    if (
      (trimmedTaskId === undefined || trimmedTaskId.length === 0) &&
      (trimmedScopeKey === undefined || trimmedScopeKey.length === 0)
    ) {
      return yield* new ProjectHubValidationError({
        field: "scopeKey",
        reason: "either taskId or scopeKey is required",
      });
    }
    const grantedRounds = input.rounds ?? 1;
    if (
      !Number.isInteger(grantedRounds) ||
      grantedRounds < 1 ||
      grantedRounds > MAX_PROJECT_HUB_REVIEW_GRANT_ROUNDS
    ) {
      return yield* new ProjectHubValidationError({
        field: "rounds",
        reason: `must be an integer between 1 and ${MAX_PROJECT_HUB_REVIEW_GRANT_ROUNDS}`,
      });
    }

    const now = yield* nowIso;
    const result = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const projectRows = yield* db.sql<{
            readonly review_policy_json: string | null;
          }>`
            SELECT review_policy_json
            FROM hub_projects
            WHERE project_id = ${input.projectId}
            LIMIT 1
          `;
          const projectRow = projectRows[0];
          if (projectRow === undefined) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectHubConfig",
              id: input.projectId,
            });
          }

          let resolvedScopeKey: string;
          if (trimmedTaskId !== undefined && trimmedTaskId.length > 0) {
            const taskRows = yield* db.sql<{ readonly id: string }>`
              SELECT id
              FROM hub_tasks
              WHERE project_id = ${input.projectId} AND id = ${trimmedTaskId}
              LIMIT 1
            `;
            if (taskRows[0] === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "BoardTask",
                id: trimmedTaskId,
              });
            }
            resolvedScopeKey = `task:${trimmedTaskId}`;
          } else {
            resolvedScopeKey = trimmedScopeKey!;
          }

          const reviewPolicy = ProjectHubConfigService.decodeReviewPolicy(
            projectRow.review_policy_json,
          );
          const roundRows = yield* db.sql<{
            readonly dispatched_count: number;
            readonly bonus_rounds: number;
          }>`
            SELECT dispatched_count, bonus_rounds
            FROM hub_review_rounds
            WHERE project_id = ${input.projectId} AND scope_key = ${resolvedScopeKey}
            LIMIT 1
          `;
          const existing = roundRows[0];
          const dispatchedCount =
            existing !== undefined ? Math.max(0, Math.trunc(Number(existing.dispatched_count))) : 0;
          const nextBonusRounds =
            Math.max(0, Math.trunc(Number(existing?.bonus_rounds ?? 0))) + grantedRounds;

          yield* db.sql`
            INSERT INTO hub_review_rounds (
              project_id,
              scope_key,
              dispatched_count,
              bonus_rounds,
              updated_at
            )
            VALUES (
              ${input.projectId},
              ${resolvedScopeKey},
              ${dispatchedCount},
              ${nextBonusRounds},
              ${now}
            )
            ON CONFLICT(project_id, scope_key) DO UPDATE SET
              dispatched_count = excluded.dispatched_count,
              bonus_rounds = excluded.bonus_rounds,
              updated_at = excluded.updated_at
          `;

          return {
            scopeKey: resolvedScopeKey,
            dispatchedCount,
            bonusRounds: nextBonusRounds,
            effectiveCap: reviewPolicy.maxRounds + nextBonusRounds,
          };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "ProjectHubNotFoundError"
            ? error
            : new ProjectHubStorageError({ operation: "reviewRounds.grant", cause: error }),
        ),
      );

    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return result;
  });

  const rotateCoordinator: ProjectHubService["Service"]["rotateCoordinator"] = Effect.fn(
    "ProjectHubService.rotateCoordinator",
  )(function* (input) {
    return yield* rotation.rotateCoordinator(input);
  });

  const registerRemoteThread: ProjectHubService["Service"]["registerRemoteThread"] = Effect.fn(
    "ProjectHubService.registerRemoteThread",
  )(function* (input) {
    if (Option.isNone(remoteThreadsOpt)) {
      return yield* new ProjectHubStorageError({
        operation: "remoteThreads.register",
        cause: new Error("ProjectHubRemoteThreadService is not available"),
      });
    }
    return yield* remoteThreadsOpt.value.registerRemoteThread(input);
  });

  const settleRemoteThread: ProjectHubService["Service"]["settleRemoteThread"] = Effect.fn(
    "ProjectHubService.settleRemoteThread",
  )(function* (input) {
    if (Option.isNone(remoteThreadsOpt)) {
      return yield* new ProjectHubStorageError({
        operation: "remoteThreads.settle",
        cause: new Error("ProjectHubRemoteThreadService is not available"),
      });
    }
    return yield* remoteThreadsOpt.value.settleRemoteThread(input);
  });

  const getSnapshot: ProjectHubService["Service"]["getSnapshot"] = Effect.fn(
    "ProjectHubService.getSnapshot",
  )(function* (projectId, options) {
    const config = yield* configService.get(projectId);
    const revision = yield* Ref.updateAndGet(snapshotRevisionRef, (n) => n + 1);
    const circuitBreaker = Option.isSome(circuitBreakerOpt)
      ? yield* circuitBreakerOpt.value.getState(projectId)
      : DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE;
    const serverTimeZone = resolveSystemIanaTimezone();
    if (config === null) {
      return {
        projectId,
        config: null,
        channels: [],
        tasks: [],
        recentPosts: [],
        recentPostsTotalCount: 0,
        recentPostsNextCursor: null,
        memoryFiles: [],
        provisionalHabits: [],
        artifacts: [],
        timers: [],
        nightlyDreamTimerId: null,
        outbox: [],
        outboxCounts: DEFAULT_PROJECT_OUTBOX_COUNTS,
        recentInbox: [],
        inboxCounts: DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
        recentDreamRuns: [],
        circuitBreaker,
        ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
        guardsOutboxAnswerRevision: true,
        supportsOutboxCustomAnswer: true,
        supportsOutboxOptionlessReply: true,
        supportsReviewRoundGrant: true,
        ...(Option.isSome(remoteThreadsOpt)
          ? { remoteThreads: [], supportsRemoteThreads: true }
          : {}),
        revision,
      };
    }

    const recentPostsPageEffect: Effect.Effect<
      ProjectBoardService.ProjectBoardPostPage,
      ProjectHubStorageError
    > = board.listPostsPage(projectId, { limit: 100 }).pipe(
      Effect.catchTags({
        ProjectHubValidationError: (cause) =>
          Effect.fail(new ProjectHubStorageError({ operation: "snapshot.recentPosts", cause })),
      }),
    );

    const {
      channels,
      tasks,
      recentPostsPage,
      memoryFiles,
      provisionalHabits,
      artifactList,
      timerList,
      nightlyDreamTimerId,
      outboxList,
      outboxCounts,
      recentInbox,
      inboxCounts,
      recentDreamRuns,
      coordinatorSessionState,
      remoteThreads,
    } = yield* Effect.all({
      channels: board.listChannels(projectId),
      tasks: board.listTasks(projectId),
      recentPostsPage: recentPostsPageEffect,
      memoryFiles: memory.list(projectId),
      provisionalHabits: memory.listProvisionalHabits(projectId),
      artifactList: artifacts.list(projectId),
      timerList: timers.list(projectId),
      nightlyDreamTimerId: timers.nightlyDreamTimerId(projectId),
      outboxList: outbox.listForSnapshot(projectId, 50),
      outboxCounts: outbox.counts(projectId),
      recentInbox: inbox.listForSnapshot(projectId, 40),
      inboxCounts: inbox.countByStatus(projectId),
      recentDreamRuns: dreams.listRuns(projectId, 20),
      coordinatorSessionState: configService.getCoordinatorSessionState(projectId),
      remoteThreads: Option.isSome(remoteThreadsOpt)
        ? remoteThreadsOpt.value.listRemoteThreads(projectId)
        : Effect.undefined,
    });

    const nowMs = yield* nowEpochMs;
    const boardGroomingSummary = summarizeBoardGrooming(
      detectBoardGrooming({ projectId, tasks, nowMs }),
    );

    return {
      projectId,
      config,
      coordinatorSession: {
        activeModel: coordinatorSessionState.session?.model ?? null,
        fallbackFor: coordinatorSessionState.session?.fallbackFor ?? null,
        ...(coordinatorSessionState.fallbackRequest !== null ? { fallbackPending: true } : {}),
      },
      channels,
      tasks,
      recentPosts: recentPostsPage.posts,
      recentPostsTotalCount: recentPostsPage.totalCount,
      recentPostsNextCursor: recentPostsPage.nextCursor,
      memoryFiles,
      provisionalHabits,
      artifacts: artifactList,
      timers: timerList,
      nightlyDreamTimerId,
      outbox: outboxList,
      outboxCounts,
      recentInbox: projectInboxEventsForCompatibility(recentInbox, options),
      inboxCounts,
      recentDreamRuns,
      circuitBreaker,
      ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
      guardsOutboxAnswerRevision: true,
      supportsOutboxCustomAnswer: true,
      supportsOutboxOptionlessReply: true,
      supportsReviewRoundGrant: true,
      ...(remoteThreads === undefined ? {} : { remoteThreads, supportsRemoteThreads: true }),
      boardGroomingSummary,
      revision,
    };
  });

  // Bounded `maxBytes` reads are Artifact Studio's live-dataset path. Unreadable settings count as
  // off. In auto the client decides: it binds data only to frames whose egress the browser blocks.
  const artifactLiveDataAllowed = Option.match(serverSettingsOpt, {
    onNone: () => Effect.succeed(false),
    onSome: (serverSettings) =>
      serverSettings.getSettings.pipe(
        Effect.map((settings) => artifactLiveDataMode(settings) !== "off"),
        Effect.orElseSucceed(() => false),
      ),
  });

  const readArtifact: ProjectHubService["Service"]["readArtifact"] = Effect.fn(
    "ProjectHubService.readArtifact",
  )(function* (projectId, artifactIdOrSlug, version, options) {
    if (options?.maxBytes !== undefined && !(yield* artifactLiveDataAllowed)) {
      return yield* new ProjectHubValidationError({
        field: "artifactLiveData",
        reason: "Live data in artifacts is off on this server",
      });
    }
    return yield* artifacts.read(projectId, artifactIdOrSlug, version, options);
  });

  const watchSnapshot: ProjectHubService["Service"]["watchSnapshot"] = (projectId, options) =>
    Stream.concat(
      Stream.fromEffect(getSnapshot(projectId, options)),
      configService.changes.pipe(
        Stream.filter((signal) => signal.projectId === projectId),
        Stream.mapEffect(() => getSnapshot(projectId, options)),
      ),
    );

  const listSummaries: ProjectHubService["Service"]["listSummaries"] = Effect.fn(
    "ProjectHubService.listSummaries",
  )(function* () {
    return yield* configService.listSummaries();
  });

  const watchSummaries: ProjectHubService["Service"]["watchSummaries"] = Stream.concat(
    Stream.fromEffect(listSummaries().pipe(Effect.map((summaries) => ({ summaries })))),
    configService.changes.pipe(
      Stream.mapEffect(() => listSummaries().pipe(Effect.map((summaries) => ({ summaries })))),
    ),
  );

  if (
    Option.isSome(serverEnvironmentOpt) &&
    Object.hasOwn(serverEnvironmentOpt.value, "registerProjectHubHome") &&
    serverEnvironmentOpt.value.registerProjectHubHome !== undefined
  ) {
    yield* serverEnvironmentOpt.value.registerProjectHubHome;
  }
  return ProjectHubService.of({
    isEnabled: configService.isEnabled,
    getHubExposureStateSync: configService.getHubExposureStateSync,
    getConfig: configService.get,
    enable,
    disable,
    updateConfig,
    syncCoordinatorModelFromComposer,
    acknowledgeUserVisit,
    resumeAttentionSuppression,
    listHubs,
    bootstrapProject,
    replayBootstrapReceipt,
    sendCrossProjectMessage,
    wake,
    startCoordinator,
    resetCircuitBreaker,
    consumeReviewRound,
    refundReviewRound,
    grantReviewRound,
    rotateCoordinator,
    registerRemoteThread,
    settleRemoteThread,
    getSnapshot,
    watchSnapshot,
    homePage: Effect.fnUntraced(function* (input) {
      return yield* homePage(db, input, (id) => assertLiveProject(id, "homePage"));
    }),
    prStacks: Effect.fnUntraced(function* (input) {
      if (Option.isSome(prStacksOpt)) {
        return yield* prStacksOpt.value.list(input);
      }
      return {
        scope: input.scope ?? "mine",
        asOf: yield* nowIso,
        classificationState: "ready",
        classifierKind: "fallback",
        classifierModel: null,
        canRecategorize: false,
        stacks: [],
        groups: [],
        errors: [],
      };
    }),
    prStacksRecategorize: Effect.fnUntraced(function* (input) {
      if (Option.isSome(prStacksOpt)) {
        return yield* prStacksOpt.value.recategorize(input);
      }
      return {
        scope: input.scope ?? "mine",
        asOf: yield* nowIso,
        classificationState: "ready",
        classifierKind: "fallback",
        classifierModel: null,
        canRecategorize: false,
        stacks: [],
        groups: [],
        errors: [],
      };
    }),
    prStacksConfigGet: Effect.fnUntraced(function* () {
      if (Option.isSome(prStacksOpt)) {
        return yield* prStacksOpt.value.getConfig();
      }
      return DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG;
    }),
    prStacksConfigUpdate: Effect.fnUntraced(function* (input) {
      if (Option.isSome(prStacksOpt)) {
        return yield* prStacksOpt.value.updateConfig(input);
      }
      return yield* new ProjectHubNotEnabledError({ projectId: "pr-stacks" });
    }),
    listSummaries,
    watchSummaries,
    memory,
    artifacts,
    board,
    inbox,
    timers,
    outbox,
    transfer,
    exportBundle: transfer.exportProjectHubBundle,
    importBundle: transfer.importProjectHubBundle,
    dreams,
    devOpsLoops: Option.getOrNull(devOpsLoopsOpt),
    getDevOpsPolicy: Effect.fn("ProjectHubService.getDevOpsPolicy")(function* (projectId) {
      if (Option.isNone(devOpsLoopsOpt)) {
        return yield* new ProjectHubNotEnabledError({ projectId });
      }
      return yield* devOpsLoopsOpt.value.getPolicy(projectId);
    }),
    updateDevOpsPolicy: Effect.fn("ProjectHubService.updateDevOpsPolicy")(function* (input) {
      if (Option.isNone(devOpsLoopsOpt)) {
        return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
      }
      const { projectId, ...policy } = input;
      return yield* devOpsLoopsOpt.value.setPolicy({ projectId, policy });
    }),
    scheduleUpstreamWatchdog: Effect.fn("ProjectHubService.scheduleUpstreamWatchdog")(
      function* (input) {
        if (Option.isNone(devOpsLoopsOpt)) {
          return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
        }
        return yield* devOpsLoopsOpt.value.scheduleWeeklyUpstreamSyncWatchdog(input);
      },
    ),
    writeMemoryAsUser: Effect.fn("ProjectHubService.writeMemoryAsUser")(function* (input) {
      const { revisionId: _revisionId, ...file } = yield* memory.write({
        ...input,
        actorKind: "user" satisfies ProjectMemoryActorKind,
      });
      return file;
    }),
    revertMemoryAsUser: Effect.fn("ProjectHubService.revertMemoryAsUser")(function* (input) {
      const { revisionId: _revisionId, ...file } = yield* memory.revert({
        ...input,
        actorKind: "user" satisfies ProjectMemoryActorKind,
      });
      return file;
    }),
    readMemory: memory.read,
    memoryHistory: memory.history,
    memorySearch: memory.search,
    listProvisionalHabits: memory.listProvisionalHabits,
    proposeProvisionalHabit: memory.proposeProvisionalHabit,
    promoteProvisionalHabit: memory.promoteProvisionalHabit,
    keepProvisionalHabit: memory.keepProvisionalHabit,
    dismissProvisionalHabit: memory.dismissProvisionalHabit,
    restoreProvisionalHabit: memory.restoreProvisionalHabit,
    pruneStaleProvisionalHabits: memory.pruneStaleProvisionalHabits,
    readArtifact,
    resolveArtifactVersion: artifacts.resolveArtifactAndVersion,
    listArtifacts: artifacts.list,
    publishArtifact: artifacts.publish,
    pinArtifact: artifacts.pin,
    archiveArtifact: artifacts.archive,
    artifactHistory: artifacts.history,
    listArtifactComments: artifacts.listComments,
    createArtifactComment: Effect.fn("ProjectHubService.createArtifactComment")(function* (input) {
      const anchorKind = input.anchorKind ?? "text_range";
      const quote = anchorKind === "document" ? "" : (input.quote ?? "");
      const startOffset = input.startOffset ?? 0;
      const endOffset = input.endOffset ?? 0;
      const elementSelector = input.elementSelector;
      if (
        !isValidArtifactCommentAnchor({
          anchorKind,
          quote,
          startOffset,
          endOffset,
          elementSelector,
        })
      ) {
        return yield* new ProjectHubValidationError({
          field: "anchorKind",
          reason: "invalid comment anchor",
        });
      }
      const body = input.body.trim();
      if (body.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "body",
          reason: "must not be empty",
        });
      }
      const { artifact, version } = yield* artifacts.resolveArtifactAndVersion(
        input.projectId,
        input.artifactId,
        input.artifactVersion,
      );
      if (anchorKind === "element" && artifact.kind !== "html" && artifact.kind !== "canvas") {
        return yield* new ProjectHubValidationError({
          field: "anchorKind",
          reason: "element comments require HTML or canvas",
        });
      }
      let channelId: string | undefined;
      if (input.channelName === undefined) {
        const channels = yield* board.listChannels(input.projectId);
        const reviews = channels.find((c) => c.name === "reviews");
        if (reviews !== undefined) {
          channelId = reviews.id;
        }
      }
      const authorTargetThreadId = version.createdByThreadId ?? artifact.sourceThreadId;
      const persistFanoutIntent = input.authorKind === "user" && authorTargetThreadId !== null;
      let createdAnchor: ProjectArtifactCommentAnchor | null = null;
      const rootPost = yield* board.post({
        projectId: input.projectId,
        ...(channelId === undefined ? {} : { channelId }),
        ...(input.channelName === undefined ? {} : { channelName: input.channelName }),
        authorKind: input.authorKind,
        ...(input.authorThreadId === undefined ? {} : { authorThreadId: input.authorThreadId }),
        authorLabel: input.authorLabel,
        kind: "review",
        body,
        artifactIds: [artifact.id],
        ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
        ...(input.peerDeliveryContext === undefined
          ? {}
          : { peerDeliveryContext: input.peerDeliveryContext }),
        persistFanoutIntent,
        onInTransaction: (post) =>
          artifacts
            .insertCommentAnchorInTx({
              projectId: input.projectId,
              artifactId: artifact.id,
              artifactVersion: version.version,
              rootPostId: post.id,
              anchorKind,
              elementSelector,
              quote,
              prefixContext: anchorKind === "text_range" ? (input.prefixContext ?? "") : "",
              suffixContext: anchorKind === "text_range" ? (input.suffixContext ?? "") : "",
              startOffset,
              endOffset,
              createdAt: post.createdAt,
            })
            .pipe(
              Effect.tap((anchor) =>
                Effect.sync(() => {
                  createdAnchor = anchor;
                }),
              ),
              Effect.asVoid,
            ),
      });
      yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
      if (createdAnchor === null) {
        return yield* new ProjectHubStorageError({
          operation: "artifact.createComment.missingAnchor",
          cause: new Error("Comment anchor was not created during transaction"),
        });
      }
      return {
        anchor: createdAnchor,
        rootPost,
        replies: [],
      };
    }),
    replyArtifactComment: Effect.fn("ProjectHubService.replyArtifactComment")(function* (input) {
      const body = input.body.trim();
      if (body.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "body",
          reason: "must not be empty",
        });
      }
      const existing = yield* artifacts.getCommentThread(input.projectId, input.anchorId);
      const { artifact, version } = yield* artifacts.resolveArtifactAndVersion(
        input.projectId,
        existing.anchor.artifactId,
        existing.anchor.artifactVersion,
      );
      const authorTargetThreadId = version.createdByThreadId ?? artifact.sourceThreadId;
      const persistFanoutIntent = input.authorKind === "user" && authorTargetThreadId !== null;
      yield* board.post({
        projectId: input.projectId,
        channelId: existing.rootPost.channelId,
        authorKind: input.authorKind,
        ...(input.authorThreadId === undefined ? {} : { authorThreadId: input.authorThreadId }),
        authorLabel: input.authorLabel,
        kind: "review",
        body,
        artifactIds: [existing.anchor.artifactId],
        ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
        ...(input.peerDeliveryContext === undefined
          ? {}
          : { peerDeliveryContext: input.peerDeliveryContext }),
        persistFanoutIntent,
        onInTransaction: (post) =>
          artifacts.insertCommentReplyInTx({
            projectId: input.projectId,
            anchorId: existing.anchor.id,
            postId: post.id,
            createdAt: post.createdAt,
          }),
      });
      yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
      return yield* artifacts.getCommentThread(input.projectId, existing.anchor.id);
    }),
    resolveArtifactComment: Effect.fn("ProjectHubService.resolveArtifactComment")(
      function* (input) {
        return yield* artifacts.resolveComment(input);
      },
    ),
    createChannel: board.createChannel,
    createPost: board.post,
    listPosts: board.listPosts,
    listPostsPage: board.listPostsPage,
    listPeers: Effect.fn("ProjectHubService.listPeers")(function* (projectId, options) {
      const [config, tasks, nowMs, localEnvironmentId] = yield* Effect.all([
        configService.get(projectId),
        board.listTasks(projectId),
        nowEpochMs,
        Option.isSome(serverEnvironmentOpt)
          ? serverEnvironmentOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null),
      ]);
      if (config === null || !config.enabled) {
        return [];
      }
      const remoteProbe =
        Option.isSome(peerLinksOpt) && Option.isSome(peerMcpClientOpt)
          ? { peerLinks: peerLinksOpt.value, peerMcpClient: peerMcpClientOpt.value }
          : null;
      return yield* listActiveProjectPeers({
        projectId,
        config,
        tasks,
        nowMs,
        threadManagement: Option.getOrNull(threadManagementOpt),
        localEnvironmentId,
        remoteProbe,
        excludeThreadId: options?.excludeThreadId,
        excludeEnvironmentId: options?.excludeEnvironmentId,
        limit: options?.limit,
      });
    }),
    createTask: board.createTask,
    updateTask: Effect.fn("ProjectHubService.updateTask")(function* (input) {
      return yield* board.updateTask({ ...input, force: input.force ?? true });
    }),
    claimTask: board.claimTask,
    completeTask: Effect.fn("ProjectHubService.completeTask")(function* (input) {
      const result = yield* board.completeTask({ ...input, force: input.force ?? true });
      return result.task;
    }),
    failTask: Effect.fn("ProjectHubService.failTask")(function* (input) {
      return yield* board.failTask({ ...input, force: input.force ?? true });
    }),
    releaseLease: Effect.fn("ProjectHubService.releaseLease")(function* (input) {
      return yield* board.releaseLease({ ...input, force: input.force ?? true });
    }),
    previewBoardGrooming: board.previewGrooming,
    applyBoardGrooming: board.applyGrooming,
    createTimer: timers.create,
    updateTimer: timers.update,
    cancelTimer: timers.cancel,
    resumeTimer: timers.resume,
    listOutboxPage: outbox.listPage,
    publishOutbox: outbox.publish,
    markOutboxRead: outbox.markRead,
    markAllOutboxRead: outbox.markAllRead,
    dismissOutbox: outbox.dismiss,
    // Under the project lock, so a drain or rotation sees an answer entirely before or after it.
    answerOutbox: Effect.fn("ProjectHubService.answerOutbox")(function* (input) {
      const answered = yield* rotation.withProjectLock(
        input.projectId,
        input.expectedRevision === undefined
          ? outbox.answer(input)
          : assertLiveProject(input.projectId, "answerOutbox").pipe(
              Effect.andThen(outbox.answer(input)),
            ),
      );
      if (Option.isSome(devOpsLoopsOpt) && isProjectHubMaintainerReviewOutboxMessage(answered)) {
        yield* devOpsLoopsOpt.value
          .onMaintainerReviewOutboxAnswered({
            projectId: input.projectId,
            messageId: answered.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning(
                    "ProjectHubService failed to sync maintainer review Outbox answer",
                    {
                      projectId: input.projectId,
                      messageId: answered.id,
                      cause: Cause.pretty(cause),
                    },
                  ),
            ),
          );
      }
      return answered;
    }),
    triggerDream: Effect.fn("ProjectHubService.triggerDream")(function* (input) {
      return yield* dreams.triggerDream({
        projectId: input.projectId,
        trigger: "manual",
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
    }),
    listDreamRuns: dreams.listRuns,
    revertDreamRun: dreams.revertDreamRun,
  });
});

export const layer = Layer.effect(ProjectHubService, make);

const disabledFail = Effect.fn("ProjectHubService.disabled")(function* () {
  return yield* Effect.die("ProjectHubService is disabled");
});

const emptySnapshot = (projectId: ProjectId): ProjectHubSnapshot => {
  const serverTimeZone = resolveSystemIanaTimezone();
  return {
    projectId,
    config: null,
    channels: [],
    tasks: [],
    recentPosts: [],
    recentPostsTotalCount: 0,
    recentPostsNextCursor: null,
    memoryFiles: [],
    artifacts: [],
    timers: [],
    nightlyDreamTimerId: null,
    outbox: [],
    outboxCounts: DEFAULT_PROJECT_OUTBOX_COUNTS,
    recentInbox: [],
    inboxCounts: DEFAULT_PROJECT_INBOX_STATUS_COUNTS,
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
    revision: 0,
  };
};

export const layerDisabled = Layer.succeed(
  ProjectHubService,
  ProjectHubService.of({
    isEnabled: Effect.fn("ProjectHubService.disabled.isEnabled")(function* () {
      return yield* Effect.succeed(false);
    }),
    getHubExposureStateSync: () => "disabled",
    getConfig: Effect.fn("ProjectHubService.disabled.getConfig")(function* () {
      return yield* Effect.succeed(null);
    }),
    enable: disabledFail,
    disable: disabledFail,
    updateConfig: disabledFail,
    syncCoordinatorModelFromComposer: Effect.fn(
      "ProjectHubService.disabled.syncCoordinatorModelFromComposer",
    )(function* () {
      return yield* Effect.succeed(false);
    }),
    acknowledgeUserVisit: disabledFail,
    resumeAttentionSuppression: disabledFail,
    listHubs: Effect.fn("ProjectHubService.disabled.listHubs")(function* () {
      return yield* Effect.succeed([]);
    }),
    bootstrapProject: disabledFail,
    replayBootstrapReceipt: disabledFail,
    sendCrossProjectMessage: disabledFail,
    wake: disabledFail,
    startCoordinator: disabledFail,
    resetCircuitBreaker: disabledFail,
    consumeReviewRound: Effect.fn("ProjectHubService.disabled.consumeReviewRound")(function* () {
      return yield* Effect.succeed({ enforced: false as const });
    }),
    refundReviewRound: Effect.fn("ProjectHubService.disabled.refundReviewRound")(function* () {
      return yield* Effect.void;
    }),
    grantReviewRound: disabledFail,
    rotateCoordinator: disabledFail,
    registerRemoteThread: disabledFail,
    settleRemoteThread: disabledFail,
    getSnapshot: Effect.fn("ProjectHubService.disabled.getSnapshot")(function* (projectId) {
      return yield* Effect.succeed(emptySnapshot(projectId));
    }),
    watchSnapshot: (projectId) => Stream.make(emptySnapshot(projectId)),
    homePage: Effect.fn("ProjectHubService.disabled.homePage")(function* () {
      return { asOf: yield* nowIso, hubs: [] };
    }),
    prStacks: Effect.fn("ProjectHubService.disabled.prStacks")(function* (input) {
      return {
        scope: input.scope ?? "mine",
        asOf: yield* nowIso,
        classificationState: "ready",
        classifierKind: "fallback",
        classifierModel: null,
        canRecategorize: false,
        stacks: [],
        groups: [],
        errors: [],
      };
    }),
    prStacksRecategorize: Effect.fn("ProjectHubService.disabled.prStacksRecategorize")(
      function* (input) {
        return {
          scope: input.scope ?? "mine",
          asOf: yield* nowIso,
          classificationState: "ready",
          classifierKind: "fallback",
          classifierModel: null,
          canRecategorize: false,
          stacks: [],
          groups: [],
          errors: [],
        };
      },
    ),
    prStacksConfigGet: Effect.fn("ProjectHubService.disabled.prStacksConfigGet")(function* () {
      return yield* Effect.succeed(DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG);
    }),
    prStacksConfigUpdate: disabledFail,
    listSummaries: Effect.fn("ProjectHubService.disabled.listSummaries")(function* () {
      return yield* Effect.succeed([]);
    }),
    watchSummaries: Stream.make({ summaries: [] }),
    memory: {} as ProjectMemoryService.ProjectMemoryService["Service"],
    artifacts: {} as ProjectArtifactService.ProjectArtifactService["Service"],
    board: {} as ProjectBoardService.ProjectBoardService["Service"],
    inbox: {} as ProjectInboxService.ProjectInboxService["Service"],
    timers: {} as ProjectTimerService.ProjectTimerService["Service"],
    outbox: {} as ProjectOutboxService.ProjectOutboxService["Service"],
    transfer: {} as ProjectHubTransferService.ProjectHubTransferService["Service"],
    exportBundle: disabledFail,
    importBundle: disabledFail,
    dreams: {} as ProjectDreamService.ProjectDreamService["Service"],
    devOpsLoops: null,
    getDevOpsPolicy: disabledFail,
    updateDevOpsPolicy: disabledFail,
    scheduleUpstreamWatchdog: disabledFail,
    writeMemoryAsUser: disabledFail,
    revertMemoryAsUser: disabledFail,
    readMemory: disabledFail,
    memoryHistory: Effect.fn("ProjectHubService.disabled.memoryHistory")(function* () {
      return yield* Effect.succeed([]);
    }),
    memorySearch: Effect.fn("ProjectHubService.disabled.memorySearch")(function* () {
      return yield* Effect.succeed([]);
    }),
    listProvisionalHabits: Effect.fn("ProjectHubService.disabled.listProvisionalHabits")(
      function* () {
        return yield* Effect.succeed([]);
      },
    ),
    proposeProvisionalHabit: disabledFail,
    promoteProvisionalHabit: disabledFail,
    keepProvisionalHabit: disabledFail,
    dismissProvisionalHabit: disabledFail,
    restoreProvisionalHabit: disabledFail,
    pruneStaleProvisionalHabits: Effect.fn(
      "ProjectHubService.disabled.pruneStaleProvisionalHabits",
    )(function* () {
      return yield* Effect.succeed({ dismissedCount: 0, habits: [] });
    }),
    listArtifacts: Effect.fn("ProjectHubService.disabled.listArtifacts")(function* () {
      return yield* Effect.succeed([]);
    }),
    readArtifact: disabledFail,
    resolveArtifactVersion: disabledFail,
    publishArtifact: disabledFail,
    pinArtifact: disabledFail,
    archiveArtifact: disabledFail,
    artifactHistory: Effect.fn("ProjectHubService.disabled.artifactHistory")(function* () {
      return yield* Effect.succeed([]);
    }),
    listArtifactComments: Effect.fn("ProjectHubService.disabled.listArtifactComments")(
      function* () {
        return yield* Effect.succeed([]);
      },
    ),
    createArtifactComment: disabledFail,
    replyArtifactComment: disabledFail,
    resolveArtifactComment: disabledFail,
    createChannel: disabledFail,
    createPost: disabledFail,
    listPosts: Effect.fn("ProjectHubService.disabled.listPosts")(function* () {
      return yield* Effect.succeed([]);
    }),
    listPostsPage: Effect.fn("ProjectHubService.disabled.listPostsPage")(function* () {
      return yield* Effect.succeed({
        posts: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 0,
      });
    }),
    listPeers: Effect.fn("ProjectHubService.disabled.listPeers")(function* () {
      return yield* Effect.succeed([]);
    }),
    createTask: disabledFail,
    updateTask: disabledFail,
    claimTask: Effect.fn("ProjectHubService.disabled.claimTask")(function* () {
      return yield* Effect.succeed(null);
    }),
    completeTask: disabledFail,
    failTask: disabledFail,
    releaseLease: disabledFail,
    previewBoardGrooming: disabledFail,
    applyBoardGrooming: disabledFail,
    createTimer: disabledFail,
    updateTimer: disabledFail,
    cancelTimer: Effect.fn("ProjectHubService.disabled.cancelTimer")(function* () {
      yield* Effect.void;
    }),
    resumeTimer: disabledFail,
    listOutboxPage: Effect.fn("ProjectHubService.disabled.listOutboxPage")(function* () {
      return yield* Effect.succeed({
        messages: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 0,
        unreadCount: 0,
        urgentUnreadCount: 0,
      });
    }),
    publishOutbox: disabledFail,
    markOutboxRead: disabledFail,
    markAllOutboxRead: disabledFail,
    dismissOutbox: disabledFail,
    answerOutbox: disabledFail,
    triggerDream: disabledFail,
    listDreamRuns: Effect.fn("ProjectHubService.disabled.listDreamRuns")(function* () {
      return yield* Effect.succeed([]);
    }),
    revertDreamRun: disabledFail,
  }),
);
