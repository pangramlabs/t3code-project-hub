// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem has no lstat for symlink detection.
import * as NodeFS from "node:fs";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  ProjectArtifactKind,
  type ProjectArtifactCommentAnchor,
  ProjectArtifactCommentAnchorStruct,
  isValidArtifactCommentAnchor,
  ProjectBoardAuthorKind,
  ProjectBoardPostKind,
  ProjectBoardTaskReview,
  ProjectBoardTaskStatus,
  ProjectDreamRunRevision,
  ProjectDreamRunStatus,
  ProjectDreamTrigger,
  ProjectHubActiveCatchUpBriefReceipt,
  ProjectHubAttentionPolicy,
  ProjectHubDreamConfig,
  type ProjectHubHandoffTombstone,
  ProjectHubMaxWakesPerHour,
  ProjectHubReviewPolicy,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
  ProjectHubWorkerModelPreferences,
  ProjectInboxEventKind,
  ProjectInboxEventSourceType,
  ProjectInboxEventStatus,
  ProjectOutboxAnswerActor,
  ProjectOutboxLevel,
  ProjectOutboxOption,
  ProjectOutboxStatus,
} from "@t3tools/contracts/projectHub";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import {
  decodeOutboxOptions,
  outboxAnswerProblem,
  outboxOptionsProblem,
  readOutboxAnswer,
} from "./ProjectOutboxService.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import {
  decodeJson,
  encodeJson,
  isoFromEpochMs,
  makeUuidGenerator,
  normalizeIsoTimestamp,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const PROJECT_HUB_BUNDLE_FORMAT_VERSION = 1 as const;

const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const ALLOWED_MEMORY_EXTENSIONS = new Set([".md", ".txt", ".json"]);
const ARTIFACT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const TIME_OF_DAY_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const decodeActiveCatchUpBriefReceiptOption = Schema.decodeUnknownOption(
  ProjectHubActiveCatchUpBriefReceipt,
);

const decodeOptionalActiveCatchUpBriefReceipt = (
  raw: string | null | undefined,
): ProjectHubActiveCatchUpBriefReceipt | null => {
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    return null;
  }
  try {
    const decoded = decodeActiveCatchUpBriefReceiptOption(decodeJson<unknown>(raw));
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
};

const ProjectHubBundleContentEncoding = Schema.Literals(["utf8", "base64"]);
type ProjectHubBundleContentEncoding = typeof ProjectHubBundleContentEncoding.Type;

const ProjectHubBundleConfig = Schema.Struct({
  enabled: Schema.Boolean,
  goal: Schema.String,
  sourceCoordinatorThreadId: Schema.NullOr(ThreadId),
  coordinatorModelSelection: Schema.NullOr(ModelSelection),
  workerModelPreferences: ProjectHubWorkerModelPreferences,
  attentionPolicy: ProjectHubAttentionPolicy,
  dreamConfig: ProjectHubDreamConfig,
  rotationConfig: Schema.optional(Schema.NullOr(Schema.Json)),
  reviewPolicy: Schema.optional(Schema.NullOr(ProjectHubReviewPolicy)),
  allowCrossProjectMessages: Schema.optional(Schema.Boolean),
  maxWakesPerHour: Schema.optional(ProjectHubMaxWakesPerHour),
  lastUserVisitAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  activeCatchUpBrief: Schema.optional(Schema.NullOr(ProjectHubActiveCatchUpBriefReceipt)),
  inboxCoalesceMs: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  // Written by `export --handoff`: only the destination may import this bundle enabled.
  handoff: Schema.optional(
    Schema.Struct({
      sourceEnvironmentId: Schema.NullOr(Schema.String),
      movedTo: TrimmedNonEmptyString,
    }),
  ),
});

const ProjectHubBundleMemoryFile = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  summary: Schema.String,
  pinned: Schema.Boolean,
  updatedByThreadId: Schema.NullOr(ThreadId),
  updatedByActor: Schema.Literals(["user", "coordinator", "worker", "dream", "system"]),
  updatedAt: IsoDateTime,
  content: Schema.String,
});
type ProjectHubBundleMemoryFile = typeof ProjectHubBundleMemoryFile.Type;

const ProjectHubBundleMemoryRevision = Schema.Struct({
  id: TrimmedNonEmptyString,
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  content: Schema.String,
  reason: Schema.String,
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  pinned: Schema.optional(Schema.NullOr(Schema.Boolean)),
  actorThreadId: Schema.NullOr(ThreadId),
  actorKind: Schema.Literals(["user", "coordinator", "worker", "dream", "system"]),
  // Absent in bundles from servers before agentic dreaming.
  dreamRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdAt: IsoDateTime,
});
type ProjectHubBundleMemoryRevision = typeof ProjectHubBundleMemoryRevision.Type;

const ProjectHubBundleArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ProjectArtifactKind,
  mimeType: TrimmedNonEmptyString,
  summary: Schema.String,
  tags: Schema.Array(TrimmedNonEmptyString),
  pinned: Schema.Boolean,
  currentVersion: PositiveInt,
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(RunId),
  sourcePath: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleArtifact = typeof ProjectHubBundleArtifact.Type;

const ProjectHubBundleArtifactVersion = Schema.Struct({
  id: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
  version: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  storageRelPath: TrimmedNonEmptyString,
  changeNote: Schema.String,
  createdByThreadId: Schema.NullOr(ThreadId),
  createdByRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
  contentEncoding: ProjectHubBundleContentEncoding,
  content: Schema.String,
});
type ProjectHubBundleArtifactVersion = typeof ProjectHubBundleArtifactVersion.Type;

const ProjectHubBundleChannel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  createdAt: IsoDateTime,
});

const ProjectHubBundleTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  channelId: TrimmedNonEmptyString,
  seq: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: ProjectBoardTaskStatus,
  priority: NonNegativeInt,
  labels: Schema.Array(TrimmedNonEmptyString),
  claimedByThreadId: Schema.NullOr(ThreadId),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  resultSummary: Schema.NullOr(Schema.String),
  resultArtifactIds: Schema.Array(TrimmedNonEmptyString),
  linkedPrUrl: Schema.NullOr(Schema.String),
  linkedBranch: Schema.NullOr(Schema.String),
  targetEnvironmentId: Schema.optional(Schema.NullOr(Schema.String)),
  reviewRound: Schema.optional(NonNegativeInt),
  review: Schema.optional(ProjectBoardTaskReview),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleTask = typeof ProjectHubBundleTask.Type;

const ProjectHubBundleTaskDep = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  dependsOnTaskId: TrimmedNonEmptyString,
});

const ProjectHubBundlePost = Schema.Struct({
  id: TrimmedNonEmptyString,
  channelId: TrimmedNonEmptyString,
  taskId: Schema.NullOr(TrimmedNonEmptyString),
  authorKind: ProjectBoardAuthorKind,
  authorThreadId: Schema.NullOr(ThreadId),
  authorLabel: TrimmedNonEmptyString,
  kind: ProjectBoardPostKind,
  body: Schema.String,
  artifactIds: Schema.Array(TrimmedNonEmptyString),
  mentions: Schema.Array(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
type ProjectHubBundlePost = typeof ProjectHubBundlePost.Type;

const ProjectHubBundleTimer = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ProjectHubTimerKind,
  title: TrimmedNonEmptyString,
  promptHint: Schema.String,
  schedule: ProjectHubTimerSchedule,
  cancelOnEventKey: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  nextFireAt: Schema.NullOr(IsoDateTime),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
type ProjectHubBundleTimer = typeof ProjectHubBundleTimer.Type;

const ProjectHubBundleOutboxMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  level: ProjectOutboxLevel,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  dedupeKey: Schema.NullOr(Schema.String),
  sourceRunId: Schema.NullOr(RunId),
  relatedTaskId: Schema.NullOr(Schema.String),
  relatedArtifactId: Schema.NullOr(Schema.String),
  status: ProjectOutboxStatus,
  deliverAfter: Schema.optional(Schema.NullOr(IsoDateTime)),
  digestBatchId: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.Array(ProjectOutboxOption)),
  answerOptionId: Schema.optional(Schema.NullOr(Schema.String)),
  answeredAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  answerRevision: Schema.optional(Schema.NullOr(PositiveInt)),
  answeredBy: Schema.optional(Schema.NullOr(ProjectOutboxAnswerActor)),
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
  readAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleOutboxMessage = typeof ProjectHubBundleOutboxMessage.Type;

const decodeOutboxAnswerActorRole = Schema.decodeUnknownOption(
  ProjectOutboxAnswerActor.fields.role,
);

const ProjectHubBundleInboxEvent = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ProjectInboxEventKind,
  sourceType: ProjectInboxEventSourceType,
  sourceId: Schema.NullOr(Schema.String),
  dedupeKey: Schema.NullOr(Schema.String),
  priority: NonNegativeInt,
  payload: Schema.Json,
  status: ProjectInboxEventStatus,
  coalescedIntoBatchId: Schema.NullOr(Schema.String),
  coordinatorRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
  processedAt: Schema.NullOr(IsoDateTime),
});
type ProjectHubBundleInboxEvent = typeof ProjectHubBundleInboxEvent.Type;

const ProjectHubBundleDreamRun = Schema.Struct({
  id: TrimmedNonEmptyString,
  trigger: TrimmedNonEmptyString,
  status: TrimmedNonEmptyString,
  modelSelection: Schema.NullOr(Schema.Json),
  summary: Schema.String,
  changedPaths: Schema.Array(Schema.String),
  revisions: Schema.Json,
  errorMessage: Schema.NullOr(Schema.String),
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  revertedAt: Schema.NullOr(IsoDateTime),
  threadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
type ProjectHubBundleDreamRun = typeof ProjectHubBundleDreamRun.Type;

const ProjectHubBundleDreamCoverage = Schema.Struct({
  kind: TrimmedNonEmptyString,
  itemId: TrimmedNonEmptyString,
  version: Schema.String,
  dreamRunId: Schema.NullOr(TrimmedNonEmptyString),
  coveredAt: IsoDateTime,
});

const ProjectHubBundleDreamRunFile = Schema.Struct({
  dreamRunId: TrimmedNonEmptyString,
  relPath: TrimmedNonEmptyString,
  beforeRevision: Schema.NullOr(NonNegativeInt),
  beforeSha256: Schema.NullOr(Schema.String),
  beforeSummary: Schema.NullOr(Schema.String),
  beforePinned: Schema.NullOr(Schema.Boolean),
});

const ProjectHubBundleArtifactCommentAnchor = ProjectArtifactCommentAnchorStruct.mapFields(
  Struct.omit(["projectId"]),
);
type ProjectHubBundleArtifactCommentAnchor = typeof ProjectHubBundleArtifactCommentAnchor.Type;

const ProjectHubBundleArtifactCommentReply = Schema.Struct({
  id: TrimmedNonEmptyString,
  anchorId: TrimmedNonEmptyString,
  postId: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
type ProjectHubBundleArtifactCommentReply = typeof ProjectHubBundleArtifactCommentReply.Type;

const ProjectHubBundlePayload = Schema.Struct({
  config: ProjectHubBundleConfig,
  memoryFiles: Schema.Array(ProjectHubBundleMemoryFile),
  memoryRevisions: Schema.Array(ProjectHubBundleMemoryRevision),
  artifacts: Schema.Array(ProjectHubBundleArtifact),
  artifactVersions: Schema.Array(ProjectHubBundleArtifactVersion),
  channels: Schema.Array(ProjectHubBundleChannel),
  tasks: Schema.Array(ProjectHubBundleTask),
  taskDeps: Schema.Array(ProjectHubBundleTaskDep),
  posts: Schema.Array(ProjectHubBundlePost),
  timers: Schema.Array(ProjectHubBundleTimer),
  // Which bundled timer the Dreaming switch owns; absent in bundles from older servers.
  nightlyDreamTimerId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  outboxMessages: Schema.optional(Schema.Array(ProjectHubBundleOutboxMessage)),
  inboxEvents: Schema.optional(Schema.Array(ProjectHubBundleInboxEvent)),
  dreamRuns: Schema.optional(Schema.Array(ProjectHubBundleDreamRun)),
  // Which inputs dreams have read; absent in bundles from older servers.
  dreamCoverage: Schema.optional(Schema.Array(ProjectHubBundleDreamCoverage)),
  // Pre-image metadata for files touched by dream runs (required to revert in-flight runs cleanly).
  dreamRunFiles: Schema.optional(Schema.Array(ProjectHubBundleDreamRunFile)),
  artifactCommentAnchors: Schema.optional(Schema.Array(ProjectHubBundleArtifactCommentAnchor)),
  artifactCommentReplies: Schema.optional(Schema.Array(ProjectHubBundleArtifactCommentReply)),
});
type ProjectHubBundlePayload = typeof ProjectHubBundlePayload.Type;

const ProjectHubTransferBundleSchema = Schema.Struct({
  formatVersion: Schema.Literal(PROJECT_HUB_BUNDLE_FORMAT_VERSION),
  exportedAt: IsoDateTime,
  sourceProjectId: ProjectId,
  /** Integrity digest over `{ formatVersion, exportedAt, sourceProjectId, payload }` (not cryptographic authentication). */
  bundleSha256: Schema.String,
  payload: ProjectHubBundlePayload,
});
export type ProjectHubTransferBundle = typeof ProjectHubTransferBundleSchema.Type;

/** The newest `targetSchemaVersion` this server exports, and the schema it imports. */
const CURRENT_HUB_SCHEMA_VERSION = 13;

export interface ProjectHubExportOptions {
  /** Omit fields newer than this schema version before hashing so older servers can verify and import the bundle. */
  readonly targetSchemaVersion?: 8 | 9 | 10 | 11 | 12 | 13 | undefined;
}

export interface ProjectHubExportFileOptions extends ProjectHubExportOptions {
  /**
   * Tombstone the source Hub as moved to this environment. The bundle is fsynced before the
   * tombstone commits and published only after it, and imports enabled at the destination.
   */
  readonly handoffTo?: string | undefined;
  /** This environment's id, recorded so the bundle cannot be imported enabled back here. */
  readonly sourceEnvironmentId?: string | undefined;
}

export interface ProjectHubImportOptions {
  readonly overwrite?: boolean | undefined;
  /**
   * Must name the handoff destination to import enabled over a tombstoned Hub, or to import a
   * handoff bundle under another project id or on its source environment.
   */
  readonly confirmMovedTo?: string | undefined;
  /** This environment's id; without it a handoff bundle imports disabled. */
  readonly currentEnvironmentId?: string | undefined;
  readonly allowLossyDowngrade?: boolean | undefined;
  readonly preserveCoordinatorThreadId?: boolean | undefined;
  readonly coordinatorThreadId?: ThreadId | null | undefined;
  readonly createCoordinatorThread?: boolean | undefined;
}

export type ProjectHubCoordinatorLaunchStatus =
  | "skipped"
  | "created"
  | "unavailable"
  | "launch_failed"
  | "persist_failed";

export interface ProjectHubImportSummary {
  readonly sourceProjectId: ProjectId;
  readonly targetProjectId: ProjectId;
  readonly bundleSha256: string;
  readonly coordinatorThreadId: ThreadId | null;
  readonly createdCoordinatorThreadId: ThreadId | null;
  readonly unpersistedCoordinatorThreadId: ThreadId | null;
  readonly coordinatorLaunchStatus: ProjectHubCoordinatorLaunchStatus;
  readonly coordinatorLaunchError: string | null;
  readonly memoryFileCount: number;
  readonly memoryRevisionCount: number;
  readonly artifactCount: number;
  readonly artifactVersionCount: number;
  readonly channelCount: number;
  readonly taskCount: number;
  readonly taskDepCount: number;
  readonly postCount: number;
  readonly timerCount: number;
  readonly outboxMessageCount: number;
  readonly inboxEventCount: number;
  readonly resetProcessingInboxEvents: number;
  readonly dreamRunCount: number;
  readonly artifactCommentAnchorCount: number;
  readonly artifactCommentReplyCount: number;
  readonly resetClaimedTasks: number;
  /** Kept from the overwritten Hub or the handoff bundle, so the import landed disabled. */
  readonly handoffTombstone: ProjectHubHandoffTombstone | null;
}

interface HubProjectRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly handoff_tombstone_json?: string | null;
  readonly goal: string;
  readonly coordinator_thread_id: string | null;
  readonly coordinator_model_json: string | null;
  readonly worker_model_preferences_json?: string | null;
  readonly attention_policy_json: string;
  readonly dream_config_json: string;
  readonly rotation_config_json?: string | null;
  readonly review_policy_json?: string | null;
  readonly allow_cross_project_messages?: number | null;
  readonly max_wakes_per_hour?: number | null;
  readonly last_user_visit_at?: string | null;
  readonly active_catch_up_brief_json?: string | null;
  readonly inbox_coalesce_ms: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MemoryFileRow {
  readonly rel_path: string;
  readonly revision: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly summary: string;
  readonly pinned: number;
  readonly updated_by_thread_id: string | null;
  readonly updated_by_actor: ProjectHubBundleMemoryFile["updatedByActor"];
  readonly updated_at: string;
}

interface MemoryRevisionRow {
  readonly id: string;
  readonly rel_path: string;
  readonly revision: number;
  readonly content: string;
  readonly reason: string;
  readonly summary?: string | null;
  readonly pinned?: number | null;
  readonly actor_thread_id: string | null;
  readonly actor_kind: ProjectHubBundleMemoryRevision["actorKind"];
  readonly dream_run_id?: string | null;
  readonly created_at: string;
}

interface ArtifactRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly kind: ProjectHubBundleArtifact["kind"];
  readonly mime_type: string;
  readonly summary: string;
  readonly tags_json: string;
  readonly pinned: number;
  readonly current_version: number;
  readonly source_thread_id: string | null;
  readonly source_run_id: string | null;
  readonly source_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
}

interface ArtifactVersionRow {
  readonly id: string;
  readonly artifact_id: string;
  readonly version: number;
  readonly sha256: string;
  readonly byte_size: number;
  readonly storage_rel_path: string;
  readonly change_note: string;
  readonly created_by_thread_id: string | null;
  readonly created_by_run_id: string | null;
  readonly created_at: string;
}

interface ChannelRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly created_at: string;
}

interface TaskRow {
  readonly id: string;
  readonly channel_id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: ProjectHubBundleTask["status"];
  readonly priority: number;
  readonly labels_json: string;
  readonly claimed_by_thread_id: string | null;
  readonly lease_expires_at: string | null;
  readonly result_summary: string | null;
  readonly result_artifact_ids_json: string;
  readonly linked_pr_url: string | null;
  readonly linked_branch: string | null;
  readonly target_environment_id?: string | null;
  readonly review_round?: number | null;
  readonly review_json?: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface TaskDepRow {
  readonly task_id: string;
  readonly depends_on_task_id: string;
}

interface PostRow {
  readonly id: string;
  readonly channel_id: string;
  readonly task_id: string | null;
  readonly author_kind: ProjectHubBundlePost["authorKind"];
  readonly author_thread_id: string | null;
  readonly author_label: string;
  readonly kind: ProjectHubBundlePost["kind"];
  readonly body: string;
  readonly artifact_ids_json: string;
  readonly mentions_json: string;
  readonly created_at: string;
}

interface TimerRow {
  readonly id: string;
  readonly kind: ProjectHubBundleTimer["kind"];
  readonly title: string;
  readonly prompt_hint: string;
  readonly schedule_json: string;
  readonly cancel_on_event_key: string | null;
  readonly enabled: number;
  readonly next_fire_at: string | null;
  readonly last_fired_at: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface OutboxRow {
  readonly id: string;
  readonly level: ProjectHubBundleOutboxMessage["level"];
  readonly title: string;
  readonly body: string;
  readonly dedupe_key: string | null;
  readonly source_run_id: string | null;
  readonly related_task_id: string | null;
  readonly related_artifact_id: string | null;
  readonly status: ProjectHubBundleOutboxMessage["status"];
  readonly deliver_after?: string | null;
  readonly digest_batch_id?: string | null;
  readonly options_json?: string | null;
  readonly answer_option_id?: string | null;
  readonly answered_at?: string | null;
  readonly answer_revision?: number | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly read_at: string | null;
}

interface InboxRow {
  readonly id: string;
  readonly kind: ProjectHubBundleInboxEvent["kind"];
  readonly source_type: ProjectHubBundleInboxEvent["sourceType"];
  readonly source_id: string | null;
  readonly dedupe_key: string | null;
  readonly priority: number;
  readonly payload_json: string;
  readonly status: ProjectHubBundleInboxEvent["status"];
  readonly coalesced_into_batch_id: string | null;
  readonly coordinator_run_id: string | null;
  readonly created_at: string;
  readonly processed_at: string | null;
}

interface DreamRunRow {
  readonly id: string;
  readonly trigger: string;
  readonly status: string;
  readonly model_selection_json: string | null;
  readonly summary: string;
  readonly changed_paths_json: string;
  readonly revisions_json: string;
  readonly error_message: string | null;
  readonly started_at: string;
  readonly completed_at: string | null;
  readonly reverted_at: string | null;
  readonly thread_id?: string | null;
}

interface ArtifactCommentAnchorRow {
  readonly anchor_kind?: ProjectArtifactCommentAnchor["anchorKind"];
  readonly element_selector?: string | null;
  readonly id: string;
  readonly artifact_id: string;
  readonly artifact_version: number;
  readonly root_post_id: string;
  readonly quote: string;
  readonly prefix_context: string;
  readonly suffix_context: string;
  readonly start_offset: number;
  readonly end_offset: number;
  readonly resolved_at: string | null;
  readonly resolved_by: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ArtifactCommentReplyRow {
  readonly id: string;
  readonly anchor_id: string;
  readonly post_id: string;
  readonly created_at: string;
}

interface HubSchemaCapabilities {
  readonly projectHasWorkerPrefs: boolean;
  readonly projectHasRotationConfig: boolean;
  readonly projectHasReviewPolicy: boolean;
  readonly projectHasAllowCrossProjectMessages: boolean;
  readonly projectHasMaxWakesPerHour: boolean;
  readonly projectHasLastUserVisitAt: boolean;
  readonly projectHasActiveCatchUpBrief: boolean;
  readonly memoryRevisionHasSummary: boolean;
  readonly memoryRevisionHasPinned: boolean;
  readonly taskHasTargetEnvironmentId: boolean;
  readonly taskHasReviewRound: boolean;
  readonly taskHasReview: boolean;
  readonly outboxHasDeliverAfter: boolean;
  readonly outboxHasDigestBatchId: boolean;
  readonly outboxHasOptions: boolean;
  readonly hasOutboxAnswerActorsTable: boolean;
  readonly hasDreamRunsTable: boolean;
  readonly memoryRevisionHasDreamRunId: boolean;
  readonly dreamRunHasThreadId: boolean;
  readonly hasDreamCoverageTable: boolean;
  readonly hasDreamRunFilesTable: boolean;
  readonly anchorColumns: ReadonlySet<string>;
  readonly hasArtifactCommentAnchorsTable: boolean;
  readonly hasArtifactCommentRepliesTable: boolean;
  readonly hasNightlyDreamsTable: boolean;
}

const LegacyDreamRunRevisionSchema = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  fromRevision: Schema.NullOr(NonNegativeInt),
  toRevision: PositiveInt,
});

interface PreparedDreamRun {
  readonly id: string;
  readonly trigger: ProjectDreamTrigger;
  readonly status: ProjectDreamRunStatus;
  readonly modelSelection: ModelSelection | null;
  readonly summary: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly revisions: ReadonlyArray<ProjectDreamRunRevision>;
  readonly errorMessage: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly revertedAt: string | null;
  readonly threadId: string | null;
}

interface PreparedTransferBundle {
  readonly bundle: ProjectHubTransferBundle;
  readonly preparedMemoryFiles: ReadonlyArray<{
    readonly file: ProjectHubBundleMemoryFile;
    readonly normalizedRelPath: string;
    readonly bytes: Uint8Array;
  }>;
  readonly preparedMemoryRevisions: ReadonlyArray<{
    readonly revision: ProjectHubBundleMemoryRevision;
    readonly normalizedRelPath: string;
  }>;
  readonly preparedArtifactVersions: ReadonlyArray<{
    readonly version: ProjectHubBundleArtifactVersion;
    readonly normalizedStorageRelPath: string;
    readonly bytes: Uint8Array;
  }>;
  readonly outboxMessages: ReadonlyArray<ProjectHubBundleOutboxMessage>;
  readonly inboxEvents: ReadonlyArray<ProjectHubBundleInboxEvent>;
  readonly dreamRuns: ReadonlyArray<PreparedDreamRun>;
  readonly artifactCommentAnchors: ReadonlyArray<ProjectHubBundleArtifactCommentAnchor>;
  readonly artifactCommentReplies: ReadonlyArray<ProjectHubBundleArtifactCommentReply>;
}

const decodeBundleUnknown = Schema.decodeUnknownEffect(ProjectHubTransferBundleSchema);
const encodeBundlePrettyJson = Schema.encodeEffect(
  fromJsonStringPretty(ProjectHubTransferBundleSchema),
);
const decodeUnknownJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);
const decodeAttentionPolicyOption = Schema.decodeUnknownOption(ProjectHubAttentionPolicy);
const decodeReviewPolicyOption = Schema.decodeUnknownOption(ProjectHubReviewPolicy);
const decodeDreamTriggerOption = Schema.decodeUnknownOption(ProjectDreamTrigger);
const decodeDreamRunStatusOption = Schema.decodeUnknownOption(ProjectDreamRunStatus);
const decodeDreamRunRevisionOption = Schema.decodeUnknownOption(ProjectDreamRunRevision);
const decodeLegacyDreamRunRevisionOption = Schema.decodeUnknownOption(LegacyDreamRunRevisionSchema);
const isProjectHubNotFoundError = Schema.is(ProjectHubNotFoundError);
const isProjectHubConflictError = Schema.is(ProjectHubConflictError);
const isProjectHubValidationError = Schema.is(ProjectHubValidationError);
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const MAX_ARRAY_INDEX = 0xffff_fffe;

const toArrayIndex = (key: string): number | null => {
  if (key.length === 0 || key.length > 10) return null;
  if (key.length > 1 && key.charCodeAt(0) === 48) return null;
  let value = 0;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return null;
    value = value * 10 + (code - 48);
  }
  return value <= MAX_ARRAY_INDEX ? value : null;
};

// Match ECMAScript OwnPropertyKeys ordering (canonical array indices numerically ascending first,
// then remaining string keys by UTF-16 code units) for v1 bundle checksum compatibility.
const compareCanonicalObjectKeys = (a: string, b: string): number => {
  const aIdx = toArrayIndex(a);
  const bIdx = toArrayIndex(b);
  if (aIdx !== null && bIdx !== null) return aIdx - bIdx;
  if (aIdx !== null) return -1;
  if (bIdx !== null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

// Serialize directly to canonical JSON without intermediate plain objects so valid nested
// `"__proto__"` keys are never dropped by object property assignment.
export const canonicalJsonStringify = (value: unknown): string => {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : canonicalJsonStringify(item),
      )
      .join(",")}]`;
  }
  if (typeof value === "object") {
    const maybeToJson = (value as { readonly toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      return canonicalJsonStringify((maybeToJson as () => unknown).call(value));
    }
    const record = value as Record<string, unknown>;
    const entries: Array<string> = [];
    for (const key of Object.keys(record).sort(compareCanonicalObjectKeys)) {
      const entry = Object.getOwnPropertyDescriptor(record, key)?.value;
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry)}`);
    }
    return `{${entries.join(",")}}`;
  }
  return "null";
};

