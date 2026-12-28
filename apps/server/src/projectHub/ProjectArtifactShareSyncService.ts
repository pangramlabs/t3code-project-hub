import {
  MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT,
  type ProjectHubArtifactShareModerateCommentInput,
  type ProjectHubArtifactShareModerateCommentResult,
  type ProjectHubArtifactShareSyncCommentsInput,
  type ProjectHubArtifactShareSyncCommentsResult,
} from "@t3tools/contracts/artifactShares";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isValidArtifactCommentAnchor,
  type ProjectArtifactCommentAnchorKind,
  type ProjectArtifactCommentThread,
} from "@t3tools/contracts/projectHub";
import {
  RelayShareSyncHintProofPayload,
  type RelayServerShareComment,
  type RelayShareSyncHintRequest,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_SHARE_SYNC_HINT_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StateOwnership from "../environment/StateOwnership.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import {
  ArtifactShareRelayError,
  ArtifactShareRelayTransport,
} from "./ProjectArtifactShareService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import { encodeJson, makeUuidGenerator, nowIso } from "./projectHubUtils.ts";

const GLOBAL_CURSOR_KEY = "global";
const MAX_PULL_PAGES_PER_SYNC = 50;
const ACTIVE_SHARE_POLL_INTERVAL = "60 seconds";
const MAX_SYNC_HINT_PROOF_AGE = "5 minutes";
const DELETED_COMMENT_PLACEHOLDER = "[Deleted comment]";

export type ProjectArtifactShareSyncServiceError =
  | ProjectHubNotEnabledError
  | ProjectHubNotFoundError
  | ProjectHubValidationError
  | ProjectHubStorageError;

interface LocalShareLookupRow {
  readonly artifact_id: string;
  readonly project_id: string;
  readonly share_id: string;
  readonly notify_mode: string;
  readonly last_comment_sync_seq: number;
  readonly artifact_title: string;
  readonly artifact_kind: string;
}

interface ExistingMapRow {
  readonly cloud_comment_id: string;
  readonly local_anchor_id: string | null;
  readonly local_post_id: string | null;
  readonly share_id: string;
  readonly project_id: string;
  readonly artifact_id: string;
  readonly origin: string;
  readonly relay_seq: number;
  readonly hidden_at: string | null;
  readonly hidden_by: string | null;
  readonly deleted_at: string | null;
}

interface NewExternalSummary {
  readonly projectId: ProjectId;
  readonly artifactId: string;
  readonly shareId: string;
  readonly artifactTitle: string;
  readonly notifyMode: string;
  readonly authors: Set<string>;
  count: number;
}

const decodeTextOption = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

const mapRelaySyncError = (error: ArtifactShareRelayError): ProjectHubValidationError =>
  new ProjectHubValidationError({
    field: "share",
    reason: error.message,
  });

const sanitizeOutboxAuthorLabel = (raw: string): string => {
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0 || collapsed.includes("@")) {
    return "External reviewer";
  }
  return collapsed.length <= 64 ? collapsed : `${collapsed.slice(0, 63)}…`;
};

const isStaleExternalEvent = (
  existing: Pick<ExistingMapRow, "relay_seq" | "deleted_at">,
  incoming: Pick<RelayServerShareComment, "seq" | "deletedAt">,
): boolean =>
  Number(existing.relay_seq) >= incoming.seq ||
  (existing.deleted_at !== null && incoming.deletedAt === null);

export interface SyncHintVerificationResult {
  readonly accepted: boolean;
  readonly reason?: string | undefined;
}

export class ProjectArtifactShareSyncService extends Context.Service<
  ProjectArtifactShareSyncService,
  {
    readonly syncNow: (
      input?: ProjectHubArtifactShareSyncCommentsInput,
    ) => Effect.Effect<
      ProjectHubArtifactShareSyncCommentsResult,
      ProjectArtifactShareSyncServiceError
    >;
    readonly publishOwnerReply: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly body: string;
      readonly authorLabel: string;
    }) => Effect.Effect<ProjectArtifactCommentThread, ProjectArtifactShareSyncServiceError>;
    readonly syncOwnerResolve: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly resolved: boolean;
      readonly resolvedBy?: string | null | undefined;
    }) => Effect.Effect<ProjectArtifactCommentThread, ProjectArtifactShareSyncServiceError>;
    readonly moderateComment: (
      input: ProjectHubArtifactShareModerateCommentInput,
    ) => Effect.Effect<
      ProjectHubArtifactShareModerateCommentResult,
      ProjectArtifactShareSyncServiceError
    >;
    readonly handleSyncHint: (
      request: RelayShareSyncHintRequest,
    ) => Effect.Effect<SyncHintVerificationResult>;
    readonly start: () => Effect.Effect<void>;
  }
