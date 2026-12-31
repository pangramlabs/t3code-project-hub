import { bucketAnalyticsReviewRound } from "@t3tools/contracts/analytics";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROJECT_BOARD_LEASE_MS,
  PROJECT_BOARD_GROOMING_MAX_ACTIONS,
  PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH,
  PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS,
  type ProjectBoardAuthorKind,
  type ProjectBoardChannel,
  type ProjectBoardClaimResult,
  type ProjectBoardGroomingAction,
  type ProjectBoardGroomingReport,
  type ProjectBoardGroomingSkippedItem,
  type ProjectBoardLandIntent,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskReview,
  type ProjectBoardTaskStatus,
  type ProjectHubBoardGroomApplyResult,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import {
  classifyGroomingLabelMerge,
  compareCanonicalGroomingLabelPreference,
  detectBoardGrooming,
  evaluateArchiveStaleWaitingCandidate,
  evaluateCloseStaleParentCandidate,
  evaluateReprioritizeStaleCandidate,
  isTaskMutableByGrooming,
  isValidGroomingDemotePriority,
} from "./ProjectBoardGrooming.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubRemoteThreadService from "./ProjectHubRemoteThreadService.ts";
import {
  ProjectHubClaimLostError,
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { insertPeerFanoutIntentWithinTx } from "./ProjectInboxService.ts";
import {
  extractBoardMentions,
  hasPotentialPeerMentions,
  type PeerCallerLimits,
  type PeerDeliveryTarget,
} from "./projectHubPeers.ts";
import {
  decodeBoardPostCursor,
  decodeBoardTaskCursor,
  decodeJson,
  encodeBoardPostCursor,
  encodeBoardTaskCursor,
  encodeJson,
  isoFromEpochMs,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const DEFAULT_LEASE_MS = DEFAULT_PROJECT_BOARD_LEASE_MS;
const MIN_LEASE_MS = 1;
const MAX_LEASE_MS = 60 * 60_000;
const TASK_SEQ_MENTION_EXACT_REGEX = /^task:#(\d+)$/i;
const TASK_SEQ_MENTION_IN_BODY_REGEX = /(?:^|[^a-z0-9_])task:#(\d+)(?=$|[^0-9a-z_])/gi;

function postMentionsTaskSeq(post: ProjectBoardPost, taskSeq: number): boolean {
  const expected = String(taskSeq);
  for (const mention of post.mentions) {
    const match = TASK_SEQ_MENTION_EXACT_REGEX.exec(mention.trim());
    if (match?.[1] === expected) {
      return true;
    }
  }
  TASK_SEQ_MENTION_IN_BODY_REGEX.lastIndex = 0;
  let bodyMatch = TASK_SEQ_MENTION_IN_BODY_REGEX.exec(post.body);
  while (bodyMatch !== null) {
    if (bodyMatch[1] === expected) {
      return true;
    }
    bodyMatch = TASK_SEQ_MENTION_IN_BODY_REGEX.exec(post.body);
  }
  return false;
}

function isPostLinkedToTask(
  post: ProjectBoardPost,
  taskId: string,
  taskSeq: number | null,
): boolean {
  if (post.authorKind === "external") {
    return false;
  }
  if (post.taskId === taskId) {
    return true;
  }
  return taskSeq !== null && postMentionsTaskSeq(post, taskSeq);
}

export const DEFAULT_BOARD_CHANNELS: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
}> = [
  { name: "general", description: "Project-wide updates, announcements, and discussions" },
  { name: "tasks", description: "Structured work queue, task claims, and handoffs" },
  { name: "decisions", description: "Architectural decisions and trade-off discussions" },
  { name: "reviews", description: "Code reviews, verification notes, and sign-offs" },
];
const DEFAULT_CHANNELS = DEFAULT_BOARD_CHANNELS;

export interface ProjectBoardPostPeerDeliveryContext {
  readonly authorEnvironmentId?: EnvironmentId | null | undefined;
  readonly callerLimits?: PeerCallerLimits | null | undefined;
  readonly enforceCallerLimits?: boolean | undefined;
  readonly explicitTargets?: ReadonlyArray<PeerDeliveryTarget> | undefined;
}

export type ProjectBoardDomainEvent =
  | { readonly type: "task_ready"; readonly projectId: ProjectId; readonly task: ProjectBoardTask }
  | {
      /** A worker delivered `task.review.branch`; the task stays open until it lands. */
      readonly type: "task_delivered";
      readonly projectId: ProjectId;
      readonly task: ProjectBoardTask;
    }
  | {
      readonly type: "task_completed";
      readonly projectId: ProjectId;
      readonly task: ProjectBoardTask;
      readonly unblockedTasks: ReadonlyArray<ProjectBoardTask>;
    }
  | { readonly type: "task_failed"; readonly projectId: ProjectId; readonly task: ProjectBoardTask }
  | {
      readonly type: "task_blocked";
      readonly projectId: ProjectId;
      readonly task: ProjectBoardTask;
    }
  | {
      readonly type: "lease_expired";
      readonly projectId: ProjectId;
      readonly task: ProjectBoardTask;
      readonly previousThreadId: ThreadId | null;
    }
  | {
      readonly type: "post_created";
      readonly projectId: ProjectId;
      readonly post: ProjectBoardPost;
      readonly peerDeliveryContext?: ProjectBoardPostPeerDeliveryContext | undefined;
    };

interface ChannelRow {
  readonly id: string;
  readonly project_id: string;
  readonly name: string;
  readonly description: string;
  readonly created_at: string;
}

interface TaskRow {
  readonly id: string;
  readonly project_id: string;
  readonly channel_id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: ProjectBoardTaskStatus;
  readonly priority: number;
  readonly labels_json: string;
  readonly claimed_by_thread_id: string | null;
  readonly lease_token: string | null;
  readonly lease_expires_at: string | null;
  readonly result_summary: string | null;
  readonly result_artifact_ids_json: string;
  readonly linked_pr_url: string | null;
  readonly linked_branch: string | null;
  readonly target_environment_id: string | null;
  readonly review_round?: number | null;
  readonly review_json?: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface PostRow {
  readonly id: string;
  readonly project_id: string;
  readonly channel_id: string;
  readonly task_id: string | null;
  readonly author_kind: ProjectBoardAuthorKind;
  readonly author_thread_id: string | null;
  readonly author_label: string;
  readonly kind: ProjectBoardPostKind;
  readonly body: string;
  readonly artifact_ids_json: string;
  readonly mentions_json: string;
  readonly created_at: string;
}

export interface ProjectBoardPostPage {
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
}

export interface ProjectBoardTaskPage {
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
}

const decodeChannel = (row: ChannelRow): ProjectBoardChannel => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  name: row.name,
  description: row.description,
  createdAt: row.created_at,
});

const normalizeReviewRound = (value: number | null | undefined): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
};

const decodeReview = (row: TaskRow): ProjectBoardTaskReview | null =>
  row.review_json == null ? null : decodeJson<ProjectBoardTaskReview>(row.review_json);

const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/;

const normalizeHeadSha = (value: string): string | null => {
  const normalized = value.trim().toLowerCase();
  return HEAD_SHA_PATTERN.test(normalized) ? normalized : null;
};

const sameHeadSha = (recorded: string, expected: string): boolean => {
  const a = normalizeHeadSha(recorded);
  const b = normalizeHeadSha(expected);
  return a !== null && b !== null && (a.startsWith(b) || b.startsWith(a));
};

/** Why landing `intent` would not land the delivery under review, or null when it matches. */
const landIntentMismatch = (
  review: ProjectBoardTaskReview,
  intent: ProjectBoardLandIntent,
): string | null => {
  if (intent.deliveryId !== review.deliveryId) {
    return `the delivery in review is ${review.deliveryId}, not ${intent.deliveryId}; review it, then land with land: true, deliveryId: "${review.deliveryId}"`;
  }
  if (intent.headSha !== undefined) {
    if (review.headSha === null) {
      return `this delivery recorded no headSha; land with land: true, deliveryId: "${review.deliveryId}" and no headSha`;
    }
    if (!sameHeadSha(review.headSha, intent.headSha)) {
      return `delivered head is ${review.headSha}, not ${intent.headSha}; review that delivery before landing`;
    }
  }
  return null;
};

interface TaskReviewRoundState {
  readonly dispatchedCount: number;
  readonly bonusRounds: number;
}

const decodeTask = (
  row: TaskRow,
  dependsOn: ReadonlyArray<string>,
  reviewState?: TaskReviewRoundState,
): ProjectBoardTask => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  channelId: row.channel_id,
  seq: Number(row.seq),
  title: row.title,
  description: row.description,
  status: row.status,
  priority: Number(row.priority),
  labels: decodeJson<ReadonlyArray<string>>(row.labels_json),
  dependsOn,
  claimedByThreadId: row.claimed_by_thread_id as ThreadId | null,
  leaseExpiresAt: row.lease_expires_at,
  resultSummary: row.result_summary,
  resultArtifactIds: decodeJson<ReadonlyArray<string>>(row.result_artifact_ids_json),
  linkedPrUrl: row.linked_pr_url,
  linkedBranch: row.linked_branch,
  targetEnvironmentId: (row.target_environment_id ?? null) as EnvironmentId | null,
  reviewRound: Math.max(
    normalizeReviewRound(row.review_round),
    normalizeReviewRound(reviewState?.dispatchedCount),
  ),
  reviewBonusRounds: normalizeReviewRound(reviewState?.bonusRounds),
  ...(row.review_json == null
    ? {}
    : { review: decodeJson<ProjectBoardTaskReview>(row.review_json) }),
  createdByThreadId: row.created_by_thread_id as ThreadId | null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
});

const decodePost = (row: PostRow): ProjectBoardPost => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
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
});

export { extractBoardMentions };
const extractMentions = extractBoardMentions;

const clampLeaseMs = (leaseMs?: number): number =>
  Math.max(MIN_LEASE_MS, Math.min(leaseMs ?? DEFAULT_LEASE_MS, MAX_LEASE_MS));

const visibleExternalCondition = (sql: ProjectHubDb.ProjectHubDb["Service"]["sql"]) =>
  sql`(
    NOT EXISTS (
      SELECT 1
      FROM hub_artifact_external_comment_map m
      WHERE m.local_post_id = hub_posts.id
        AND (m.hidden_at IS NOT NULL OR m.deleted_at IS NOT NULL)
    )
    AND NOT EXISTS (
      SELECT 1
      FROM hub_artifact_comment_replies r
      INNER JOIN hub_artifact_comment_anchors a ON a.id = r.anchor_id
      INNER JOIN hub_artifact_external_comment_map rm ON rm.local_post_id = a.root_post_id
      WHERE r.post_id = hub_posts.id
        AND (rm.hidden_at IS NOT NULL OR rm.deleted_at IS NOT NULL)
    )
  )`;