const computeBundleEnvelopeDigest = (
  digester: Digest.Digest["Service"],
  envelope: {
    readonly formatVersion: typeof PROJECT_HUB_BUNDLE_FORMAT_VERSION;
    readonly exportedAt: string;
    readonly sourceProjectId: ProjectId;
    readonly payload: ProjectHubBundlePayload;
  },
) =>
  digester
    .digest(Digest.sha256, new TextEncoder().encode(canonicalJsonStringify(envelope)))
    .pipe(Effect.map(Hex.encode));

const isUniqueConstraintError = (cause: unknown): boolean => {
  const visited = new Set<unknown>();
  let current: unknown = cause;
  while (current !== null && current !== undefined && !visited.has(current)) {
    visited.add(current);
    const text =
      current instanceof Error
        ? `${current.name}: ${current.message}`
        : typeof current === "string"
          ? current
          : "";
    if (
      text.includes("UNIQUE constraint failed") ||
      text.includes("PRIMARY KEY constraint failed") ||
      text.includes("SQLITE_CONSTRAINT_UNIQUE") ||
      text.includes("SQLITE_CONSTRAINT_PRIMARYKEY")
    ) {
      return true;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { readonly cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
};

const normalizeAliasKey = (relPath: string): string => relPath.normalize("NFC").toLowerCase();

const validateSafeRelPath = (
  raw: string,
  field: string,
  allowedExtensions?: ReadonlySet<string>,
): Effect.Effect<string, ProjectHubValidationError> => {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/")
  ) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must be a clean relative path without leading slashes, backslashes, or null bytes",
      }),
    );
  }
  const rawSegments = trimmed.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must not contain empty or trailing path segments",
      }),
    );
  }
  for (const segment of rawSegments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      return Effect.fail(
        new ProjectHubValidationError({
          field,
          reason: "must not contain dot segments or hidden paths",
        }),
      );
    }
  }
  const normalized = rawSegments.join("/");
  if (allowedExtensions !== undefined) {
    const dotIdx = normalized.lastIndexOf(".");
    const ext = dotIdx === -1 ? "" : normalized.slice(dotIdx).toLowerCase();
    if (!allowedExtensions.has(ext)) {
      return Effect.fail(
        new ProjectHubValidationError({
          field,
          reason: "only .md, .txt, and .json memory files are allowed",
        }),
      );
    }
  }
  return Effect.succeed(normalized);
};

const isWithinDir = (
  path: Path.Path,
  rootDir: string,
  targetPath: string,
  allowEqual = false,
): boolean => {
  const relative = path.relative(rootDir, targetPath);
  if (relative.length === 0) return allowEqual;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

const resolveJailedPath = (
  path: Path.Path,
  rootDir: string,
  relPath: string,
  field: string,
): Effect.Effect<string, ProjectHubValidationError> => {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (!isWithinDir(path, resolvedRoot, resolvedTarget, false)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "resolved path escapes the project hub storage directory",
      }),
    );
  }
  return Effect.succeed(resolvedTarget);
};

// Internal filesystem containment helpers share the enclosing transfer span.
const isSymlink = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, candidate: string) {
  const lstatIsSymlink = yield* Effect.sync(() => {
    try {
      return NodeFS.lstatSync(candidate).isSymbolicLink();
    } catch {
      return false;
    }
  });
  if (lstatIsSymlink) {
    return true;
  }
  return yield* fs.readLink(candidate).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

const pathExistsOrSymlink = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  candidate: string,
  operation: string,
) {
  if (yield* isSymlink(fs, candidate)) {
    return true;
  }
  return yield* fs
    .exists(candidate)
    .pipe(Effect.mapError((cause) => new ProjectHubStorageError({ operation, cause })));
});

const assertSafeHubStorageChildren = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  hubRootDir: string,
  field: string,
  projectId?: string,
  checkAllProjectEntries = false,
) {
  const resolvedHub = path.resolve(hubRootDir);
  const hubExists = yield* fs
    .exists(resolvedHub)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({ operation: "transfer.hubStorage.hubExists", cause }),
      ),
    );
  if (!hubExists) {
    return;
  }

  const realHub = yield* fs
    .realPath(resolvedHub)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.hubStorage.realHub", cause }),
      ),
    );

  const projectsDir = path.join(resolvedHub, "projects");
  const candidates: Array<{ readonly candidatePath: string; readonly label: string }> = [
    { candidatePath: path.join(resolvedHub, "project-hub.sqlite"), label: "project-hub.sqlite" },
    {
      candidatePath: path.join(resolvedHub, "project-hub.sqlite-wal"),
      label: "project-hub.sqlite-wal",
    },
    {
      candidatePath: path.join(resolvedHub, "project-hub.sqlite-shm"),
      label: "project-hub.sqlite-shm",
    },
    { candidatePath: projectsDir, label: "projects directory" },
  ];

  if (projectId !== undefined) {
    if (projectId.trim().length === 0 || projectId.includes("\0")) {
      return yield* new ProjectHubValidationError({
        field: "projectId",
        reason: "must be a non-empty project identifier",
      });
    }
    const sanitized = ProjectHubDb.sanitizeProjectDirName(projectId);
    const targetProjectDir = path.resolve(projectsDir, sanitized);
    if (!isWithinDir(path, projectsDir, targetProjectDir, false)) {
      return yield* new ProjectHubValidationError({
        field: "projectId",
        reason: "resolved project directory escapes the project hub projects directory",
      });
    }
    candidates.push({
      candidatePath: targetProjectDir,
      label: `project directory '${sanitized}'`,
    });
  }

  for (const { candidatePath, label } of candidates) {
    if (yield* isSymlink(fs, candidatePath)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: `symlinked ${label} violates project hub storage containment`,
      });
    }
    const exists = yield* fs
      .exists(candidatePath)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "transfer.hubStorage.exists", cause }),
        ),
      );
    if (!exists) {
      continue;
    }
    const realCandidate = yield* fs
      .realPath(candidatePath)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "transfer.hubStorage.realCandidate", cause }),
        ),
      );
    if (!isWithinDir(path, realHub, realCandidate, false)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: `resolved ${label} escapes the project hub storage root`,
      });
    }
  }

  if (checkAllProjectEntries) {
    const projectsInfo = yield* fs.stat(projectsDir).pipe(Effect.option);
    if (Option.isSome(projectsInfo) && projectsInfo.value.type === "Directory") {
      const entries = yield* fs.readDirectory(projectsDir).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "transfer.hubStorage.listProjects",
              cause,
            }),
        ),
      );
      for (const entry of [...entries].sort()) {
        const entryPath = path.join(projectsDir, entry);
        if (yield* isSymlink(fs, entryPath)) {
          return yield* new ProjectHubValidationError({
            field,
            reason: `symlinked project directory '${entry}' violates project hub storage containment`,
          });
        }
        const entryExists = yield* fs.exists(entryPath).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "transfer.hubStorage.entryExists",
                cause,
              }),
          ),
        );
        if (!entryExists) {
          continue;
        }
        const realEntry = yield* fs.realPath(entryPath).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "transfer.hubStorage.realEntry",
                cause,
              }),
          ),
        );
        if (!isWithinDir(path, realHub, realEntry, false)) {
          return yield* new ProjectHubValidationError({
            field,
            reason: `resolved project directory '${entry}' escapes the project hub storage root`,
          });
        }
      }
    }
  }
});

// Resolve trusted baseDir via realPath once (allowing macOS /var -> /private/var above baseDir),
// then reject any symlink at stateDir, project-hub root, SQLite files, projects/, or project dir(s).
const assertSafeHubRootHierarchyImpl = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  baseDir: string,
  stateDir: string,
  hubRootDir: string,
  field: string,
  projectId?: string,
  checkAllProjectEntries = false,
) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedState = path.resolve(stateDir);
  const resolvedHub = path.resolve(hubRootDir);

  if (
    !isWithinDir(path, resolvedBase, resolvedState, false) ||
    !isWithinDir(path, resolvedState, resolvedHub, false)
  ) {
    return yield* new ProjectHubValidationError({
      field,
      reason: "project hub root escapes the configured T3 Code home directory",
    });
  }

  const relativeToBase = path.relative(resolvedBase, resolvedHub);
  const segments = relativeToBase.split(path.sep).filter((segment) => segment.length > 0);
  let cursor = resolvedBase;
  let deepestExisting = resolvedBase;
  const baseExists = yield* fs
    .exists(resolvedBase)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.hubRoot.baseExists", cause }),
      ),
    );

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (yield* isSymlink(fs, cursor)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: "symlinked ancestor or hub root violates project hub storage containment",
      });
    }
    const exists = yield* fs
      .exists(cursor)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "transfer.hubRoot.exists", cause }),
        ),
      );
    if (exists) {
      deepestExisting = cursor;
    } else {
      break;
    }
  }

  if (baseExists && deepestExisting !== resolvedBase) {
    const realBase = yield* fs
      .realPath(resolvedBase)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "transfer.hubRoot.realBase", cause }),
        ),
      );
    const realDeepest = yield* fs
      .realPath(deepestExisting)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "transfer.hubRoot.realDeepest", cause }),
        ),
      );
    if (!isWithinDir(path, realBase, realDeepest, false)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: "resolved project hub root escapes the configured T3 Code home directory",
      });
    }
  }

  yield* assertSafeHubStorageChildren(
    fs,
    path,
    resolvedHub,
    field,
    projectId,
    checkAllProjectEntries,
  );
});

export const assertSafeHubRootHierarchy = Effect.fn(
  "ProjectHubTransferService.assertSafeHubRootHierarchy",
)(function* (
  baseDir: string,
  stateDir: string,
  hubRootDir: string,
  options?: {
    readonly projectId?: string | undefined;
    readonly checkAllProjectEntries?: boolean | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkAllProjectEntries =
    options?.checkAllProjectEntries ?? options?.projectId === undefined;
  yield* assertSafeHubRootHierarchyImpl(
    fs,
    path,
    baseDir,
    stateDir,
    hubRootDir,
    "hubRoot",
    options?.projectId,
    checkAllProjectEntries,
  );
});

const assertSafeHubRoot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
  field: string,
) {
  const resolvedRoot = path.resolve(rootDir);
  if (yield* isSymlink(fs, resolvedRoot)) {
    return yield* new ProjectHubValidationError({
      field,
      reason: "symlinked project hub storage root violates storage containment",
    });
  }
  const parentDir = path.dirname(resolvedRoot);
  if (path.basename(resolvedRoot) === "project-hub" && path.basename(parentDir) === "userdata") {
    const baseDir = path.dirname(parentDir);
    yield* assertSafeHubRootHierarchyImpl(fs, path, baseDir, parentDir, resolvedRoot, field);
    return;
  }
  yield* assertSafeHubStorageChildren(fs, path, resolvedRoot, field);
});

const assertRealContainedPath = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
  targetPath: string,
  field: string,
  options?: { readonly allowEqual?: boolean; readonly mustExist?: boolean },
) {
  const allowEqual = options?.allowEqual === true;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinDir(path, resolvedRoot, resolvedTarget, allowEqual)) {
    return yield* new ProjectHubValidationError({
      field,
      reason: "resolved path escapes the project hub storage root",
    });
  }

  yield* assertSafeHubRoot(fs, path, resolvedRoot, field);

  const realRoot = yield* fs
    .realPath(resolvedRoot)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.realpath.root", cause }),
      ),
    );

  const relative = path.relative(resolvedRoot, resolvedTarget);
  const segments =
    relative.length === 0 ? [] : relative.split(path.sep).filter((s) => s.length > 0);
  let cursor = resolvedRoot;
  let deepestExisting = resolvedRoot;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (yield* isSymlink(fs, cursor)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: "symlinked ancestor or target escapes or violates project hub storage containment",
      });
    }
    const exists = yield* fs
      .exists(cursor)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "transfer.realpath.exists", cause }),
        ),
      );
    if (exists) {
      deepestExisting = cursor;
    } else if (options?.mustExist === true) {
      return yield* new ProjectHubStorageError({
        operation: "transfer.realpath.missing",
        cause: new Error(`Expected path does not exist: ${cursor}`),
      });
    } else {
      break;
    }
  }

  const realDeepest = yield* fs
    .realPath(deepestExisting)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.realpath.target", cause }),
      ),
    );
  const allowEqualReal = allowEqual || deepestExisting === resolvedRoot;
  if (!isWithinDir(path, realRoot, realDeepest, allowEqualReal)) {
    return yield* new ProjectHubValidationError({
      field,
      reason: "resolved real path escapes the project hub storage root",
    });
  }

  return resolvedTarget;
});