>()("t3/projectHub/ProjectArtifactShareSyncService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const board = yield* ProjectBoardService.ProjectBoardService;
  const outbox = yield* ProjectOutboxService.ProjectOutboxService;
  const relay = yield* ArtifactShareRelayTransport;
  const secretsOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const signatureOpt = yield* Effect.serviceOption(Signature.Signature);
  const endpointRuntimeOpt = yield* Effect.serviceOption(
    CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  );
  const stateOwnershipOpt = yield* Effect.serviceOption(StateOwnership.StateOwnership);
  const serviceScope = yield* Scope.Scope;

  const nextUuid = yield* makeUuidGenerator;
  const syncLock = Semaphore.makeUnsafe(1);
  let started = false;
  let hintSyncRunning = false;
  let hintSyncPending = false;

  const isCopiedState = (): boolean =>
    Option.isSome(stateOwnershipOpt) && stateOwnershipOpt.value.copiedFrom !== null;

  const requireNonCopiedState = (operation: string) =>
    isCopiedState()
      ? Effect.fail(
          new ProjectHubValidationError({
            field: "stateOwnership",
            reason: `Cannot ${operation} while running against a copied state database.`,
          }),
        )
      : Effect.void;

  const resolveReviewsChannelId = Effect.fn(
    "ProjectArtifactShareSyncService.resolveReviewsChannelId",
  )(function* (projectId: ProjectId, cache: Map<ProjectId, string>) {
    const cached = cache.get(projectId);
    if (cached !== undefined) {
      return cached;
    }
    const channels = yield* board.listChannels(projectId);
    const reviews =
      channels.find((channel) => channel.name === "reviews") ??
      channels.find((channel) => channel.name === "general") ??
      channels[0];
    if (reviews !== undefined) {
      cache.set(projectId, reviews.id);
      return reviews.id;
    }
    const created = yield* board
      .createChannel({
        projectId,
        name: "reviews",
        description: "Artifact reviews and comments",
      })
      .pipe(
        Effect.catchTags({
          ProjectHubConflictError: () =>
            board
              .listChannels(projectId)
              .pipe(Effect.map((list) => list.find((c) => c.name === "reviews") ?? list[0]!)),
        }),
      );
    cache.set(projectId, created.id);
    return created.id;
  });

  const loadCursor = Effect.fn("ProjectArtifactShareSyncService.loadCursor")(function* (
    scopeKey: string,
  ) {
    const rows = yield* db.sql<{ readonly last_seq: number }>`
      SELECT last_seq FROM hub_artifact_share_sync_cursors
      WHERE scope_key = ${scopeKey}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifactShareSync.loadCursor", cause }),
      ),
    );
    return Number(rows[0]?.last_seq ?? 0);
  });

  const recordNewExternalSummary = (
    newExternalByShare: Map<string, NewExternalSummary>,
    share: LocalShareLookupRow,
    comment: RelayServerShareComment,
  ) => {
    if (comment.origin === "hub" || comment.hiddenAt !== null) {
      return;
    }
    const projectId = share.project_id as ProjectId;
    const summary = newExternalByShare.get(share.share_id);
    const authorName = sanitizeOutboxAuthorLabel(comment.authorDisplayName);
    if (summary === undefined) {
      newExternalByShare.set(share.share_id, {
        projectId,
        artifactId: share.artifact_id,
        shareId: share.share_id,
        artifactTitle: share.artifact_title,
        notifyMode: share.notify_mode,
        authors: new Set([authorName]),
        count: 1,
      });
    } else {
      summary.authors.add(authorName);
      summary.count += 1;
    }
  };

  const persistReplyInTx = Effect.fn("ProjectArtifactShareSyncService.persistReplyInTx")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly shareId: string;
      readonly channelId: string;
      readonly localAnchorId: string;
      readonly comment: RelayServerShareComment;
      readonly authorLabelOverride?: string | undefined;
    }) {
      const existingRows = yield* db.sql<ExistingMapRow>`
        SELECT cloud_comment_id, local_anchor_id, local_post_id, share_id, project_id, artifact_id,
               origin, relay_seq, hidden_at, hidden_by, deleted_at
        FROM hub_artifact_external_comment_map
        WHERE cloud_comment_id = ${input.comment.id}
        LIMIT 1
      `;
      const existing = existingRows[0];
      if (existing !== undefined) {
        if (isStaleExternalEvent(existing, input.comment)) {
          return {
            status: "stale" as const,
            localPostId: existing.local_post_id,
            localAnchorId: existing.local_anchor_id,
          };
        }
        yield* db.sql`
          UPDATE hub_artifact_external_comment_map
          SET hidden_at = ${input.comment.hiddenAt},
              hidden_by = ${input.comment.hiddenBy},
              deleted_at = ${input.comment.deletedAt},
              relay_seq = ${input.comment.seq}
          WHERE cloud_comment_id = ${input.comment.id}
        `;
        if (input.comment.deletedAt !== null && existing.local_post_id !== null) {
          yield* db.sql`
            UPDATE hub_posts
            SET body = ${DELETED_COMMENT_PLACEHOLDER}
            WHERE id = ${existing.local_post_id}
          `;
        }
        return {
          status: "updated" as const,
          localPostId: existing.local_post_id,
          localAnchorId: existing.local_anchor_id,
        };
      }

      if (input.comment.deletedAt !== null) {
        yield* db.sql`
          INSERT OR IGNORE INTO hub_artifact_external_comment_map (
            cloud_comment_id, project_id, artifact_id, share_id,
            local_anchor_id, local_post_id, origin,
            external_author_user_id, external_author_email,
            hidden_at, hidden_by, deleted_at, relay_seq, created_at
          ) VALUES (
            ${input.comment.id}, ${input.projectId}, ${input.artifactId}, ${input.shareId},
            ${null}, ${null}, ${input.comment.origin},
            ${input.comment.authorUserId}, ${input.comment.authorEmail},
            ${input.comment.hiddenAt}, ${input.comment.hiddenBy}, ${input.comment.deletedAt},
            ${input.comment.seq}, ${input.comment.createdAt}
          )
        `;
        return { status: "skipped" as const };
      }

      const isHubOrigin = input.comment.origin === "hub";
      const authorKind = isHubOrigin ? "user" : "external";
      const authorLabel =
        input.authorLabelOverride ??
        (isHubOrigin
          ? input.comment.authorDisplayName.trim() || "You"
          : `${input.comment.authorDisplayName.trim() || "External reviewer"} (Shared)`);
      const postId = yield* nextUuid();
      const replyId = yield* nextUuid();
      const artifactIdsJson = encodeJson([input.artifactId]);

      yield* db.sql`
        INSERT INTO hub_posts (
          id, project_id, channel_id, task_id,
          author_kind, author_thread_id, author_label, kind,
          body, artifact_ids_json, mentions_json, created_at
        ) VALUES (
          ${postId}, ${input.projectId}, ${input.channelId}, ${null},
          ${authorKind}, ${null}, ${authorLabel}, ${"review"},
          ${input.comment.body}, ${artifactIdsJson}, ${"[]"}, ${input.comment.createdAt}
        )
      `;
      yield* db.sql`
        INSERT INTO hub_artifact_comment_replies (
          id, project_id, anchor_id, post_id, created_at
        ) VALUES (
          ${replyId}, ${input.projectId}, ${input.localAnchorId}, ${postId}, ${input.comment.createdAt}
        )
      `;
      yield* db.sql`
        UPDATE hub_artifact_comment_anchors
        SET updated_at = ${input.comment.updatedAt}
        WHERE id = ${input.localAnchorId}
      `;
      yield* db.sql`
        INSERT INTO hub_artifact_external_comment_map (
          cloud_comment_id, project_id, artifact_id, share_id,
          local_anchor_id, local_post_id, origin,
          external_author_user_id, external_author_email,
          hidden_at, hidden_by, deleted_at, relay_seq, created_at
        ) VALUES (
          ${input.comment.id}, ${input.projectId}, ${input.artifactId}, ${input.shareId},
          ${input.localAnchorId}, ${postId}, ${input.comment.origin},
          ${input.comment.authorUserId}, ${input.comment.authorEmail},
          ${input.comment.hiddenAt}, ${input.comment.hiddenBy}, ${input.comment.deletedAt},
          ${input.comment.seq}, ${input.comment.createdAt}
        )
      `;
      return {
        status: "inserted" as const,
        localPostId: postId,
        localAnchorId: input.localAnchorId,
      };
    },
  );

  const ingestCommentPage = Effect.fn("ProjectArtifactShareSyncService.ingestCommentPage")(
    function* (input: {
      readonly comments: ReadonlyArray<RelayServerShareComment>;
      readonly nextAfterSeq: number;
      readonly updateGlobalCursor: boolean;
      readonly channelCache: Map<ProjectId, string>;
      readonly touchedProjects: Set<ProjectId>;
      readonly newExternalByShare: Map<string, NewExternalSummary>;
    }) {
      let syncedCount = 0;
      let updatedCount = 0;
      const now = yield* nowIso;

      // Pre-resolve reviews channel ids outside SQLite transaction to avoid nested transactions.
      const shareIds = Array.from(new Set(input.comments.map((comment) => comment.shareId)));
      const shareById = new Map<string, LocalShareLookupRow>();
      if (shareIds.length > 0) {
        const placeholders = shareIds.map(() => "?").join(", ");
        const shareRows = yield* db.sql
          .unsafe<LocalShareLookupRow>(
            `SELECT s.artifact_id, s.project_id, s.share_id, s.notify_mode, s.last_comment_sync_seq,
                    a.title AS artifact_title, a.kind AS artifact_kind
             FROM hub_artifact_shares s
             INNER JOIN hub_artifacts a ON a.id = s.artifact_id
             WHERE s.share_id IN (${placeholders})`,
            shareIds,
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "artifactShareSync.loadShares", cause }),
            ),
          );
        for (const row of shareRows) {
          shareById.set(row.share_id, row);
          yield* resolveReviewsChannelId(row.project_id as ProjectId, input.channelCache);
        }
      }

      // Process roots before replies within each page so same-page out-of-order updates attach cleanly.
      const orderedComments = [
        ...input.comments.filter((comment) => comment.parentCommentId === null),
        ...input.comments.filter((comment) => comment.parentCommentId !== null),
      ];

      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const shareMaxSeq = new Map<string, number>();

            for (const comment of orderedComments) {
              const share = shareById.get(comment.shareId);
              if (share === undefined) {
                continue;
              }
              const projectId = share.project_id as ProjectId;
              // Cap share cursor advancement at page nextAfterSeq so hydrated parents with higher seq
              // never skip intermediate comments on a subsequent share-scoped sync.
              const cursorSeq =
                input.nextAfterSeq > 0 ? Math.min(comment.seq, input.nextAfterSeq) : comment.seq;
              const prevMax = shareMaxSeq.get(share.share_id) ?? share.last_comment_sync_seq;
              if (cursorSeq > prevMax) {
                shareMaxSeq.set(share.share_id, cursorSeq);
              }

              const existingRows = yield* db.sql<ExistingMapRow>`
                SELECT cloud_comment_id, local_anchor_id, local_post_id, share_id, project_id,
                       artifact_id, origin, relay_seq, hidden_at, hidden_by, deleted_at
                FROM hub_artifact_external_comment_map
                WHERE cloud_comment_id = ${comment.id}
                LIMIT 1
              `;
              const existing = existingRows[0];

              if (existing !== undefined) {
                if (isStaleExternalEvent(existing, comment)) {
                  continue;
                }
                yield* db.sql`
                  UPDATE hub_artifact_external_comment_map
                  SET hidden_at = ${comment.hiddenAt},
                      hidden_by = ${comment.hiddenBy},
                      deleted_at = ${comment.deletedAt},
                      relay_seq = ${comment.seq}
                  WHERE cloud_comment_id = ${comment.id}
                `;
                if (comment.deletedAt !== null && existing.local_post_id !== null) {
                  yield* db.sql`
                    UPDATE hub_posts
                    SET body = ${DELETED_COMMENT_PLACEHOLDER}
                    WHERE id = ${existing.local_post_id}
                  `;
                }
                if (comment.parentCommentId === null && existing.local_anchor_id !== null) {
                  yield* db.sql`
                    UPDATE hub_artifact_comment_anchors
                    SET resolved_at = ${comment.resolvedAt},
                        resolved_by = ${comment.resolvedBy},
                        updated_at = ${comment.updatedAt}
                    WHERE id = ${existing.local_anchor_id}
                  `;
                }
                updatedCount += 1;
                input.touchedProjects.add(projectId);
                continue;
              }

              // Record a tombstone without creating a local post so a stale in-flight write cannot resurrect it.
              if (comment.deletedAt !== null) {
                yield* db.sql`
                  INSERT OR IGNORE INTO hub_artifact_external_comment_map (
                    cloud_comment_id, project_id, artifact_id, share_id,
                    local_anchor_id, local_post_id, origin,
                    external_author_user_id, external_author_email,
                    hidden_at, hidden_by, deleted_at, relay_seq, created_at
                  ) VALUES (
                    ${comment.id}, ${projectId}, ${share.artifact_id}, ${share.share_id},
                    ${null}, ${null}, ${comment.origin},
                    ${comment.authorUserId}, ${comment.authorEmail},
                    ${comment.hiddenAt}, ${comment.hiddenBy}, ${comment.deletedAt},
                    ${comment.seq}, ${comment.createdAt}
                  )
                `;
                continue;
              }

              const channelId = input.channelCache.get(projectId);
              if (channelId === undefined) {
                continue;
              }

              if (comment.parentCommentId === null) {
                const versionRows = yield* db.sql<{ readonly version: number }>`
                  SELECT version
                  FROM hub_artifact_versions
                  WHERE artifact_id = ${share.artifact_id}
                    AND version = ${comment.artifactVersion}
                  LIMIT 1
                `;
                let resolvedVersion = versionRows[0]?.version;
                let anchorKind: ProjectArtifactCommentAnchorKind =
                  isValidArtifactCommentAnchor(comment) &&
                  (comment.anchorKind !== "element" || share.artifact_kind === "html")
                    ? comment.anchorKind
                    : "document";
                let startOffset = anchorKind === "document" ? 0 : comment.startOffset;
                let endOffset = anchorKind === "document" ? 0 : comment.endOffset;

                if (resolvedVersion === undefined) {
                  const latestRows = yield* db.sql<{ readonly latest_version: number | null }>`
                    SELECT MAX(version) AS latest_version
                    FROM hub_artifact_versions
                    WHERE artifact_id = ${share.artifact_id}
                  `;
                  const fallbackVersion = latestRows[0]?.latest_version ?? null;
                  if (fallbackVersion === null) {
                    yield* Effect.logWarning(
                      "Skipping shared artifact root comment because no local artifact versions exist",
                      {
                        shareId: share.share_id,
                        artifactId: share.artifact_id,
                        cloudCommentId: comment.id,
                        requestedVersion: comment.artifactVersion,
                      },
                    );
                    continue;
                  }
                  resolvedVersion = Number(fallbackVersion);
                  anchorKind = "document";
                  startOffset = 0;
                  endOffset = 0;
                }

                const isHubOrigin = comment.origin === "hub";
                const authorKind = isHubOrigin ? "user" : "external";
                const authorLabel = isHubOrigin
                  ? comment.authorDisplayName.trim() || "You"
                  : `${comment.authorDisplayName.trim() || "External reviewer"} (Shared)`;
                const postId = yield* nextUuid();
                const anchorId = yield* nextUuid();
                const artifactIdsJson = encodeJson([share.artifact_id]);

                // Insert directly without board.post() so external comments never emit wakes or mentions.
                yield* db.sql`
                  INSERT INTO hub_posts (
                    id, project_id, channel_id, task_id,
                    author_kind, author_thread_id, author_label, kind,
                    body, artifact_ids_json, mentions_json, created_at
                  ) VALUES (
                    ${postId}, ${projectId}, ${channelId}, ${null},
                    ${authorKind}, ${null}, ${authorLabel}, ${"review"},
                    ${comment.body}, ${artifactIdsJson}, ${"[]"}, ${comment.createdAt}
                  )
                `;
                yield* db.sql`
                  INSERT INTO hub_artifact_comment_anchors (
                    id, project_id, artifact_id, artifact_version, root_post_id,
                    anchor_kind, element_selector, quote, prefix_context, suffix_context,
                    start_offset, end_offset, resolved_at, resolved_by,
                    created_at, updated_at
                  ) VALUES (
                    ${anchorId}, ${projectId}, ${share.artifact_id}, ${resolvedVersion}, ${postId},
                    ${ProjectArtifactService.storedCommentAnchorKind(anchorKind)}, ${anchorKind === "element" ? (comment.elementSelector ?? null) : null}, ${comment.quote}, ${comment.prefixContext}, ${comment.suffixContext},
                    ${startOffset}, ${endOffset}, ${comment.resolvedAt}, ${comment.resolvedBy},
                    ${comment.createdAt}, ${comment.updatedAt}
                  )
                `;
                yield* db.sql`
                  INSERT OR IGNORE INTO hub_artifact_external_comment_map (
                    cloud_comment_id, project_id, artifact_id, share_id,
                    local_anchor_id, local_post_id, origin,
                    external_author_user_id, external_author_email,
                    hidden_at, hidden_by, deleted_at, relay_seq, created_at
                  ) VALUES (
                    ${comment.id}, ${projectId}, ${share.artifact_id}, ${share.share_id},
                    ${anchorId}, ${postId}, ${comment.origin},
                    ${comment.authorUserId}, ${comment.authorEmail},
                    ${comment.hiddenAt}, ${comment.hiddenBy}, ${comment.deletedAt},
                    ${comment.seq}, ${comment.createdAt}
                  )
                `;
                syncedCount += 1;
                input.touchedProjects.add(projectId);
                recordNewExternalSummary(input.newExternalByShare, share, comment);
              } else {
                const parentRows = yield* db.sql<{
                  readonly local_anchor_id: string | null;
                  readonly deleted_at: string | null;
                }>`
                  SELECT local_anchor_id, deleted_at
                  FROM hub_artifact_external_comment_map
                  WHERE cloud_comment_id = ${comment.parentCommentId} AND share_id = ${share.share_id}
                  LIMIT 1
                `;
                const parent = parentRows[0];
                if (parent === undefined) {
                  yield* Effect.logWarning(
                    "Skipping shared artifact reply whose parent comment is missing locally",
                    {
                      shareId: share.share_id,
                      cloudCommentId: comment.id,
                      parentCloudCommentId: comment.parentCommentId,
                    },
                  );
                  continue;
                }
                if (parent.local_anchor_id === null) {
                  continue;
                }
                const outcome = yield* persistReplyInTx({
                  projectId,
                  artifactId: share.artifact_id,
                  shareId: share.share_id,
                  channelId,
                  localAnchorId: parent.local_anchor_id,
                  comment,
                });
                if (outcome.status === "inserted") {
                  syncedCount += 1;
                  input.touchedProjects.add(projectId);
                  recordNewExternalSummary(input.newExternalByShare, share, comment);
                } else if (outcome.status === "updated") {
                  updatedCount += 1;
                  input.touchedProjects.add(projectId);
                }
              }
            }

            for (const [shareId, maxSeq] of shareMaxSeq) {
              yield* db.sql`
                UPDATE hub_artifact_shares
                SET last_comment_sync_seq = CASE
                      WHEN last_comment_sync_seq < ${maxSeq} THEN ${maxSeq}
                      ELSE last_comment_sync_seq
                    END,
                    last_synced_at = ${now}
                WHERE share_id = ${shareId}
              `;
            }

            if (input.updateGlobalCursor) {
              yield* db.sql`
                INSERT INTO hub_artifact_share_sync_cursors (scope_key, last_seq, updated_at)
                VALUES (${GLOBAL_CURSOR_KEY}, ${input.nextAfterSeq}, ${now})
                ON CONFLICT(scope_key) DO UPDATE SET
                  last_seq = CASE
                    WHEN hub_artifact_share_sync_cursors.last_seq < excluded.last_seq
                    THEN excluded.last_seq
                    ELSE hub_artifact_share_sync_cursors.last_seq
                  END,
                  updated_at = excluded.updated_at
              `;
            }
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifactShareSync.ingestPage", cause }),
          ),
        );

      return { syncedCount, updatedCount };
    },
  );

  const syncNow: ProjectArtifactShareSyncService["Service"]["syncNow"] = Effect.fn(
    "ProjectArtifactShareSyncService.syncNow",
  )(function* (input) {
    yield* requireNonCopiedState("sync shared artifact comments");
    return yield* syncLock.withPermit(
      Effect.gen(function* () {
        if (input?.projectId === undefined && input?.artifactId === undefined) {
          hintSyncPending = false;
        }
        const connected = yield* relay.isConnected();
        if (!connected) {
          const latestSeq = yield* loadCursor(GLOBAL_CURSOR_KEY);
          return {
            syncedCount: 0,
            updatedCount: 0,
            latestSeq,
          };
        }

        let targetShareId: string | undefined;
        let afterSeq = 0;
        let updateGlobalCursor = true;

        if (input?.projectId !== undefined && input.artifactId !== undefined) {
          const shareRows = yield* db.sql<{
            readonly share_id: string;
            readonly last_comment_sync_seq: number;
          }>`
            SELECT s.share_id, s.last_comment_sync_seq
            FROM hub_artifact_shares s
            INNER JOIN hub_artifacts a ON a.id = s.artifact_id
            WHERE s.project_id = ${input.projectId}
              AND (a.id = ${input.artifactId} OR a.slug = ${input.artifactId})
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "artifactShareSync.resolveShare", cause }),
            ),
          );
          const share = shareRows[0];
          if (share === undefined) {
            return {
              syncedCount: 0,
              updatedCount: 0,
              latestSeq: 0,
            };
          }
          targetShareId = share.share_id;
          afterSeq = Number(share.last_comment_sync_seq);
          updateGlobalCursor = false;
        } else {
          afterSeq = yield* loadCursor(GLOBAL_CURSOR_KEY);
        }

        const environmentId = yield* relay.getEnvironmentId();
        const channelCache = new Map<ProjectId, string>();
        const touchedProjects = new Set<ProjectId>();
        const newExternalByShare = new Map<string, NewExternalSummary>();
        let totalSynced = 0;
        let totalUpdated = 0;
        let cursor = afterSeq;

        for (let page = 0; page < MAX_PULL_PAGES_PER_SYNC; page += 1) {
          const response = yield* relay
            .pullComments(environmentId, {
              afterSeq: cursor,
              limit: MAX_ARTIFACT_SHARE_COMMENT_PULL_LIMIT,
              ...(targetShareId === undefined ? {} : { shareId: targetShareId }),
            })
            .pipe(Effect.mapError(mapRelaySyncError));

          if (response.comments.length > 0 || response.nextAfterSeq > cursor) {
            const counts = yield* ingestCommentPage({
              comments: response.comments,
              nextAfterSeq: response.nextAfterSeq,
              updateGlobalCursor,
              channelCache,
              touchedProjects,
              newExternalByShare,
            });
            totalSynced += counts.syncedCount;
            totalUpdated += counts.updatedCount;
          }

          const progressed = response.nextAfterSeq > cursor;
          cursor = Math.max(cursor, response.nextAfterSeq);
          if (!response.hasMore || !progressed) {
            break;
          }
        }

        for (const projectId of touchedProjects) {
          yield* configService.notifyChange({ projectId, area: "artifacts" });
          yield* configService.notifyChange({ projectId, area: "board" });
        }

        for (const summary of newExternalByShare.values()) {
          if (summary.notifyMode === "mute") {
            continue;
          }
          const authorList = Array.from(summary.authors);
          const visibleAuthors = authorList.slice(0, 3);
          const remainingAuthors = authorList.length - visibleAuthors.length;
          const authorsText =
            remainingAuthors > 0
              ? `${visibleAuthors.join(", ")} +${remainingAuthors} more`
              : visibleAuthors.join(", ");
          const level = summary.notifyMode === "immediate" ? "attention" : "digest";
          const countPhrase =
            summary.count === 1
              ? `1 new external comment on "${summary.artifactTitle}"`
              : `${summary.count} new external comments on "${summary.artifactTitle}"`;
          const title =
            summary.count === 1
              ? `New external comment on "${summary.artifactTitle}"`
              : `${summary.count} new external comments on "${summary.artifactTitle}"`;
          // Emit metadata-only copy so raw untrusted comment text never enters Outbox or survives moderation.
          const body = `${countPhrase} from ${authorsText}. Open the artifact in B3 Hub to review.`;
          yield* outbox
            .publish({
              projectId: summary.projectId,
              level,
              title,
              body,
              dedupeKey: `artifact-share-comments:${summary.shareId}`,
              coalescePending: true,
              relatedArtifactId: summary.artifactId,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to publish external comment Outbox notification", {
                  projectId: summary.projectId,
                  shareId: summary.shareId,
                  cause,
                }),
              ),
            );
        }

        return {
          syncedCount: totalSynced,
          updatedCount: totalUpdated,
          latestSeq: cursor,
        };
      }),
    );
  });

  const publishOwnerReply: ProjectArtifactShareSyncService["Service"]["publishOwnerReply"] =
    Effect.fn("ProjectArtifactShareSyncService.publishOwnerReply")(function* (input) {
      yield* requireNonCopiedState("publish owner replies to a shared link");
      const body = input.body.trim();
      if (body.length === 0) {
        return yield* new ProjectHubValidationError({
          field: "body",
          reason: "must not be empty",
        });
      }
      const thread = yield* artifacts.getCommentThread(input.projectId, input.anchorId, {
        includeHidden: true,
      });
      if (thread.sharedThread === undefined) {
        return yield* new ProjectHubValidationError({
          field: "anchorId",
          reason: "Internal Hub threads cannot be published to a shared link.",
        });
      }
      if (!thread.sharedThread.shareActive) {
        return yield* new ProjectHubValidationError({
          field: "shareId",
          reason: "This shared link has been revoked and can no longer receive external replies.",
        });
      }

      const environmentId = yield* relay.getEnvironmentId();
      const cloudReply = yield* relay
        .pushOwnerReply(environmentId, thread.sharedThread.shareId, {
          parentCommentId: thread.sharedThread.rootCloudCommentId,
          body,
          authorDisplayName: input.authorLabel,
        })
        .pipe(Effect.mapError(mapRelaySyncError));

      const shareId = thread.sharedThread.shareId;

      const outcome = yield* db.sql
        .withTransaction(
          persistReplyInTx({
            projectId: input.projectId,
            artifactId: thread.anchor.artifactId,
            shareId,
            channelId: thread.rootPost.channelId,
            localAnchorId: thread.anchor.id,
            comment: cloudReply,
            authorLabelOverride: input.authorLabel,
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "artifactShareSync.publishOwnerReply",
                cause,
              }),
          ),
        );

      if (outcome.status !== "stale") {
        yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
        yield* configService.notifyChange({ projectId: input.projectId, area: "board" });
      }
      return yield* artifacts.getCommentThread(input.projectId, thread.anchor.id, {
        includeHidden: true,
      });
    });

  const syncOwnerResolve: ProjectArtifactShareSyncService["Service"]["syncOwnerResolve"] =
    Effect.fn("ProjectArtifactShareSyncService.syncOwnerResolve")(function* (input) {
      const thread = yield* artifacts.getCommentThread(input.projectId, input.anchorId, {
        includeHidden: true,
      });
      if (thread.sharedThread?.shareActive) {
        yield* requireNonCopiedState("resolve a shared artifact thread");
        const environmentId = yield* relay.getEnvironmentId();
        const rootCloudCommentId = thread.sharedThread.rootCloudCommentId;
        const cloudResult = yield* relay
          .pushOwnerResolve(environmentId, thread.sharedThread.shareId, rootCloudCommentId, {
            resolved: input.resolved,
            ...(input.resolvedBy === undefined ? {} : { resolvedBy: input.resolvedBy }),
          })
          .pipe(Effect.mapError(mapRelaySyncError));
        const applied = yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              const currentRows = yield* db.sql<{
                readonly relay_seq: number;
                readonly deleted_at: string | null;
              }>`
                SELECT relay_seq, deleted_at
                FROM hub_artifact_external_comment_map
                WHERE cloud_comment_id = ${rootCloudCommentId}
                LIMIT 1
              `;
              const current = currentRows[0];
              if (current !== undefined && isStaleExternalEvent(current, cloudResult)) {
                return false;
              }
              yield* db.sql`
                UPDATE hub_artifact_external_comment_map
                SET relay_seq = ${cloudResult.seq}
                WHERE cloud_comment_id = ${rootCloudCommentId}
              `;
              yield* db.sql`
                UPDATE hub_artifact_comment_anchors
                SET resolved_at = ${cloudResult.resolvedAt},
                    resolved_by = ${cloudResult.resolvedBy},
                    updated_at = ${cloudResult.updatedAt}
                WHERE project_id = ${input.projectId} AND id = ${thread.anchor.id}
              `;
              return true;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "artifactShareSync.resolve.update",
                  cause,
                }),
            ),
          );
        if (applied) {
          yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
        }
        return yield* artifacts.getCommentThread(input.projectId, thread.anchor.id, {
          includeHidden: true,
        });
      }
      return yield* artifacts.resolveComment({ ...input, includeHidden: true });
    });

  const moderateComment: ProjectArtifactShareSyncService["Service"]["moderateComment"] = Effect.fn(
    "ProjectArtifactShareSyncService.moderateComment",
  )(function* (input) {
    yield* requireNonCopiedState("moderate shared artifact comments");
    const resolvedArtifact = yield* artifacts.resolveArtifactAndVersion(
      input.projectId,
      input.artifactId,
    );
    const mapRows = yield* db.sql<ExistingMapRow>`
      SELECT cloud_comment_id, local_anchor_id, local_post_id, share_id, project_id, artifact_id,
             origin, relay_seq, hidden_at, hidden_by, deleted_at
      FROM hub_artifact_external_comment_map
      WHERE project_id = ${input.projectId}
        AND artifact_id = ${resolvedArtifact.artifact.id}
        AND cloud_comment_id = ${input.cloudCommentId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({ operation: "artifactShareSync.moderate.lookup", cause }),
      ),
    );
    const mapped = mapRows[0];
    if (mapped === undefined || mapped.local_anchor_id === null || mapped.local_post_id === null) {
      return yield* new ProjectHubNotFoundError({
        entity: "SharedArtifactComment",
        id: input.cloudCommentId,
      });
    }
    const localAnchorId = mapped.local_anchor_id;
    const localPostId = mapped.local_post_id;

    const activeShareRows = yield* db.sql<{ readonly share_id: string }>`
      SELECT share_id FROM hub_artifact_shares
      WHERE project_id = ${input.projectId} AND share_id = ${mapped.share_id}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({ operation: "artifactShareSync.moderate.share", cause }),
      ),
    );

    const now = yield* nowIso;
    let hiddenAt: string | null = input.action === "hide" ? now : null;
    let hiddenBy: string | null = input.action === "hide" ? "You" : null;
    let deletedAt: string | null = input.action === "delete" ? now : null;
    let cloudResultSeq: number | null = null;

    if (activeShareRows[0] !== undefined) {
      const environmentId = yield* relay.getEnvironmentId();
      const cloudResult = yield* relay
        .pushOwnerModerate(environmentId, mapped.share_id, mapped.cloud_comment_id, {
          action: input.action,
        })
        .pipe(Effect.mapError(mapRelaySyncError));
      hiddenAt = cloudResult.hiddenAt;
      hiddenBy = cloudResult.hiddenBy;
      deletedAt = cloudResult.deletedAt;
      cloudResultSeq = cloudResult.seq;
    }

    yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const currentRows = yield* db.sql<{
            readonly relay_seq: number;
            readonly deleted_at: string | null;
          }>`
            SELECT relay_seq, deleted_at
            FROM hub_artifact_external_comment_map
            WHERE cloud_comment_id = ${mapped.cloud_comment_id}
            LIMIT 1
          `;
          const current = currentRows[0];
          if (
            current !== undefined &&
            cloudResultSeq !== null &&
            isStaleExternalEvent(current, { seq: cloudResultSeq, deletedAt })
          ) {
            return;
          }
          if (input.action === "delete") {
            yield* db.sql`
              UPDATE hub_artifact_external_comment_map
              SET deleted_at = ${deletedAt ?? now},
                  relay_seq = CASE
                    WHEN ${cloudResultSeq} IS NOT NULL AND relay_seq < ${cloudResultSeq ?? 0}
                    THEN ${cloudResultSeq ?? 0}
                    ELSE relay_seq
                  END
              WHERE cloud_comment_id = ${mapped.cloud_comment_id}
            `;
            yield* db.sql`
              UPDATE hub_posts
              SET body = ${DELETED_COMMENT_PLACEHOLDER}
              WHERE id = ${localPostId}
            `;
          } else {
            yield* db.sql`
              UPDATE hub_artifact_external_comment_map
              SET hidden_at = ${hiddenAt},
                  hidden_by = ${hiddenBy},
                  relay_seq = CASE
                    WHEN ${cloudResultSeq} IS NOT NULL AND relay_seq < ${cloudResultSeq ?? 0}
                    THEN ${cloudResultSeq ?? 0}
                    ELSE relay_seq
                  END
              WHERE cloud_comment_id = ${mapped.cloud_comment_id}
            `;
          }
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "artifactShareSync.moderate.update", cause }),
        ),
      );

    yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
    const updatedThread = yield* artifacts
      .getCommentThread(input.projectId, localAnchorId, { includeHidden: true })
      .pipe(
        Effect.catchTags({
          ProjectHubNotFoundError: () => Effect.succeed(null),
        }),
      );
    return {
      ok: true,
      thread: updatedThread,
    };
  });

  const handleSyncHint: ProjectArtifactShareSyncService["Service"]["handleSyncHint"] = Effect.fn(
    "ProjectArtifactShareSyncService.handleSyncHint",
  )(function* (request) {
    if (isCopiedState()) {
      return { accepted: false, reason: "copied_state" };
    }
    if (Option.isNone(secretsOpt) || Option.isNone(serverEnvOpt) || Option.isNone(signatureOpt)) {
      return { accepted: false, reason: "missing_auth_dependencies" };
    }

    const secrets = secretsOpt.value;
    const readSecretText = (name: string) =>
      secrets.get(name).pipe(
        Effect.map(decodeTextOption),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
    const publicKey = yield* readSecretText(CLOUD_MINT_PUBLIC_KEY);
    const issuerSecret = yield* readSecretText(RELAY_ISSUER_SECRET);
    const relayUrlSecret = yield* readSecretText(RELAY_URL_SECRET);
    const relayIssuer = Option.isSome(issuerSecret) ? issuerSecret : relayUrlSecret;
    if (Option.isNone(publicKey) || Option.isNone(relayIssuer)) {
      return { accepted: false, reason: "relay_not_linked" };
    }

    const environmentId = yield* serverEnvOpt.value.getEnvironmentId.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (environmentId === null) {
      return { accepted: false, reason: "missing_environment_id" };
    }

    const verified = yield* verifyRelayJwt(RelayShareSyncHintProofPayload, {
      publicKey: publicKey.value,
      token: request.proof,
      typ: RELAY_SHARE_SYNC_HINT_TYP,
      issuer: normalizeRelayIssuer(relayIssuer.value),
      audience: `t3-env:${environmentId}`,
      maxTokenAge: MAX_SYNC_HINT_PROOF_AGE,
    }).pipe(Effect.provideService(Signature.Signature, signatureOpt.value), Effect.option);

    if (
      Option.isNone(verified) ||
      verified.value.environmentId !== environmentId ||
      verified.value.shareId !== request.shareId ||
      verified.value.latestSeq !== request.latestSeq
    ) {
      return { accepted: false, reason: "invalid_proof" };
    }

    // Coalesce bursty or replayed sync hints into at most one in-flight + one trailing catch-up pass.
    if (hintSyncRunning) {
      hintSyncPending = true;
      return { accepted: true };
    }
    hintSyncRunning = true;
    hintSyncPending = false;
    yield* Effect.gen(function* () {
      while (true) {
        yield* syncNow().pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Background artifact share comment sync-hint catch-up failed", {
              shareId: request.shareId,
              cause,
            }),
          ),
          Effect.asVoid,
        );
        if (!hintSyncPending) {
          break;
        }
        hintSyncPending = false;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          hintSyncRunning = false;
          hintSyncPending = false;
        }),
      ),
      Effect.forkIn(serviceScope),
    );

    return { accepted: true };
  });

  const hasAnyShares = Effect.fn("ProjectArtifactShareSyncService.hasAnyShares")(function* () {
    const rows = yield* db.sql<{ readonly present: number }>`
      SELECT 1 AS present FROM hub_artifact_shares LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    return rows.length > 0;
  });

  const hasActiveCommenterShares = Effect.fn(
    "ProjectArtifactShareSyncService.hasActiveCommenterShares",
  )(function* () {
    const rows = yield* db.sql<{ readonly present: number }>`
      SELECT 1 AS present
      FROM hub_artifact_shares
      WHERE default_role = 'commenter' OR grants_json LIKE '%"commenter"%'
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    return rows.length > 0;
  });

  const runBackgroundSyncIfNeeded = Effect.fn(
    "ProjectArtifactShareSyncService.runBackgroundSyncIfNeeded",
  )(function* (requireCommenterRole: boolean) {
    if (isCopiedState()) return;
    const needed = requireCommenterRole ? yield* hasActiveCommenterShares() : yield* hasAnyShares();
    if (!needed) return;
    yield* syncNow().pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Background shared artifact comment sync failed", { cause }),
      ),
      Effect.asVoid,
    );
  });

  const start: ProjectArtifactShareSyncService["Service"]["start"] = Effect.fn(
    "ProjectArtifactShareSyncService.start",
  )(function* () {
    if (started || isCopiedState()) {
      return;
    }
    started = true;

    // 1. Startup catch-up if any local shares exist.
    yield* runBackgroundSyncIfNeeded(false).pipe(Effect.forkIn(serviceScope));

    // 2. Reconnect catch-up when T3 Connect tunnel reconnects.
    if (Option.isSome(endpointRuntimeOpt)) {
      yield* endpointRuntimeOpt.value.tunnelConnected.pipe(
        Stream.debounce("3 seconds"),
        Stream.runForEach(() => runBackgroundSyncIfNeeded(false)),
        Effect.forkIn(serviceScope),
      );
    }

    // 3. Background 60s poll ONLY while >=1 share has commenter access.
    yield* runBackgroundSyncIfNeeded(true).pipe(
      Effect.repeat(Schedule.spaced(ACTIVE_SHARE_POLL_INTERVAL)),
      Effect.forkIn(serviceScope),
    );
  });

  return ProjectArtifactShareSyncService.of({
    syncNow,
    publishOwnerReply,
    syncOwnerResolve,
    moderateComment,
    handleSyncHint,
    start,
  });
});

export const layer = Layer.effect(ProjectArtifactShareSyncService, make);