export class ProjectBoardService extends Context.Service<
  ProjectBoardService,
  {
    readonly events: Stream.Stream<ProjectBoardDomainEvent>;
    readonly notifyPostCreated: (post: ProjectBoardPost) => Effect.Effect<void>;
    readonly seedDefaultChannels: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectBoardChannel>, ProjectHubStorageError>;
    readonly listChannels: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectBoardChannel>, ProjectHubStorageError>;
    readonly createChannel: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
      readonly description?: string | undefined;
    }) => Effect.Effect<
      ProjectBoardChannel,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly post: (input: {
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
      readonly peerDeliveryContext?: ProjectBoardPostPeerDeliveryContext | undefined;
      readonly persistFanoutIntent?: boolean | undefined;
      readonly onInTransaction?: (
        post: ProjectBoardPost,
      ) => Effect.Effect<void, ProjectHubStorageError>;
    }) => Effect.Effect<ProjectBoardPost, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly listPosts: (
      projectId: ProjectId,
      options?: {
        readonly postId?: string | undefined;
        readonly channelId?: string | undefined;
        readonly taskId?: string | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectBoardPost>, ProjectHubStorageError>;
    readonly listPostsPage: (
      projectId: ProjectId,
      options?: {
        readonly postId?: string | undefined;
        readonly channelId?: string | undefined;
        readonly taskId?: string | undefined;
        readonly cursor?: string | undefined;
        readonly limit?: number | undefined;
        readonly excludeHiddenExternal?: boolean | undefined;
      },
    ) => Effect.Effect<ProjectBoardPostPage, ProjectHubValidationError | ProjectHubStorageError>;
    readonly getPost: (
      projectId: ProjectId,
      postId: string,
      options?: {
        readonly excludeHiddenExternal?: boolean | undefined;
      },
    ) => Effect.Effect<ProjectBoardPost, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly createTask: (input: {
      readonly projectId: ProjectId;
      readonly channelId?: string | undefined;
      readonly channelName?: string | undefined;
      readonly title: string;
      readonly description?: string | undefined;
      readonly priority?: number | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
      readonly targetEnvironmentId?: EnvironmentId | null | undefined;
      readonly initialStatus?: "waiting" | "ready" | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
      readonly suppressAnalytics?: boolean | undefined;
      readonly onInTransaction?: (
        task: ProjectBoardTask,
      ) => Effect.Effect<void, ProjectHubStorageError>;
    }) => Effect.Effect<
      ProjectBoardTask,
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly listTasks: (
      projectId: ProjectId,
      options?: {
        readonly status?: ProjectBoardTaskStatus | undefined;
        readonly label?: string | undefined;
        readonly labels?: ReadonlyArray<string> | undefined;
        readonly channelId?: string | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectBoardTask>, ProjectHubStorageError>;
    readonly listTasksPage: (
      projectId: ProjectId,
      options?: {
        readonly status?: ProjectBoardTaskStatus | undefined;
        readonly label?: string | undefined;
        readonly labels?: ReadonlyArray<string> | undefined;
        readonly channelId?: string | undefined;
        readonly cursor?: string | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ProjectBoardTaskPage, ProjectHubValidationError | ProjectHubStorageError>;
    readonly getTask: (
      projectId: ProjectId,
      taskId: string,
    ) => Effect.Effect<ProjectBoardTask, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly getTaskBySeq: (
      projectId: ProjectId,
      seq: number,
    ) => Effect.Effect<ProjectBoardTask, ProjectHubNotFoundError | ProjectHubStorageError>;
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
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<
      ProjectBoardTask,
      | ProjectHubNotFoundError
      | ProjectHubClaimLostError
      | ProjectHubConflictError
      | ProjectHubValidationError
      | ProjectHubStorageError
    >;
    readonly claimTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId?: string | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly claimedByThreadId?: ThreadId | null | undefined;
      readonly claimedByEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly leaseMs?: number | undefined;
    }) => Effect.Effect<
      ProjectBoardClaimResult | null,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly renewLease: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly leaseMs?: number | undefined;
    }) => Effect.Effect<
      ProjectBoardClaimResult,
      ProjectHubNotFoundError | ProjectHubClaimLostError | ProjectHubStorageError
    >;
    readonly releaseLease: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<
      ProjectBoardTask,
      | ProjectHubNotFoundError
      | ProjectHubClaimLostError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly completeTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly resultArtifactIds?: ReadonlyArray<string> | undefined;
      readonly linkedPrUrl?: string | null | undefined;
      readonly linkedBranch?: string | null | undefined;
      readonly reviewRound?: number | undefined;
      /** Recorded on delivery so landing can check it reviewed this revision. */
      readonly headSha?: string | undefined;
      /** Expected current deliveryId when updating an in-review delivery. */
      readonly deliveryId?: string | undefined;
      /** Lands a delivered branch; without it, a linkedBranch task is only delivered for review. */
      readonly land?: ProjectBoardLandIntent | undefined;
    }) => Effect.Effect<
      {
        readonly task: ProjectBoardTask;
        readonly unblockedTasks: ReadonlyArray<ProjectBoardTask>;
      },
      | ProjectHubNotFoundError
      | ProjectHubClaimLostError
      | ProjectHubConflictError
      | ProjectHubValidationError
      | ProjectHubStorageError
    >;
    readonly failTask: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
      readonly force?: boolean | undefined;
      /** With `force`, fails with `ProjectHubClaimLostError` instead of overwriting a settled task. */
      readonly onlyIfOpen?: boolean | undefined;
      readonly resultSummary?: string | undefined;
      readonly blocked?: boolean | undefined;
    }) => Effect.Effect<
      ProjectBoardTask,
      ProjectHubNotFoundError | ProjectHubClaimLostError | ProjectHubStorageError
    >;
    readonly listLeasesExpiringBefore: (
      cutoffIso: string,
      notExpiredAsOfIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectBoardTask>, ProjectHubStorageError>;
    readonly heartbeatLease: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly expectedThreadId: ThreadId;
      readonly expectedLeaseExpiresAt: string;
      readonly nowIso?: string | undefined;
      readonly leaseMs?: number | undefined;
    }) => Effect.Effect<ProjectBoardTask | null, ProjectHubStorageError>;
    readonly sweepExpiredLeases: (
      nowIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectBoardTask>, ProjectHubStorageError>;
    readonly previewGrooming: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectBoardGroomingReport, ProjectHubStorageError>;
    readonly applyGrooming: (input: {
      readonly projectId: ProjectId;
      readonly actions: ReadonlyArray<ProjectBoardGroomingAction>;
    }) => Effect.Effect<
      ProjectHubBoardGroomApplyResult,
      ProjectHubValidationError | ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectBoardService") {}

const make = Effect.gen(function* () {
  const analyticsOpt = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const remoteThreadsOpt = yield* Effect.serviceOption(
    ProjectHubRemoteThreadService.ProjectHubRemoteThreadService,
  );
  const eventPubSub = yield* PubSub.unbounded<ProjectBoardDomainEvent>();
  const nextUuid = yield* makeUuidGenerator;

  const trackBoardRemoteThread = (input: {
    readonly projectId: ProjectId;
    readonly remoteEnvironmentId: EnvironmentId | null;
    readonly remoteThreadId: ThreadId | null;
    readonly boardTaskId: string;
    readonly title: string;
    readonly lastStatus: "working" | "idle" | "completed";
    readonly localEnvironmentId?: EnvironmentId | null | undefined;
  }) => {
    if (
      Option.isNone(remoteThreadsOpt) ||
      input.remoteEnvironmentId === null ||
      input.remoteThreadId === null
    ) {
      return Effect.void;
    }
    if (
      input.localEnvironmentId != null &&
      input.remoteEnvironmentId === input.localEnvironmentId
    ) {
      return Effect.void;
    }
    return remoteThreadsOpt.value
      .upsertRemoteThreadIfHubEnabled({
        projectId: input.projectId,
        remoteEnvironmentId: input.remoteEnvironmentId,
        remoteThreadId: input.remoteThreadId,
        title: input.title,
        sourceKind: "board_claim",
        boardTaskId: input.boardTaskId,
        lastStatus: input.lastStatus,
        localEnvironmentId: input.localEnvironmentId,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("ProjectBoardService.remoteThreadTrackFailed", {
            projectId: input.projectId,
            boardTaskId: input.boardTaskId,
            cause,
          }),
        ),
        Effect.ignore,
      );
  };

  const recordBoardAnalytics = (event: string, properties: Readonly<Record<string, unknown>>) =>
    Option.isSome(analyticsOpt)
      ? analyticsOpt.value.record(event, properties).pipe(Effect.ignoreCause, Effect.asVoid)
      : Effect.void;

  const emitEvent = (event: ProjectBoardDomainEvent) =>
    PubSub.publish(eventPubSub, event).pipe(Effect.asVoid);

  const loadDepsMap = Effect.fn("ProjectBoardService.loadDepsMap")(function* (
    taskIds: ReadonlyArray<string>,
  ) {
    const map = new Map<string, string[]>();
    if (taskIds.length === 0) return map;
    const rows = yield* db.sql<{
      readonly task_id: string;
      readonly depends_on_task_id: string;
    }>`SELECT task_id, depends_on_task_id FROM hub_task_deps`;
    const idSet = new Set(taskIds);
    for (const row of rows) {
      if (!idSet.has(row.task_id)) continue;
      const list = map.get(row.task_id) ?? [];
      list.push(row.depends_on_task_id);
      map.set(row.task_id, list);
    }
    return map;
  });

  const loadReviewRoundStateMap = Effect.fn("ProjectBoardService.loadReviewRoundStateMap")(
    function* (projectId: ProjectId, taskIds: ReadonlyArray<string>) {
      const map = new Map<string, TaskReviewRoundState>();
      if (taskIds.length === 0) return map;
      const rows = yield* db.sql<{
        readonly scope_key: string;
        readonly dispatched_count: number;
        readonly bonus_rounds: number;
      }>`
        SELECT scope_key, dispatched_count, bonus_rounds
        FROM hub_review_rounds
        WHERE project_id = ${projectId}
          AND scope_key LIKE 'task:%'
      `;
      const idSet = new Set(taskIds);
      for (const row of rows) {
        const taskId = row.scope_key.slice("task:".length);
        if (idSet.has(taskId)) {
          map.set(taskId, {
            dispatchedCount: normalizeReviewRound(Number(row.dispatched_count)),
            bonusRounds: normalizeReviewRound(Number(row.bonus_rounds)),
          });
        }
      }
      return map;
    },
  );

  const loadDispatchedReviewCount = (projectId: ProjectId, taskId: string) =>
    db.sql<{ readonly dispatched_count: number }>`
      SELECT dispatched_count
      FROM hub_review_rounds
      WHERE project_id = ${projectId} AND scope_key = ${`task:${taskId}`}
      LIMIT 1
    `.pipe(Effect.map((rows) => normalizeReviewRound(Number(rows[0]?.dispatched_count ?? 0))));

  const hydrateTaskRow = Effect.fn("ProjectBoardService.hydrateTaskRow")(function* (row: TaskRow) {
    const [deps, roundRows] = yield* Effect.all([
      db.sql<{ readonly depends_on_task_id: string }>`
        SELECT depends_on_task_id FROM hub_task_deps WHERE task_id = ${row.id}
      `,
      db.sql<{ readonly dispatched_count: number; readonly bonus_rounds: number }>`
        SELECT dispatched_count, bonus_rounds
        FROM hub_review_rounds
        WHERE project_id = ${row.project_id} AND scope_key = ${`task:${row.id}`}
        LIMIT 1
      `,
    ]);
    const roundRow = roundRows[0];
    return decodeTask(
      row,
      deps.map((d) => d.depends_on_task_id),
      roundRow === undefined
        ? undefined
        : {
            dispatchedCount: normalizeReviewRound(Number(roundRow.dispatched_count)),
            bonusRounds: normalizeReviewRound(Number(roundRow.bonus_rounds)),
          },
    );
  });

  const listChannels: ProjectBoardService["Service"]["listChannels"] = Effect.fn(
    "ProjectBoardService.listChannels",
  )(function* (projectId) {
    const rows = yield* db.sql<ChannelRow>`
      SELECT * FROM hub_channels WHERE project_id = ${projectId} ORDER BY created_at ASC, name ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.listChannels", cause }),
      ),
    );
    return rows.map(decodeChannel);
  });

  const seedDefaultChannels: ProjectBoardService["Service"]["seedDefaultChannels"] = Effect.fn(
    "ProjectBoardService.seedDefaultChannels",
  )(function* (projectId) {
    const now = yield* nowIso;
    for (const def of DEFAULT_CHANNELS) {
      const id = yield* nextUuid();
      yield* db.sql`
        INSERT OR IGNORE INTO hub_channels (id, project_id, name, description, created_at)
        VALUES (${id}, ${projectId}, ${def.name}, ${def.description}, ${now})
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.seedChannels", cause }),
        ),
      );
    }
    return yield* listChannels(projectId);
  });

  const resolveChannel = Effect.fn("ProjectBoardService.resolveChannel")(function* (
    projectId: ProjectId,
    options: { readonly channelId?: string; readonly channelName?: string },
  ) {
    if (options.channelId !== undefined) {
      const rows = yield* db.sql<ChannelRow>`
        SELECT * FROM hub_channels
        WHERE project_id = ${projectId} AND id = ${options.channelId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.resolveChannel", cause }),
        ),
      );
      const found = rows[0];
      if (found === undefined) {
        return yield* new ProjectHubNotFoundError({
          entity: "BoardChannel",
          id: options.channelId,
        });
      }
      return decodeChannel(found);
    }

    const targetName = (options.channelName ?? "general").trim().replace(/^#+/, "").toLowerCase();
    let rows = yield* db.sql<ChannelRow>`
      SELECT * FROM hub_channels
      WHERE project_id = ${projectId} AND name = ${targetName}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.resolveChannelByName", cause }),
      ),
    );
    if (rows[0] === undefined && DEFAULT_CHANNELS.some((c) => c.name === targetName)) {
      yield* seedDefaultChannels(projectId);
      rows = yield* db.sql<ChannelRow>`
        SELECT * FROM hub_channels
        WHERE project_id = ${projectId} AND name = ${targetName}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "board.resolveChannelAfterSeed", cause }),
        ),
      );
    }
    const found = rows[0];
    if (found === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "BoardChannel", id: targetName });
    }
    return decodeChannel(found);
  });

  const createChannel: ProjectBoardService["Service"]["createChannel"] = Effect.fn(
    "ProjectBoardService.createChannel",
  )(function* (input) {
    const name = input.name.trim().toLowerCase();
    if (!CHANNEL_NAME_PATTERN.test(name)) {
      return yield* new ProjectHubValidationError({
        field: "name",
        reason: "must match /^[a-z0-9][a-z0-9_-]{0,47}$/",
      });
    }
    const existing = yield* db.sql<ChannelRow>`
      SELECT * FROM hub_channels WHERE project_id = ${input.projectId} AND name = ${name} LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.createChannel.check", cause }),
      ),
    );
    if (existing[0] !== undefined) {
      return yield* new ProjectHubConflictError({
        entity: "BoardChannel",
        id: name,
        reason: "channel already exists",
      });
    }
    const now = yield* nowIso;
    const id = yield* nextUuid();
    const description = input.description ?? "";
    yield* db.sql`
      INSERT INTO hub_channels (id, project_id, name, description, created_at)
      VALUES (${id}, ${input.projectId}, ${name}, ${description}, ${now})
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.createChannel.insert", cause }),
      ),
    );
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return { id, projectId: input.projectId, name, description, createdAt: now };
  });

  const post: ProjectBoardService["Service"]["post"] = Effect.fn("ProjectBoardService.post")(
    function* (input) {
      const explicitChannelId = input.channelId?.trim();
      const hasExplicitChannelId = explicitChannelId !== undefined && explicitChannelId.length > 0;
      const explicitChannelName = input.channelName?.trim();
      const hasExplicitChannelName =
        explicitChannelName !== undefined && explicitChannelName.length > 0;
      let channelId = hasExplicitChannelId ? explicitChannelId : undefined;
      if (input.taskId != null) {
        const taskRows = yield* db.sql<TaskRow>`
          SELECT * FROM hub_tasks
          WHERE project_id = ${input.projectId} AND id = ${input.taskId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "board.post.taskLookup", cause }),
          ),
        );
        const taskRow = taskRows[0];
        if (taskRow === undefined) {
          return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
        }
        if (channelId === undefined && !hasExplicitChannelName) {
          channelId = taskRow.channel_id;
        }
      }

      const channel = yield* resolveChannel(input.projectId, {
        ...(channelId === undefined ? {} : { channelId }),
        ...(hasExplicitChannelName ? { channelName: explicitChannelName } : {}),
      });

      const id = yield* nextUuid();
      const now = yield* nowIso;
      const kind = input.kind ?? "note";
      const artifactIds = Array.from(new Set(input.artifactIds ?? []));
      // External shared-link comments are untrusted input and must never trigger @mentions or wakes.
      const mentions =
        input.authorKind === "external" ? [] : extractMentions(input.body, input.mentions);
      const taskId = input.taskId ?? null;
      const authorThreadId = input.authorThreadId ?? null;

      const isUserTaskComment = input.authorKind === "user" && taskId !== null;
      const hasExplicitTargets =
        input.peerDeliveryContext?.explicitTargets !== undefined &&
        input.peerDeliveryContext.explicitTargets.length > 0;
      const mentionsPeer = hasExplicitTargets || hasPotentialPeerMentions(mentions);
      const mentionsCoordinator = mentions.some((m) => m.toLowerCase() === "coordinator");
      const shouldPersistPeerFanoutIntent =
        input.authorKind !== "system" &&
        input.authorKind !== "external" &&
        (input.persistFanoutIntent === true ||
          mentionsPeer ||
          (!isUserTaskComment && input.authorKind !== "coordinator" && mentionsCoordinator));

      const created: ProjectBoardPost = {
        id,
        projectId: input.projectId,
        channelId: channel.id,
        taskId,
        authorKind: input.authorKind,
        authorThreadId,
        authorLabel: input.authorLabel,
        kind,
        body: input.body,
        artifactIds,
        mentions,
        createdAt: now,
      };

      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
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
                ${id},
                ${input.projectId},
                ${channel.id},
                ${taskId},
                ${input.authorKind},
                ${authorThreadId},
                ${input.authorLabel},
                ${kind},
                ${input.body},
                ${encodeJson(artifactIds)},
                ${encodeJson(mentions)},
                ${now}
              )
            `;
            if (input.onInTransaction !== undefined) {
              yield* input.onInTransaction(created);
            }
            if (shouldPersistPeerFanoutIntent) {
              yield* insertPeerFanoutIntentWithinTx(db.sql, {
                projectId: input.projectId,
                postId: id,
                authorThreadId,
                authorEnvironmentId: input.peerDeliveryContext?.authorEnvironmentId ?? null,
                callerLimits: input.peerDeliveryContext?.callerLimits ?? null,
                enforceCallerLimits: input.peerDeliveryContext?.enforceCallerLimits === true,
                ...(hasExplicitTargets
                  ? { explicitTargets: input.peerDeliveryContext!.explicitTargets }
                  : {}),
                skipCoordinatorMention: input.authorKind === "coordinator" || isUserTaskComment,
                excludeTaskOwnerFromPeerMentions: isUserTaskComment,
                createdAt: now,
              });
            }
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "board.post", cause })),
          }),
        );
      yield* emitEvent({
        type: "post_created",
        projectId: input.projectId,
        post: created,
        ...(input.peerDeliveryContext === undefined
          ? {}
          : { peerDeliveryContext: input.peerDeliveryContext }),
      });
      yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
      return created;
    },
  );

  const listPostsPage: ProjectBoardService["Service"]["listPostsPage"] = Effect.fn(
    "ProjectBoardService.listPostsPage",
  )(function* (projectId, options) {
    const cursorScope = {
      projectId,
      channelId: options?.channelId ?? null,
      taskId: options?.taskId ?? null,
      postId: options?.postId ?? null,
    };
    const parsedCursor =
      options?.cursor !== undefined ? decodeBoardPostCursor(options.cursor, cursorScope) : null;
    if (options?.cursor !== undefined && parsedCursor === null) {
      return yield* new ProjectHubValidationError({
        field: "cursor",
        reason: "invalid pagination cursor",
      });
    }

    const buildCursorCondition = (cursor: { readonly createdAt: string; readonly id: string }) =>
      db.sql`(
        (
          unixepoch(${cursor.createdAt}, 'subsec') IS NOT NULL
          AND (
            unixepoch(created_at, 'subsec') < unixepoch(${cursor.createdAt}, 'subsec')
            OR unixepoch(created_at, 'subsec') IS NULL
            OR (
              unixepoch(created_at, 'subsec') = unixepoch(${cursor.createdAt}, 'subsec')
              AND id < ${cursor.id}
            )
          )
        )
        OR (
          unixepoch(${cursor.createdAt}, 'subsec') IS NULL
          AND unixepoch(created_at, 'subsec') IS NULL
          AND id < ${cursor.id}
        )
      )`;

    const lookupTaskSeq = (taskId: string) =>
      db.sql<{ readonly seq: number }>`
        SELECT seq FROM hub_tasks
        WHERE project_id = ${projectId} AND id = ${taskId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0]?.seq ?? null),
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.listPosts.taskLookup", cause }),
        ),
      );

    const hiddenExternalFilter =
      options?.excludeHiddenExternal === true ? [visibleExternalCondition(db.sql)] : [];

    if (options?.postId !== undefined) {
      const postConditions = [
        db.sql`project_id = ${projectId}`,
        db.sql`id = ${options.postId}`,
        ...hiddenExternalFilter,
      ];
      const rows = yield* db.sql<PostRow>`
        SELECT * FROM hub_posts
        WHERE ${db.sql.and(postConditions)}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.listPosts.post", cause }),
        ),
      );
      const taskSeq =
        options.taskId !== undefined && rows.length > 0
          ? yield* lookupTaskSeq(options.taskId)
          : null;
      const posts = rows
        .map(decodePost)
        .filter(
          (post) =>
            (options.channelId === undefined || post.channelId === options.channelId) &&
            (options.taskId === undefined || isPostLinkedToTask(post, options.taskId, taskSeq)),
        );
      return {
        posts,
        nextCursor: null,
        hasMore: false,
        totalCount: posts.length,
      };
    }

    const limit = Math.max(1, Math.min(Math.trunc(options?.limit ?? 50), 500));
    const fetchLimit = limit + 1;

    if (options?.taskId !== undefined) {
      const taskId = options.taskId;
      const taskSeq = yield* lookupTaskSeq(taskId);
      const channelConditions =
        options.channelId !== undefined ? [db.sql`channel_id = ${options.channelId}`] : [];
      const baseConditions =
        taskSeq === null
          ? [
              db.sql`project_id = ${projectId}`,
              ...channelConditions,
              db.sql`author_kind != 'external'`,
              db.sql`task_id = ${taskId}`,
              ...hiddenExternalFilter,
            ]
          : (() => {
              // Match exact `task:#<seq>` boundaries and sort by UTC epoch inside SQLite so
              // `LIMIT` bounds rows materialized in JS and handles imported non-UTC offsets accurately.
              const exactMention = `task:#${taskSeq}`;
              const bodyGlobPattern = `*[^a-z0-9_]task:#${taskSeq}[^0-9a-z_]*`;
              return [
                db.sql`project_id = ${projectId}`,
                ...channelConditions,
                db.sql`author_kind != 'external'`,
                db.sql`(
                  task_id = ${taskId}
                  OR (
                    json_valid(mentions_json)
                    AND EXISTS (
                      SELECT 1
                      FROM json_each(mentions_json)
                      WHERE trim(lower(CAST(value AS TEXT))) = ${exactMention}
                    )
                  )
                  OR (' ' || lower(body) || ' ') GLOB ${bodyGlobPattern}
                )`,
                ...hiddenExternalFilter,
              ];
            })();

      const pageConditions =
        parsedCursor === null
          ? baseConditions
          : [...baseConditions, buildCursorCondition(parsedCursor)];

      const [rows, countRows] = yield* Effect.all([
        db.sql<PostRow>`
          SELECT * FROM hub_posts
          WHERE ${db.sql.and(pageConditions)}
          ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
          LIMIT ${fetchLimit}
        `,
        db.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM hub_posts
          WHERE ${db.sql.and(baseConditions)}
        `,
      ]).pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.listPosts.task", cause }),
        ),
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const oldestRow = pageRows[pageRows.length - 1];
      return {
        posts: pageRows.toReversed().map(decodePost),
        nextCursor:
          hasMore && oldestRow !== undefined
            ? encodeBoardPostCursor(oldestRow.created_at, oldestRow.id, cursorScope)
            : null,
        hasMore,
        totalCount: Number(countRows[0]?.count ?? 0),
      };
    }

    const baseConditions =
      options?.channelId !== undefined
        ? [
            db.sql`project_id = ${projectId}`,
            db.sql`channel_id = ${options.channelId}`,
            ...hiddenExternalFilter,
          ]
        : [db.sql`project_id = ${projectId}`, ...hiddenExternalFilter];
    const pageConditions =
      parsedCursor === null
        ? baseConditions
        : [...baseConditions, buildCursorCondition(parsedCursor)];
    const opName = options?.channelId !== undefined ? "board.listPosts.channel" : "board.listPosts";

    const [rows, countRows] = yield* Effect.all([
      db.sql<PostRow>`
        SELECT * FROM hub_posts
        WHERE ${db.sql.and(pageConditions)}
        ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
        LIMIT ${fetchLimit}
      `,
      db.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM hub_posts
        WHERE ${db.sql.and(baseConditions)}
      `,
    ]).pipe(Effect.mapError((cause) => new ProjectHubStorageError({ operation: opName, cause })));
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const oldestRow = pageRows[pageRows.length - 1];
    return {
      posts: pageRows.map(decodePost),
      nextCursor:
        hasMore && oldestRow !== undefined
          ? encodeBoardPostCursor(oldestRow.created_at, oldestRow.id, cursorScope)
          : null,
      hasMore,
      totalCount: Number(countRows[0]?.count ?? 0),
    };
  });

  const listPosts: ProjectBoardService["Service"]["listPosts"] = Effect.fn(
    "ProjectBoardService.listPosts",
  )(function* (projectId, options) {
    const page = yield* listPostsPage(projectId, options).pipe(
      Effect.catchTags({
        ProjectHubValidationError: (cause) =>
          Effect.fail(new ProjectHubStorageError({ operation: "board.listPosts", cause })),
      }),
    );
    return page.posts;
  });

  const getPost: ProjectBoardService["Service"]["getPost"] = Effect.fn(
    "ProjectBoardService.getPost",
  )(function* (projectId, postId, options) {
    const conditions = [db.sql`project_id = ${projectId}`, db.sql`id = ${postId}`];
    if (options?.excludeHiddenExternal === true) {
      conditions.push(visibleExternalCondition(db.sql));
    }
    const rows = yield* db.sql<PostRow>`
      SELECT * FROM hub_posts WHERE ${db.sql.and(conditions)} LIMIT 1
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "board.getPost", cause })),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "BoardPost", id: postId });
    }
    return decodePost(row);
  });

  const getTask: ProjectBoardService["Service"]["getTask"] = Effect.fn(
    "ProjectBoardService.getTask",
  )(function* (projectId, taskId) {
    const rows = yield* db.sql<TaskRow>`
      SELECT * FROM hub_tasks WHERE project_id = ${projectId} AND id = ${taskId} LIMIT 1
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "board.getTask", cause })),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: taskId });
    }
    return yield* hydrateTaskRow(row).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.getTask.deps", cause }),
      ),
    );
  });

  const getTaskBySeq: ProjectBoardService["Service"]["getTaskBySeq"] = Effect.fn(
    "ProjectBoardService.getTaskBySeq",
  )(function* (projectId, seq) {
    const rows = yield* db.sql<TaskRow>`
      SELECT * FROM hub_tasks WHERE project_id = ${projectId} AND seq = ${seq} LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.getTaskBySeq", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: `#${seq}` });
    }
    return yield* hydrateTaskRow(row).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.getTaskBySeq.deps", cause }),
      ),
    );
  });

  const normalizeFilterLabels = (options?: {
    readonly label?: string | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
  }): ReadonlyArray<string> =>
    Array.from(
      new Set(
        [...(options?.labels ?? []), ...(options?.label !== undefined ? [options.label] : [])]
          .map((label) => label.trim())
          .filter(Boolean),
      ),
    );

  const listTasks: ProjectBoardService["Service"]["listTasks"] = Effect.fn(
    "ProjectBoardService.listTasks",
  )(function* (projectId, options) {
    const filterLabels = normalizeFilterLabels(options);
    const rows = yield* db.sql<TaskRow>`
      SELECT * FROM hub_tasks
      WHERE project_id = ${projectId}
      ORDER BY priority ASC, seq ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.listTasks", cause }),
      ),
    );
    const taskIds = rows.map((r) => r.id);
    const [depsMap, reviewStateMap] = yield* Effect.all([
      loadDepsMap(taskIds),
      loadReviewRoundStateMap(projectId, taskIds),
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.listTasks.deps", cause }),
      ),
    );
    return rows
      .map((row) => decodeTask(row, depsMap.get(row.id) ?? [], reviewStateMap.get(row.id)))
      .filter((task) => {
        if (options?.status !== undefined && task.status !== options.status) return false;
        if (options?.channelId !== undefined && task.channelId !== options.channelId) return false;
        if (filterLabels.some((label) => !task.labels.includes(label))) return false;
        return true;
      });
  });

  const listTasksPage: ProjectBoardService["Service"]["listTasksPage"] = Effect.fn(
    "ProjectBoardService.listTasksPage",
  )(function* (projectId, options) {
    const filterLabels = normalizeFilterLabels(options);
    const sortedFilterLabels = filterLabels.length > 1 ? filterLabels.toSorted() : filterLabels;
    const cursorScope = {
      projectId,
      status: options?.status ?? null,
      label: sortedFilterLabels.length === 1 ? sortedFilterLabels[0]! : null,
      ...(sortedFilterLabels.length > 1 ? { labels: sortedFilterLabels } : {}),
      channelId: options?.channelId ?? null,
    };
    const parsedCursor =
      options?.cursor !== undefined ? decodeBoardTaskCursor(options.cursor, cursorScope) : null;
    if (options?.cursor !== undefined && parsedCursor === null) {
      return yield* new ProjectHubValidationError({
        field: "cursor",
        reason: "invalid pagination cursor",
      });
    }

    const limit = Math.max(1, Math.min(Math.trunc(options?.limit ?? 50), 200));
    const fetchLimit = limit + 1;

    const baseConditions = [
      db.sql`project_id = ${projectId}`,
      ...(options?.status !== undefined ? [db.sql`status = ${options.status}`] : []),
      ...(options?.channelId !== undefined ? [db.sql`channel_id = ${options.channelId}`] : []),
      ...filterLabels.map(
        (label) => db.sql`(
          json_valid(labels_json)
          AND EXISTS (
            SELECT 1
            FROM json_each(labels_json)
            WHERE CAST(value AS TEXT) = ${label}
          )
        )`,
      ),
    ];
    const pageConditions =
      parsedCursor === null
        ? baseConditions
        : [
            ...baseConditions,
            db.sql`(priority > ${parsedCursor.priority} OR (priority = ${parsedCursor.priority} AND seq > ${parsedCursor.seq}))`,
          ];

    const [rows, countRows] = yield* Effect.all([
      db.sql<TaskRow>`
        SELECT * FROM hub_tasks
        WHERE ${db.sql.and(pageConditions)}
        ORDER BY priority ASC, seq ASC
        LIMIT ${fetchLimit}
      `,
      db.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM hub_tasks
        WHERE ${db.sql.and(baseConditions)}
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.listTasks", cause }),
      ),
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const pageTaskIds = pageRows.map((r) => r.id);
    const [depsMap, reviewStateMap] = yield* Effect.all([
      loadDepsMap(pageTaskIds),
      loadReviewRoundStateMap(projectId, pageTaskIds),
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.listTasks.deps", cause }),
      ),
    );
    const lastRow = pageRows[pageRows.length - 1];
    return {
      tasks: pageRows.map((row) =>
        decodeTask(row, depsMap.get(row.id) ?? [], reviewStateMap.get(row.id)),
      ),
      nextCursor:
        hasMore && lastRow !== undefined
          ? encodeBoardTaskCursor(Number(lastRow.priority), Number(lastRow.seq), cursorScope)
          : null,
      hasMore,
      totalCount: Number(countRows[0]?.count ?? 0),
    };
  });

  const createTask: ProjectBoardService["Service"]["createTask"] = Effect.fn(
    "ProjectBoardService.createTask",
  )(function* (input) {
    const explicitChannelId = input.channelId?.trim();
    const channel = yield* resolveChannel(
      input.projectId,
      explicitChannelId !== undefined && explicitChannelId.length > 0
        ? { channelId: explicitChannelId }
        : { channelName: input.channelName ?? "tasks" },
    );
    const dependsOn = Array.from(new Set(input.dependsOn ?? []));
    const depRows = new Map<string, TaskRow>();
    for (const depId of dependsOn) {
      const found = yield* db.sql<TaskRow>`
        SELECT * FROM hub_tasks WHERE project_id = ${input.projectId} AND id = ${depId} LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.createTask.dep", cause }),
        ),
      );
      if (found[0] === undefined) {
        return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: depId });
      }
      depRows.set(depId, found[0]);
    }

    const hasIncompleteDep = dependsOn.some((depId) => depRows.get(depId)?.status !== "completed");
    const status: ProjectBoardTaskStatus =
      hasIncompleteDep || input.initialStatus === "waiting" ? "waiting" : "ready";
    const id = yield* nextUuid();
    const now = yield* nowIso;
    const priority = Math.max(0, Math.min(input.priority ?? 50, 1000));
    const labels = Array.from(new Set((input.labels ?? []).map((l) => l.trim()).filter(Boolean)));
    const description = input.description ?? "";
    const targetEnvironmentId = input.targetEnvironmentId ?? null;
    const createdByThreadId = input.createdByThreadId ?? null;

    const task = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const seqRows = yield* db.sql<{ readonly next_seq: number }>`
            SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
            FROM hub_tasks
            WHERE project_id = ${input.projectId}
          `;
          const nextSeq = Number(seqRows[0]?.next_seq ?? 1);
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
              ${id},
              ${input.projectId},
              ${channel.id},
              ${nextSeq},
              ${input.title},
              ${description},
              ${status},
              ${priority},
              ${encodeJson(labels)},
              ${targetEnvironmentId},
              ${createdByThreadId},
              ${now},
              ${now}
            )
          `;
          for (const depId of dependsOn) {
            yield* db.sql`
              INSERT INTO hub_task_deps (task_id, depends_on_task_id)
              VALUES (${id}, ${depId})
            `;
          }
          const createdTask: ProjectBoardTask = {
            id,
            projectId: input.projectId,
            channelId: channel.id,
            seq: nextSeq,
            title: input.title,
            description,
            status,
            priority,
            labels,
            dependsOn,
            claimedByThreadId: null,
            leaseExpiresAt: null,
            resultSummary: null,
            resultArtifactIds: [],
            linkedPrUrl: null,
            linkedBranch: null,
            targetEnvironmentId,
            reviewRound: 0,
            reviewBonusRounds: 0,
            createdByThreadId,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          if (input.onInTransaction !== undefined) {
            yield* input.onInTransaction(createdTask);
          }
          return createdTask;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "board.createTaskTx", cause })),
        }),
      );

    if (status === "ready") {
      yield* emitEvent({ type: "task_ready", projectId: input.projectId, task });
    }
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    if (input.suppressAnalytics !== true) {
      yield* recordBoardAnalytics("project_hub.board.task_event", {
        action: "created",
        hasDependencies: dependsOn.length > 0,
      });
    }
    return task;
  });

  const matchesLeaseOwnerEnvironment = (
    taskTargetEnv: string | null,
    actorEnvironmentId: EnvironmentId | null | undefined,
    localEnvironmentId: EnvironmentId | null | undefined,
  ): boolean => {
    if (taskTargetEnv !== null) {
      return actorEnvironmentId != null && actorEnvironmentId === taskTargetEnv;
    }
    return (
      actorEnvironmentId == null ||
      (localEnvironmentId != null && actorEnvironmentId === localEnvironmentId)
    );
  };

  const isActiveLeaseOwner = (
    row: TaskRow,
    input: {
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
    },
  ): boolean =>
    row.status === "claimed" &&
    row.lease_token !== null &&
    row.claimed_by_thread_id !== null &&
    input.actorThreadId != null &&
    row.claimed_by_thread_id === input.actorThreadId &&
    matchesLeaseOwnerEnvironment(
      row.target_environment_id,
      input.actorEnvironmentId,
      input.localEnvironmentId,
    );

  const resolveActiveLeaseToken = (
    row: TaskRow,
    input: {
      readonly leaseToken?: string | undefined;
      readonly actorThreadId?: ThreadId | null | undefined;
      readonly actorEnvironmentId?: EnvironmentId | null | undefined;
      readonly localEnvironmentId?: EnvironmentId | null | undefined;
    },
    nowMs: number,
  ):
    | { readonly ok: true; readonly leaseToken: string }
    | { readonly ok: false; readonly reason: string } => {
    const review = decodeReview(row);
    if (row.status === "claimed" && review !== null) {
      return {
        ok: false,
        reason: `task is in review on '${review.branch}' with no active lease; only the local Coordinator (omit \`leaseToken\`) can modify, fail, or land it (or the original deliverer can submit a fix revision via \`complete_task\` with \`deliveryId\` and \`headSha\`)`,
      };
    }
    const expiresMs = row.lease_expires_at === null ? null : parseIsoEpochMs(row.lease_expires_at);
    if (input.leaseToken !== undefined) {
      if (row.lease_token !== input.leaseToken) {
        return { ok: false, reason: "lease token does not match the active claim" };
      }
      if (expiresMs === null || expiresMs <= nowMs) {
        return { ok: false, reason: "lease has already expired" };
      }
      return { ok: true, leaseToken: input.leaseToken };
    }
    if (isActiveLeaseOwner(row, input)) {
      if (expiresMs === null || expiresMs <= nowMs) {
        return { ok: false, reason: "lease has already expired" };
      }
      return { ok: true, leaseToken: row.lease_token! };
    }
    if (row.status === "claimed" && expiresMs !== null && expiresMs <= nowMs) {
      return { ok: false, reason: "lease has already expired" };
    }
    return {
      ok: false,
      reason:
        row.claimed_by_thread_id !== null
          ? "task is actively claimed by another thread; pass the matching leaseToken or act as the local Coordinator"
          : "task is actively claimed; pass the matching leaseToken or act as the local Coordinator",
    };
  };

  const updateTask: ProjectBoardService["Service"]["updateTask"] = Effect.fn(
    "ProjectBoardService.updateTask",
  )(function* (input) {
    const force = input.force === true;
    if (input.status === "completed") {
      return yield* new ProjectHubValidationError({
        field: "status",
        reason: "use complete_task, which records completion and unblocks dependents",
      });
    }

    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          // Capture the current timestamp inside the writer transaction lock so a lease that
          // expires while queued behind another SQLite write is rejected.
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const rows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return { _tag: "not_found" as const };
          }

          let effectiveLeaseToken = input.leaseToken;
          const existingReview = decodeReview(existing);
          if (
            existing.status === "claimed" &&
            existingReview !== null &&
            (input.leaseToken !== undefined || !force)
          ) {
            return {
              _tag: "claim_lost" as const,
              reason: `task is in review on '${existingReview.branch}' with no active lease; only the local Coordinator (omit \`leaseToken\`) can edit or reopen an in-review task (or the original deliverer can submit a fix revision via \`complete_task\` with \`deliveryId\` and \`headSha\`)`,
            };
          }
          if (input.leaseToken !== undefined) {
            if (existing.lease_token !== input.leaseToken) {
              return {
                _tag: "claim_lost" as const,
                reason: "lease token does not match the active claim",
              };
            }
            const expiresMs =
              existing.lease_expires_at === null
                ? null
                : parseIsoEpochMs(existing.lease_expires_at);
            if (expiresMs !== null && expiresMs <= nowMs) {
              return {
                _tag: "claim_lost" as const,
                reason: "lease has already expired",
              };
            }
          } else if (!force) {
            if (existing.status === "claimed") {
              const expiresMs =
                existing.lease_expires_at === null
                  ? null
                  : parseIsoEpochMs(existing.lease_expires_at);
              if (expiresMs === null || expiresMs > nowMs) {
                if (isActiveLeaseOwner(existing, input)) {
                  effectiveLeaseToken = existing.lease_token!;
                } else {
                  return {
                    _tag: "claim_lost" as const,
                    reason:
                      existing.claimed_by_thread_id !== null
                        ? "task is actively claimed by another thread; pass the matching leaseToken or act as the local Coordinator"
                        : "task is actively claimed; pass the matching leaseToken or act as the local Coordinator",
                  };
                }
              }
            } else if (input.status === "claimed") {
              return {
                _tag: "claim_lost" as const,
                reason: "use claim_task to acquire a lease instead of setting status to 'claimed'",
              };
            }
          }

          const nextTitle = input.title ?? existing.title;
          const nextDescription = input.description ?? existing.description;
          const nextStatus = input.status ?? existing.status;
          const nextPriority = input.priority ?? Number(existing.priority);
          const nextLabels =
            input.labels === undefined
              ? decodeJson<ReadonlyArray<string>>(existing.labels_json)
              : Array.from(new Set(input.labels.map((l) => l.trim()).filter(Boolean)));
          const nextResultArtifactIds =
            input.resultArtifactIds === undefined
              ? decodeJson<ReadonlyArray<string>>(existing.result_artifact_ids_json)
              : Array.from(new Set(input.resultArtifactIds.map((id) => id.trim()).filter(Boolean)));
          const nextLinkedPrUrl =
            input.linkedPrUrl !== undefined ? input.linkedPrUrl : existing.linked_pr_url;
          const nextLinkedBranch =
            input.linkedBranch !== undefined ? input.linkedBranch : existing.linked_branch;
          const nextTargetEnvironmentId =
            input.targetEnvironmentId !== undefined
              ? input.targetEnvironmentId
              : existing.target_environment_id;
          const dispatchedReviewCount = yield* loadDispatchedReviewCount(
            input.projectId,
            existing.id,
          );
          const nextReviewRound = Math.max(
            input.reviewRound !== undefined
              ? normalizeReviewRound(input.reviewRound)
              : normalizeReviewRound(existing.review_round),
            dispatchedReviewCount,
          );
          const clearLease = nextStatus !== "claimed";
          const review = decodeReview(existing);
          if (
            !clearLease &&
            review !== null &&
            input.linkedBranch !== undefined &&
            (input.linkedBranch?.trim() ?? "") !== review.branch
          ) {
            return {
              _tag: "conflict" as const,
              reason: `task is in review on '${review.branch}'; reopen it before changing linkedBranch`,
            };
          }
          if (
            !clearLease &&
            existing.status === "claimed" &&
            existing.claimed_by_thread_id !== null &&
            nextTargetEnvironmentId !== existing.target_environment_id
          ) {
            return {
              _tag: "claim_lost" as const,
              reason:
                "cannot change targetEnvironmentId on a claimed task without releasing its lease",
            };
          }

          const updatedRows = force
            ? yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  title = ${nextTitle},
                  description = ${nextDescription},
                  status = ${nextStatus},
                  priority = ${nextPriority},
                  labels_json = ${encodeJson(nextLabels)},
                  result_artifact_ids_json = ${encodeJson(nextResultArtifactIds)},
                  linked_pr_url = ${nextLinkedPrUrl},
                  linked_branch = ${nextLinkedBranch},
                  target_environment_id = ${nextTargetEnvironmentId},
                  review_round = ${nextReviewRound},
                  claimed_by_thread_id = ${clearLease ? null : existing.claimed_by_thread_id},
                  lease_token = ${clearLease ? null : existing.lease_token},
                  lease_expires_at = ${clearLease ? null : existing.lease_expires_at},
                  review_json = ${clearLease ? null : (existing.review_json ?? null)},
                  updated_at = ${currentIso}
                WHERE project_id = ${input.projectId} AND id = ${existing.id}
                RETURNING *
              `
            : effectiveLeaseToken !== undefined
              ? yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    title = ${nextTitle},
                    description = ${nextDescription},
                    status = ${nextStatus},
                    priority = ${nextPriority},
                    labels_json = ${encodeJson(nextLabels)},
                    result_artifact_ids_json = ${encodeJson(nextResultArtifactIds)},
                    linked_pr_url = ${nextLinkedPrUrl},
                    linked_branch = ${nextLinkedBranch},
                    target_environment_id = ${nextTargetEnvironmentId},
                    review_round = ${nextReviewRound},
                    claimed_by_thread_id = ${clearLease ? null : existing.claimed_by_thread_id},
                    lease_token = ${clearLease ? null : existing.lease_token},
                    lease_expires_at = ${clearLease ? null : existing.lease_expires_at},
                    review_json = ${clearLease ? null : (existing.review_json ?? null)},
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND lease_token = ${effectiveLeaseToken}
                    AND (lease_expires_at IS NULL OR lease_expires_at > ${currentIso})
                  RETURNING *
                `
              : yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    title = ${nextTitle},
                    description = ${nextDescription},
                    status = ${nextStatus},
                    priority = ${nextPriority},
                    labels_json = ${encodeJson(nextLabels)},
                    result_artifact_ids_json = ${encodeJson(nextResultArtifactIds)},
                    linked_pr_url = ${nextLinkedPrUrl},
                    linked_branch = ${nextLinkedBranch},
                    target_environment_id = ${nextTargetEnvironmentId},
                    review_round = ${nextReviewRound},
                    claimed_by_thread_id = ${clearLease ? null : existing.claimed_by_thread_id},
                    lease_token = ${clearLease ? null : existing.lease_token},
                    lease_expires_at = ${clearLease ? null : existing.lease_expires_at},
                    review_json = ${clearLease ? null : (existing.review_json ?? null)},
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND (
                      status != 'claimed'
                      OR (lease_expires_at IS NOT NULL AND lease_expires_at <= ${currentIso})
                    )
                  RETURNING *
                `;

          const updatedRow = updatedRows[0];
          if (updatedRow === undefined) {
            return {
              _tag: "claim_lost" as const,
              reason: "task claim changed concurrently before update could be applied",
            };
          }
          const task = yield* hydrateTaskRow(updatedRow);
          return {
            _tag: "updated" as const,
            previousStatus: existing.status,
            task,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.updateTaskTx", cause }),
        ),
      );

    if (outcome._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
    }
    if (outcome._tag === "claim_lost") {
      return yield* new ProjectHubClaimLostError({
        taskId: input.taskId,
        reason: outcome.reason,
      });
    }
    if (outcome._tag === "conflict") {
      return yield* new ProjectHubConflictError({
        entity: "BoardTask",
        id: input.taskId,
        reason: outcome.reason,
      });
    }

    if (outcome.task.status === "blocked" && outcome.previousStatus !== "blocked") {
      yield* emitEvent({ type: "task_blocked", projectId: input.projectId, task: outcome.task });
    }
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return outcome.task;
  });

  const claimTask: ProjectBoardService["Service"]["claimTask"] = Effect.fn(
    "ProjectBoardService.claimTask",
  )(function* (input) {
    const leaseMs = clampLeaseMs(input.leaseMs);
    const nowMs = yield* nowEpochMs;
    const currentIso = isoFromEpochMs(nowMs);
    const leaseExpiresAt = isoFromEpochMs(nowMs + leaseMs);
    const leaseToken = yield* nextUuid();
    const claimedByThreadId = input.claimedByThreadId ?? null;
    const claimedByEnvironmentId = input.claimedByEnvironmentId ?? null;
    const localEnvironmentId = input.localEnvironmentId ?? null;
    const isRemoteClaimer =
      claimedByEnvironmentId !== null &&
      (localEnvironmentId === null || claimedByEnvironmentId !== localEnvironmentId);

    const environmentMatchesTask = (taskTargetEnv: string | null): boolean => {
      if (taskTargetEnv === null) return true;
      if (claimedByEnvironmentId !== null) {
        return taskTargetEnv === claimedByEnvironmentId;
      }
      if (localEnvironmentId !== null) {
        return taskTargetEnv === localEnvironmentId;
      }
      return true;
    };

    const claimed = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          let target: TaskRow | undefined;
          if (input.taskId !== undefined) {
            const rows = yield* db.sql<TaskRow>`
              SELECT * FROM hub_tasks
              WHERE project_id = ${input.projectId} AND id = ${input.taskId}
              LIMIT 1
            `;
            target = rows[0];
            if (target === undefined) {
              return { _tag: "not_found" as const };
            }
            if (target.status !== "ready") {
              let reason: string;
              if (target.status === "waiting") {
                const unfinishedDeps = yield* db.sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM hub_task_deps d
                  INNER JOIN hub_tasks parent ON parent.id = d.depends_on_task_id
                  WHERE d.task_id = ${target.id} AND parent.status != 'completed'
                `;
                reason =
                  Number(unfinishedDeps[0]?.count ?? 0) > 0
                    ? "task is 'waiting' on unfinished dependencies and cannot be claimed (complete its dependsOn tasks first)"
                    : "task is 'waiting' and cannot be claimed (only 'ready' tasks can be claimed; have the Coordinator move it to 'ready' with `update_task`)";
              } else if (target.status === "claimed" && decodeReview(target) !== null) {
                reason =
                  "task is in review ('claimed' with an active review delivery) and cannot be claimed; only the original deliverer or Coordinator can update its delivery with `complete_task`, or the Coordinator can reopen it to 'ready' with `update_task` (other workers should work unclaimed and report their branch/commit to the Coordinator)";
              } else if (target.status === "claimed") {
                reason =
                  "task is 'claimed' and cannot be claimed (wait for the lease to expire or have the owner or Coordinator release it)";
              } else {
                reason = `task is '${target.status}' and cannot be claimed (only 'ready' tasks can be claimed; move it to 'ready' with \`update_task\` if reopening)`;
              }
              return {
                _tag: "conflict" as const,
                reason,
              };
            }
            if (!environmentMatchesTask(target.target_environment_id)) {
              return {
                _tag: "conflict" as const,
                reason: `task is assigned to environment '${target.target_environment_id}' and cannot be claimed from '${claimedByEnvironmentId ?? localEnvironmentId ?? "unknown"}'`,
              };
            }
          } else {
            const rows = yield* db.sql<TaskRow>`
              SELECT * FROM hub_tasks
              WHERE project_id = ${input.projectId} AND status = 'ready'
              ORDER BY priority ASC, seq ASC
            `;
            const requiredLabels = input.labels ?? [];
            target = rows.find((candidate) => {
              if (!environmentMatchesTask(candidate.target_environment_id)) return false;
              if (requiredLabels.length === 0) return true;
              const candidateLabels = decodeJson<ReadonlyArray<string>>(candidate.labels_json);
              return requiredLabels.every((label) => candidateLabels.includes(label));
            });
            if (target === undefined) {
              return { _tag: "none" as const };
            }
          }

          const boundTargetEnvironmentId =
            target.target_environment_id ?? (isRemoteClaimer ? claimedByEnvironmentId : null);

          const updatedRows = yield* db.sql<TaskRow>`
            UPDATE hub_tasks SET
              status = 'claimed',
              claimed_by_thread_id = ${claimedByThreadId},
              target_environment_id = ${boundTargetEnvironmentId},
              lease_token = ${leaseToken},
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${currentIso}
            WHERE id = ${target.id} AND status = 'ready'
            RETURNING *
          `;
          const row = updatedRows[0];
          if (row === undefined) {
            return {
              _tag: "conflict" as const,
              reason: "task is 'claimed' and cannot be claimed",
            };
          }
          const task = yield* hydrateTaskRow(row);
          return { _tag: "claimed" as const, task };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.claimTaskTx", cause }),
        ),
      );

    if (claimed._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId ?? "" });
    }
    if (claimed._tag === "conflict") {
      return yield* new ProjectHubConflictError({
        entity: "BoardTask",
        id: input.taskId ?? "",
        reason: claimed.reason,
      });
    }
    if (claimed._tag === "none") {
      return null;
    }

    yield* trackBoardRemoteThread({
      projectId: input.projectId,
      remoteEnvironmentId: claimed.task.targetEnvironmentId ?? null,
      remoteThreadId: claimed.task.claimedByThreadId,
      boardTaskId: claimed.task.id,
      title: claimed.task.title,
      lastStatus: "working",
      localEnvironmentId,
    });
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    yield* recordBoardAnalytics("project_hub.board.task_event", { action: "claimed" });
    return {
      task: claimed.task,
      leaseToken,
      leaseExpiresAt,
    };
  });

  const renewLease: ProjectBoardService["Service"]["renewLease"] = Effect.fn(
    "ProjectBoardService.renewLease",
  )(function* (input) {
    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const rows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return { _tag: "not_found" as const };
          }
          if (existing.status !== "claimed") {
            return {
              _tag: "claim_lost" as const,
              reason: `task status is '${existing.status}', not 'claimed'`,
            };
          }
          const review = decodeReview(existing);
          if (review !== null) {
            return {
              _tag: "claim_lost" as const,
              reason: `task is in review on '${review.branch}' with no active lease to renew`,
            };
          }
          const leaseResolution = resolveActiveLeaseToken(existing, input, nowMs);
          if (!leaseResolution.ok) {
            return { _tag: "claim_lost" as const, reason: leaseResolution.reason };
          }
          const effectiveLeaseToken = leaseResolution.leaseToken;
          const leaseExpiresAt = isoFromEpochMs(nowMs + clampLeaseMs(input.leaseMs));
          const updatedRows = yield* db.sql<TaskRow>`
            UPDATE hub_tasks SET
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${currentIso}
            WHERE project_id = ${input.projectId}
              AND id = ${existing.id}
              AND status = 'claimed'
              AND lease_token = ${effectiveLeaseToken}
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at > ${currentIso}
            RETURNING *
          `;
          const updatedRow = updatedRows[0];
          if (updatedRow === undefined) {
            return {
              _tag: "claim_lost" as const,
              reason: "task claim changed concurrently before renewal could be applied",
            };
          }
          const task = yield* hydrateTaskRow(updatedRow);
          return {
            _tag: "renewed" as const,
            task,
            leaseToken: effectiveLeaseToken,
            leaseExpiresAt,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.renewLeaseTx", cause }),
        ),
      );

    if (outcome._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
    }
    if (outcome._tag === "claim_lost") {
      return yield* new ProjectHubClaimLostError({
        taskId: input.taskId,
        reason: outcome.reason,
      });
    }
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return {
      task: outcome.task,
      leaseToken: outcome.leaseToken,
      leaseExpiresAt: outcome.leaseExpiresAt,
    };
  });

  const releaseLease: ProjectBoardService["Service"]["releaseLease"] = Effect.fn(
    "ProjectBoardService.releaseLease",
  )(function* (input) {
    const force = input.force === true;
    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const rows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return { _tag: "not_found" as const };
          }
          const review = decodeReview(existing);
          if (review !== null) {
            return {
              _tag: "conflict" as const,
              reason: `task is in review on '${review.branch}' with no lease to release; reopen it instead`,
            };
          }
          let effectiveLeaseToken = input.leaseToken;
          if (!force && (existing.status === "claimed" || input.leaseToken !== undefined)) {
            const leaseResolution = resolveActiveLeaseToken(existing, input, nowMs);
            if (!leaseResolution.ok) {
              return { _tag: "claim_lost" as const, reason: leaseResolution.reason };
            }
            effectiveLeaseToken = leaseResolution.leaseToken;
          }
          const updatedRows = force
            ? yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  status = 'ready',
                  claimed_by_thread_id = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  review_json = NULL,
                  updated_at = ${currentIso}
                WHERE project_id = ${input.projectId} AND id = ${existing.id}
                RETURNING *
              `
            : effectiveLeaseToken !== undefined
              ? yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = 'ready',
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = NULL,
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status = 'claimed'
                    AND lease_token = ${effectiveLeaseToken}
                    AND lease_expires_at IS NOT NULL
                    AND lease_expires_at > ${currentIso}
                  RETURNING *
                `
              : yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = 'ready',
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = NULL,
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status != 'claimed'
                  RETURNING *
                `;
          const updatedRow = updatedRows[0];
          if (updatedRow === undefined) {
            return {
              _tag: "claim_lost" as const,
              reason: "task claim changed concurrently before release could be applied",
            };
          }
          const task = yield* hydrateTaskRow(updatedRow);
          return { _tag: "released" as const, task };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.releaseLeaseTx", cause }),
        ),
      );

    if (outcome._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
    }
    if (outcome._tag === "claim_lost") {
      return yield* new ProjectHubClaimLostError({
        taskId: input.taskId,
        reason: outcome.reason,
      });
    }
    if (outcome._tag === "conflict") {
      return yield* new ProjectHubConflictError({
        entity: "BoardTask",
        id: input.taskId,
        reason: outcome.reason,
      });
    }
    yield* emitEvent({ type: "task_ready", projectId: input.projectId, task: outcome.task });
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return outcome.task;
  });

  const completeTask: ProjectBoardService["Service"]["completeTask"] = Effect.fn(
    "ProjectBoardService.completeTask",
  )(function* (input) {
    const force = input.force === true;
    const normalizedHeadSha =
      input.headSha === undefined ? undefined : normalizeHeadSha(input.headSha);
    if (input.headSha !== undefined && normalizedHeadSha === null) {
      return yield* new ProjectHubValidationError({
        field: "headSha",
        reason: "must be 7-64 hexadecimal characters",
      });
    }
    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const rows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return { _tag: "not_found" as const };
          }
          const resultSummary = input.resultSummary ?? existing.result_summary;
          const resultArtifactIds =
            input.resultArtifactIds === undefined
              ? decodeJson<ReadonlyArray<string>>(existing.result_artifact_ids_json)
              : Array.from(new Set(input.resultArtifactIds));
          const linkedPrUrl =
            input.linkedPrUrl !== undefined ? input.linkedPrUrl : existing.linked_pr_url;
          const dispatchedReviewCount = yield* loadDispatchedReviewCount(
            input.projectId,
            existing.id,
          );
          const nextReviewRound = Math.max(
            input.reviewRound !== undefined
              ? normalizeReviewRound(input.reviewRound)
              : normalizeReviewRound(existing.review_round),
            dispatchedReviewCount,
          );
          const currentReview = decodeReview(existing);

          if (existing.status === "claimed" && currentReview !== null && input.land === undefined) {
            const isDeliveringThread =
              currentReview.deliveredByThreadId != null &&
              currentReview.deliveredByEnvironmentId != null &&
              input.actorThreadId != null &&
              input.actorEnvironmentId != null &&
              currentReview.deliveredByThreadId === input.actorThreadId &&
              currentReview.deliveredByEnvironmentId === input.actorEnvironmentId;
            if (!force && !isDeliveringThread) {
              return {
                _tag: "claim_lost" as const,
                reason:
                  "task is in review; only the delivering thread or the local Coordinator can update its delivery",
              };
            }
            if (normalizedHeadSha === undefined) {
              return {
                _tag: "conflict" as const,
                reason: `task is in review on '${currentReview.branch}'; pass deliveryId: "${currentReview.deliveryId}" and headSha to record a new revision, land it with land: true, deliveryId: "${currentReview.deliveryId}", or reopen it`,
              };
            }
            const expectedDeliveryId = input.deliveryId?.trim() ?? "";
            if (expectedDeliveryId.length === 0) {
              return {
                _tag: "conflict" as const,
                reason: `updating an in-review delivery requires deliveryId: "${currentReview.deliveryId}"; fetch the latest task state and pass deliveryId with headSha`,
              };
            }
            if (expectedDeliveryId !== currentReview.deliveryId) {
              return {
                _tag: "conflict" as const,
                reason: `the delivery in review is ${currentReview.deliveryId}, not ${expectedDeliveryId}; fetch the latest task state before updating`,
              };
            }
            if (
              input.linkedBranch !== undefined &&
              (input.linkedBranch?.trim() ?? "") !== currentReview.branch
            ) {
              return {
                _tag: "conflict" as const,
                reason: `task is in review on '${currentReview.branch}'; reopen it to deliver a different branch`,
              };
            }
            const nextReview: ProjectBoardTaskReview = {
              deliveryId: yield* nextUuid(),
              branch: currentReview.branch,
              headSha: normalizedHeadSha,
              deliveredAt: currentIso,
              ...(currentReview.deliveredByThreadId !== undefined
                ? { deliveredByThreadId: currentReview.deliveredByThreadId }
                : input.actorThreadId != null && input.actorEnvironmentId != null
                  ? { deliveredByThreadId: input.actorThreadId }
                  : {}),
              ...(currentReview.deliveredByEnvironmentId !== undefined
                ? { deliveredByEnvironmentId: currentReview.deliveredByEnvironmentId }
                : currentReview.deliveredByThreadId === undefined &&
                    input.actorThreadId != null &&
                    input.actorEnvironmentId != null
                  ? { deliveredByEnvironmentId: input.actorEnvironmentId }
                  : {}),
            };
            const updatedRows = yield* db.sql<TaskRow>`
              UPDATE hub_tasks SET
                status = 'claimed',
                claimed_by_thread_id = NULL,
                lease_token = NULL,
                lease_expires_at = NULL,
                review_json = ${encodeJson(nextReview)},
                review_round = ${nextReviewRound},
                result_summary = ${resultSummary},
                result_artifact_ids_json = ${encodeJson(resultArtifactIds)},
                linked_pr_url = ${linkedPrUrl},
                linked_branch = ${currentReview.branch},
                updated_at = ${currentIso},
                completed_at = NULL
              WHERE project_id = ${input.projectId}
                AND id = ${existing.id}
                AND status = 'claimed'
                AND review_json = ${existing.review_json}
              RETURNING *
            `;
            const updatedRow = updatedRows[0];
            if (updatedRow === undefined) {
              return {
                _tag: "claim_lost" as const,
                reason:
                  "task review state changed concurrently before delivery update could be applied",
              };
            }
            const task = yield* hydrateTaskRow(updatedRow);
            const trackedEnvId =
              nextReview.deliveredByEnvironmentId ??
              (existing.target_environment_id as EnvironmentId | null) ??
              null;
            return {
              _tag: "delivered" as const,
              task,
              remoteEnvId: nextReview.deliveredByThreadId != null ? trackedEnvId : null,
              remoteThreadId: nextReview.deliveredByThreadId ?? null,
            };
          }

          if (input.land === undefined && input.deliveryId !== undefined) {
            return {
              _tag: "conflict" as const,
              reason: `task is '${existing.status}' with no delivery in review; expected delivery ${input.deliveryId}`,
            };
          }
          if (
            input.land === undefined &&
            existing.status === "completed" &&
            normalizedHeadSha !== undefined
          ) {
            return {
              _tag: "conflict" as const,
              reason:
                "task is already 'completed' with no delivery in review; cannot record a new headSha",
            };
          }
          if (
            input.land !== undefined &&
            (existing.status !== "claimed" || currentReview === null)
          ) {
            return {
              _tag: "conflict" as const,
              reason: `task is '${existing.status}' with no delivery in review; land applies only to a delivered branch`,
            };
          }
          let effectiveLeaseToken = input.leaseToken;
          if (!force && (existing.status === "claimed" || input.leaseToken !== undefined)) {
            if (input.land !== undefined && currentReview !== null) {
              return {
                _tag: "claim_lost" as const,
                reason: `task is in review on '${currentReview.branch}'; only the local Coordinator (omit \`leaseToken\`) can land an in-review delivery (post your verified branch/commit for the Coordinator to land)`,
              };
            }
            const leaseResolution = resolveActiveLeaseToken(existing, input, nowMs);
            if (!leaseResolution.ok) {
              return { _tag: "claim_lost" as const, reason: leaseResolution.reason };
            }
            effectiveLeaseToken = leaseResolution.leaseToken;
          }
          if (input.land !== undefined && currentReview !== null) {
            const mismatch = landIntentMismatch(currentReview, input.land);
            if (mismatch !== null) {
              return { _tag: "conflict" as const, reason: mismatch };
            }
            if (
              input.linkedBranch !== undefined &&
              (input.linkedBranch?.trim() ?? "") !== currentReview.branch
            ) {
              return {
                _tag: "conflict" as const,
                reason: `landing records the reviewed branch '${currentReview.branch}'; reopen the task to deliver a different branch`,
              };
            }
          }
          const linkedBranch =
            currentReview !== null
              ? currentReview.branch
              : input.linkedBranch !== undefined
                ? input.linkedBranch
                : existing.linked_branch;
          // Keep repo:branch intact so a same-named branch in another repo cannot land this delivery.
          const deliveredBranch =
            input.land === undefined && existing.status !== "completed"
              ? (linkedBranch?.trim() ?? "")
              : "";
          const deliveredByThreadId =
            (existing.claimed_by_thread_id as ThreadId | null) ?? input.actorThreadId ?? null;
          const deliveredByEnvironmentId =
            deliveredByThreadId === null
              ? null
              : existing.claimed_by_thread_id !== null
                ? ((existing.target_environment_id as EnvironmentId | null) ??
                  input.actorEnvironmentId ??
                  null)
                : (input.actorEnvironmentId ??
                  (existing.target_environment_id as EnvironmentId | null) ??
                  null);
          const review: ProjectBoardTaskReview | null =
            deliveredBranch === ""
              ? null
              : {
                  deliveryId: yield* nextUuid(),
                  branch: deliveredBranch,
                  headSha: normalizedHeadSha ?? null,
                  deliveredAt: currentIso,
                  ...(deliveredByThreadId === null ? {} : { deliveredByThreadId }),
                  ...(deliveredByEnvironmentId === null ? {} : { deliveredByEnvironmentId }),
                };
          const nextStatus: ProjectBoardTaskStatus = review === null ? "completed" : "claimed";
          const reviewJson = review === null ? null : encodeJson(review);
          const completedAt = review === null ? currentIso : null;

          const updatedRows = force
            ? yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  status = ${nextStatus},
                  claimed_by_thread_id = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  review_json = ${reviewJson},
                  review_round = ${nextReviewRound},
                  result_summary = ${resultSummary},
                  result_artifact_ids_json = ${encodeJson(resultArtifactIds)},
                  linked_pr_url = ${linkedPrUrl},
                  linked_branch = ${linkedBranch},
                  updated_at = ${currentIso},
                  completed_at = ${completedAt}
                WHERE project_id = ${input.projectId} AND id = ${existing.id}
                RETURNING *
              `
            : effectiveLeaseToken !== undefined
              ? yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = ${nextStatus},
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = ${reviewJson},
                    review_round = ${nextReviewRound},
                    result_summary = ${resultSummary},
                    result_artifact_ids_json = ${encodeJson(resultArtifactIds)},
                    linked_pr_url = ${linkedPrUrl},
                    linked_branch = ${linkedBranch},
                    updated_at = ${currentIso},
                    completed_at = ${completedAt}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status = 'claimed'
                    AND lease_token = ${effectiveLeaseToken}
                    AND lease_expires_at IS NOT NULL
                    AND lease_expires_at > ${currentIso}
                  RETURNING *
                `
              : yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = ${nextStatus},
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = ${reviewJson},
                    review_round = ${nextReviewRound},
                    result_summary = ${resultSummary},
                    result_artifact_ids_json = ${encodeJson(resultArtifactIds)},
                    linked_pr_url = ${linkedPrUrl},
                    linked_branch = ${linkedBranch},
                    updated_at = ${currentIso},
                    completed_at = ${completedAt}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status != 'claimed'
                  RETURNING *
                `;
          const updatedRow = updatedRows[0];
          if (updatedRow === undefined) {
            return {
              _tag: "claim_lost" as const,
              reason: "task claim changed concurrently before completion could be applied",
            };
          }

          if (review !== null) {
            const task = yield* hydrateTaskRow(updatedRow);
            return {
              _tag: "delivered" as const,
              task,
              remoteEnvId: deliveredByThreadId !== null ? deliveredByEnvironmentId : null,
              remoteThreadId: deliveredByThreadId,
            };
          }

          const dependentRows = yield* db.sql<{ readonly task_id: string }>`
            SELECT d.task_id
            FROM hub_task_deps d
            INNER JOIN hub_tasks t ON t.id = d.task_id
            WHERE d.depends_on_task_id = ${existing.id} AND t.status = 'waiting'
          `;
          const promoted: string[] = [];
          for (const dep of dependentRows) {
            const remaining = yield* db.sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM hub_task_deps d
              INNER JOIN hub_tasks parent ON parent.id = d.depends_on_task_id
              WHERE d.task_id = ${dep.task_id} AND parent.status != 'completed'
            `;
            if (Number(remaining[0]?.count ?? 0) === 0) {
              yield* db.sql`
                UPDATE hub_tasks SET status = 'ready', updated_at = ${currentIso}
                WHERE id = ${dep.task_id} AND status = 'waiting'
              `;
              promoted.push(dep.task_id);
            }
          }
          const task = yield* hydrateTaskRow(updatedRow);
          const completedRemoteRef =
            existing.claimed_by_thread_id !== null
              ? {
                  remoteThreadId: existing.claimed_by_thread_id as ThreadId,
                  remoteEnvId:
                    (existing.target_environment_id as EnvironmentId | null) ??
                    (input.actorThreadId === existing.claimed_by_thread_id
                      ? (input.actorEnvironmentId ?? null)
                      : null),
                }
              : currentReview?.deliveredByThreadId != null
                ? {
                    remoteThreadId: currentReview.deliveredByThreadId,
                    remoteEnvId:
                      currentReview.deliveredByEnvironmentId ??
                      (existing.target_environment_id as EnvironmentId | null) ??
                      null,
                  }
                : input.actorThreadId != null && input.actorEnvironmentId != null
                  ? {
                      remoteThreadId: input.actorThreadId,
                      remoteEnvId: input.actorEnvironmentId,
                    }
                  : { remoteThreadId: null, remoteEnvId: null };
          return {
            _tag: "completed" as const,
            task,
            unblockedIds: promoted,
            hadDelivery: currentReview !== null,
            previousStatus: existing.status,
            ...completedRemoteRef,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.completeTaskTx", cause }),
        ),
      );

    if (outcome._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
    }
    if (outcome._tag === "claim_lost") {
      return yield* new ProjectHubClaimLostError({
        taskId: input.taskId,
        reason: outcome.reason,
      });
    }
    if (outcome._tag === "conflict") {
      return yield* new ProjectHubConflictError({
        entity: "BoardTask",
        id: input.taskId,
        reason: outcome.reason,
      });
    }
    if (outcome._tag === "delivered") {
      yield* trackBoardRemoteThread({
        projectId: input.projectId,
        remoteEnvironmentId: outcome.remoteEnvId,
        remoteThreadId: outcome.remoteThreadId,
        boardTaskId: outcome.task.id,
        title: outcome.task.title,
        lastStatus: "idle",
        localEnvironmentId: input.localEnvironmentId,
      });
      yield* emitEvent({ type: "task_delivered", projectId: input.projectId, task: outcome.task });
      yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
      yield* recordBoardAnalytics("project_hub.board.task_event", {
        action: "delivered",
        hasDelivery: true,
        landed: false,
      });
      return { task: outcome.task, unblockedTasks: [] };
    }

    const unblockedTasks = yield* Effect.forEach(outcome.unblockedIds, (id) =>
      getTask(input.projectId, id),
    );

    yield* trackBoardRemoteThread({
      projectId: input.projectId,
      remoteEnvironmentId: outcome.remoteEnvId,
      remoteThreadId: outcome.remoteThreadId,
      boardTaskId: outcome.task.id,
      title: outcome.task.title,
      lastStatus: "completed",
      localEnvironmentId: input.localEnvironmentId,
    });
    yield* emitEvent({
      type: "task_completed",
      projectId: input.projectId,
      task: outcome.task,
      unblockedTasks,
    });
    for (const unblocked of unblockedTasks) {
      yield* emitEvent({ type: "task_ready", projectId: input.projectId, task: unblocked });
    }
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    if (outcome.previousStatus !== "completed") {
      const landed = input.land !== undefined && outcome.hadDelivery;
      yield* recordBoardAnalytics("project_hub.board.task_event", {
        action: "completed",
        hasDelivery: outcome.hadDelivery,
        landed,
      });
      if (landed) {
        yield* recordBoardAnalytics("project_hub.worker.delivery_landed", {
          outcome: "landed",
          reviewRoundBucket: bucketAnalyticsReviewRound(outcome.task.reviewRound),
          hasPrUrl: outcome.task.linkedPrUrl !== null,
        });
      }
    }

    return { task: outcome.task, unblockedTasks };
  });

  const failTask: ProjectBoardService["Service"]["failTask"] = Effect.fn(
    "ProjectBoardService.failTask",
  )(function* (input) {
    const force = input.force === true;
    const nextStatus: ProjectBoardTaskStatus = input.blocked === true ? "blocked" : "failed";
    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const rows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId} AND id = ${input.taskId}
            LIMIT 1
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return { _tag: "not_found" as const };
          }
          let effectiveLeaseToken = input.leaseToken;
          if (!force && (existing.status === "claimed" || input.leaseToken !== undefined)) {
            const leaseResolution = resolveActiveLeaseToken(existing, input, nowMs);
            if (!leaseResolution.ok) {
              return { _tag: "claim_lost" as const, reason: leaseResolution.reason };
            }
            effectiveLeaseToken = leaseResolution.leaseToken;
          }
          const resultSummary = input.resultSummary ?? existing.result_summary;
          const updatedRows = force
            ? yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  status = ${nextStatus},
                  claimed_by_thread_id = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  review_json = NULL,
                  result_summary = ${resultSummary},
                  updated_at = ${currentIso}
                WHERE project_id = ${input.projectId}
                  AND id = ${existing.id}
                  AND (
                    ${input.onlyIfOpen === true ? 1 : 0} = 0
                    OR (status NOT IN ('completed', 'failed', 'canceled') AND review_json IS NULL)
                  )
                RETURNING *
              `
            : effectiveLeaseToken !== undefined
              ? yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = ${nextStatus},
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = NULL,
                    result_summary = ${resultSummary},
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status = 'claimed'
                    AND lease_token = ${effectiveLeaseToken}
                    AND lease_expires_at IS NOT NULL
                    AND lease_expires_at > ${currentIso}
                  RETURNING *
                `
              : yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    status = ${nextStatus},
                    claimed_by_thread_id = NULL,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    review_json = NULL,
                    result_summary = ${resultSummary},
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId}
                    AND id = ${existing.id}
                    AND status != 'claimed'
                  RETURNING *
                `;
          const updatedRow = updatedRows[0];
          if (updatedRow === undefined) {
            return {
              _tag: "claim_lost" as const,
              reason: "task claim changed concurrently before failure update could be applied",
            };
          }
          const task = yield* hydrateTaskRow(updatedRow);
          return { _tag: "failed" as const, task };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.failTaskTx", cause }),
        ),
      );

    if (outcome._tag === "not_found") {
      return yield* new ProjectHubNotFoundError({ entity: "BoardTask", id: input.taskId });
    }
    if (outcome._tag === "claim_lost") {
      return yield* new ProjectHubClaimLostError({
        taskId: input.taskId,
        reason: outcome.reason,
      });
    }
    yield* emitEvent({
      type: nextStatus === "blocked" ? "task_blocked" : "task_failed",
      projectId: input.projectId,
      task: outcome.task,
    });
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    yield* recordBoardAnalytics("project_hub.board.task_event", { action: "failed" });
    return outcome.task;
  });

  const listLeasesExpiringBefore: ProjectBoardService["Service"]["listLeasesExpiringBefore"] =
    Effect.fn("ProjectBoardService.listLeasesExpiringBefore")(
      function* (cutoffIso, notExpiredAsOfIso) {
        const floorMs =
          notExpiredAsOfIso !== undefined
            ? (parseIsoEpochMs(notExpiredAsOfIso) ?? (yield* nowEpochMs))
            : yield* nowEpochMs;
        const floorIso = isoFromEpochMs(floorMs);
        const parsedCutoffMs = parseIsoEpochMs(cutoffIso);
        const normalizedCutoffIso =
          parsedCutoffMs !== null ? isoFromEpochMs(parsedCutoffMs) : cutoffIso;
        const rows = yield* db.sql<TaskRow>`
        SELECT * FROM hub_tasks
        WHERE status = 'claimed'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at > ${floorIso}
          AND lease_expires_at <= ${normalizedCutoffIso}
        ORDER BY lease_expires_at ASC
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "board.listLeasesExpiringBefore", cause }),
          ),
        );
        const depsMap = yield* loadDepsMap(rows.map((row) => row.id)).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "board.listLeasesExpiringBefore.deps",
                cause,
              }),
          ),
        );
        return rows.map((row) => decodeTask(row, depsMap.get(row.id) ?? []));
      },
    );

  const heartbeatLease: ProjectBoardService["Service"]["heartbeatLease"] = Effect.fn(
    "ProjectBoardService.heartbeatLease",
  )(function* (input) {
    const expectedExpiresMs = parseIsoEpochMs(input.expectedLeaseExpiresAt);
    if (expectedExpiresMs === null) {
      return null;
    }

    // Evaluate live time inside the writer transaction so shell-lookup or lock wait
    // cannot revive a lease that expired before the write commits.
    const updatedRow = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs =
            input.nowIso !== undefined
              ? (parseIsoEpochMs(input.nowIso) ?? (yield* nowEpochMs))
              : yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const nextExpiresMs = nowMs + clampLeaseMs(input.leaseMs);
          if (expectedExpiresMs <= nowMs || nextExpiresMs <= expectedExpiresMs) {
            return undefined;
          }
          const nextLeaseExpiresAt = isoFromEpochMs(nextExpiresMs);

          const updatedRows = yield* db.sql<TaskRow>`
            UPDATE hub_tasks SET
              lease_expires_at = ${nextLeaseExpiresAt},
              updated_at = ${currentIso}
            WHERE project_id = ${input.projectId}
              AND id = ${input.taskId}
              AND status = 'claimed'
              AND claimed_by_thread_id = ${input.expectedThreadId}
              AND lease_expires_at = ${input.expectedLeaseExpiresAt}
              AND lease_expires_at > ${currentIso}
            RETURNING *
          `;
          return updatedRows[0];
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.heartbeatLease.save", cause }),
        ),
      );
    if (updatedRow === undefined) {
      return null;
    }
    const task = yield* hydrateTaskRow(updatedRow).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.heartbeatLease.hydrate", cause }),
      ),
    );
    yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    return task;
  });

  const sweepExpiredLeases: ProjectBoardService["Service"]["sweepExpiredLeases"] = Effect.fn(
    "ProjectBoardService.sweepExpiredLeases",
  )(function* (overrideNowIso) {
    const nowMs =
      overrideNowIso !== undefined
        ? (parseIsoEpochMs(overrideNowIso) ?? (yield* nowEpochMs))
        : yield* nowEpochMs;
    const currentIso = isoFromEpochMs(nowMs);
    const expiredRows = yield* db.sql<TaskRow>`
      SELECT * FROM hub_tasks
      WHERE status = 'claimed'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at <= ${currentIso}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "board.sweepExpiredLeases", cause }),
      ),
    );

    const recovered: ProjectBoardTask[] = [];
    for (const row of expiredRows) {
      const previousThreadId = row.claimed_by_thread_id as ThreadId | null;
      const updatedRows = yield* db.sql<TaskRow>`
        UPDATE hub_tasks SET
          status = 'ready',
          claimed_by_thread_id = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = ${currentIso}
        WHERE project_id = ${row.project_id}
          AND id = ${row.id}
          AND status = 'claimed'
          AND lease_token = ${row.lease_token}
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at = ${row.lease_expires_at}
          AND lease_expires_at <= ${currentIso}
        RETURNING *
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "board.sweepExpiredLeases.update", cause }),
        ),
      );
      const updatedRow = updatedRows[0];
      if (updatedRow === undefined) continue;
      const task = yield* hydrateTaskRow(updatedRow).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "board.sweepExpiredLeases.hydrate", cause }),
        ),
      );
      recovered.push(task);

      const postId = yield* nextUuid();
      yield* db.sql`
        INSERT INTO hub_posts (
          id, project_id, channel_id, task_id,
          author_kind, author_thread_id, author_label, kind, body,
          artifact_ids_json, mentions_json, created_at
        ) VALUES (
          ${postId},
          ${task.projectId},
          ${task.channelId},
          ${task.id},
          'system',
          NULL,
          'System',
          'system_event',
          ${`Task #${task.seq} lease expired${previousThreadId ? ` (was claimed by ${previousThreadId})` : ""}; returned to ready queue.`},
          '[]',
          '["coordinator"]',
          ${currentIso}
        )
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "board.sweepExpiredLeases.post", cause }),
        ),
      );

      yield* emitEvent({
        type: "lease_expired",
        projectId: task.projectId,
        task,
        previousThreadId,
      });
      yield* configService.notifyChange({ projectId: task.projectId, area: "board" });
    }
    return recovered;
  });

  const previewGrooming: ProjectBoardService["Service"]["previewGrooming"] = Effect.fn(
    "ProjectBoardService.previewGrooming",
  )(function* (projectId) {
    const tasks = yield* listTasks(projectId);
    const nowMs = yield* nowEpochMs;
    return detectBoardGrooming({ projectId, tasks, nowMs });
  });

  const GROOMING_ACTION_ORDER: Record<ProjectBoardGroomingAction["category"], number> = {
    merge_duplicate_label: 0,
    reprioritize_stale: 1,
    archive_stale_waiting: 2,
    close_stale_parent: 3,
  };

  const OPEN_LABEL_USAGE_STATUSES: ReadonlySet<ProjectBoardTaskStatus> = new Set([
    "waiting",
    "ready",
    "claimed",
    "blocked",
  ]);

  const applyGrooming: ProjectBoardService["Service"]["applyGrooming"] = Effect.fn(
    "ProjectBoardService.applyGrooming",
  )(function* (input) {
    if (input.actions.length > PROJECT_BOARD_GROOMING_MAX_ACTIONS) {
      return yield* new ProjectHubValidationError({
        field: "actions",
        reason: `cannot apply more than ${PROJECT_BOARD_GROOMING_MAX_ACTIONS} grooming actions in one batch`,
      });
    }
    if (input.actions.length === 0) {
      return {
        appliedCount: 0,
        skippedCount: 0,
        appliedSuggestionIds: [],
        skipped: [],
        updatedTaskIds: [],
      };
    }

    const orderedActions = input.actions
      .map((action, index) => ({ action, index }))
      .sort((a, b) => {
        const orderDiff =
          GROOMING_ACTION_ORDER[a.action.category] - GROOMING_ACTION_ORDER[b.action.category];
        return orderDiff !== 0 ? orderDiff : a.index - b.index;
      });

    const outcome = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const nowMs = yield* nowEpochMs;
          const currentIso = isoFromEpochMs(nowMs);
          const allRows = yield* db.sql<TaskRow>`
            SELECT * FROM hub_tasks
            WHERE project_id = ${input.projectId}
          `;
          const allDeps = yield* db.sql<{
            readonly task_id: string;
            readonly depends_on_task_id: string;
          }>`
            SELECT d.task_id, d.depends_on_task_id
            FROM hub_task_deps d
            INNER JOIN hub_tasks t ON t.id = d.task_id
            WHERE t.project_id = ${input.projectId}
          `;
          const depsByTaskId = new Map<string, Array<string>>();
          for (const dep of allDeps) {
            const list = depsByTaskId.get(dep.task_id);
            if (list !== undefined) {
              list.push(dep.depends_on_task_id);
            } else {
              depsByTaskId.set(dep.task_id, [dep.depends_on_task_id]);
            }
          }

          const initialTasks = new Map<string, ProjectBoardTask>();
          const currentTasks = new Map<string, ProjectBoardTask>();
          const currentTasksBySeq = new Map<number, ProjectBoardTask>();
          for (const row of allRows) {
            const task = decodeTask(row, depsByTaskId.get(row.id) ?? []);
            initialTasks.set(task.id, task);
            currentTasks.set(task.id, task);
            currentTasksBySeq.set(task.seq, task);
          }

          const recordUpdatedTask = (row: TaskRow): ProjectBoardTask => {
            const hydrated = decodeTask(row, depsByTaskId.get(row.id) ?? []);
            currentTasks.set(hydrated.id, hydrated);
            currentTasksBySeq.set(hydrated.seq, hydrated);
            return hydrated;
          };

          const seenSuggestionIds = new Set<string>();
          const appliedSuggestionIds: Array<string> = [];
          const skipped: Array<ProjectBoardGroomingSkippedItem> = [];
          const updatedTaskIds = new Set<string>();
          const completedResults: Array<{
            readonly task: ProjectBoardTask;
            readonly unblockedTasks: ReadonlyArray<ProjectBoardTask>;
          }> = [];

          for (const { action } of orderedActions) {
            if (seenSuggestionIds.has(action.suggestionId)) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: "duplicate suggestion in batch",
              });
              continue;
            }
            seenSuggestionIds.add(action.suggestionId);

            if (action.category === "merge_duplicate_label") {
              const fromLabel = action.fromLabel.trim();
              const toLabel = action.toLabel.trim();
              const matchKind = classifyGroomingLabelMerge(fromLabel, toLabel);
              if (
                matchKind === null ||
                fromLabel.length > PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH ||
                toLabel.length > PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH ||
                action.tasks.length === 0 ||
                action.tasks.length > PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS
              ) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: "invalid label merge parameters",
                });
                continue;
              }

              let fromOpenCount = 0;
              let toOpenCount = 0;
              let fromTotalCount = 0;
              let toTotalCount = 0;
              for (const task of currentTasks.values()) {
                const hasFrom = task.labels.includes(fromLabel);
                const hasTo = task.labels.includes(toLabel);
                if (hasFrom) fromTotalCount += 1;
                if (hasTo) toTotalCount += 1;
                if (!OPEN_LABEL_USAGE_STATUSES.has(task.status)) continue;
                if (hasFrom) fromOpenCount += 1;
                if (hasTo) toOpenCount += 1;
              }
              const canonicalDirectionValid =
                matchKind === "exact"
                  ? compareCanonicalGroomingLabelPreference(toLabel, fromLabel, {
                      aOpen: toOpenCount,
                      bOpen: fromOpenCount,
                      aTotal: toTotalCount,
                      bTotal: fromTotalCount,
                    }) < 0
                  : toOpenCount >= Math.max(2, fromOpenCount * 2);
              if (toOpenCount === 0 || !canonicalDirectionValid) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `label "${toLabel}" is no longer eligible as a merge target`,
                });
                continue;
              }

              let staleReason: string | null = null;
              const seenTaskIds = new Set<string>();
              for (const ref of action.tasks) {
                if (seenTaskIds.has(ref.taskId)) {
                  staleReason = `duplicate task ${ref.taskId} in label merge`;
                  break;
                }
                seenTaskIds.add(ref.taskId);
                const initial = initialTasks.get(ref.taskId);
                const current = currentTasks.get(ref.taskId);
                if (initial === undefined || current === undefined) {
                  staleReason = `task ${ref.taskId} no longer exists`;
                  break;
                }
                if (initial.updatedAt !== ref.expectedUpdatedAt) {
                  staleReason = `task #${initial.seq} changed concurrently`;
                  break;
                }
                if (!isTaskMutableByGrooming(current)) {
                  staleReason = `task #${initial.seq} is not eligible for label grooming`;
                  break;
                }
                if (!current.labels.includes(fromLabel)) {
                  staleReason = `task #${initial.seq} no longer has label "${fromLabel}"`;
                  break;
                }
              }
              if (staleReason !== null) {
                skipped.push({ suggestionId: action.suggestionId, reason: staleReason });
                continue;
              }

              for (const ref of action.tasks) {
                const current = currentTasks.get(ref.taskId)!;
                const nextLabels = Array.from(
                  new Set(
                    current.labels
                      .map((label) => (label === fromLabel ? toLabel : label))
                      .map((label) => label.trim())
                      .filter(Boolean),
                  ),
                );
                const updatedRows = yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET
                    labels_json = ${encodeJson(nextLabels)},
                    updated_at = ${currentIso}
                  WHERE project_id = ${input.projectId} AND id = ${ref.taskId}
                  RETURNING *
                `;
                const updatedRow = updatedRows[0];
                if (updatedRow !== undefined) {
                  recordUpdatedTask(updatedRow);
                  updatedTaskIds.add(ref.taskId);
                }
              }
              appliedSuggestionIds.push(action.suggestionId);
              continue;
            }

            if (action.category === "reprioritize_stale") {
              const initial = initialTasks.get(action.taskId);
              const current = currentTasks.get(action.taskId);
              if (initial === undefined || current === undefined) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: "task no longer exists",
                });
                continue;
              }
              if (
                initial.updatedAt !== action.expectedUpdatedAt ||
                initial.status !== action.expectedStatus ||
                current.status !== action.expectedStatus ||
                current.priority !== action.expectedPriority
              ) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `task #${initial.seq} changed concurrently`,
                });
                continue;
              }
              if (
                !isValidGroomingDemotePriority(action.toPriority) ||
                action.toPriority === current.priority
              ) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `invalid reprioritize target priority P${action.toPriority}`,
                });
                continue;
              }
              const closeEligible = evaluateCloseStaleParentCandidate({
                task: current,
                taskById: currentTasks,
                taskBySeq: currentTasksBySeq,
                nowMs,
                stalenessUpdatedAt: initial.updatedAt,
              });
              const eligible =
                closeEligible !== null
                  ? null
                  : evaluateReprioritizeStaleCandidate({
                      task: current,
                      taskById: currentTasks,
                      nowMs,
                      stalenessUpdatedAt: initial.updatedAt,
                    });
              if (eligible === null) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `task #${initial.seq} is no longer eligible for stale reprioritization`,
                });
                continue;
              }

              const updatedRows = yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  priority = ${action.toPriority},
                  updated_at = ${currentIso}
                WHERE project_id = ${input.projectId} AND id = ${action.taskId}
                RETURNING *
              `;
              const updatedRow = updatedRows[0];
              if (updatedRow !== undefined) {
                recordUpdatedTask(updatedRow);
                updatedTaskIds.add(action.taskId);
                appliedSuggestionIds.push(action.suggestionId);
              }
              continue;
            }

            if (action.category === "archive_stale_waiting") {
              if (action.targetStatus !== "canceled") {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: "archive_stale_waiting only supports canceling stale waiting tasks",
                });
                continue;
              }
              const initial = initialTasks.get(action.taskId);
              const current = currentTasks.get(action.taskId);
              if (initial === undefined || current === undefined) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: "task no longer exists",
                });
                continue;
              }
              if (
                initial.updatedAt !== action.expectedUpdatedAt ||
                initial.status !== "waiting" ||
                current.status !== "waiting"
              ) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `task #${initial.seq} changed concurrently`,
                });
                continue;
              }
              const closeEligible = evaluateCloseStaleParentCandidate({
                task: current,
                taskById: currentTasks,
                taskBySeq: currentTasksBySeq,
                nowMs,
                stalenessUpdatedAt: initial.updatedAt,
              });
              const eligible =
                closeEligible !== null
                  ? null
                  : evaluateArchiveStaleWaitingCandidate({
                      task: current,
                      taskById: currentTasks,
                      nowMs,
                      stalenessUpdatedAt: initial.updatedAt,
                    });
              if (eligible === null) {
                skipped.push({
                  suggestionId: action.suggestionId,
                  reason: `task #${initial.seq} is no longer eligible to archive as stale waiting`,
                });
                continue;
              }

              const updatedRows = yield* db.sql<TaskRow>`
                UPDATE hub_tasks SET
                  status = 'canceled',
                  claimed_by_thread_id = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  review_json = NULL,
                  updated_at = ${currentIso}
                WHERE project_id = ${input.projectId} AND id = ${action.taskId}
                RETURNING *
              `;
              const updatedRow = updatedRows[0];
              if (updatedRow !== undefined) {
                recordUpdatedTask(updatedRow);
                updatedTaskIds.add(action.taskId);
                appliedSuggestionIds.push(action.suggestionId);
              }
              continue;
            }

            // close_stale_parent
            const initial = initialTasks.get(action.taskId);
            const current = currentTasks.get(action.taskId);
            if (initial === undefined || current === undefined) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: "task no longer exists",
              });
              continue;
            }
            if (
              initial.updatedAt !== action.expectedUpdatedAt ||
              initial.status !== action.expectedStatus ||
              current.status !== action.expectedStatus
            ) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: `task #${initial.seq} changed concurrently`,
              });
              continue;
            }
            if (
              action.expectedCompletedTaskIds.length === 0 ||
              action.expectedCompletedTaskIds.length > PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS
            ) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: "no completed child tasks specified",
              });
              continue;
            }
            const evaluatedParent = evaluateCloseStaleParentCandidate({
              task: current,
              taskById: currentTasks,
              taskBySeq: currentTasksBySeq,
              nowMs,
              stalenessUpdatedAt: initial.updatedAt,
            });
            if (evaluatedParent === null) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: `task #${initial.seq} is not eligible to close as a stale parent`,
              });
              continue;
            }
            const requiredChildIds = new Set(
              evaluatedParent.completedChildren.map((child) => child.id),
            );
            const suppliedChildIds = new Set(action.expectedCompletedTaskIds);
            const childrenMatch =
              requiredChildIds.size === suppliedChildIds.size &&
              Array.from(requiredChildIds).every((childId) => suppliedChildIds.has(childId));
            if (!childrenMatch) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: `child tasks of #${initial.seq} no longer match preview preconditions`,
              });
              continue;
            }

            const updatedRows = yield* db.sql<TaskRow>`
              UPDATE hub_tasks SET
                status = 'completed',
                claimed_by_thread_id = NULL,
                lease_token = NULL,
                lease_expires_at = NULL,
                review_json = NULL,
                completed_at = ${currentIso},
                updated_at = ${currentIso}
              WHERE project_id = ${input.projectId} AND id = ${action.taskId}
              RETURNING *
            `;
            const updatedRow = updatedRows[0];
            if (updatedRow === undefined) {
              skipped.push({
                suggestionId: action.suggestionId,
                reason: `task #${initial.seq} could not be updated`,
              });
              continue;
            }
            const completedTask = recordUpdatedTask(updatedRow);
            updatedTaskIds.add(action.taskId);

            const dependentRows = yield* db.sql<{ readonly task_id: string }>`
              SELECT d.task_id
              FROM hub_task_deps d
              INNER JOIN hub_tasks t ON t.id = d.task_id
              WHERE d.depends_on_task_id = ${action.taskId} AND t.status = 'waiting'
            `;
            const unblockedTasks: Array<ProjectBoardTask> = [];
            for (const dep of dependentRows) {
              const remaining = yield* db.sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM hub_task_deps d
                INNER JOIN hub_tasks parent ON parent.id = d.depends_on_task_id
                WHERE d.task_id = ${dep.task_id} AND parent.status != 'completed'
              `;
              if (Number(remaining[0]?.count ?? 0) === 0) {
                const promotedRows = yield* db.sql<TaskRow>`
                  UPDATE hub_tasks SET status = 'ready', updated_at = ${currentIso}
                  WHERE id = ${dep.task_id} AND status = 'waiting'
                  RETURNING *
                `;
                const promotedRow = promotedRows[0];
                if (promotedRow !== undefined) {
                  updatedTaskIds.add(dep.task_id);
                  unblockedTasks.push(recordUpdatedTask(promotedRow));
                }
              }
            }

            completedResults.push({
              task: completedTask,
              unblockedTasks,
            });
            appliedSuggestionIds.push(action.suggestionId);
          }

          return {
            appliedSuggestionIds,
            skipped,
            updatedTaskIds: Array.from(updatedTaskIds),
            completedResults,
          };
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "board.applyGroomingTx", cause }),
        ),
      );

    if (outcome.appliedSuggestionIds.length > 0) {
      for (const completed of outcome.completedResults) {
        yield* emitEvent({
          type: "task_completed",
          projectId: input.projectId,
          task: completed.task,
          unblockedTasks: completed.unblockedTasks,
        });
        for (const unblocked of completed.unblockedTasks) {
          yield* emitEvent({
            type: "task_ready",
            projectId: input.projectId,
            task: unblocked,
          });
        }
      }
      yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
    }

    return {
      appliedCount: outcome.appliedSuggestionIds.length,
      skippedCount: outcome.skipped.length,
      appliedSuggestionIds: outcome.appliedSuggestionIds,
      skipped: outcome.skipped,
      updatedTaskIds: outcome.updatedTaskIds,
    };
  });

  const notifyPostCreated: ProjectBoardService["Service"]["notifyPostCreated"] = (post) =>
    emitEvent({ type: "post_created", projectId: post.projectId, post }).pipe(
      Effect.andThen(configService.notifyChange({ projectId: post.projectId, area: "board" })),
    );

  return ProjectBoardService.of({
    events: Stream.fromPubSub(eventPubSub),
    notifyPostCreated,
    seedDefaultChannels,
    listChannels,
    createChannel,
    post,
    listPosts,
    listPostsPage,
    getPost,
    createTask,
    listTasks,
    listTasksPage,
    getTask,
    getTaskBySeq,
    updateTask,
    claimTask,
    renewLease,
    releaseLease,
    completeTask,
    failTask,
    listLeasesExpiringBefore,
    heartbeatLease,
    sweepExpiredLeases,
    previewGrooming,
    applyGrooming,
  });
});

export const layer = Layer.effect(ProjectBoardService, make);