const validateTimerSchedule = (
  schedule: ProjectHubBundleTimer["schedule"],
  field: string,
): Effect.Effect<void, ProjectHubValidationError> => {
  switch (schedule.type) {
    case "once": {
      if (parseIsoEpochMs(schedule.runAt) === null) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "once schedule runAt must be a valid ISO-8601 timestamp",
          }),
        );
      }
      return Effect.void;
    }
    case "interval": {
      if (schedule.everyMs < 1_000) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "interval schedule everyMs must be at least 1000 ms",
          }),
        );
      }
      return Effect.void;
    }
    case "fixed_time": {
      if (!TIME_OF_DAY_PATTERN.test(schedule.timeOfDay.trim())) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "fixed_time schedule timeOfDay must match HH:MM (24-hour)",
          }),
        );
      }
      if (
        schedule.weekdays !== undefined &&
        schedule.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
      ) {
        return Effect.fail(
          new ProjectHubValidationError({
            field,
            reason: "fixed_time schedule weekdays must be integers in 0..6",
          }),
        );
      }
      return Effect.void;
    }
  }
};

const decodeStrictUtf8 = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

const encodeArtifactBytes = (
  bytes: Uint8Array,
  kind: ProjectHubBundleArtifact["kind"],
): { readonly contentEncoding: ProjectHubBundleContentEncoding; readonly content: string } => {
  if (kind !== "image") {
    const text = decodeStrictUtf8(bytes);
    if (text !== null && Buffer.compare(Buffer.from(text, "utf8"), bytes) === 0) {
      return { contentEncoding: "utf8", content: text };
    }
  }
  return {
    contentEncoding: "base64",
    content: Buffer.from(bytes).toString("base64"),
  };
};

const decodeArtifactBytes = (
  encoding: ProjectHubBundleContentEncoding,
  content: string,
  field: string,
): Effect.Effect<Uint8Array, ProjectHubValidationError> => {
  if (encoding === "utf8") {
    return Effect.succeed(new Uint8Array(Buffer.from(content, "utf8")));
  }
  if (!BASE64_PATTERN.test(content)) {
    return Effect.fail(
      new ProjectHubValidationError({
        field,
        reason: "must contain valid base64 data",
      }),
    );
  }
  return Effect.succeed(new Uint8Array(Buffer.from(content, "base64")));
};

const decodeWorkerModelPreferences = (
  raw: string | null | undefined,
): ProjectHubWorkerModelPreferences => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return { implementation: null, review: null };
  }
  try {
    const parsed = decodeJson<Record<string, unknown> | null>(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { implementation: null, review: null };
    }
    const impl =
      parsed.implementation === null || parsed.implementation === undefined
        ? null
        : Option.getOrNull(decodeModelSelectionOption(parsed.implementation));
    const review =
      parsed.review === null || parsed.review === undefined
        ? null
        : Option.getOrNull(decodeModelSelectionOption(parsed.review));
    return { implementation: impl, review };
  } catch {
    return { implementation: null, review: null };
  }
};

const decodeAttentionPolicy = (raw: string | null | undefined): ProjectHubAttentionPolicy => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
  }
  try {
    const parsed = decodeJson<unknown>(raw);
    const decoded = decodeAttentionPolicyOption(parsed);
    if (Option.isSome(decoded)) {
      return decoded.value;
    }
  } catch {
    // Fall back to default policy if legacy row is malformed.
  }
  return ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
};

// Schema introspection helper shares the enclosing transaction span.
const inspectHubSchema = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
  const tableSet = new Set(tables.map((row) => row.name));

  const readColumns = (table: string) =>
    tableSet.has(table)
      ? sql
          .unsafe<{ readonly name: string }>(`PRAGMA table_info(${table})`)
          .pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))))
      : Effect.succeed(new Set<string>());

  const [projectCols, memoryRevCols, taskCols, outboxCols, dreamRunCols] = yield* Effect.all([
    readColumns("hub_projects"),
    readColumns("hub_memory_revisions"),
    readColumns("hub_tasks"),
    readColumns("hub_outbox_messages"),
    readColumns("hub_dream_runs"),
  ]);

  return {
    projectHasWorkerPrefs: projectCols.has("worker_model_preferences_json"),
    projectHasRotationConfig: projectCols.has("rotation_config_json"),
    projectHasReviewPolicy: projectCols.has("review_policy_json"),
    projectHasAllowCrossProjectMessages: projectCols.has("allow_cross_project_messages"),
    projectHasMaxWakesPerHour: projectCols.has("max_wakes_per_hour"),
    projectHasLastUserVisitAt: projectCols.has("last_user_visit_at"),
    projectHasActiveCatchUpBrief: projectCols.has("active_catch_up_brief_json"),
    memoryRevisionHasSummary: memoryRevCols.has("summary"),
    memoryRevisionHasPinned: memoryRevCols.has("pinned"),
    taskHasTargetEnvironmentId: taskCols.has("target_environment_id"),
    taskHasReviewRound: taskCols.has("review_round"),
    taskHasReview: taskCols.has("review_json"),
    outboxHasDeliverAfter: outboxCols.has("deliver_after"),
    outboxHasDigestBatchId: outboxCols.has("digest_batch_id"),
    outboxHasOptions: outboxCols.has("options_json") && outboxCols.has("answer_revision"),
    hasOutboxAnswerActorsTable: tableSet.has("project_hub_outbox_answer_actors"),
    hasDreamRunsTable: tableSet.has("hub_dream_runs"),
    memoryRevisionHasDreamRunId: memoryRevCols.has("dream_run_id"),
    dreamRunHasThreadId: dreamRunCols.has("thread_id"),
    hasDreamCoverageTable: tableSet.has("hub_dream_coverage"),
    hasDreamRunFilesTable: tableSet.has("hub_dream_run_files"),
    hasNightlyDreamsTable: tableSet.has("project_hub_nightly_dreams"),
    anchorColumns: yield* readColumns("hub_artifact_comment_anchors"),
    hasArtifactCommentAnchorsTable: tableSet.has("hub_artifact_comment_anchors"),
    hasArtifactCommentRepliesTable: tableSet.has("hub_artifact_comment_replies"),
  } satisfies HubSchemaCapabilities;
});

const isDefaultReviewPolicy = (policy: ProjectHubReviewPolicy): boolean =>
  policy.maxRounds === DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds &&
  policy.escalateUnresolvedP1 === DEFAULT_PROJECT_HUB_REVIEW_POLICY.escalateUnresolvedP1;

const findMissingDestinationSchemaFeatures = (
  destSchema: HubSchemaCapabilities,
  prepared: PreparedTransferBundle,
): ReadonlyArray<string> => {
  const missing: Array<string> = [];
  const { payload } = prepared.bundle;
  if (
    !destSchema.projectHasWorkerPrefs &&
    (payload.config.workerModelPreferences.implementation !== null ||
      payload.config.workerModelPreferences.review !== null)
  ) {
    missing.push("hub_projects.worker_model_preferences_json");
  }
  if (
    !destSchema.projectHasRotationConfig &&
    payload.config.rotationConfig !== undefined &&
    payload.config.rotationConfig !== null
  ) {
    missing.push("hub_projects.rotation_config_json");
  }
  if (
    !destSchema.projectHasReviewPolicy &&
    payload.config.reviewPolicy !== undefined &&
    payload.config.reviewPolicy !== null &&
    !isDefaultReviewPolicy(payload.config.reviewPolicy)
  ) {
    missing.push("hub_projects.review_policy_json");
  }
  if (
    !destSchema.projectHasLastUserVisitAt &&
    payload.config.lastUserVisitAt !== undefined &&
    payload.config.lastUserVisitAt !== null
  ) {
    missing.push("hub_projects.last_user_visit_at");
  }
  if (
    !destSchema.projectHasActiveCatchUpBrief &&
    payload.config.activeCatchUpBrief !== undefined &&
    payload.config.activeCatchUpBrief !== null
  ) {
    missing.push("hub_projects.active_catch_up_brief_json");
  }
  if (
    !destSchema.memoryRevisionHasSummary &&
    prepared.preparedMemoryRevisions.some(
      ({ revision }) =>
        revision.summary !== undefined && revision.summary !== null && revision.summary.length > 0,
    )
  ) {
    missing.push("hub_memory_revisions.summary");
  }
  if (
    !destSchema.memoryRevisionHasPinned &&
    prepared.preparedMemoryRevisions.some(
      ({ revision }) => revision.pinned !== undefined && revision.pinned !== null,
    )
  ) {
    missing.push("hub_memory_revisions.pinned");
  }
  if (
    !destSchema.taskHasTargetEnvironmentId &&
    payload.tasks.some(
      (task) =>
        task.targetEnvironmentId !== undefined &&
        task.targetEnvironmentId !== null &&
        task.targetEnvironmentId.length > 0,
    )
  ) {
    missing.push("hub_tasks.target_environment_id");
  }
  if (
    !destSchema.outboxHasOptions &&
    (payload.outboxMessages ?? []).some((message) => message.options !== undefined)
  ) {
    missing.push("hub_outbox_messages.options_json");
  }
  if (
    !destSchema.taskHasReviewRound &&
    payload.tasks.some((task) => task.reviewRound !== undefined && task.reviewRound > 0)
  ) {
    missing.push("hub_tasks.review_round");
  }
  if (
    !destSchema.outboxHasDeliverAfter &&
    prepared.outboxMessages.some(
      (msg) =>
        msg.deliverAfter !== undefined && msg.deliverAfter !== null && msg.deliverAfter.length > 0,
    )
  ) {
    missing.push("hub_outbox_messages.deliver_after");
  }
  if (
    !destSchema.outboxHasDigestBatchId &&
    prepared.outboxMessages.some(
      (msg) =>
        msg.digestBatchId !== undefined &&
        msg.digestBatchId !== null &&
        msg.digestBatchId.length > 0,
    )
  ) {
    missing.push("hub_outbox_messages.digest_batch_id");
  }
  if (!destSchema.hasDreamRunsTable && prepared.dreamRuns.length > 0) {
    missing.push("hub_dream_runs");
  }
  if (!destSchema.hasArtifactCommentAnchorsTable && prepared.artifactCommentAnchors.length > 0) {
    missing.push("hub_artifact_comment_anchors");
  }
  if (
    !destSchema.anchorColumns.has("anchor_kind") &&
    prepared.artifactCommentAnchors.some(
      (a) => a.anchorKind === "document" || a.anchorKind === "element",
    )
  )
    missing.push("hub_artifact_comment_anchors.anchor_kind");
  if (
    !destSchema.anchorColumns.has("element_selector") &&
    prepared.artifactCommentAnchors.some((a) => a.anchorKind === "element")
  )
    missing.push("hub_artifact_comment_anchors.element_selector");
  if (!destSchema.hasArtifactCommentRepliesTable && prepared.artifactCommentReplies.length > 0) {
    missing.push("hub_artifact_comment_replies");
  }
  return missing;
};

const insertDynamicRow = (
  sql: SqlClient.SqlClient,
  table: string,
  columns: ReadonlyArray<readonly [string, string | number | null]>,
) => {
  const colNames = columns.map(([name]) => name).join(", ");
  const placeholders = columns.map(() => "?").join(", ");
  const values = columns.map(([, value]) => value);
  return sql.unsafe(`INSERT INTO ${table} (${colNames}) VALUES (${placeholders})`, values);
};

const validateAndPrepareBundle = Effect.fn("ProjectHubTransferService.validateAndPrepareBundle")(
  function* (rawBundle: unknown) {
    const digester = yield* Digest.Digest;
    const sha256Bytes = (bytes: Uint8Array) =>
      digester.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));

    const bundle = yield* decodeBundleUnknown(rawBundle).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("ProjectHub transfer bundle decode failed", { cause }),
      ),
      Effect.mapError(
        () =>
          new ProjectHubValidationError({
            field: "bundle",
            reason: "does not match ProjectHubTransferBundle v1 schema",
          }),
      ),
    );

    if (!SHA256_HEX_PATTERN.test(bundle.bundleSha256)) {
      return yield* new ProjectHubValidationError({
        field: "bundleSha256",
        reason: "must be a 64-character lowercase hex SHA-256 digest",
      });
    }
    const computedBundleSha256 = yield* computeBundleEnvelopeDigest(digester, {
      formatVersion: bundle.formatVersion,
      exportedAt: bundle.exportedAt,
      sourceProjectId: bundle.sourceProjectId,
      payload: bundle.payload,
    });
    if (computedBundleSha256 !== bundle.bundleSha256) {
      return yield* new ProjectHubValidationError({
        field: "bundleSha256",
        reason: `bundle checksum mismatch (corrupted or tampered envelope/payload); if a newer server exported it, re-export there with --target-schema-version ${CURRENT_HUB_SCHEMA_VERSION}`,
      });
    }

    const { payload } = bundle;
    const seenMemoryPaths = new Set<string>();
    const seenMemoryAliases = new Map<string, string>();
    const preparedMemoryFiles: Array<{
      readonly file: ProjectHubBundleMemoryFile;
      readonly normalizedRelPath: string;
      readonly bytes: Uint8Array;
    }> = [];
    for (const file of payload.memoryFiles) {
      const normalizedRelPath = yield* validateSafeRelPath(
        file.relPath,
        "memoryFiles.relPath",
        ALLOWED_MEMORY_EXTENSIONS,
      );
      if (seenMemoryPaths.has(normalizedRelPath)) {
        return yield* new ProjectHubValidationError({
          field: "memoryFiles.relPath",
          reason: `duplicate memory file path '${normalizedRelPath}'`,
        });
      }
      const aliasKey = normalizeAliasKey(normalizedRelPath);
      const existingAlias = seenMemoryAliases.get(aliasKey);
      if (existingAlias !== undefined) {
        return yield* new ProjectHubValidationError({
          field: "memoryFiles.relPath",
          reason: `memory file path '${normalizedRelPath}' collides with '${existingAlias}' under case/Unicode normalization`,
        });
      }
      seenMemoryPaths.add(normalizedRelPath);
      seenMemoryAliases.set(aliasKey, normalizedRelPath);

      const bytes = new Uint8Array(Buffer.from(file.content, "utf8"));
      if (bytes.byteLength > MAX_MEMORY_FILE_BYTES) {
        return yield* new ProjectHubValidationError({
          field: `memoryFiles[${normalizedRelPath}].content`,
          reason: `exceeds maximum memory file size of ${MAX_MEMORY_FILE_BYTES} bytes`,
        });
      }
      if (bytes.byteLength !== file.byteSize) {
        return yield* new ProjectHubValidationError({
          field: `memoryFiles[${normalizedRelPath}].byteSize`,
          reason: `byteSize mismatch (declared ${file.byteSize}, actual ${bytes.byteLength})`,
        });
      }
      const actualSha256 = yield* sha256Bytes(bytes);
      if (actualSha256 !== file.sha256) {
        return yield* new ProjectHubValidationError({
          field: `memoryFiles[${normalizedRelPath}].sha256`,
          reason: "memory file checksum mismatch",
        });
      }
      preparedMemoryFiles.push({ file, normalizedRelPath, bytes });
    }

    const seenRevisionIds = new Set<string>();
    const preparedMemoryRevisions: Array<{
      readonly revision: ProjectHubBundleMemoryRevision;
      readonly normalizedRelPath: string;
    }> = [];
    for (const revision of payload.memoryRevisions) {
      if (seenRevisionIds.has(revision.id)) {
        return yield* new ProjectHubValidationError({
          field: "memoryRevisions.id",
          reason: `duplicate memory revision id '${revision.id}'`,
        });
      }
      seenRevisionIds.add(revision.id);
      const normalizedRelPath = yield* validateSafeRelPath(
        revision.relPath,
        "memoryRevisions.relPath",
        ALLOWED_MEMORY_EXTENSIONS,
      );
      preparedMemoryRevisions.push({ revision, normalizedRelPath });
    }

    const artifactIds = new Map<string, ProjectArtifactKind>();
    const artifactSlugs = new Set<string>();
    for (const artifact of payload.artifacts) {
      if (!ARTIFACT_SLUG_PATTERN.test(artifact.slug)) {
        return yield* new ProjectHubValidationError({
          field: `artifacts[${artifact.id}].slug`,
          reason: "must match /^[a-z0-9][a-z0-9._-]{0,127}$/",
        });
      }
      if (
        artifact.id.includes("/") ||
        artifact.id.includes("\\") ||
        artifact.id.includes("\0") ||
        artifact.id === "." ||
        artifact.id === ".."
      ) {
        return yield* new ProjectHubValidationError({
          field: "artifacts.id",
          reason: "contains forbidden path characters",
        });
      }
      if (artifactIds.has(artifact.id)) {
        return yield* new ProjectHubValidationError({
          field: "artifacts.id",
          reason: `duplicate artifact id '${artifact.id}'`,
        });
      }
      if (artifactSlugs.has(artifact.slug)) {
        return yield* new ProjectHubValidationError({
          field: "artifacts.slug",
          reason: `duplicate artifact slug '${artifact.slug}'`,
        });
      }
      artifactIds.set(artifact.id, artifact.kind);
      artifactSlugs.add(artifact.slug);
    }

    const seenVersionIds = new Set<string>();
    const seenArtifactVersionKeys = new Set<string>();
    const seenStoragePaths = new Set<string>();
    const seenStorageAliases = new Map<string, string>();
    const preparedArtifactVersions: Array<{
      readonly version: ProjectHubBundleArtifactVersion;
      readonly normalizedStorageRelPath: string;
      readonly bytes: Uint8Array;
    }> = [];
    for (const version of payload.artifactVersions) {
      if (!artifactIds.has(version.artifactId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactVersions[${version.id}].artifactId`,
          reason: `references unknown artifact '${version.artifactId}'`,
        });
      }
      if (seenVersionIds.has(version.id)) {
        return yield* new ProjectHubValidationError({
          field: "artifactVersions.id",
          reason: `duplicate artifact version id '${version.id}'`,
        });
      }
      seenVersionIds.add(version.id);

      const versionKey = `${version.artifactId}:${version.version}`;
      if (seenArtifactVersionKeys.has(versionKey)) {
        return yield* new ProjectHubValidationError({
          field: "artifactVersions.version",
          reason: `duplicate artifact version '${versionKey}'`,
        });
      }
      seenArtifactVersionKeys.add(versionKey);

      const normalizedStorageRelPath = yield* validateSafeRelPath(
        version.storageRelPath,
        `artifactVersions[${version.id}].storageRelPath`,
      );
      if (seenStoragePaths.has(normalizedStorageRelPath)) {
        return yield* new ProjectHubValidationError({
          field: "artifactVersions.storageRelPath",
          reason: `duplicate artifact blob path '${normalizedStorageRelPath}'`,
        });
      }
      const storageAliasKey = normalizeAliasKey(normalizedStorageRelPath);
      const existingStorageAlias = seenStorageAliases.get(storageAliasKey);
      if (existingStorageAlias !== undefined) {
        return yield* new ProjectHubValidationError({
          field: "artifactVersions.storageRelPath",
          reason: `artifact blob path '${normalizedStorageRelPath}' collides with '${existingStorageAlias}' under case/Unicode normalization`,
        });
      }
      seenStoragePaths.add(normalizedStorageRelPath);
      seenStorageAliases.set(storageAliasKey, normalizedStorageRelPath);

      const bytes = yield* decodeArtifactBytes(
        version.contentEncoding,
        version.content,
        `artifactVersions[${version.id}].content`,
      );
      if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
        return yield* new ProjectHubValidationError({
          field: `artifactVersions[${version.id}].content`,
          reason: `exceeds maximum artifact size of ${MAX_ARTIFACT_BYTES} bytes`,
        });
      }
      if (bytes.byteLength !== version.byteSize) {
        return yield* new ProjectHubValidationError({
          field: `artifactVersions[${version.id}].byteSize`,
          reason: `byteSize mismatch (declared ${version.byteSize}, actual ${bytes.byteLength})`,
        });
      }
      const actualSha256 = yield* sha256Bytes(bytes);
      if (actualSha256 !== version.sha256) {
        return yield* new ProjectHubValidationError({
          field: `artifactVersions[${version.id}].sha256`,
          reason: "artifact blob checksum mismatch",
        });
      }
      preparedArtifactVersions.push({ version, normalizedStorageRelPath, bytes });
    }

    const channelIds = new Set<string>();
    const channelNames = new Set<string>();
    for (const channel of payload.channels) {
      if (!CHANNEL_NAME_PATTERN.test(channel.name)) {
        return yield* new ProjectHubValidationError({
          field: `channels[${channel.id}].name`,
          reason: "must match /^[a-z0-9][a-z0-9_-]{0,47}$/",
        });
      }
      if (channelIds.has(channel.id)) {
        return yield* new ProjectHubValidationError({
          field: "channels.id",
          reason: `duplicate channel id '${channel.id}'`,
        });
      }
      if (channelNames.has(channel.name)) {
        return yield* new ProjectHubValidationError({
          field: "channels.name",
          reason: `duplicate channel name '${channel.name}'`,
        });
      }
      channelIds.add(channel.id);
      channelNames.add(channel.name);
    }

    const taskIds = new Set<string>();
    const taskSeqs = new Set<number>();
    for (const task of payload.tasks) {
      if (!channelIds.has(task.channelId)) {
        return yield* new ProjectHubValidationError({
          field: `tasks[${task.id}].channelId`,
          reason: `references unknown channel '${task.channelId}'`,
        });
      }
      if (taskIds.has(task.id)) {
        return yield* new ProjectHubValidationError({
          field: "tasks.id",
          reason: `duplicate task id '${task.id}'`,
        });
      }
      if (taskSeqs.has(task.seq)) {
        return yield* new ProjectHubValidationError({
          field: "tasks.seq",
          reason: `duplicate task sequence '${task.seq}'`,
        });
      }
      taskIds.add(task.id);
      taskSeqs.add(task.seq);
    }

    const seenDeps = new Set<string>();
    for (const dep of payload.taskDeps) {
      if (!taskIds.has(dep.taskId) || !taskIds.has(dep.dependsOnTaskId)) {
        return yield* new ProjectHubValidationError({
          field: "taskDeps",
          reason: `dependency (${dep.taskId} -> ${dep.dependsOnTaskId}) references unknown task`,
        });
      }
      if (dep.taskId === dep.dependsOnTaskId) {
        return yield* new ProjectHubValidationError({
          field: "taskDeps",
          reason: `task '${dep.taskId}' cannot depend on itself`,
        });
      }
      const depKey = `${dep.taskId}:${dep.dependsOnTaskId}`;
      if (seenDeps.has(depKey)) {
        return yield* new ProjectHubValidationError({
          field: "taskDeps",
          reason: `duplicate task dependency '${depKey}'`,
        });
      }
      seenDeps.add(depKey);
    }

    const seenPostIds = new Set<string>();
    for (const post of payload.posts) {
      if (seenPostIds.has(post.id)) {
        return yield* new ProjectHubValidationError({
          field: "posts.id",
          reason: `duplicate post id '${post.id}'`,
        });
      }
      if (!channelIds.has(post.channelId)) {
        return yield* new ProjectHubValidationError({
          field: `posts[${post.id}].channelId`,
          reason: `references unknown channel '${post.channelId}'`,
        });
      }
      if (post.taskId !== null && !taskIds.has(post.taskId)) {
        return yield* new ProjectHubValidationError({
          field: `posts[${post.id}].taskId`,
          reason: `references unknown task '${post.taskId}'`,
        });
      }
      seenPostIds.add(post.id);
    }

    const seenTimerIds = new Set<string>();
    for (const timer of payload.timers) {
      if (seenTimerIds.has(timer.id)) {
        return yield* new ProjectHubValidationError({
          field: "timers.id",
          reason: `duplicate timer id '${timer.id}'`,
        });
      }
      yield* validateTimerSchedule(timer.schedule, `timers[${timer.id}].schedule`);
      seenTimerIds.add(timer.id);
    }
    const nightlyDreamTimerId = payload.nightlyDreamTimerId ?? null;
    if (
      nightlyDreamTimerId !== null &&
      !payload.timers.some((timer) => timer.id === nightlyDreamTimerId && timer.kind === "dream")
    ) {
      return yield* new ProjectHubValidationError({
        field: "nightlyDreamTimerId",
        reason: `'${nightlyDreamTimerId}' is not a bundled dream timer`,
      });
    }

    const outboxMessages = payload.outboxMessages ?? [];
    const seenOutboxIds = new Set<string>();
    for (const msg of outboxMessages) {
      if (seenOutboxIds.has(msg.id)) {
        return yield* new ProjectHubValidationError({
          field: "outboxMessages.id",
          reason: `duplicate outbox message id '${msg.id}'`,
        });
      }
      seenOutboxIds.add(msg.id);
      const problem =
        (msg.options === undefined
          ? null
          : outboxOptionsProblem(msg.options, { allowReservedIds: true })) ??
        outboxAnswerProblem(msg.options, msg);
      if (problem !== null) {
        return yield* new ProjectHubValidationError({
          field: `outboxMessages[${msg.id}].options`,
          reason: problem,
        });
      }
      if (
        msg.answeredBy !== undefined &&
        msg.answeredBy !== null &&
        (msg.answerOptionId === undefined || msg.answerOptionId === null)
      ) {
        return yield* new ProjectHubValidationError({
          field: `outboxMessages[${msg.id}].answeredBy`,
          reason: "answeredBy requires an answered outbox message",
        });
      }
    }
    const answerRevisionByMessageId = new Map(
      outboxMessages.map((msg) => [msg.id, msg.answerRevision ?? 0]),
    );
    const seenAnswerRevisions = new Set<string>();

    const rawInboxEvents = payload.inboxEvents ?? [];
    const seenInboxIds = new Set<string>();
    const inboxEvents: Array<ProjectHubBundleInboxEvent> = [];
    for (const event of rawInboxEvents) {
      if (seenInboxIds.has(event.id)) {
        return yield* new ProjectHubValidationError({
          field: "inboxEvents.id",
          reason: `duplicate inbox event id '${event.id}'`,
        });
      }
      seenInboxIds.add(event.id);
      if (ProjectInboxService.isWorkerDeliveryMarkerInboxRow(event)) {
        continue;
      }
      if (
        event.payload !== null &&
        typeof event.payload === "object" &&
        !Array.isArray(event.payload) &&
        "outboxAnswer" in event.payload
      ) {
        // The Coordinator acts on the highest revision, so every answer needs a unique one.
        const answer = readOutboxAnswer(event.payload);
        const revisionKey = answer === null ? "" : `${answer.messageId}\0${answer.revision}`;
        const stored =
          answer === null ? undefined : answerRevisionByMessageId.get(answer.messageId);
        if (
          answer === null ||
          seenAnswerRevisions.has(revisionKey) ||
          (stored !== undefined && answer.revision > stored)
        ) {
          return yield* new ProjectHubValidationError({
            field: `inboxEvents[${event.id}].payload.outboxAnswer`,
            reason: "invalid, duplicate or newer than the stored answer revision",
          });
        }
        seenAnswerRevisions.add(revisionKey);
      }
      inboxEvents.push(event);
    }

    const rawDreamRuns = payload.dreamRuns ?? [];
    const memoryRevisionsByPathAndRev = new Map<string, Array<ProjectHubBundleMemoryRevision>>();
    for (const item of preparedMemoryRevisions) {
      const key = `${item.normalizedRelPath}\0${item.revision.revision}`;
      const existing = memoryRevisionsByPathAndRev.get(key);
      if (existing === undefined) {
        memoryRevisionsByPathAndRev.set(key, [item.revision]);
      } else {
        existing.push(item.revision);
      }
    }

    const dreamRuns: Array<PreparedDreamRun> = [];
    const seenDreamRunIds = new Set<string>();
    for (const run of rawDreamRuns) {
      if (seenDreamRunIds.has(run.id)) {
        return yield* new ProjectHubValidationError({
          field: "dreamRuns.id",
          reason: `duplicate dream run id '${run.id}'`,
        });
      }
      seenDreamRunIds.add(run.id);

      const triggerOpt = decodeDreamTriggerOption(run.trigger);
      if (Option.isNone(triggerOpt)) {
        return yield* new ProjectHubValidationError({
          field: `dreamRuns[${run.id}].trigger`,
          reason: `unsupported dream trigger '${run.trigger}'`,
        });
      }
      const statusOpt = decodeDreamRunStatusOption(run.status);
      if (Option.isNone(statusOpt)) {
        return yield* new ProjectHubValidationError({
          field: `dreamRuns[${run.id}].status`,
          reason: `unsupported dream status '${run.status}'`,
        });
      }

      let modelSelection: ModelSelection | null = null;
      if (run.modelSelection !== null) {
        const decodedModelSelection = decodeModelSelectionOption(run.modelSelection);
        if (Option.isNone(decodedModelSelection)) {
          return yield* new ProjectHubValidationError({
            field: `dreamRuns[${run.id}].modelSelection`,
            reason: "must match ModelSelection schema or be null",
          });
        }
        modelSelection = decodedModelSelection.value;
      }

      const normalizedChangedPaths: Array<string> = [];
      for (const rawPath of run.changedPaths) {
        const normalizedPath = yield* validateSafeRelPath(
          rawPath,
          `dreamRuns[${run.id}].changedPaths`,
          ALLOWED_MEMORY_EXTENSIONS,
        );
        normalizedChangedPaths.push(normalizedPath);
      }

      if (!Array.isArray(run.revisions)) {
        return yield* new ProjectHubValidationError({
          field: `dreamRuns[${run.id}].revisions`,
          reason: "must be an array of dream run revision entries",
        });
      }

      const normalizedRevisions: Array<ProjectDreamRunRevision> = [];
      for (let idx = 0; idx < run.revisions.length; idx += 1) {
        const rawEntry: unknown = run.revisions[idx];
        const field = `dreamRuns[${run.id}].revisions[${idx}]`;
        const canonicalOpt = decodeDreamRunRevisionOption(rawEntry);
        if (Option.isSome(canonicalOpt)) {
          const entry = canonicalOpt.value;
          const normalizedRelPath = yield* validateSafeRelPath(
            entry.relPath,
            `${field}.relPath`,
            ALLOWED_MEMORY_EXTENSIONS,
          );
          normalizedRevisions.push({
            ...entry,
            relPath: normalizedRelPath,
          });
          continue;
        }

        const hasCanonicalKeys =
          typeof rawEntry === "object" &&
          rawEntry !== null &&
          ("revisionId" in rawEntry || "beforeRevision" in rawEntry || "afterRevision" in rawEntry);
        if (hasCanonicalKeys) {
          return yield* new ProjectHubValidationError({
            field,
            reason:
              "does not match ProjectDreamRunRevision schema (requires relPath, non-empty revisionId, beforeRevision, and afterRevision)",
          });
        }

        const legacyOpt = decodeLegacyDreamRunRevisionOption(rawEntry);
        if (Option.isNone(legacyOpt)) {
          return yield* new ProjectHubValidationError({
            field,
            reason:
              "must match ProjectDreamRunRevision or legacy { relPath, fromRevision, toRevision } schema",
          });
        }

        const legacy = legacyOpt.value;
        const normalizedRelPath = yield* validateSafeRelPath(
          legacy.relPath,
          `${field}.relPath`,
          ALLOWED_MEMORY_EXTENSIONS,
        );
        const afterMatches =
          memoryRevisionsByPathAndRev.get(`${normalizedRelPath}\0${legacy.toRevision}`) ?? [];
        if (afterMatches.length === 0) {
          return yield* new ProjectHubValidationError({
            field,
            reason: `legacy dream revision for '${normalizedRelPath}' at revision ${legacy.toRevision} cannot resolve revisionId from bundle memoryRevisions`,
          });
        }
        if (afterMatches.length > 1) {
          return yield* new ProjectHubValidationError({
            field,
            reason: `legacy dream revision for '${normalizedRelPath}' at revision ${legacy.toRevision} matches ${afterMatches.length} memoryRevisions rows; cannot resolve revisionId unambiguously`,
          });
        }

        const afterRow = afterMatches[0]!;
        const beforeRevision =
          legacy.fromRevision !== null && legacy.fromRevision > 0 ? legacy.fromRevision : null;
        const beforeMatches =
          beforeRevision === null
            ? []
            : (memoryRevisionsByPathAndRev.get(`${normalizedRelPath}\0${beforeRevision}`) ?? []);
        const beforeRow = beforeMatches.length === 1 ? beforeMatches[0] : undefined;
        const beforeSha256 =
          beforeRow === undefined
            ? undefined
            : yield* sha256Bytes(new Uint8Array(Buffer.from(beforeRow.content, "utf8")));

        const normalizedEntry: ProjectDreamRunRevision = {
          relPath: normalizedRelPath,
          revisionId: afterRow.id,
          beforeRevision,
          ...(beforeRow !== undefined ? { beforeRevisionId: beforeRow.id } : {}),
          ...(beforeSha256 !== undefined ? { beforeSha256 } : {}),
          ...(beforeRow?.summary !== undefined && beforeRow.summary !== null
            ? { beforeSummary: beforeRow.summary }
            : {}),
          ...(beforeRow?.pinned !== undefined && beforeRow.pinned !== null
            ? { beforePinned: beforeRow.pinned }
            : {}),
          afterRevision: legacy.toRevision,
        };
        const verifiedEntry = decodeDreamRunRevisionOption(normalizedEntry);
        if (Option.isNone(verifiedEntry)) {
          return yield* new ProjectHubValidationError({
            field,
            reason: "normalized legacy dream revision failed ProjectDreamRunRevision validation",
          });
        }
        normalizedRevisions.push(verifiedEntry.value);
      }

      dreamRuns.push({
        id: run.id,
        trigger: triggerOpt.value,
        status: statusOpt.value,
        modelSelection,
        summary: run.summary,
        changedPaths: normalizedChangedPaths,
        revisions: normalizedRevisions,
        errorMessage: run.errorMessage,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        revertedAt: run.revertedAt,
        threadId: run.threadId ?? null,
      });
    }

    const artifactCommentAnchors = payload.artifactCommentAnchors ?? [];
    const seenAnchorIds = new Set<string>();
    const seenAnchorRootPostIds = new Set<string>();
    const anchorRootPostById = new Map<string, string>();
    for (const anchor of artifactCommentAnchors) {
      if (seenAnchorIds.has(anchor.id)) {
        return yield* new ProjectHubValidationError({
          field: "artifactCommentAnchors.id",
          reason: `duplicate artifact comment anchor id '${anchor.id}'`,
        });
      }
      if (!artifactIds.has(anchor.artifactId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentAnchors[${anchor.id}].artifactId`,
          reason: `references unknown artifact '${anchor.artifactId}'`,
        });
      }
      const anchorVersionKey = `${anchor.artifactId}:${anchor.artifactVersion}`;
      if (!seenArtifactVersionKeys.has(anchorVersionKey)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentAnchors[${anchor.id}].artifactVersion`,
          reason: `references unknown artifact version '${anchorVersionKey}'`,
        });
      }
      if (!seenPostIds.has(anchor.rootPostId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentAnchors[${anchor.id}].rootPostId`,
          reason: `references unknown post '${anchor.rootPostId}'`,
        });
      }
      if (seenAnchorRootPostIds.has(anchor.rootPostId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentAnchors[${anchor.id}].rootPostId`,
          reason: `duplicate root post id '${anchor.rootPostId}'`,
        });
      }
      if (
        !isValidArtifactCommentAnchor(anchor) ||
        (anchor.anchorKind === "element" &&
          artifactIds.get(anchor.artifactId) !== "html" &&
          artifactIds.get(anchor.artifactId) !== "canvas")
      ) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentAnchors[${anchor.id}]`,
          reason: "invalid comment anchor",
        });
      }
      seenAnchorIds.add(anchor.id);
      seenAnchorRootPostIds.add(anchor.rootPostId);
      anchorRootPostById.set(anchor.id, anchor.rootPostId);
    }

    const artifactCommentReplies = payload.artifactCommentReplies ?? [];
    const seenReplyIds = new Set<string>();
    const seenReplyPostIds = new Set<string>();
    for (const reply of artifactCommentReplies) {
      if (seenReplyIds.has(reply.id)) {
        return yield* new ProjectHubValidationError({
          field: "artifactCommentReplies.id",
          reason: `duplicate artifact comment reply id '${reply.id}'`,
        });
      }
      if (!seenAnchorIds.has(reply.anchorId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentReplies[${reply.id}].anchorId`,
          reason: `references unknown anchor '${reply.anchorId}'`,
        });
      }
      if (!seenPostIds.has(reply.postId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentReplies[${reply.id}].postId`,
          reason: `references unknown post '${reply.postId}'`,
        });
      }
      if (seenReplyPostIds.has(reply.postId) || seenAnchorRootPostIds.has(reply.postId)) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentReplies[${reply.id}].postId`,
          reason: `post '${reply.postId}' is already linked to an artifact comment`,
        });
      }
      if (anchorRootPostById.get(reply.anchorId) === reply.postId) {
        return yield* new ProjectHubValidationError({
          field: `artifactCommentReplies[${reply.id}].postId`,
          reason: "reply postId cannot equal anchor rootPostId",
        });
      }
      seenReplyIds.add(reply.id);
      seenReplyPostIds.add(reply.postId);
    }

    return {
      bundle,
      preparedMemoryFiles,
      preparedMemoryRevisions,
      preparedArtifactVersions,
      outboxMessages,
      inboxEvents,
      dreamRuns,
      artifactCommentAnchors,
      artifactCommentReplies,
    } satisfies PreparedTransferBundle;
  },
);

/**
 * Pure file-level validation helper so CLI `import` can reject missing, malformed,
 * or tampered bundles before creating or opening any destination directory or DB.
 */
export const validateProjectHubBundleFile = Effect.fn(
  "ProjectHubTransferService.validateProjectHubBundleFile",
)(function* (inFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedInFile = path.resolve(inFile);
  const exists = yield* fs
    .exists(resolvedInFile)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.validateFile.exists", cause }),
      ),
    );
  if (!exists) {
    return yield* new ProjectHubNotFoundError({
      entity: "ProjectHubBundleFile",
      id: resolvedInFile,
    });
  }
  const rawText = yield* fs
    .readFileString(resolvedInFile)
    .pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "transfer.validateFile.read", cause }),
      ),
    );
  const parsed = yield* decodeUnknownJsonString(rawText).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("ProjectHub transfer bundle JSON decode failed", { cause }),
    ),
    Effect.mapError(
      () =>
        new ProjectHubValidationError({
          field: "bundleFile",
          reason: "file is not valid JSON",
        }),
    ),
  );
  const prepared = yield* validateAndPrepareBundle(parsed);
  return {
    resolvedInFile,
    bundle: prepared.bundle,
  };
});

export class ProjectHubTransferService extends Context.Service<
  ProjectHubTransferService,
  {
    readonly exportProjectHubBundle: (
      projectId: ProjectId,
      options?: ProjectHubExportOptions,
    ) => Effect.Effect<
      ProjectHubTransferBundle,
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly importProjectHubBundle: (
      targetProjectId: ProjectId,
      bundle: unknown,
      options?: ProjectHubImportOptions,
    ) => Effect.Effect<
      ProjectHubImportSummary,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly exportProjectHubBundleToFile: (
      projectId: ProjectId,
      outFile: string,
      options?: ProjectHubExportFileOptions,
    ) => Effect.Effect<
      {
        readonly outFile: string;
        readonly bundle: ProjectHubTransferBundle;
        readonly byteSize: number;
        readonly handoffTombstone: ProjectHubHandoffTombstone | null;
      },
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly importProjectHubBundleFromFile: (
      targetProjectId: ProjectId,
      inFile: string,
      options?: ProjectHubImportOptions,
    ) => Effect.Effect<
      ProjectHubImportSummary,
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectHubTransferService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const nextUuid = yield* makeUuidGenerator;

  // Optional so isolated CLI / unit tests run without full Orchestrator V2 layers.
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  const sha256Bytes = (bytes: Uint8Array) =>
    digester.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));

  const pickDefaultModelSelection = Effect.fn(
    "ProjectHubTransferService.pickDefaultModelSelection",
  )(function* (projectId: ProjectId, explicit: ModelSelection | null) {
    if (explicit !== null) return explicit;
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
      const providers = yield* providerRegistryOpt.value.getProviders.pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>,
        ),
      );
      const available = providers.find(
        (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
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
  });

  const exportProjectHubBundle = Effect.fn("ProjectHubTransferService.exportProjectHubBundle")(
    function* (
      projectId: ProjectId,
      options?: ProjectHubExportOptions & {
        readonly asHandoff?: {
          readonly movedTo: string;
          readonly sourceEnvironmentId: string | null;
        };
      },
    ) {
      const targetSchemaVersion = options?.targetSchemaVersion;
      if (
        targetSchemaVersion !== undefined &&
        targetSchemaVersion !== 8 &&
        targetSchemaVersion !== 9 &&
        targetSchemaVersion !== 10 &&
        targetSchemaVersion !== 11 &&
        targetSchemaVersion !== 12 &&
        targetSchemaVersion !== 13
      ) {
        return yield* new ProjectHubValidationError({
          field: "targetSchemaVersion",
          reason: "must be 8, 9, 10, 11, 12, or 13",
        });
      }
      const omitV9MaxWakesField = targetSchemaVersion === 8;
      const omitV10ReviewFields = targetSchemaVersion === 8 || targetSchemaVersion === 9;
      const omitV11VisitFields =
        targetSchemaVersion === 8 || targetSchemaVersion === 9 || targetSchemaVersion === 10;
      const omitV12ArtifactComments =
        targetSchemaVersion === 8 ||
        targetSchemaVersion === 9 ||
        targetSchemaVersion === 10 ||
        targetSchemaVersion === 11;
      // Before v13 an Outbox question exports as a plain notice, so older importers verify it.
      const omitV13OutboxQuestions = omitV12ArtifactComments || targetSchemaVersion === 12;
      // Older servers (including v13 / .43) reject answers on optionless outbox rows during import.
      const omitOptionlessOutboxAnswers = targetSchemaVersion !== undefined;
      const omittedOptionlessAnswerIds = new Set<string>();

      yield* assertSafeHubRoot(fs, path, db.rootDir, "hubRoot");

      // Read all SQLite tables inside a single deferred read transaction for point-in-time consistency.
      const snapshot = yield* NodeSqliteClient.readOnly(
        db.sql.withTransaction(
          Effect.gen(function* () {
            const schema = yield* inspectHubSchema(db.sql);
            const projectRows = yield* db.sql<HubProjectRow>`
              SELECT * FROM hub_projects WHERE project_id = ${projectId}
            `;
            const projectRow = projectRows[0];
            if (projectRow === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectHubConfig",
                id: projectId,
              });
            }

            const memoryFileRows = yield* db.sql<MemoryFileRow>`
              SELECT rel_path, revision, sha256, byte_size, summary, pinned,
                     updated_by_thread_id, updated_by_actor, updated_at
              FROM hub_memory_files
              WHERE project_id = ${projectId}
              ORDER BY rel_path ASC
            `;
            const memoryRevisionRows = yield* db.sql<MemoryRevisionRow>`
              SELECT *
              FROM hub_memory_revisions
              WHERE project_id = ${projectId}
              ORDER BY rel_path ASC, revision ASC, id ASC
            `;
            const artifactRows = yield* db.sql<ArtifactRow>`
              SELECT id, slug, title, kind, mime_type, summary, tags_json, pinned,
                     current_version, source_thread_id, source_run_id, source_path,
                     created_at, updated_at, archived_at
              FROM hub_artifacts
              WHERE project_id = ${projectId}
              ORDER BY slug ASC, id ASC
            `;
            const artifactVersionRows = yield* db.sql<ArtifactVersionRow>`
              SELECT v.id, v.artifact_id, v.version, v.sha256, v.byte_size,
                     v.storage_rel_path, v.change_note, v.created_by_thread_id,
                     v.created_by_run_id, v.created_at
              FROM hub_artifact_versions v
              INNER JOIN hub_artifacts a ON a.id = v.artifact_id
              WHERE a.project_id = ${projectId}
              ORDER BY v.artifact_id ASC, v.version ASC, v.id ASC
            `;
            const channelRows = yield* db.sql<ChannelRow>`
              SELECT id, name, description, created_at
              FROM hub_channels
              WHERE project_id = ${projectId}
              ORDER BY created_at ASC, name ASC, id ASC
            `;
            const taskRows = yield* db.sql<TaskRow>`
              SELECT *
              FROM hub_tasks
              WHERE project_id = ${projectId}
              ORDER BY seq ASC, id ASC
            `;
            const taskDepRows = yield* db.sql<TaskDepRow>`
              SELECT d.task_id, d.depends_on_task_id
              FROM hub_task_deps d
              INNER JOIN hub_tasks t ON t.id = d.task_id
              WHERE t.project_id = ${projectId}
              ORDER BY d.task_id ASC, d.depends_on_task_id ASC
            `;
            const postRows = yield* db.sql<PostRow>`
              SELECT id, channel_id, task_id, author_kind, author_thread_id, author_label,
                     kind, body, artifact_ids_json, mentions_json, created_at
              FROM hub_posts
              WHERE project_id = ${projectId}
              ORDER BY created_at ASC, id ASC
            `;
            // Export both enabled and disabled timers so pause/cancel state survives migration.
            const timerRows = yield* db.sql<TimerRow>`
              SELECT id, kind, title, prompt_hint, schedule_json, cancel_on_event_key,
                     enabled, next_fire_at, last_fired_at, created_by_thread_id,
                     created_at, updated_at
              FROM hub_timers
              WHERE project_id = ${projectId}
              ORDER BY created_at ASC, id ASC
            `;
            const outboxRows = yield* db.sql<OutboxRow>`
              SELECT *
              FROM hub_outbox_messages
              WHERE project_id = ${projectId}
              ORDER BY created_at ASC, id ASC
            `;
            const outboxAnswerActorRows = schema.hasOutboxAnswerActorsTable
              ? yield* db.sql<{
                  readonly message_id: string;
                  readonly answer_revision: number;
                  readonly session_id: string;
                  readonly subject: string;
                  readonly method: string;
                  readonly role: string;
                }>`
                  SELECT message_id, answer_revision, session_id, subject, method, role
                  FROM project_hub_outbox_answer_actors
                  WHERE project_id = ${projectId}
                  ORDER BY message_id ASC
                `
              : [];
            const rawInboxRows = yield* db.sql<InboxRow>`
              SELECT *
              FROM hub_inbox_events
              WHERE project_id = ${projectId}
                AND status IN ('pending', 'processing')
                AND COALESCE(coalesced_into_batch_id, '') NOT IN (${ProjectInboxService.WORKER_DELIVERY_MARKER_BATCH_ID}, ${ProjectInboxService.TRACK_STATE_MARKER_BATCH_ID})
              ORDER BY priority ASC, created_at ASC, id ASC
            `;
            const inboxRows = rawInboxRows.filter(
              (row) =>
                !ProjectInboxService.isWorkerDeliveryMarkerInboxRow({
                  id: row.id,
                  coalescedIntoBatchId: row.coalesced_into_batch_id,
                  dedupeKey: row.dedupe_key,
                }),
            );
            const dreamRunRows = schema.hasDreamRunsTable
              ? yield* db.sql<DreamRunRow>`
                  SELECT *
                  FROM hub_dream_runs
                  WHERE project_id = ${projectId}
                  ORDER BY started_at ASC, id ASC
                `
              : [];
            const dreamCoverageRows = schema.hasDreamCoverageTable
              ? yield* db.sql<{
                  readonly kind: string;
                  readonly item_id: string;
                  readonly version: string;
                  readonly dream_run_id: string | null;
                  readonly covered_at: string;
                }>`
                  SELECT kind, item_id, version, dream_run_id, covered_at
                  FROM hub_dream_coverage
                  WHERE project_id = ${projectId}
                  ORDER BY kind ASC, item_id ASC
                `
              : [];
            const dreamRunFileRows =
              schema.hasDreamRunFilesTable && schema.hasDreamRunsTable
                ? yield* db.sql<{
                    readonly dream_run_id: string;
                    readonly rel_path: string;
                    readonly before_revision: number | null;
                    readonly before_sha256: string | null;
                    readonly before_summary: string | null;
                    readonly before_pinned: number | null;
                  }>`
                    SELECT f.dream_run_id, f.rel_path, f.before_revision, f.before_sha256,
                           f.before_summary, f.before_pinned
                    FROM hub_dream_run_files f
                    INNER JOIN hub_dream_runs r ON r.id = f.dream_run_id
                    WHERE r.project_id = ${projectId}
                    ORDER BY f.dream_run_id ASC, f.rel_path ASC
                  `
                : [];
            const nightlyDreamRows = schema.hasNightlyDreamsTable
              ? yield* db.sql<{ readonly timer_id: string }>`
                  SELECT timer_id FROM project_hub_nightly_dreams WHERE project_id = ${projectId}
                `
              : [];
            const artifactCommentAnchorRows =
              !omitV12ArtifactComments && schema.hasArtifactCommentAnchorsTable
                ? yield* db.sql<ArtifactCommentAnchorRow>`
                    SELECT * FROM hub_artifact_comment_anchors
                    WHERE project_id = ${projectId}
                    ORDER BY created_at ASC, id ASC
                  `
                : [];
            const artifactCommentReplyRows =
              !omitV12ArtifactComments && schema.hasArtifactCommentRepliesTable
                ? yield* db.sql<ArtifactCommentReplyRow>`
                    SELECT id, anchor_id, post_id, created_at
                    FROM hub_artifact_comment_replies
                    WHERE project_id = ${projectId}
                    ORDER BY created_at ASC, id ASC
                  `
                : [];

            return {
              schema,
              projectRow,
              memoryFileRows,
              memoryRevisionRows,
              artifactRows,
              artifactVersionRows,
              channelRows,
              taskRows,
              taskDepRows,
              postRows,
              timerRows,
              outboxRows,
              outboxAnswerActorRows,
              inboxRows,
              dreamRunRows,
              dreamCoverageRows,
              dreamRunFileRows,
              nightlyDreamTimerId: nightlyDreamRows[0]?.timer_id ?? null,
              artifactCommentAnchorRows,
              artifactCommentReplyRows,
            };
          }),
        ),
      ).pipe(
        Effect.mapError((cause) =>
          isProjectHubNotFoundError(cause)
            ? cause
            : new ProjectHubStorageError({ operation: "transfer.export.snapshot", cause }),
        ),
      );

      const {
        schema,
        projectRow,
        memoryFileRows,
        memoryRevisionRows,
        artifactRows,
        artifactVersionRows,
        channelRows,
        taskRows,
        taskDepRows,
        postRows,
        timerRows,
        outboxRows,
        outboxAnswerActorRows,
        inboxRows,
        dreamRunRows,
        dreamCoverageRows,
        dreamRunFileRows,
        nightlyDreamTimerId,
        artifactCommentAnchorRows,
        artifactCommentReplyRows,
      } = snapshot;

      if (
        (targetSchemaVersion === 12 || targetSchemaVersion === 13) &&
        artifactCommentAnchorRows.some(
          (row) => ProjectArtifactService.readCommentAnchorKind(row) !== "text_range",
        )
      ) {
        return yield* new ProjectHubValidationError({
          field: "targetSchemaVersion",
          reason: `schema version ${targetSchemaVersion} does not support element or document comment anchors`,
        });
      }

      const memoryRoot = db.memoryDir(projectId);
      const memoryFiles: Array<ProjectHubBundleMemoryFile> = [];
      for (const row of memoryFileRows) {
        const relPath = yield* validateSafeRelPath(
          row.rel_path,
          "memoryFiles.relPath",
          ALLOWED_MEMORY_EXTENSIONS,
        );
        const absPath = yield* resolveJailedPath(path, memoryRoot, relPath, "memoryFiles.relPath");
        yield* assertRealContainedPath(fs, path, db.rootDir, absPath, "memoryFiles.relPath", {
          mustExist: true,
        });
        const contentBytes = yield* fs
          .readFile(absPath)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "transfer.export.readMemoryFile", cause }),
            ),
          );
        const actualSha256 = yield* sha256Bytes(contentBytes);
        if (contentBytes.byteLength !== Number(row.byte_size) || actualSha256 !== row.sha256) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubMemoryFile",
            id: `${projectId}:${relPath}`,
            reason:
              "source Hub mutated during export (memory file bytes/hash disagree with SQLite metadata): stop or quiesce the source server and retry",
          });
        }
        const content = decodeStrictUtf8(contentBytes);
        if (content === null) {
          return yield* new ProjectHubValidationError({
            field: `memoryFiles[${relPath}].content`,
            reason: "memory file on disk is not valid UTF-8",
          });
        }
        memoryFiles.push({
          relPath,
          revision: Number(row.revision),
          sha256: row.sha256,
          byteSize: Number(row.byte_size),
          summary: row.summary,
          pinned: row.pinned === 1,
          updatedByThreadId: row.updated_by_thread_id as ThreadId | null,
          updatedByActor: row.updated_by_actor,
          updatedAt: row.updated_at,
          content,
        });
      }

      const artifactKindById = new Map<string, ProjectHubBundleArtifact["kind"]>();
      const artifacts: Array<ProjectHubBundleArtifact> = artifactRows.map((row) => {
        artifactKindById.set(row.id, row.kind);
        return {
          id: row.id,
          slug: row.slug,
          title: row.title,
          kind: row.kind,
          mimeType: row.mime_type,
          summary: row.summary,
          tags: decodeJson<ReadonlyArray<string>>(row.tags_json),
          pinned: row.pinned === 1,
          currentVersion: Number(row.current_version),
          sourceThreadId: row.source_thread_id as ThreadId | null,
          sourceRunId: row.source_run_id as RunId | null,
          sourcePath: row.source_path,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          archivedAt: row.archived_at,
        };
      });

      const artifactsRoot = db.artifactsDir(projectId);
      const artifactVersions: Array<ProjectHubBundleArtifactVersion> = [];
      for (const row of artifactVersionRows) {
        const storageRelPath = yield* validateSafeRelPath(
          row.storage_rel_path,
          "artifactVersions.storageRelPath",
        );
        const absPath = yield* resolveJailedPath(
          path,
          artifactsRoot,
          storageRelPath,
          "artifactVersions.storageRelPath",
        );
        yield* assertRealContainedPath(
          fs,
          path,
          db.rootDir,
          absPath,
          "artifactVersions.storageRelPath",
          { mustExist: true },
        );
        const bytes = yield* fs.readFile(absPath).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "transfer.export.readArtifactBlob",
                cause,
              }),
          ),
        );
        const actualSha256 = yield* sha256Bytes(bytes);
        if (bytes.byteLength !== Number(row.byte_size) || actualSha256 !== row.sha256) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubArtifactVersion",
            id: `${projectId}:${storageRelPath}`,
            reason:
              "source Hub mutated during export (artifact blob bytes/hash disagree with SQLite metadata): stop or quiesce the source server and retry",
          });
        }
        const kind = artifactKindById.get(row.artifact_id) ?? "file_ref";
        const encoded = encodeArtifactBytes(bytes, kind);
        artifactVersions.push({
          id: row.id,
          artifactId: row.artifact_id,
          version: Number(row.version),
          sha256: row.sha256,
          byteSize: Number(row.byte_size),
          storageRelPath,
          changeNote: row.change_note,
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdByRunId: row.created_by_run_id as RunId | null,
          createdAt: row.created_at,
          contentEncoding: encoded.contentEncoding,
          content: encoded.content,
        });
      }

      const decodedRotationConfig =
        schema.projectHasRotationConfig && projectRow.rotation_config_json !== undefined
          ? projectRow.rotation_config_json === null
            ? null
            : decodeJson<Schema.Json>(projectRow.rotation_config_json)
          : undefined;
      const decodedReviewPolicy = (() => {
        if (
          omitV10ReviewFields ||
          !schema.projectHasReviewPolicy ||
          projectRow.review_policy_json === undefined ||
          projectRow.review_policy_json === null
        ) {
          return undefined;
        }
        try {
          const decoded = decodeReviewPolicyOption(
            decodeJson<unknown>(projectRow.review_policy_json),
          );
          // Omit default reviewPolicy so untouched exports stay bit-for-bit v8-compatible.
          if (Option.isNone(decoded) || isDefaultReviewPolicy(decoded.value)) {
            return undefined;
          }
          return decoded.value;
        } catch {
          return undefined;
        }
      })();
      const exportedMaxWakesPerHour = (() => {
        if (
          omitV9MaxWakesField ||
          !schema.projectHasMaxWakesPerHour ||
          projectRow.max_wakes_per_hour === undefined ||
          projectRow.max_wakes_per_hour === null
        ) {
          return undefined;
        }
        const normalized = ProjectHubConfigService.normalizeMaxWakesPerHour(
          Number(projectRow.max_wakes_per_hour),
          DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
        );
        // Omit default maxWakesPerHour so untouched exports stay bit-for-bit v8-compatible.
        return normalized === DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR ? undefined : normalized;
      })();
      const exportedLastUserVisitAt =
        omitV11VisitFields || !schema.projectHasLastUserVisitAt
          ? null
          : normalizeIsoTimestamp(projectRow.last_user_visit_at ?? null);
      const exportedActiveCatchUpBrief =
        omitV11VisitFields || !schema.projectHasActiveCatchUpBrief
          ? null
          : decodeOptionalActiveCatchUpBriefReceipt(projectRow.active_catch_up_brief_json);

      const asHandoff = options?.asHandoff;
      // A retry re-exports the already-disabled source, so the pre-handoff flag comes from the
      // tombstone. Older servers cannot verify the handoff record, so those bundles land disabled.
      const exportedTombstone = ProjectHubConfigService.decodeHandoffTombstone(
        projectRow.handoff_tombstone_json,
      );
      const exportedEnabled =
        asHandoff === undefined
          ? projectRow.enabled === 1
          : targetSchemaVersion !== undefined
            ? false
            : exportedTombstone === null
              ? projectRow.enabled === 1
              : exportedTombstone.wasEnabled === true;
      const handoffRecord =
        asHandoff === undefined || targetSchemaVersion !== undefined ? undefined : asHandoff;

      const payload: ProjectHubBundlePayload = {
        config: {
          enabled: exportedEnabled,
          goal: projectRow.goal,
          sourceCoordinatorThreadId: projectRow.coordinator_thread_id as ThreadId | null,
          coordinatorModelSelection:
            projectRow.coordinator_model_json === null
              ? null
              : decodeJson<ModelSelection>(projectRow.coordinator_model_json),
          workerModelPreferences: decodeWorkerModelPreferences(
            projectRow.worker_model_preferences_json,
          ),
          attentionPolicy: decodeAttentionPolicy(projectRow.attention_policy_json),
          dreamConfig: decodeJson<ProjectHubDreamConfig>(projectRow.dream_config_json),
          ...(decodedRotationConfig === undefined ? {} : { rotationConfig: decodedRotationConfig }),
          ...(decodedReviewPolicy === undefined ? {} : { reviewPolicy: decodedReviewPolicy }),
          ...(schema.projectHasAllowCrossProjectMessages &&
          projectRow.allow_cross_project_messages !== undefined &&
          projectRow.allow_cross_project_messages !== null
            ? { allowCrossProjectMessages: projectRow.allow_cross_project_messages !== 0 }
            : {}),
          ...(exportedMaxWakesPerHour === undefined
            ? {}
            : { maxWakesPerHour: exportedMaxWakesPerHour }),
          ...(exportedLastUserVisitAt === null ? {} : { lastUserVisitAt: exportedLastUserVisitAt }),
          ...(exportedActiveCatchUpBrief === null
            ? {}
            : { activeCatchUpBrief: exportedActiveCatchUpBrief }),
          inboxCoalesceMs: Number(projectRow.inbox_coalesce_ms),
          createdAt: projectRow.created_at,
          updatedAt: projectRow.updated_at,
          ...(handoffRecord === undefined ? {} : { handoff: handoffRecord }),
        },
        memoryFiles,
        memoryRevisions: memoryRevisionRows.map((row) => ({
          id: row.id,
          relPath: row.rel_path,
          revision: Number(row.revision),
          content: row.content,
          reason: row.reason,
          ...(schema.memoryRevisionHasSummary ? { summary: row.summary ?? null } : {}),
          ...(schema.memoryRevisionHasPinned
            ? { pinned: row.pinned === null || row.pinned === undefined ? null : row.pinned === 1 }
            : {}),
          actorThreadId: row.actor_thread_id as ThreadId | null,
          actorKind: row.actor_kind,
          ...(row.dream_run_id ? { dreamRunId: row.dream_run_id } : {}),
          createdAt: row.created_at,
        })),
        artifacts,
        artifactVersions,
        channels: channelRows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          createdAt: row.created_at,
        })),
        tasks: taskRows.map((row) => ({
          id: row.id,
          channelId: row.channel_id,
          seq: Number(row.seq),
          title: row.title,
          description: row.description,
          status: row.status,
          priority: Number(row.priority),
          labels: decodeJson<ReadonlyArray<string>>(row.labels_json),
          claimedByThreadId: row.claimed_by_thread_id as ThreadId | null,
          leaseExpiresAt: row.lease_expires_at,
          resultSummary: row.result_summary,
          resultArtifactIds: decodeJson<ReadonlyArray<string>>(row.result_artifact_ids_json),
          linkedPrUrl: row.linked_pr_url,
          linkedBranch: row.linked_branch,
          ...(schema.taskHasTargetEnvironmentId
            ? { targetEnvironmentId: row.target_environment_id ?? null }
            : {}),
          ...(!omitV10ReviewFields &&
          schema.taskHasReviewRound &&
          typeof row.review_round === "number" &&
          Number.isFinite(row.review_round) &&
          Math.trunc(row.review_round) > 0
            ? {
                reviewRound: Math.trunc(row.review_round),
              }
            : {}),
          ...(schema.taskHasReview && row.review_json != null
            ? { review: decodeJson<ProjectBoardTaskReview>(row.review_json) }
            : {}),
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          completedAt: row.completed_at,
        })),
        taskDeps: taskDepRows.map((row) => ({
          taskId: row.task_id,
          dependsOnTaskId: row.depends_on_task_id,
        })),
        posts: postRows.map((row) => ({
          id: row.id,
          channelId: row.channel_id,
          taskId: row.task_id,
          authorKind: row.author_kind,
          authorThreadId: row.author_thread_id as ThreadId | null,
          authorLabel: row.author_label,
          kind: row.kind,
          body: row.body,
          artifactIds: decodeJson<ReadonlyArray<string>>(row.artifact_ids_json),
          mentions: decodeJson<ReadonlyArray<string>>(row.mentions_json),
          createdAt: row.created_at,
        })),
        timers: timerRows.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          promptHint: row.prompt_hint,
          schedule: decodeJson<ProjectHubBundleTimer["schedule"]>(row.schedule_json),
          cancelOnEventKey: row.cancel_on_event_key,
          enabled: row.enabled === 1,
          nextFireAt: row.next_fire_at,
          lastFiredAt: row.last_fired_at,
          createdByThreadId: row.created_by_thread_id as ThreadId | null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        // Older servers strip this field and then fail the bundle digest, so it is left out for
        // them, and when import can infer the system timer from its reserved id.
        ...(nightlyDreamTimerId === null ||
        targetSchemaVersion !== undefined ||
        nightlyDreamTimerId === ProjectTimerService.nightlyDreamSystemTimerId(projectId)
          ? {}
          : { nightlyDreamTimerId }),
        outboxMessages: outboxRows.map((row) => {
          const decodedOptions =
            row.options_json == null ? [] : decodeOutboxOptions(row.options_json);
          const hasOptions = decodedOptions.length > 0;
          const hasStoredAnswer =
            row.answer_option_id != null ||
            row.answered_at != null ||
            (row.answer_revision != null && row.answer_revision > 0);
          const omitOptionlessAnswer = !hasOptions && omitOptionlessOutboxAnswers;
          if (omitOptionlessAnswer && hasStoredAnswer) {
            omittedOptionlessAnswerIds.add(row.id);
          }
          const matchingActor =
            !omitV13OutboxQuestions &&
            !omitOptionlessAnswer &&
            targetSchemaVersion === undefined &&
            row.answer_option_id != null
              ? outboxAnswerActorRows.find(
                  (actorRow) =>
                    actorRow.message_id === row.id &&
                    actorRow.answer_revision === (row.answer_revision ?? 0),
                )
              : undefined;
          const parsedActorRole =
            matchingActor === undefined
              ? Option.none()
              : decodeOutboxAnswerActorRole(matchingActor.role);
          return {
            id: row.id,
            level: row.level,
            title: row.title,
            body: row.body,
            dedupeKey: row.dedupe_key,
            sourceRunId: row.source_run_id as RunId | null,
            relatedTaskId: row.related_task_id,
            relatedArtifactId: row.related_artifact_id,
            status: row.status,
            ...(schema.outboxHasDeliverAfter ? { deliverAfter: row.deliver_after ?? null } : {}),
            ...(schema.outboxHasDigestBatchId
              ? { digestBatchId: row.digest_batch_id ?? null }
              : {}),
            ...(omitV13OutboxQuestions ||
            (!hasOptions && (omitOptionlessAnswer || !hasStoredAnswer))
              ? {}
              : {
                  ...(hasOptions ? { options: decodedOptions } : {}),
                  answerOptionId: row.answer_option_id ?? null,
                  answeredAt: row.answered_at ?? null,
                  answerRevision: row.answer_revision ?? null,
                  ...(matchingActor !== undefined && Option.isSome(parsedActorRole)
                    ? {
                        answeredBy: {
                          sessionId: matchingActor.session_id,
                          subject: matchingActor.subject,
                          method: matchingActor.method,
                          role: parsedActorRole.value,
                        },
                      }
                    : {}),
                }),
            createdAt: row.created_at,
            deliveredAt: row.delivered_at,
            readAt: row.read_at,
          };
        }),
        inboxEvents: inboxRows.flatMap((row) => {
          const payload = decodeJson<Schema.Json>(row.payload_json);
          if (omittedOptionlessAnswerIds.size > 0) {
            const outboxAnswer = readOutboxAnswer(payload);
            if (outboxAnswer !== null && omittedOptionlessAnswerIds.has(outboxAnswer.messageId)) {
              return [];
            }
          }
          return [
            {
              id: row.id,
              kind: row.kind,
              sourceType: row.source_type,
              sourceId: row.source_id,
              dedupeKey: row.dedupe_key,
              priority: Number(row.priority),
              payload,
              status: row.status,
              coalescedIntoBatchId: row.coalesced_into_batch_id,
              coordinatorRunId: row.coordinator_run_id as RunId | null,
              createdAt: row.created_at,
              processedAt: row.processed_at,
            },
          ];
        }),
        dreamRuns: dreamRunRows.map((row) => ({
          id: row.id,
          trigger: row.trigger,
          status: row.status,
          modelSelection:
            row.model_selection_json === null
              ? null
              : decodeJson<Schema.Json>(row.model_selection_json),
          summary: row.summary,
          changedPaths: decodeJson<ReadonlyArray<string>>(row.changed_paths_json),
          revisions: decodeJson<Schema.Json>(row.revisions_json),
          errorMessage: row.error_message,
          startedAt: row.started_at,
          completedAt: row.completed_at,
          revertedAt: row.reverted_at,
          ...(row.thread_id ? { threadId: row.thread_id } : {}),
        })),
        ...(dreamCoverageRows.length > 0
          ? {
              dreamCoverage: dreamCoverageRows.map((row) => ({
                kind: row.kind,
                itemId: row.item_id,
                version: row.version,
                dreamRunId: row.dream_run_id,
                coveredAt: row.covered_at,
              })),
            }
          : {}),
        ...(dreamRunFileRows.length > 0
          ? {
              dreamRunFiles: dreamRunFileRows.map((row) => ({
                dreamRunId: row.dream_run_id,
                relPath: row.rel_path,
                beforeRevision: row.before_revision === null ? null : Number(row.before_revision),
                beforeSha256: row.before_sha256,
                beforeSummary: row.before_summary,
                beforePinned: row.before_pinned === null ? null : row.before_pinned === 1,
              })),
            }
          : {}),
        ...(!omitV12ArtifactComments && artifactCommentAnchorRows.length > 0
          ? {
              artifactCommentAnchors: artifactCommentAnchorRows.map((row) => ({
                id: row.id,
                artifactId: row.artifact_id,
                artifactVersion: Number(row.artifact_version),
                rootPostId: row.root_post_id,
                // Older importers strip unknown fields before verifying the bundle checksum.
                ...(ProjectArtifactService.readCommentAnchorKind(row) !== "text_range"
                  ? { anchorKind: ProjectArtifactService.readCommentAnchorKind(row) }
                  : {}),
                ...(row.element_selector ? { elementSelector: row.element_selector } : {}),
                quote: row.quote,
                prefixContext: row.prefix_context,
                suffixContext: row.suffix_context,
                startOffset: Number(row.start_offset),
                endOffset: Number(row.end_offset),
                resolvedAt: row.resolved_at,
                resolvedBy: row.resolved_by,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
              })),
            }
          : {}),
        ...(!omitV12ArtifactComments && artifactCommentReplyRows.length > 0
          ? {
              artifactCommentReplies: artifactCommentReplyRows.map((row) => ({
                id: row.id,
                anchorId: row.anchor_id,
                postId: row.post_id,
                createdAt: row.created_at,
              })),
            }
          : {}),
      };

      const exportedAt = yield* nowIso;
      const bundleSha256 = yield* computeBundleEnvelopeDigest(digester, {
        formatVersion: PROJECT_HUB_BUNDLE_FORMAT_VERSION,
        exportedAt,
        sourceProjectId: projectId,
        payload,
      });

      return {
        formatVersion: PROJECT_HUB_BUNDLE_FORMAT_VERSION,
        exportedAt,
        sourceProjectId: projectId,
        bundleSha256,
        payload,
      };
    },
  );

  const importProjectHubBundle: ProjectHubTransferService["Service"]["importProjectHubBundle"] =
    Effect.fn("ProjectHubTransferService.importProjectHubBundle")(
      function* (targetProjectId, rawBundle, options) {
        if (targetProjectId.trim().length === 0 || targetProjectId.includes("\0")) {
          return yield* new ProjectHubValidationError({
            field: "targetProjectId",
            reason: "must be a non-empty project identifier",
          });
        }

        const overwrite = options?.overwrite === true;
        const allowLossyDowngrade = options?.allowLossyDowngrade === true;
        const prepared = yield* validateAndPrepareBundle(rawBundle).pipe(
          Effect.provideService(Digest.Digest, digester),
        );
        const {
          bundle,
          preparedMemoryFiles,
          preparedMemoryRevisions,
          preparedArtifactVersions,
          outboxMessages,
          inboxEvents,
          dreamRuns,
          artifactCommentAnchors,
          artifactCommentReplies,
        } = prepared;
        const { payload } = bundle;

        // Precondition: the destination Project Hub must be offline during import so crash
        // recovery from `.import-state-<uuid>.json` / `.import-backup-<uuid>` is unambiguous.
        const projectsRoot = path.join(db.rootDir, "projects");
        const targetDir = db.projectDir(targetProjectId);

        // Verify Hub root hierarchy and storage containment before touching destination paths.
        yield* assertSafeHubRoot(fs, path, db.rootDir, "hubRoot");
        yield* assertRealContainedPath(fs, path, db.rootDir, projectsRoot, "projectsRoot");
        yield* assertRealContainedPath(fs, path, db.rootDir, targetDir, "targetProjectId");

        // Fail closed before staging if destination DB lacks schema tables/columns for bundle data.
        const precheckSchema = yield* inspectHubSchema(db.sql).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.import.inspectSchema", cause }),
          ),
        );
        const precheckMissingSchema = findMissingDestinationSchemaFeatures(
          precheckSchema,
          prepared,
        );
        if (precheckMissingSchema.includes("hub_artifact_comment_anchors.anchor_kind")) {
          return yield* new ProjectHubValidationError({
            field: "schema",
            reason:
              "destination Project Hub database is missing hub_artifact_comment_anchors.anchor_kind; document and element comments cannot be imported into pre-v21 databases even with allowLossyDowngrade",
          });
        }
        if (precheckMissingSchema.length > 0 && !allowLossyDowngrade) {
          const hasV9PlusFields = precheckMissingSchema.some(
            (entry) =>
              entry === "hub_projects.max_wakes_per_hour" ||
              entry === "hub_projects.review_policy_json" ||
              entry === "hub_tasks.review_round" ||
              entry === "hub_projects.last_user_visit_at" ||
              entry === "hub_projects.active_catch_up_brief_json",
          );
          const v8ExportHint = hasV9PlusFields
            ? "; if importing with an older v8 server binary, re-export with targetSchemaVersion=8 (--target-schema-version 8)"
            : "";
          return yield* new ProjectHubValidationError({
            field: "schema",
            reason: `destination Project Hub database is missing required schema tables/columns for data in this bundle (${precheckMissingSchema.join(", ")}); upgrade the destination server or pass allowLossyDowngrade (--allow-lossy-downgrade) on this server to drop those fields${v8ExportHint}`,
          });
        }

        // Check both the SQLite row AND existing on-disk directory (plus sanitized dir collisions).
        const existingProjectRows = yield* db.sql<{ readonly project_id: string }>`
          SELECT project_id FROM hub_projects
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.import.listProjects", cause }),
          ),
        );
        const resolvedTargetDirAlias = normalizeAliasKey(path.resolve(targetDir));
        for (const row of existingProjectRows) {
          if (row.project_id === targetProjectId) continue;
          if (
            normalizeAliasKey(path.resolve(db.projectDir(row.project_id))) ===
            resolvedTargetDirAlias
          ) {
            return yield* new ProjectHubConflictError({
              entity: "ProjectHubDirectory",
              id: targetProjectId,
              reason: `destination storage directory collides with existing project '${row.project_id}'`,
            });
          }
        }

        const hasExistingDbRow = existingProjectRows.some(
          (row) => row.project_id === targetProjectId,
        );
        if (hasExistingDbRow && !overwrite) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubConfig",
            id: targetProjectId,
            reason: "project hub already exists on destination (pass overwrite to replace)",
          });
        }
        const preExistingTargetDir = yield* pathExistsOrSymlink(
          fs,
          targetDir,
          "transfer.import.existsPrecheck",
        );
        if (preExistingTargetDir && !overwrite) {
          return yield* new ProjectHubConflictError({
            entity: "ProjectHubDirectory",
            id: targetProjectId,
            reason:
              "destination project hub directory already exists on disk without overwrite enabled (pass overwrite to replace)",
          });
        }

        const txUuid = yield* nextUuid();
        const stagingDir = path.join(projectsRoot, `.import-staging-${txUuid}`);
        const stagingMemoryDir = path.join(stagingDir, "memory");
        const stagingArtifactsDir = path.join(stagingDir, "artifacts");
        const backupDir = path.join(projectsRoot, `.import-backup-${txUuid}`);
        const transferStatePath = path.join(projectsRoot, `.import-state-${txUuid}.json`);
        const transferStateTmpPath = `${transferStatePath}.tmp`;

        let swapped = false;
        let backedUp = false;
        let wroteTransferState = false;
        let preservedTombstone: ProjectHubHandoffTombstone | null = null;
        let keptCoordinatorThreadId: ThreadId | null = null;

        // Only the destination, under the source's project id, may run a handoff bundle. Another
        // project id or the source environment would be a second live copy.
        const bundleHandoff = payload.config.handoff;
        const currentEnvironmentId = options?.currentEnvironmentId?.trim();
        if (
          bundleHandoff !== undefined &&
          (targetProjectId !== bundle.sourceProjectId ||
            bundleHandoff.sourceEnvironmentId === null ||
            currentEnvironmentId === undefined ||
            currentEnvironmentId.length === 0 ||
            currentEnvironmentId === bundleHandoff.sourceEnvironmentId)
        ) {
          const bundleTombstone: ProjectHubHandoffTombstone = {
            movedTo: bundleHandoff.movedTo,
            movedAt: bundle.exportedAt,
          };
          if (options?.confirmMovedTo === undefined) {
            preservedTombstone = bundleTombstone;
          } else {
            yield* ProjectHubConfigService.assertHandoffReenableConfirmed({
              projectId: targetProjectId,
              tombstone: bundleTombstone,
              confirmMovedTo: options.confirmMovedTo,
            });
          }
        }

        // Rollback helper shares the enclosing importProjectHubBundle span.
        const restoreAndCleanup = Effect.fnUntraced(function* (phase: "error" | "interrupt") {
          const failures: Array<unknown> = [];
          if (swapped) {
            const removeExit = yield* Effect.exit(
              fs.remove(targetDir, { recursive: true, force: true }),
            );
            if (Exit.isFailure(removeExit)) {
              failures.push(Cause.squash(removeExit.cause));
            } else {
              swapped = false;
            }
          }
          if (backedUp) {
            const restoreExit = yield* Effect.exit(fs.rename(backupDir, targetDir));
            if (Exit.isFailure(restoreExit)) {
              const err = Cause.squash(restoreExit.cause);
              failures.push(err);
              yield* Effect.logError(
                "Project Hub import rollback failed to restore backup directory; manual recovery required from backupDir",
                { phase, targetProjectId, targetDir, backupDir, transferStatePath, cause: err },
              );
            } else {
              backedUp = false;
            }
          }
          yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore);
          yield* fs.remove(transferStateTmpPath, { force: true }).pipe(Effect.ignore);
          if (!backedUp && wroteTransferState) {
            yield* fs.remove(transferStatePath, { force: true }).pipe(Effect.ignore);
            wroteTransferState = false;
          }
          return failures;
        });

        const resolvedInitialCoordinatorThreadId: ThreadId | null =
          options?.coordinatorThreadId !== undefined
            ? options.coordinatorThreadId
            : options?.preserveCoordinatorThreadId === true
              ? payload.config.sourceCoordinatorThreadId
              : null;

        let resetClaimedTasks = 0;
        let resetProcessingInboxEvents = 0;
        let importedDreamRunCount = 0;
        let importedArtifactCommentAnchorCount = 0;
        let importedArtifactCommentReplyCount = 0;

        yield* Effect.gen(function* () {
          yield* fs
            .makeDirectory(stagingMemoryDir, { recursive: true })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "transfer.import.mkdirMemory", cause }),
              ),
            );
          yield* fs.makeDirectory(stagingArtifactsDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "transfer.import.mkdirArtifacts",
                  cause,
                }),
            ),
          );
          yield* assertRealContainedPath(
            fs,
            path,
            db.rootDir,
            stagingMemoryDir,
            "stagingMemoryDir",
            { mustExist: true },
          );
          yield* assertRealContainedPath(
            fs,
            path,
            db.rootDir,
            stagingArtifactsDir,
            "stagingArtifactsDir",
            { mustExist: true },
          );

          for (const { bytes, normalizedRelPath } of preparedMemoryFiles) {
            const destPath = yield* resolveJailedPath(
              path,
              stagingMemoryDir,
              normalizedRelPath,
              "memoryFiles.relPath",
            );
            yield* assertRealContainedPath(
              fs,
              path,
              stagingMemoryDir,
              destPath,
              "memoryFiles.relPath",
            );
            yield* fs
              .makeDirectory(path.dirname(destPath), { recursive: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.memoryDir", cause }),
                ),
              );
            yield* assertRealContainedPath(
              fs,
              path,
              stagingMemoryDir,
              path.dirname(destPath),
              "memoryFiles.relPath",
              { allowEqual: true, mustExist: true },
            );
            yield* fs
              .writeFile(destPath, bytes)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.writeMemory", cause }),
                ),
              );
          }

          for (const { normalizedStorageRelPath, bytes } of preparedArtifactVersions) {
            const destPath = yield* resolveJailedPath(
              path,
              stagingArtifactsDir,
              normalizedStorageRelPath,
              "artifactVersions.storageRelPath",
            );
            yield* assertRealContainedPath(
              fs,
              path,
              stagingArtifactsDir,
              destPath,
              "artifactVersions.storageRelPath",
            );
            yield* fs
              .makeDirectory(path.dirname(destPath), { recursive: true })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "transfer.import.artifactDir", cause }),
                ),
              );
            yield* assertRealContainedPath(
              fs,
              path,
              stagingArtifactsDir,
              path.dirname(destPath),
              "artifactVersions.storageRelPath",
              { allowEqual: true, mustExist: true },
            );
            yield* fs.writeFile(destPath, bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "transfer.import.writeArtifact",
                    cause,
                  }),
              ),
            );
          }

          const workerModelPreferencesJson =
            payload.config.workerModelPreferences.implementation === null &&
            payload.config.workerModelPreferences.review === null
              ? null
              : encodeJson(payload.config.workerModelPreferences);

          const startedAt = yield* nowIso;

          yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                const destSchema = yield* inspectHubSchema(db.sql);
                const missingSchema = findMissingDestinationSchemaFeatures(destSchema, prepared);
                if (missingSchema.includes("hub_artifact_comment_anchors.anchor_kind")) {
                  return yield* new ProjectHubValidationError({
                    field: "schema",
                    reason:
                      "destination Project Hub database is missing hub_artifact_comment_anchors.anchor_kind; document and element comments cannot be imported into pre-v21 databases even with allowLossyDowngrade",
                  });
                }
                if (missingSchema.length > 0 && !allowLossyDowngrade) {
                  const hasV9PlusFields = missingSchema.some(
                    (entry) =>
                      entry === "hub_projects.max_wakes_per_hour" ||
                      entry === "hub_projects.review_policy_json" ||
                      entry === "hub_tasks.review_round" ||
                      entry === "hub_projects.last_user_visit_at" ||
                      entry === "hub_projects.active_catch_up_brief_json",
                  );
                  const v8ExportHint = hasV9PlusFields
                    ? "; if importing with an older v8 server binary, re-export with targetSchemaVersion=8 (--target-schema-version 8)"
                    : "";
                  return yield* new ProjectHubValidationError({
                    field: "schema",
                    reason: `destination Project Hub database is missing required schema tables/columns for data in this bundle (${missingSchema.join(", ")}); upgrade the destination server or pass allowLossyDowngrade (--allow-lossy-downgrade) on this server to drop those fields${v8ExportHint}`,
                  });
                }

                const allProjectRows = yield* db.sql<{
                  readonly project_id: string;
                  readonly updated_at: string;
                }>`
                  SELECT project_id, updated_at FROM hub_projects
                `;
                for (const row of allProjectRows) {
                  if (row.project_id === targetProjectId) continue;
                  if (
                    normalizeAliasKey(path.resolve(db.projectDir(row.project_id))) ===
                    resolvedTargetDirAlias
                  ) {
                    return yield* new ProjectHubConflictError({
                      entity: "ProjectHubDirectory",
                      id: targetProjectId,
                      reason: `destination storage directory collides with existing project '${row.project_id}'`,
                    });
                  }
                }

                const existingProjectRow = allProjectRows.find(
                  (row) => row.project_id === targetProjectId,
                );
                const priorUpdatedAt: string | null = existingProjectRow?.updated_at ?? null;
                // Generate a strictly distinct updated_at commit fingerprint so .import-state
                // unambiguously distinguishes pre-commit vs post-commit process-crash recovery.
                const nowMs = yield* nowEpochMs;
                let expectedUpdatedAt = isoFromEpochMs(nowMs);
                if (
                  existingProjectRow !== undefined &&
                  existingProjectRow.updated_at === expectedUpdatedAt
                ) {
                  const parsedMs = parseIsoEpochMs(expectedUpdatedAt);
                  expectedUpdatedAt = isoFromEpochMs((parsedMs ?? nowMs) + 1);
                }

                if (existingProjectRow !== undefined) {
                  if (!overwrite) {
                    return yield* new ProjectHubConflictError({
                      entity: "ProjectHubConfig",
                      id: targetProjectId,
                      reason:
                        "project hub already exists on destination (pass overwrite to replace)",
                    });
                  }
                  // Overwriting a handed-off Hub must not quietly bring it back to life here.
                  const existingHub = (yield* db.sql<{
                    readonly handoff_tombstone_json?: string | null;
                    readonly coordinator_thread_id: string | null;
                  }>`
                    SELECT * FROM hub_projects WHERE project_id = ${targetProjectId}
                  `)[0];
                  const existingTombstone = ProjectHubConfigService.decodeHandoffTombstone(
                    existingHub?.handoff_tombstone_json,
                  );
                  if (options?.confirmMovedTo !== undefined) {
                    yield* ProjectHubConfigService.assertHandoffReenableConfirmed({
                      projectId: targetProjectId,
                      tombstone: existingTombstone,
                      confirmMovedTo: options.confirmMovedTo,
                    });
                  } else if (existingTombstone !== null) {
                    preservedTombstone = existingTombstone;
                  }
                  // The scheduled-task gate finds a disabled Hub by its Coordinator thread, so a
                  // disabled landing keeps the old binding instead of freeing that thread to run.
                  if (preservedTombstone !== null && existingHub?.coordinator_thread_id != null) {
                    keptCoordinatorThreadId = ThreadId.make(existingHub.coordinator_thread_id);
                  }
                  if (destSchema.hasDreamRunFilesTable && destSchema.hasDreamRunsTable) {
                    yield* db.sql`
                      DELETE FROM hub_dream_run_files
                      WHERE dream_run_id IN (
                        SELECT id FROM hub_dream_runs WHERE project_id = ${targetProjectId}
                      )
                    `;
                  }
                  if (destSchema.hasOutboxAnswerActorsTable) {
                    yield* db.sql`
                      DELETE FROM project_hub_outbox_answer_actors
                      WHERE project_id = ${targetProjectId}
                    `;
                  }
                  yield* db.sql`
                    DELETE FROM hub_memory_fts WHERE project_id = ${targetProjectId}
                  `;
                  yield* db.sql`
                    DELETE FROM hub_projects WHERE project_id = ${targetProjectId}
                  `;
                } else {
                  if (destSchema.hasOutboxAnswerActorsTable) {
                    yield* db.sql`
                      DELETE FROM project_hub_outbox_answer_actors
                      WHERE project_id = ${targetProjectId}
                    `;
                  }
                  yield* db.sql`
                    DELETE FROM hub_memory_fts WHERE project_id = ${targetProjectId}
                  `;
                }

                const projectColumns: Array<readonly [string, string | number | null]> = [
                  ["project_id", targetProjectId],
                  ["enabled", payload.config.enabled && preservedTombstone === null ? 1 : 0],
                  ["goal", payload.config.goal],
                  [
                    "coordinator_thread_id",
                    keptCoordinatorThreadId ?? resolvedInitialCoordinatorThreadId,
                  ],
                  [
                    "coordinator_model_json",
                    payload.config.coordinatorModelSelection === null
                      ? null
                      : encodeJson(payload.config.coordinatorModelSelection),
                  ],
                  ["attention_policy_json", encodeJson(payload.config.attentionPolicy)],
                  ["dream_config_json", encodeJson(payload.config.dreamConfig)],
                  ["inbox_coalesce_ms", payload.config.inboxCoalesceMs],
                  ["created_at", payload.config.createdAt],
                  ["updated_at", expectedUpdatedAt],
                ];
                if (destSchema.projectHasWorkerPrefs) {
                  projectColumns.push([
                    "worker_model_preferences_json",
                    workerModelPreferencesJson,
                  ]);
                }
                if (destSchema.projectHasRotationConfig) {
                  const rotationJson =
                    payload.config.rotationConfig === undefined ||
                    payload.config.rotationConfig === null
                      ? null
                      : encodeJson(payload.config.rotationConfig);
                  projectColumns.push(["rotation_config_json", rotationJson]);
                }
                if (destSchema.projectHasReviewPolicy) {
                  const reviewPolicyJson =
                    payload.config.reviewPolicy === undefined ||
                    payload.config.reviewPolicy === null
                      ? null
                      : encodeJson(payload.config.reviewPolicy);
                  projectColumns.push(["review_policy_json", reviewPolicyJson]);
                }
                if (destSchema.projectHasAllowCrossProjectMessages) {
                  projectColumns.push([
                    "allow_cross_project_messages",
                    payload.config.allowCrossProjectMessages === false ? 0 : 1,
                  ]);
                }
                if (destSchema.projectHasMaxWakesPerHour) {
                  projectColumns.push([
                    "max_wakes_per_hour",
                    ProjectHubConfigService.normalizeMaxWakesPerHour(
                      payload.config.maxWakesPerHour,
                      DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
                    ),
                  ]);
                }
                if (destSchema.projectHasLastUserVisitAt) {
                  projectColumns.push([
                    "last_user_visit_at",
                    normalizeIsoTimestamp(payload.config.lastUserVisitAt ?? null),
                  ]);
                }
                if (destSchema.projectHasActiveCatchUpBrief) {
                  projectColumns.push([
                    "active_catch_up_brief_json",
                    payload.config.activeCatchUpBrief === undefined ||
                    payload.config.activeCatchUpBrief === null
                      ? null
                      : encodeJson(payload.config.activeCatchUpBrief),
                  ]);
                }
                if (preservedTombstone !== null) {
                  projectColumns.push(["handoff_tombstone_json", encodeJson(preservedTombstone)]);
                }
                yield* insertDynamicRow(db.sql, "hub_projects", projectColumns);

                for (const { file, normalizedRelPath } of preparedMemoryFiles) {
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
                      ${targetProjectId},
                      ${normalizedRelPath},
                      ${file.revision},
                      ${file.sha256},
                      ${file.byteSize},
                      ${file.summary},
                      ${file.pinned ? 1 : 0},
                      ${file.updatedByThreadId},
                      ${file.updatedByActor},
                      ${file.updatedAt}
                    )
                  `;
                  yield* db.sql`
                    INSERT INTO hub_memory_fts (project_id, rel_path, content)
                    VALUES (${targetProjectId}, ${normalizedRelPath}, ${file.content})
                  `;
                }

                for (const { revision, normalizedRelPath } of preparedMemoryRevisions) {
                  const revColumns: Array<readonly [string, string | number | null]> = [
                    ["id", revision.id],
                    ["project_id", targetProjectId],
                    ["rel_path", normalizedRelPath],
                    ["revision", revision.revision],
                    ["content", revision.content],
                    ["reason", revision.reason],
                    ["actor_thread_id", revision.actorThreadId],
                    ["actor_kind", revision.actorKind],
                    ["created_at", revision.createdAt],
                  ];
                  if (destSchema.memoryRevisionHasSummary) {
                    revColumns.push(["summary", revision.summary ?? null]);
                  }
                  if (destSchema.memoryRevisionHasDreamRunId && revision.dreamRunId) {
                    revColumns.push(["dream_run_id", revision.dreamRunId]);
                  }
                  if (destSchema.memoryRevisionHasPinned) {
                    revColumns.push([
                      "pinned",
                      revision.pinned === undefined || revision.pinned === null
                        ? null
                        : revision.pinned
                          ? 1
                          : 0,
                    ]);
                  }
                  yield* insertDynamicRow(db.sql, "hub_memory_revisions", revColumns);
                }

                for (const artifact of payload.artifacts) {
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
                      ${artifact.id},
                      ${targetProjectId},
                      ${artifact.slug},
                      ${artifact.title},
                      ${artifact.kind},
                      ${artifact.mimeType},
                      ${artifact.summary},
                      ${encodeJson(artifact.tags)},
                      ${artifact.pinned ? 1 : 0},
                      ${artifact.currentVersion},
                      ${artifact.sourceThreadId},
                      ${artifact.sourceRunId},
                      ${artifact.sourcePath},
                      ${artifact.createdAt},
                      ${artifact.updatedAt},
                      ${artifact.archivedAt}
                    )
                  `;
                }

                for (const { version, normalizedStorageRelPath } of preparedArtifactVersions) {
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
                      ${version.id},
                      ${version.artifactId},
                      ${version.version},
                      ${version.sha256},
                      ${version.byteSize},
                      ${normalizedStorageRelPath},
                      ${version.changeNote},
                      ${version.createdByThreadId},
                      ${version.createdByRunId},
                      ${version.createdAt}
                    )
                  `;
                }

                for (const channel of payload.channels) {
                  yield* db.sql`
                    INSERT INTO hub_channels (
                      id,
                      project_id,
                      name,
                      description,
                      created_at
                    ) VALUES (
                      ${channel.id},
                      ${targetProjectId},
                      ${channel.name},
                      ${channel.description},
                      ${channel.createdAt}
                    )
                  `;
                }

                resetClaimedTasks = 0;
                for (const task of payload.tasks) {
                  // A delivered branch keeps its review; only live worker claims reset to ready.
                  const inReview =
                    task.status === "claimed" &&
                    task.review !== undefined &&
                    destSchema.taskHasReview;
                  const isClaimed = task.status === "claimed" && !inReview;
                  if (isClaimed) resetClaimedTasks += 1;
                  const importedStatus = isClaimed ? "ready" : task.status;
                  const importedClaimedBy = isClaimed ? null : task.claimedByThreadId;
                  const importedLeaseExpiresAt = isClaimed ? null : task.leaseExpiresAt;

                  const taskColumns: Array<readonly [string, string | number | null]> = [
                    ["id", task.id],
                    ["project_id", targetProjectId],
                    ["channel_id", task.channelId],
                    ["seq", task.seq],
                    ["title", task.title],
                    ["description", task.description],
                    ["status", importedStatus],
                    ["priority", task.priority],
                    ["labels_json", encodeJson(task.labels)],
                    ["claimed_by_thread_id", importedClaimedBy],
                    ["lease_token", null],
                    ["lease_expires_at", importedLeaseExpiresAt],
                    ["result_summary", task.resultSummary],
                    ["result_artifact_ids_json", encodeJson(task.resultArtifactIds)],
                    ["linked_pr_url", task.linkedPrUrl],
                    ["linked_branch", task.linkedBranch],
                    ["created_by_thread_id", task.createdByThreadId],
                    ["created_at", task.createdAt],
                    ["updated_at", task.updatedAt],
                    ["completed_at", task.completedAt],
                  ];
                  if (destSchema.taskHasTargetEnvironmentId) {
                    taskColumns.push(["target_environment_id", task.targetEnvironmentId ?? null]);
                  }
                  if (destSchema.taskHasReviewRound) {
                    taskColumns.push(["review_round", task.reviewRound ?? 0]);
                  }
                  if (inReview) {
                    taskColumns.push(["review_json", encodeJson(task.review)]);
                  }
                  yield* insertDynamicRow(db.sql, "hub_tasks", taskColumns);
                }

                for (const dep of payload.taskDeps) {
                  yield* db.sql`
                    INSERT INTO hub_task_deps (task_id, depends_on_task_id)
                    VALUES (${dep.taskId}, ${dep.dependsOnTaskId})
                  `;
                }

                for (const post of payload.posts) {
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
                      ${post.id},
                      ${targetProjectId},
                      ${post.channelId},
                      ${post.taskId},
                      ${post.authorKind},
                      ${post.authorThreadId},
                      ${post.authorLabel},
                      ${post.kind},
                      ${post.body},
                      ${encodeJson(post.artifactIds)},
                      ${encodeJson(post.mentions)},
                      ${post.createdAt}
                    )
                  `;
                }

                for (const timer of payload.timers) {
                  yield* db.sql`
                    INSERT INTO hub_timers (
                      id,
                      project_id,
                      kind,
                      title,
                      prompt_hint,
                      schedule_json,
                      cancel_on_event_key,
                      enabled,
                      next_fire_at,
                      last_fired_at,
                      created_by_thread_id,
                      created_at,
                      updated_at
                    ) VALUES (
                      ${timer.id},
                      ${targetProjectId},
                      ${timer.kind},
                      ${timer.title},
                      ${timer.promptHint},
                      ${encodeJson(timer.schedule)},
                      ${timer.cancelOnEventKey},
                      ${timer.enabled ? 1 : 0},
                      ${timer.nextFireAt},
                      ${timer.lastFiredAt},
                      ${timer.createdByThreadId},
                      ${timer.createdAt},
                      ${timer.updatedAt}
                    )
                  `;
                }

                // Restore which timer the Dreaming switch owns, so turning Dreaming on reuses it.
                yield* ProjectTimerService.ensureNightlyDreamOwnershipTable(db.sql);
                yield* db.sql`
                  DELETE FROM project_hub_nightly_dreams WHERE project_id = ${targetProjectId}
                `;
                const sourceSystemTimerId = ProjectTimerService.nightlyDreamSystemTimerId(
                  bundle.sourceProjectId,
                );
                const ownedTimerId =
                  payload.nightlyDreamTimerId ??
                  (payload.timers.some((timer) => timer.id === sourceSystemTimerId)
                    ? sourceSystemTimerId
                    : null);
                if (ownedTimerId !== null) {
                  yield* db.sql`
                    INSERT INTO project_hub_nightly_dreams (project_id, timer_id)
                    VALUES (${targetProjectId}, ${ownedTimerId})
                  `;
                }

                const hasImportedOutboxActors = outboxMessages.some(
                  (msg) =>
                    msg.answeredBy !== undefined &&
                    msg.answeredBy !== null &&
                    msg.answerOptionId !== undefined &&
                    msg.answerOptionId !== null,
                );
                if (hasImportedOutboxActors && !destSchema.hasOutboxAnswerActorsTable) {
                  yield* db.sql`
                    CREATE TABLE IF NOT EXISTS project_hub_outbox_answer_actors (
                      project_id TEXT NOT NULL,
                      message_id TEXT NOT NULL,
                      answer_revision INTEGER NOT NULL,
                      session_id TEXT NOT NULL,
                      subject TEXT NOT NULL,
                      method TEXT NOT NULL,
                      role TEXT NOT NULL,
                      recorded_at TEXT NOT NULL,
                      PRIMARY KEY (project_id, message_id)
                    )
                  `;
                }

                for (const msg of outboxMessages) {
                  const outboxColumns: Array<readonly [string, string | number | null]> = [
                    ["id", msg.id],
                    ["project_id", targetProjectId],
                    ["level", msg.level],
                    ["title", msg.title],
                    ["body", msg.body],
                    ["dedupe_key", msg.dedupeKey],
                    ["source_run_id", msg.sourceRunId],
                    ["related_task_id", msg.relatedTaskId],
                    ["related_artifact_id", msg.relatedArtifactId],
                    ["status", msg.status],
                    ["created_at", msg.createdAt],
                    ["delivered_at", msg.deliveredAt],
                    ["read_at", msg.readAt],
                  ];
                  if (destSchema.outboxHasDeliverAfter) {
                    outboxColumns.push(["deliver_after", msg.deliverAfter ?? null]);
                  }
                  if (destSchema.outboxHasDigestBatchId) {
                    outboxColumns.push(["digest_batch_id", msg.digestBatchId ?? null]);
                  }
                  const hasBundleAnswer =
                    msg.answerOptionId !== undefined ||
                    msg.answeredAt !== undefined ||
                    msg.answerRevision !== undefined;
                  if (
                    destSchema.outboxHasOptions &&
                    (msg.options !== undefined || hasBundleAnswer)
                  ) {
                    outboxColumns.push(
                      ["options_json", msg.options !== undefined ? encodeJson(msg.options) : null],
                      ["answer_option_id", msg.answerOptionId ?? null],
                      ["answered_at", msg.answeredAt ?? null],
                      ["answer_revision", msg.answerRevision ?? null],
                    );
                  }
                  yield* insertDynamicRow(db.sql, "hub_outbox_messages", outboxColumns);
                  if (
                    msg.answeredBy !== undefined &&
                    msg.answeredBy !== null &&
                    msg.answerOptionId !== undefined &&
                    msg.answerOptionId !== null
                  ) {
                    yield* db.sql`
                      INSERT OR REPLACE INTO project_hub_outbox_answer_actors (
                        project_id,
                        message_id,
                        answer_revision,
                        session_id,
                        subject,
                        method,
                        role,
                        recorded_at
                      ) VALUES (
                        ${targetProjectId},
                        ${msg.id},
                        ${msg.answerRevision ?? 0},
                        ${msg.answeredBy.sessionId},
                        ${msg.answeredBy.subject},
                        ${msg.answeredBy.method},
                        ${msg.answeredBy.role},
                        ${msg.answeredAt ?? msg.createdAt}
                      )
                    `;
                  }
                }

                resetProcessingInboxEvents = 0;
                for (const event of inboxEvents) {
                  const isProcessing = event.status === "processing";
                  if (isProcessing) resetProcessingInboxEvents += 1;
                  const importedStatus = isProcessing ? "pending" : event.status;
                  const importedBatchId = isProcessing ? null : event.coalescedIntoBatchId;
                  const importedRunId = isProcessing ? null : event.coordinatorRunId;
                  const importedProcessedAt = isProcessing ? null : event.processedAt;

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
                      coalesced_into_batch_id,
                      coordinator_run_id,
                      created_at,
                      processed_at
                    ) VALUES (
                      ${event.id},
                      ${targetProjectId},
                      ${event.kind},
                      ${event.sourceType},
                      ${event.sourceId},
                      ${event.dedupeKey},
                      ${event.priority},
                      ${encodeJson(event.payload)},
                      ${importedStatus},
                      ${importedBatchId},
                      ${importedRunId},
                      ${event.createdAt},
                      ${importedProcessedAt}
                    )
                  `;
                }

                importedDreamRunCount = 0;
                if (destSchema.hasDreamRunsTable) {
                  for (const run of dreamRuns) {
                    yield* db.sql`
                      INSERT INTO hub_dream_runs (
                        id,
                        project_id,
                        trigger,
                        status,
                        model_selection_json,
                        summary,
                        changed_paths_json,
                        revisions_json,
                        error_message,
                        started_at,
                        completed_at,
                        reverted_at
                      ) VALUES (
                        ${run.id},
                        ${targetProjectId},
                        ${run.trigger},
                        ${run.status},
                        ${run.modelSelection === null ? null : encodeJson(run.modelSelection)},
                        ${run.summary},
                        ${encodeJson(run.changedPaths)},
                        ${encodeJson(run.revisions)},
                        ${run.errorMessage},
                        ${run.startedAt},
                        ${run.completedAt},
                        ${run.revertedAt}
                      )
                    `;
                    if (destSchema.dreamRunHasThreadId && run.threadId !== null) {
                      yield* db.sql`
                        UPDATE hub_dream_runs SET thread_id = ${run.threadId} WHERE id = ${run.id}
                      `;
                    }
                    importedDreamRunCount += 1;
                  }
                }
                if (destSchema.hasDreamCoverageTable) {
                  for (const item of payload.dreamCoverage ?? []) {
                    yield* db.sql`
                      INSERT INTO hub_dream_coverage
                        (project_id, kind, item_id, version, dream_run_id, covered_at)
                      VALUES (${targetProjectId}, ${item.kind}, ${item.itemId}, ${item.version},
                        ${item.dreamRunId}, ${item.coveredAt})
                    `;
                  }
                }
                if (destSchema.hasDreamRunFilesTable) {
                  const importedRunIds = new Set(dreamRuns.map((run) => run.id));
                  for (const item of payload.dreamRunFiles ?? []) {
                    if (!importedRunIds.has(item.dreamRunId)) continue;
                    yield* db.sql`
                      INSERT OR REPLACE INTO hub_dream_run_files (
                        dream_run_id, rel_path, before_revision, before_sha256, before_summary,
                        before_pinned
                      ) VALUES (
                        ${item.dreamRunId},
                        ${item.relPath},
                        ${item.beforeRevision},
                        ${item.beforeSha256},
                        ${item.beforeSummary},
                        ${item.beforePinned === null ? null : item.beforePinned ? 1 : 0}
                      )
                    `;
                  }
                }

                importedArtifactCommentAnchorCount = 0;
                if (destSchema.hasArtifactCommentAnchorsTable) {
                  for (const anchor of artifactCommentAnchors) {
                    const columns: Array<[string, string | number | null]> = [
                      ["id", anchor.id],
                      ["project_id", targetProjectId],
                      ["artifact_id", anchor.artifactId],
                      ["artifact_version", anchor.artifactVersion],
                      ["root_post_id", anchor.rootPostId],
                      ["quote", anchor.quote],
                      ["prefix_context", anchor.prefixContext],
                      ["suffix_context", anchor.suffixContext],
                      ["start_offset", anchor.startOffset],
                      ["end_offset", anchor.endOffset],
                      ["resolved_at", anchor.resolvedAt],
                      ["resolved_by", anchor.resolvedBy],
                      ["created_at", anchor.createdAt],
                      ["updated_at", anchor.updatedAt],
                    ];
                    if (anchor.anchorKind && anchor.anchorKind !== "text_range")
                      columns.push([
                        "anchor_kind",
                        ProjectArtifactService.storedCommentAnchorKind(anchor.anchorKind),
                      ]);
                    if (anchor.elementSelector && destSchema.anchorColumns.has("element_selector"))
                      columns.push(["element_selector", anchor.elementSelector]);
                    yield* insertDynamicRow(db.sql, "hub_artifact_comment_anchors", columns);
                    importedArtifactCommentAnchorCount += 1;
                  }
                }

                importedArtifactCommentReplyCount = 0;
                if (destSchema.hasArtifactCommentRepliesTable) {
                  for (const reply of artifactCommentReplies) {
                    yield* db.sql`
                      INSERT INTO hub_artifact_comment_replies (
                        id,
                        project_id,
                        anchor_id,
                        post_id,
                        created_at
                      ) VALUES (
                        ${reply.id},
                        ${targetProjectId},
                        ${reply.anchorId},
                        ${reply.postId},
                        ${reply.createdAt}
                      )
                    `;
                    importedArtifactCommentReplyCount += 1;
                  }
                }

                // Re-verify targetDir containment immediately before swapping into place.
                yield* assertRealContainedPath(fs, path, db.rootDir, targetDir, "targetProjectId");
                const targetExists = yield* pathExistsOrSymlink(
                  fs,
                  targetDir,
                  "transfer.import.exists",
                );
                if (targetExists && !overwrite) {
                  return yield* new ProjectHubConflictError({
                    entity: "ProjectHubDirectory",
                    id: targetProjectId,
                    reason:
                      "destination project hub directory appeared before swap without overwrite enabled",
                  });
                }

                // Atomically publish the process-crash recovery marker (write .tmp -> fsync ->
                // rename to .import-state-<uuid>.json) before the first live directory rename so
                // either a complete valid marker exists or only staging/.tmp debris exists.
                yield* fs
                  .writeFileString(
                    transferStateTmpPath,
                    `${encodeJson({
                      phase: "pending_sql",
                      txUuid,
                      targetProjectId,
                      targetDir,
                      backupDir,
                      stagingDir,
                      hadExistingTargetDir: targetExists,
                      priorUpdatedAt,
                      expectedUpdatedAt,
                      startedAt,
                      note: [
                        "Check hub_projects.updated_at for targetProjectId in project-hub.sqlite:",
                        "if it equals expectedUpdatedAt, SQLite committed (if stagingDir exists and targetDir is absent, rename stagingDir -> targetDir; then delete backupDir if present and this file).",
                        "Otherwise SQLite did not commit:",
                        "if backupDir exists, remove any partial targetDir, restore backupDir -> targetDir, then delete stagingDir (if present) and this file;",
                        "if backupDir does not exist and hadExistingTargetDir is true, targetDir still holds the original project (NEVER remove targetDir; only delete stagingDir if present and this file);",
                        "if backupDir does not exist and hadExistingTargetDir is false, delete stagingDir and this file if stagingDir still exists, or remove uncommitted targetDir and this file only if stagingDir is already gone and targetDir exists.",
                      ].join(" "),
                    })}\n`,
                  )
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({
                          operation: "transfer.import.writeStateTmp",
                          cause,
                        }),
                    ),
                  );
                yield* Effect.scoped(
                  fs
                    .open(transferStateTmpPath, { flag: "r+" })
                    .pipe(Effect.flatMap((file) => file.sync)),
                ).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectHubStorageError({
                        operation: "transfer.import.fsyncStateTmp",
                        cause,
                      }),
                  ),
                );
                yield* fs.rename(transferStateTmpPath, transferStatePath).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectHubStorageError({
                        operation: "transfer.import.publishState",
                        cause,
                      }),
                  ),
                );
                wroteTransferState = true;

                if (targetExists) {
                  yield* fs.rename(targetDir, backupDir).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({
                          operation: "transfer.import.backup",
                          cause,
                        }),
                    ),
                  );
                  backedUp = true;
                }
                yield* fs
                  .rename(stagingDir, targetDir)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectHubStorageError({ operation: "transfer.import.swap", cause }),
                    ),
                  );
                swapped = true;
              }),
            )
            .pipe(
              Effect.mapError((cause) => {
                if (
                  isProjectHubConflictError(cause) ||
                  isProjectHubValidationError(cause) ||
                  isProjectHubStorageError(cause)
                ) {
                  return cause;
                }
                if (isUniqueConstraintError(cause)) {
                  return new ProjectHubConflictError({
                    entity: "ProjectHubBundle",
                    id: targetProjectId,
                    reason:
                      "one or more record IDs in this bundle already belong to another project in this Project Hub database",
                  });
                }
                return new ProjectHubStorageError({ operation: "transfer.import.tx", cause });
              }),
            );

          // Publish committed config/coordinator indexes uninterruptibly right after commit,
          // before backup/transfer cleanup that can be interrupted.
          yield* Effect.uninterruptible(
            configService.refreshProjectCache(targetProjectId).pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Project Hub import succeeded, but refreshing config cache failed",
                  {
                    targetProjectId,
                    cause,
                  },
                ),
              ),
            ),
          );
        }).pipe(
          Effect.catch((originalError) =>
            Effect.gen(function* () {
              const rollbackFailures = yield* restoreAndCleanup("error");
              if (rollbackFailures.length > 0) {
                return yield* new ProjectHubStorageError({
                  operation: "transfer.import.rollbackRestore",
                  cause: new AggregateError(
                    [originalError, ...rollbackFailures],
                    `Project Hub import failed and rollback restoration from ${backupDir} to ${targetDir} also failed`,
                  ),
                });
              }
              return yield* originalError;
            }),
          ),
          Effect.onInterrupt(() =>
            restoreAndCleanup("interrupt").pipe(
              Effect.andThen(
                Effect.uninterruptible(
                  configService.refreshProjectCache(targetProjectId).pipe(Effect.ignore),
                ),
              ),
              Effect.asVoid,
            ),
          ),
        );

        if (backedUp) {
          yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Project Hub import succeeded, but backup directory cleanup failed",
                {
                  backupDir,
                  cause,
                },
              ),
            ),
          );
        }
        if (wroteTransferState) {
          yield* fs.remove(transferStatePath, { force: true }).pipe(Effect.ignore);
        }

        let finalCoordinatorThreadId =
          keptCoordinatorThreadId ?? resolvedInitialCoordinatorThreadId;
        let createdCoordinatorThreadId: ThreadId | null = null;
        let unpersistedCoordinatorThreadId: ThreadId | null = null;
        let coordinatorLaunchStatus: ProjectHubCoordinatorLaunchStatus = "skipped";
        let coordinatorLaunchError: string | null = null;

        if (
          finalCoordinatorThreadId === null &&
          options?.createCoordinatorThread === true &&
          preservedTombstone === null
        ) {
          if (Option.isNone(threadLaunchOpt)) {
            coordinatorLaunchStatus = "unavailable";
            coordinatorLaunchError =
              "ThreadLaunchService is unavailable in this runtime; create the Coordinator thread from the running server.";
          } else {
            const modelSelection = yield* pickDefaultModelSelection(
              targetProjectId,
              payload.config.coordinatorModelSelection,
            );
            if (modelSelection === null) {
              coordinatorLaunchStatus = "unavailable";
              coordinatorLaunchError =
                "No ready provider or model selection is available to launch a Coordinator thread.";
            } else {
              const launchExit = yield* Effect.exit(
                threadLaunchOpt.value.launch({
                  commandId: CommandId.make(yield* nextUuid()),
                  projectId: targetProjectId,
                  title: "Project Coordinator",
                  titleRenamed: true,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  workspaceStrategy: { type: "root" },
                  createdBy: "user",
                  creationSource: "server",
                }),
              );
              if (Exit.isFailure(launchExit)) {
                coordinatorLaunchStatus = "launch_failed";
                coordinatorLaunchError =
                  "Failed to launch Coordinator thread after importing Project Hub state.";
                yield* Effect.logWarning(
                  "Project Hub import succeeded, but launching a fresh Coordinator thread failed",
                  { targetProjectId, cause: launchExit.cause },
                );
              } else {
                const launchedThreadId = launchExit.value.threadId;
                const persistExit = yield* Effect.exit(
                  configService.updateExisting({
                    projectId: targetProjectId,
                    coordinatorThreadId: launchedThreadId,
                  }),
                );
                if (Exit.isFailure(persistExit)) {
                  coordinatorLaunchStatus = "persist_failed";
                  unpersistedCoordinatorThreadId = launchedThreadId;
                  coordinatorLaunchError = `Coordinator thread '${launchedThreadId}' was created, but persisting coordinatorThreadId to Project Hub config failed.`;
                  yield* Effect.logError(
                    "Project Hub import launched a Coordinator thread, but persisting coordinatorThreadId failed",
                    { targetProjectId, launchedThreadId, cause: persistExit.cause },
                  );
                } else {
                  createdCoordinatorThreadId = launchedThreadId;
                  finalCoordinatorThreadId = launchedThreadId;
                  coordinatorLaunchStatus = "created";
                }
              }
            }
          }
        }

        yield* Effect.all([
          configService.notifyChange({ projectId: targetProjectId, area: "config" }),
          configService.notifyChange({ projectId: targetProjectId, area: "memory" }),
          configService.notifyChange({ projectId: targetProjectId, area: "artifacts" }),
          configService.notifyChange({ projectId: targetProjectId, area: "board" }),
          configService.notifyChange({ projectId: targetProjectId, area: "timers" }),
          configService.notifyChange({ projectId: targetProjectId, area: "outbox" }),
          configService.notifyChange({ projectId: targetProjectId, area: "inbox" }),
        ]);

        return {
          sourceProjectId: bundle.sourceProjectId,
          targetProjectId,
          bundleSha256: bundle.bundleSha256,
          coordinatorThreadId: finalCoordinatorThreadId,
          createdCoordinatorThreadId,
          unpersistedCoordinatorThreadId,
          coordinatorLaunchStatus,
          coordinatorLaunchError,
          memoryFileCount: preparedMemoryFiles.length,
          memoryRevisionCount: preparedMemoryRevisions.length,
          artifactCount: payload.artifacts.length,
          artifactVersionCount: preparedArtifactVersions.length,
          channelCount: payload.channels.length,
          taskCount: payload.tasks.length,
          taskDepCount: payload.taskDeps.length,
          postCount: payload.posts.length,
          timerCount: payload.timers.length,
          outboxMessageCount: outboxMessages.length,
          inboxEventCount: inboxEvents.length,
          resetProcessingInboxEvents,
          dreamRunCount: importedDreamRunCount,
          artifactCommentAnchorCount: importedArtifactCommentAnchorCount,
          artifactCommentReplyCount: importedArtifactCommentReplyCount,
          resetClaimedTasks,
          handoffTombstone: preservedTombstone,
        } satisfies ProjectHubImportSummary;
      },
    );

  const exportProjectHubBundleToFile: ProjectHubTransferService["Service"]["exportProjectHubBundleToFile"] =
    Effect.fn("ProjectHubTransferService.exportProjectHubBundleToFile")(
      function* (projectId, outFile, options) {
        const resolvedOutFile = path.resolve(outFile);
        const handoffTo = options?.handoffTo?.trim();
        if (handoffTo !== undefined) {
          if (handoffTo.length === 0) {
            return yield* new ProjectHubValidationError({
              field: "handoffTo",
              reason: "must name the destination environment",
            });
          }
          // Fail before writing anything; markHandedOff re-checks inside its transaction.
          const existing = (yield* configService.get(projectId))?.handoffTombstone;
          if (existing != null && existing.movedTo !== handoffTo) {
            return yield* new ProjectHubConflictError({
              entity: "ProjectHubConfig",
              id: projectId,
              reason: `this Project Hub already moved to environment '${existing.movedTo}' at ${existing.movedAt}. Hand it off from '${existing.movedTo}' instead.`,
            });
          }
        }
        const bundle = yield* exportProjectHubBundle(projectId, {
          ...(options?.targetSchemaVersion === undefined
            ? {}
            : { targetSchemaVersion: options.targetSchemaVersion }),
          ...(handoffTo === undefined
            ? {}
            : {
                asHandoff: {
                  movedTo: handoffTo,
                  sourceEnvironmentId: options?.sourceEnvironmentId?.trim() || null,
                },
              }),
        });
        const encoded = yield* encodeBundlePrettyJson(bundle).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "transfer.exportFile.encode", cause }),
          ),
        );
        const serialized = `${encoded}\n`;
        const byteSize = Buffer.byteLength(serialized, "utf8");
        const outDir = path.dirname(resolvedOutFile);
        const tempFile = path.join(
          outDir,
          `.${path.basename(resolvedOutFile)}.tmp-${yield* nextUuid()}`,
        );
        const storageError = (operation: string) => (cause: unknown) =>
          new ProjectHubStorageError({ operation: `transfer.exportFile.${operation}`, cause });
        const fsyncPath = (target: string) =>
          Effect.scoped(fs.open(target, { flag: "r" }).pipe(Effect.flatMap((file) => file.sync)));

        yield* fs
          .makeDirectory(outDir, { recursive: true })
          .pipe(Effect.mapError(storageError("mkdir")));

        // Handoff order: durable temp bundle -> tombstone commit -> publish. A crash before the
        // commit leaves the Hub running here; after it, a retry to the same destination
        // re-exports the frozen source and publishes.
        const handoffTombstone = yield* Effect.gen(function* () {
          yield* fs
            .writeFileString(tempFile, serialized)
            .pipe(Effect.mapError(storageError("write")));
          yield* fsyncPath(tempFile).pipe(Effect.mapError(storageError("fsync")));
          const tombstone =
            handoffTo === undefined
              ? null
              : ((yield* configService.markHandedOff({ projectId, movedTo: handoffTo }))
                  .handoffTombstone ?? null);
          yield* fs.rename(tempFile, resolvedOutFile).pipe(Effect.mapError(storageError("rename")));
          if (tombstone !== null) {
            // Best effort: some platforms cannot fsync a directory.
            yield* fsyncPath(outDir).pipe(Effect.ignore);
          }
          return tombstone;
        }).pipe(Effect.onError(() => fs.remove(tempFile, { force: true }).pipe(Effect.ignore)));

        return { outFile: resolvedOutFile, bundle, byteSize, handoffTombstone };
      },
    );

  const importProjectHubBundleFromFile: ProjectHubTransferService["Service"]["importProjectHubBundleFromFile"] =
    Effect.fn("ProjectHubTransferService.importProjectHubBundleFromFile")(
      function* (targetProjectId, inFile, options) {
        const { bundle } = yield* validateProjectHubBundleFile(inFile).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(Digest.Digest, digester),
        );
        return yield* importProjectHubBundle(targetProjectId, bundle, options);
      },
    );

  return ProjectHubTransferService.of({
    exportProjectHubBundle,
    importProjectHubBundle,
    exportProjectHubBundleToFile,
    importProjectHubBundleFromFile,
  });
});

export const layer = Layer.effect(ProjectHubTransferService, make);
