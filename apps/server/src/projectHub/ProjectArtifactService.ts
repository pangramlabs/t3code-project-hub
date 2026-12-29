import type { ShareCommentOrigin } from "@t3tools/contracts/artifactShares";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactCommentAnchor,
  ProjectArtifactCommentAnchorKind,
  ProjectArtifactCommentThread,
  ProjectArtifactContent,
  ProjectArtifactExternalCommentInfo,
  ProjectArtifactKind,
  ProjectArtifactMeta,
  ProjectArtifactSharedThreadMeta,
  ProjectArtifactVersion,
  ProjectBoardAuthorKind,
  ProjectBoardPost,
  ProjectBoardPostKind,
} from "@t3tools/contracts/projectHub";
import {
  validateCanvasDocument,
  validateCanvasSubmissionProvenance,
} from "@t3tools/shared/canvasSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import {
  decodeJson,
  encodeJson,
  makeSha256Hasher,
  makeUuidGenerator,
  nowIso,
} from "./projectHubUtils.ts";

export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/]|[\w-]-)(?:\d+(?:\.\d+)?|\.\d+)[sld]?v(?:h|b|max)(?![\w-])/i;

const DEFAULT_MIME_BY_KIND: Record<ProjectArtifactKind, string> = {
  markdown: "text/markdown",
  html: "text/html",
  json: "application/json",
  code_ref: "text/plain",
  image: "application/octet-stream",
  file_ref: "text/plain",
  canvas: "application/vnd.t3.canvas+json",
};

export const EXT_BY_KIND: Record<ProjectArtifactKind, string> = {
  markdown: "md",
  html: "html",
  json: "json",
  code_ref: "txt",
  image: "bin",
  file_ref: "txt",
  canvas: "canvas.json",
};

interface ArtifactRow {
  readonly id: string;
  readonly project_id: string;
  readonly slug: string;
  readonly title: string;
  readonly kind: ProjectArtifactKind;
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

interface ArtifactCommentAnchorRow {
  readonly id: string;
  readonly project_id: string;
  readonly artifact_id: string;
  readonly artifact_version: number;
  readonly root_post_id: string;
  readonly anchor_kind?: ProjectArtifactCommentAnchorKind | undefined;
  readonly element_selector: string | null;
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

interface ExternalCommentMapRow {
  readonly cloud_comment_id: string;
  readonly share_id: string;
  readonly local_anchor_id: string;
  readonly local_post_id: string;
  readonly origin: string;
  readonly external_author_user_id: string | null;
  readonly external_author_email: string | null;
  readonly hidden_at: string | null;
  readonly hidden_by: string | null;
  readonly deleted_at: string | null;
}

interface ArtifactCommentReplyPostRow {
  readonly anchor_id: string;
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

interface BoardPostRow {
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

export interface ArtifactCommentRoutingContext {
  readonly anchor: ProjectArtifactCommentAnchor;
  readonly artifact: ProjectArtifactMeta;
  readonly versionAuthorThreadId: ThreadId | null;
  readonly isReply: boolean;
}

export interface CanvasPublishSyncMeta {
  readonly origin?: string | undefined;
  readonly actorKind?: "human" | "agent" | undefined;
  readonly actorId?: string | null | undefined;
  readonly actorLabel?: string | undefined;
  readonly selectedElementId?: string | null | undefined;
  readonly statusLabel?: string | null | undefined;
  readonly skipRoomSync?: boolean | undefined;
}

export interface CanvasPublishedEvent {
  readonly published: ProjectArtifactContent;
  readonly meta: CanvasPublishSyncMeta;
}

export type CanvasPublishCoordinator = <E>(
  input: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
    readonly nextKind?: ProjectArtifactKind | undefined;
    readonly expectedVersion?: number | undefined;
    readonly meta: CanvasPublishSyncMeta;
  },
  runPublish: () => Effect.Effect<ProjectArtifactContent, E>,
) => Effect.Effect<
  ProjectArtifactContent,
  | E
  | ProjectHubConflictError
  | ProjectHubStorageError
  | ProjectHubValidationError
  | ProjectHubNotFoundError
>;

export type CanvasArchiveCoordinator = <A, E>(
  input: {
    readonly projectId: ProjectId;
    readonly artifactId: string;
  },
  runArchive: () => Effect.Effect<A, E>,
) => Effect.Effect<A, E | ProjectHubConflictError | ProjectHubStorageError>;

// Pre-v26 servers treat every non-document row as a nonempty text range on rollback.
export function storedCommentAnchorKind(kind: ProjectArtifactCommentAnchorKind) {
  return kind === "element" ? "document" : kind;
}

export function readCommentAnchorKind(row: {
  readonly anchor_kind?: ProjectArtifactCommentAnchorKind | undefined;
  readonly element_selector?: string | null;
}) {
  if (row.element_selector) return "element";
  return row.anchor_kind === "element" ? "document" : (row.anchor_kind ?? "text_range");
}

const decodeArtifactCommentAnchor = (
  row: ArtifactCommentAnchorRow,
): ProjectArtifactCommentAnchor => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  artifactId: row.artifact_id,
  artifactVersion: Number(row.artifact_version),
  rootPostId: row.root_post_id,
  anchorKind: readCommentAnchorKind(row),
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
});

const decodeBoardPost = (row: BoardPostRow): ProjectBoardPost => ({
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

const decodeArtifact = (row: ArtifactRow): ProjectArtifactMeta => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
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
});

const decodeVersion = (row: ArtifactVersionRow): ProjectArtifactVersion => ({
  id: row.id,
  artifactId: row.artifact_id,
  version: Number(row.version),
  sha256: row.sha256,
  byteSize: Number(row.byte_size),
  changeNote: row.change_note,
  createdByThreadId: row.created_by_thread_id as ThreadId | null,
  createdByRunId: row.created_by_run_id as RunId | null,
  createdAt: row.created_at,
});

export class ProjectArtifactService extends Context.Service<
  ProjectArtifactService,
  {
    readonly list: (
      projectId: ProjectId,
      options?: {
        readonly includeArchived?: boolean | undefined;
        readonly archivedOnly?: boolean | undefined;
        readonly kind?: ProjectArtifactKind | undefined;
        readonly tag?: string | undefined;
        readonly pinnedOnly?: boolean | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ProjectArtifactMeta>, ProjectHubStorageError>;
    readonly read: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
      options?: {
        readonly maxBytes?: number | undefined;
      },
    ) => Effect.Effect<
      ProjectArtifactContent,
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly validatePublishInput: (input: {
      readonly slug: string;
      readonly title: string;
      readonly kind: ProjectArtifactKind;
      readonly mimeType?: string | undefined;
      readonly content: string;
    }) => Effect.Effect<
      {
        readonly slug: string;
        readonly title: string;
        readonly kind: ProjectArtifactKind;
        readonly mimeType: string;
        readonly preparedContent: string;
        readonly byteSize: number;
      },
      ProjectHubValidationError
    >;
    readonly publish: (input: {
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
      readonly allowServerManagedCanvasSubmissionFields?: boolean | undefined;
      readonly canvasPublishMeta?: CanvasPublishSyncMeta | undefined;
      readonly onInTransaction?: (
        published: ProjectArtifactContent,
      ) => Effect.Effect<void, ProjectHubConflictError | ProjectHubStorageError>;
    }) => Effect.Effect<
      ProjectArtifactContent,
      ProjectHubValidationError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly registerCanvasPublishCoordinator: (
      coordinator: CanvasPublishCoordinator,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly registerCanvasArchiveCoordinator: (
      coordinator: CanvasArchiveCoordinator,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly pin: (
      projectId: ProjectId,
      artifactId: string,
      pinned: boolean,
    ) => Effect.Effect<ProjectArtifactMeta, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly archive: (
      projectId: ProjectId,
      artifactId: string,
      archived: boolean,
      options?: {
        readonly matchBySlug?: boolean | undefined;
      },
    ) => Effect.Effect<
      ProjectArtifactMeta,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    readonly history: (
      projectId: ProjectId,
      artifactId: string,
    ) => Effect.Effect<
      ReadonlyArray<ProjectArtifactVersion>,
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly resolveArtifactAndVersion: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      version?: number | undefined,
    ) => Effect.Effect<
      { readonly artifact: ProjectArtifactMeta; readonly version: ProjectArtifactVersion },
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly listComments: (
      projectId: ProjectId,
      artifactIdOrSlug: string,
      options?: {
        readonly includeResolved?: boolean | undefined;
        readonly includeHidden?: boolean | undefined;
      },
    ) => Effect.Effect<
      ReadonlyArray<ProjectArtifactCommentThread>,
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly getCommentThread: (
      projectId: ProjectId,
      anchorId: string,
      options?: { readonly includeHidden?: boolean | undefined },
    ) => Effect.Effect<
      ProjectArtifactCommentThread,
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly getCommentRoutingContextByPostId: (
      projectId: ProjectId,
      postId: string,
    ) => Effect.Effect<ArtifactCommentRoutingContext | null, ProjectHubStorageError>;
    readonly insertCommentAnchorInTx: (input: {
      readonly id?: string | undefined;
      readonly projectId: ProjectId;
      readonly artifactId: string;
      readonly artifactVersion: number;
      readonly rootPostId: string;
      readonly anchorKind?: ProjectArtifactCommentAnchorKind | undefined;
      readonly elementSelector?: string | undefined;
      readonly quote: string;
      readonly prefixContext: string;
      readonly suffixContext: string;
      readonly startOffset: number;
      readonly endOffset: number;
      readonly createdAt: string;
    }) => Effect.Effect<ProjectArtifactCommentAnchor, ProjectHubStorageError>;
    readonly insertCommentReplyInTx: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly postId: string;
      readonly createdAt: string;
    }) => Effect.Effect<void, ProjectHubStorageError>;
    readonly resolveComment: (input: {
      readonly projectId: ProjectId;
      readonly anchorId: string;
      readonly resolved: boolean;
      readonly resolvedBy?: string | null | undefined;
      readonly includeHidden?: boolean | undefined;
    }) => Effect.Effect<
      ProjectArtifactCommentThread,
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
  }
>()("t3/projectHub/ProjectArtifactService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const htmlRenderOpt = yield* Effect.serviceOption(HtmlRender.HtmlRender);
  const nextUuid = yield* makeUuidGenerator;
  const sha256Hex = yield* makeSha256Hasher;
  let canvasPublishCoordinator: CanvasPublishCoordinator | null = null;
  let canvasArchiveCoordinator: CanvasArchiveCoordinator | null = null;

  const registerCanvasPublishCoordinator: ProjectArtifactService["Service"]["registerCanvasPublishCoordinator"] =
    (coordinator) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          canvasPublishCoordinator = coordinator;
        }),
        () =>
          Effect.sync(() => {
            if (canvasPublishCoordinator === coordinator) {
              canvasPublishCoordinator = null;
            }
          }),
      );

  const registerCanvasArchiveCoordinator: ProjectArtifactService["Service"]["registerCanvasArchiveCoordinator"] =
    (coordinator) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          canvasArchiveCoordinator = coordinator;
        }),
        () =>
          Effect.sync(() => {
            if (canvasArchiveCoordinator === coordinator) {
              canvasArchiveCoordinator = null;
            }
          }),
      );

  const list: ProjectArtifactService["Service"]["list"] = Effect.fn("ProjectArtifactService.list")(
    function* (projectId, options) {
      const query =
        options?.archivedOnly === true
          ? db.sql<ArtifactRow>`
              SELECT * FROM hub_artifacts
              WHERE project_id = ${projectId} AND archived_at IS NOT NULL
              ORDER BY pinned DESC, updated_at DESC
            `
          : options?.includeArchived === true
            ? db.sql<ArtifactRow>`
                SELECT * FROM hub_artifacts
                WHERE project_id = ${projectId}
                ORDER BY pinned DESC, updated_at DESC
              `
            : db.sql<ArtifactRow>`
                SELECT * FROM hub_artifacts
                WHERE project_id = ${projectId} AND archived_at IS NULL
                ORDER BY pinned DESC, updated_at DESC
              `;
      const rows = yield* query.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.list", cause }),
        ),
      );
      return rows.map(decodeArtifact).filter((artifact) => {
        if (options?.kind !== undefined && artifact.kind !== options.kind) return false;
        if (options?.pinnedOnly === true && !artifact.pinned) return false;
        if (options?.tag !== undefined && !artifact.tags.includes(options.tag)) return false;
        return true;
      });
    },
  );

  const read: ProjectArtifactService["Service"]["read"] = Effect.fn("ProjectArtifactService.read")(
    function* (projectId, artifactIdOrSlug, requestedVersion, options) {
      const maxBytes = options?.maxBytes;
      if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes <= 0)) {
        return yield* new ProjectHubValidationError({
          field: "maxBytes",
          reason: "must be a positive integer",
        });
      }
      const rows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND (id = ${artifactIdOrSlug} OR slug = ${artifactIdOrSlug})
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.read.meta", cause }),
        ),
      );
      const artifactRow = rows[0];
      if (artifactRow === undefined) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectArtifact",
          id: artifactIdOrSlug,
        });
      }
      const targetVersion = requestedVersion ?? Number(artifactRow.current_version);
      const versionRows = yield* db.sql<ArtifactVersionRow>`
        SELECT * FROM hub_artifact_versions
        WHERE artifact_id = ${artifactRow.id} AND version = ${targetVersion}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.read.version", cause }),
        ),
      );
      const versionRow = versionRows[0];
      if (versionRow === undefined) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectArtifactVersion",
          id: `${artifactRow.slug}@v${targetVersion}`,
        });
      }
      const byteSize = Number(versionRow.byte_size);
      if (maxBytes !== undefined && byteSize > maxBytes) {
        return yield* new ProjectHubValidationError({
          field: "maxBytes",
          reason: `artifact '${artifactRow.slug}' v${targetVersion} (${byteSize} bytes) exceeds maxBytes limit of ${maxBytes} bytes`,
        });
      }
      const absPath = path.join(db.artifactsDir(projectId), versionRow.storage_rel_path);
      const content = yield* fs
        .readFileString(absPath)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.read.blob", cause }),
          ),
        );
      return {
        artifact: decodeArtifact(artifactRow),
        version: decodeVersion(versionRow),
        content,
      };
    },
  );

  const validatePublishInput: ProjectArtifactService["Service"]["validatePublishInput"] = Effect.fn(
    "ProjectArtifactService.validatePublishInput",
  )(function* (input) {
    const slug = input.slug.trim().toLowerCase();
    if (!SLUG_PATTERN.test(slug)) {
      return yield* new ProjectHubValidationError({
        field: "slug",
        reason: "must match /^[a-z0-9][a-z0-9._-]{0,127}$/",
      });
    }
    const title = input.title.trim();
    if (title.length === 0) {
      return yield* new ProjectHubValidationError({
        field: "title",
        reason: "must not be empty",
      });
    }
    let preparedContent = input.content;
    if (input.kind === "canvas") {
      const validated = validateCanvasDocument(preparedContent);
      if (!validated.ok) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: validated.message,
        });
      }
      preparedContent = encodeJson(validated.document);
    }
    if (input.kind === "html") {
      if (preparedContent.trim().length === 0) {
        return yield* new ProjectHubValidationError({
          field: "content",
          reason: "HTML artifact content must not be empty",
        });
      }
      if (Option.isSome(htmlRenderOpt)) {
        preparedContent = yield* htmlRenderOpt.value.prepare(preparedContent, false).pipe(
          Effect.mapError(
            (error) =>
              new ProjectHubValidationError({
                field: "content",
                reason: error.message,
              }),
          ),
        );
      } else {
        const match = VIEWPORT_HEIGHT_UNIT.exec(preparedContent);
        if (match !== null) {
          return yield* new ProjectHubValidationError({
            field: "content",
            reason: `HTML artifact cannot use viewport height units (${match[0]})`,
          });
        }
      }
    }

    const byteSize = Buffer.byteLength(preparedContent, "utf8");
    if (byteSize > MAX_ARTIFACT_BYTES) {
      return yield* new ProjectHubValidationError({
        field: "content",
        reason: `exceeds maximum artifact size of ${MAX_ARTIFACT_BYTES} bytes`,
      });
    }

    const mimeType = input.mimeType ?? DEFAULT_MIME_BY_KIND[input.kind];
    return {
      slug,
      title,
      kind: input.kind,
      mimeType,
      preparedContent,
      byteSize,
    };
  });

  const executePublish = Effect.fn("ProjectArtifactService.executePublish")(function* (
    input: Parameters<ProjectArtifactService["Service"]["publish"]>[0],
    validated: Effect.Success<
      ReturnType<ProjectArtifactService["Service"]["validatePublishInput"]>
    >,
  ) {
    const { slug, preparedContent, byteSize, mimeType } = validated;
    const now = yield* nowIso;
    const candidateArtifactId = yield* nextUuid();
    const versionId = yield* nextUuid();
    const hash = yield* sha256Hex(preparedContent);
    const changeNote = input.changeNote ?? "";
    let writtenAbsPath: string | null = null;

    const txResult = yield* db.sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* db.sql<ArtifactRow>`
            SELECT * FROM hub_artifacts
            WHERE project_id = ${input.projectId} AND slug = ${slug}
            LIMIT 1
          `;
          const existing = existingRows[0];

          if (input.createOnly === true && existing !== undefined) {
            return yield* new ProjectHubConflictError({
              entity: "ProjectArtifact",
              id: slug,
              reason: `artifact with slug '${slug}' already exists (kind '${existing.kind}')`,
            });
          }

          if (input.expectedVersion !== undefined) {
            if (existing === undefined) {
              return yield* new ProjectHubConflictError({
                entity: "ProjectArtifact",
                id: slug,
                reason: `expected version ${input.expectedVersion}, but artifact does not exist`,
              });
            }
            const currentVersion = Number(existing.current_version);
            if (currentVersion !== input.expectedVersion) {
              return yield* new ProjectHubConflictError({
                entity: "ProjectArtifact",
                id: existing.id,
                reason: `expected version ${input.expectedVersion}, but current version is ${currentVersion}`,
              });
            }
          }

          if (input.kind === "canvas" && input.allowServerManagedCanvasSubmissionFields !== true) {
            const nextCanvas = validateCanvasDocument(preparedContent);
            if (!nextCanvas.ok) {
              return yield* new ProjectHubValidationError({
                field: "content",
                reason: nextCanvas.message,
              });
            }
            let previousCanvasDoc = null;
            if (existing !== undefined && existing.kind === "canvas") {
              const prevVersionRows = yield* db.sql<ArtifactVersionRow>`
                SELECT * FROM hub_artifact_versions
                WHERE artifact_id = ${existing.id} AND version = ${Number(existing.current_version)}
                LIMIT 1
              `;
              const prevVersionRow = prevVersionRows[0];
              if (prevVersionRow !== undefined) {
                const prevAbsPath = path.join(
                  db.artifactsDir(input.projectId),
                  prevVersionRow.storage_rel_path,
                );
                const prevRaw = yield* fs.readFileString(prevAbsPath).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectHubStorageError({
                        operation: "artifact.publish.readPreviousCanvas",
                        cause,
                      }),
                  ),
                );
                const prevValidated = validateCanvasDocument(prevRaw);
                if (prevValidated.ok) {
                  previousCanvasDoc = prevValidated.document;
                }
              }
            }
            const provenance = validateCanvasSubmissionProvenance(
              previousCanvasDoc,
              nextCanvas.document,
            );
            if (!provenance.ok) {
              return yield* new ProjectHubValidationError({
                field: "content",
                reason: provenance.message,
              });
            }
          }

          if (input.createIfAbsent === true && existing !== undefined) {
            const existingVersionRows = yield* db.sql<ArtifactVersionRow>`
              SELECT * FROM hub_artifact_versions
              WHERE artifact_id = ${existing.id} AND version = ${Number(existing.current_version)}
              LIMIT 1
            `;
            const existingVersion = existingVersionRows[0];
            if (existingVersion === undefined) {
              return yield* new ProjectHubStorageError({
                operation: "artifact.publish.existingVersion",
                cause: new Error(
                  `Missing version ${existing.current_version} for existing artifact ${existing.id}`,
                ),
              });
            }
            return {
              mutated: false as const,
              artifactRow: existing,
              versionRow: existingVersion,
            };
          }

          const artifactId = existing?.id ?? candidateArtifactId;
          const nextVersion = existing === undefined ? 1 : Number(existing.current_version) + 1;
          const summary = input.summary ?? existing?.summary ?? "";
          const tags = Array.from(
            new Set(
              (input.tags ?? (existing ? decodeJson<string[]>(existing.tags_json) : []))
                .map((t) => t.trim())
                .filter(Boolean),
            ),
          );
          const pinned = input.pinned ?? (existing === undefined ? false : existing.pinned === 1);
          const sourceThreadId =
            input.sourceThreadId !== undefined
              ? input.sourceThreadId
              : ((existing?.source_thread_id as ThreadId | null) ?? null);
          const sourceRunId =
            input.sourceRunId !== undefined
              ? input.sourceRunId
              : ((existing?.source_run_id as RunId | null) ?? null);
          const sourcePath =
            input.sourcePath !== undefined ? input.sourcePath : (existing?.source_path ?? null);
          const storageRelPath = `${artifactId}/v${nextVersion}-${versionId}.${EXT_BY_KIND[input.kind]}`;
          const absPath = path.join(db.artifactsDir(input.projectId), storageRelPath);

          yield* fs
            .makeDirectory(path.dirname(absPath), { recursive: true })
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "artifact.mkdir", cause }),
              ),
            );
          yield* fs
            .writeFileString(absPath, preparedContent)
            .pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "artifact.writeBlob", cause }),
              ),
            );
          writtenAbsPath = absPath;

          const createdAt = existing?.created_at ?? now;
          const published: ProjectArtifactContent = {
            artifact: {
              id: artifactId,
              projectId: input.projectId,
              slug,
              title: input.title,
              kind: input.kind,
              mimeType,
              summary,
              tags,
              pinned,
              currentVersion: nextVersion,
              sourceThreadId,
              sourceRunId,
              sourcePath,
              createdAt,
              updatedAt: now,
              archivedAt: null,
            },
            version: {
              id: versionId,
              artifactId,
              version: nextVersion,
              sha256: hash,
              byteSize,
              changeNote,
              createdByThreadId: sourceThreadId,
              createdByRunId: sourceRunId,
              createdAt: now,
            },
            content: preparedContent,
          };

          if (existing === undefined) {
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
                ${artifactId},
                ${input.projectId},
                ${slug},
                ${input.title},
                ${input.kind},
                ${mimeType},
                ${summary},
                ${encodeJson(tags)},
                ${pinned ? 1 : 0},
                ${nextVersion},
                ${sourceThreadId},
                ${sourceRunId},
                ${sourcePath},
                ${createdAt},
                ${now},
                ${null}
              )
            `;
          } else {
            yield* db.sql`
              UPDATE hub_artifacts SET
                title = ${input.title},
                kind = ${input.kind},
                mime_type = ${mimeType},
                summary = ${summary},
                tags_json = ${encodeJson(tags)},
                pinned = ${pinned ? 1 : 0},
                current_version = ${nextVersion},
                source_thread_id = ${sourceThreadId},
                source_run_id = ${sourceRunId},
                source_path = ${sourcePath},
                updated_at = ${now},
                archived_at = NULL
              WHERE id = ${artifactId}
            `;
          }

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
              ${versionId},
              ${artifactId},
              ${nextVersion},
              ${hash},
              ${byteSize},
              ${storageRelPath},
              ${changeNote},
              ${sourceThreadId},
              ${sourceRunId},
              ${now}
            )
          `;

          if (input.onInTransaction !== undefined) {
            yield* input.onInTransaction(published);
          }

          return {
            mutated: true as const,
            published,
          };
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "artifact.publishTx", cause })),
        }),
        Effect.tapError(() =>
          writtenAbsPath === null ? Effect.void : Effect.ignore(fs.remove(writtenAbsPath)),
        ),
      );

    if (!txResult.mutated) {
      const existingAbsPath = path.join(
        db.artifactsDir(input.projectId),
        txResult.versionRow.storage_rel_path,
      );
      const existingContent = yield* fs
        .readFileString(existingAbsPath)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.publish.readExistingBlob", cause }),
          ),
        );
      return {
        artifact: decodeArtifact(txResult.artifactRow),
        version: decodeVersion(txResult.versionRow),
        content: existingContent,
      };
    }

    yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });

    return txResult.published;
  });

  const publish: ProjectArtifactService["Service"]["publish"] = Effect.fn(
    "ProjectArtifactService.publish",
  )(function* (input) {
    const validated = yield* validatePublishInput({
      slug: input.slug,
      title: input.title,
      kind: input.kind,
      ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
      content: input.content,
    });
    const coordinator = canvasPublishCoordinator;
    if (input.canvasPublishMeta?.skipRoomSync !== true && coordinator !== null) {
      const existingRows = yield* db.sql<{ readonly id: string; readonly kind: string }>`
        SELECT id, kind FROM hub_artifacts
        WHERE project_id = ${input.projectId} AND slug = ${validated.slug}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "artifact.publish.lookupCanvas", cause }),
        ),
      );
      const existing = existingRows[0];
      if (existing !== undefined && existing.kind === "canvas") {
        return yield* coordinator(
          {
            projectId: input.projectId,
            artifactId: existing.id,
            nextKind: validated.kind,
            ...(input.expectedVersion === undefined
              ? {}
              : { expectedVersion: input.expectedVersion }),
            meta: input.canvasPublishMeta ?? {},
          },
          () => executePublish(input, validated),
        ).pipe(
          Effect.catchTags({
            ProjectHubNotFoundError: (error) =>
              error.entity === "ProjectArtifact" && error.id === existing.id
                ? executePublish(input, validated)
                : Effect.fail(
                    new ProjectHubStorageError({
                      operation: "artifact.publish.canvasCoordinator",
                      cause: error,
                    }),
                  ),
          }),
        );
      }
    }
    return yield* executePublish(input, validated);
  });

  const pin: ProjectArtifactService["Service"]["pin"] = Effect.fn("ProjectArtifactService.pin")(
    function* (projectId, artifactId, pinned) {
      const now = yield* nowIso;
      yield* db.sql`
        UPDATE hub_artifacts
        SET pinned = ${pinned ? 1 : 0}, updated_at = ${now}
        WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.pin", cause }),
        ),
      );
      const rows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.pin.read", cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* new ProjectHubNotFoundError({ entity: "ProjectArtifact", id: artifactId });
      }
      yield* configService.notifyChange({ projectId, area: "artifacts" });
      return decodeArtifact(row);
    },
  );

  const archive: ProjectArtifactService["Service"]["archive"] = Effect.fn(
    "ProjectArtifactService.archive",
  )(function* (projectId, artifactId, archived, options) {
    const now = yield* nowIso;
    const matchBySlug = options?.matchBySlug === true;

    const runArchiveTx = () =>
      db.sql
        .withTransaction(
          Effect.gen(function* () {
            const byIdRows = yield* db.sql<ArtifactRow>`
              SELECT * FROM hub_artifacts
              WHERE project_id = ${projectId} AND id = ${artifactId}
              LIMIT 1
            `;
            let existing = byIdRows[0];
            if (existing === undefined && matchBySlug) {
              const bySlugRows = yield* db.sql<ArtifactRow>`
                SELECT * FROM hub_artifacts
                WHERE project_id = ${projectId} AND slug = ${artifactId}
                LIMIT 1
              `;
              existing = bySlugRows[0];
            }
            if (existing === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectArtifact",
                id: artifactId,
              });
            }
            const alreadyArchived = existing.archived_at !== null;
            if (alreadyArchived === archived) {
              return { row: existing, mutated: false as const };
            }
            const updatedRows = yield* db.sql<ArtifactRow>`
              UPDATE hub_artifacts
              SET archived_at = ${archived ? now : null}, updated_at = ${now}
              WHERE project_id = ${projectId} AND id = ${existing.id}
              RETURNING *
            `;
            const updated = updatedRows[0];
            if (updated === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectArtifact",
                id: artifactId,
              });
            }
            return { row: updated, mutated: true as const };
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "artifact.archive", cause })),
          }),
        );

    let txResult: { readonly row: ArtifactRow; readonly mutated: boolean };
    const archiveCoordinator = canvasArchiveCoordinator;
    if (archived && archiveCoordinator !== null) {
      const targetRows = yield* db.sql<{
        readonly id: string;
        readonly kind: string;
        readonly archived_at: string | null;
      }>`
        SELECT id, kind, archived_at FROM hub_artifacts
        WHERE project_id = ${projectId} AND id = ${artifactId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "artifact.archive.lookupCanvas", cause }),
        ),
      );
      let target = targetRows[0];
      if (target === undefined && matchBySlug) {
        const slugRows = yield* db.sql<{
          readonly id: string;
          readonly kind: string;
          readonly archived_at: string | null;
        }>`
          SELECT id, kind, archived_at FROM hub_artifacts
          WHERE project_id = ${projectId} AND slug = ${artifactId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.archive.lookupCanvasSlug", cause }),
          ),
        );
        target = slugRows[0];
      }
      if (target !== undefined && target.kind === "canvas" && target.archived_at === null) {
        txResult = yield* archiveCoordinator({ projectId, artifactId: target.id }, runArchiveTx);
      } else {
        txResult = yield* runArchiveTx();
      }
    } else {
      txResult = yield* runArchiveTx();
    }

    if (txResult.mutated) {
      yield* configService.notifyChange({ projectId, area: "artifacts" });
    }
    return decodeArtifact(txResult.row);
  });

  const history: ProjectArtifactService["Service"]["history"] = Effect.fn(
    "ProjectArtifactService.history",
  )(function* (projectId, artifactId) {
    const artifactRows = yield* db.sql<ArtifactRow>`
      SELECT * FROM hub_artifacts
      WHERE project_id = ${projectId} AND (id = ${artifactId} OR slug = ${artifactId})
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.history.meta", cause }),
      ),
    );
    const artifact = artifactRows[0];
    if (artifact === undefined) {
      return yield* new ProjectHubNotFoundError({ entity: "ProjectArtifact", id: artifactId });
    }
    const versionRows = yield* db.sql<ArtifactVersionRow>`
      SELECT * FROM hub_artifact_versions
      WHERE artifact_id = ${artifact.id}
      ORDER BY version DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.history.list", cause }),
      ),
    );
    return versionRows.map(decodeVersion);
  });

  const resolveArtifactAndVersion: ProjectArtifactService["Service"]["resolveArtifactAndVersion"] =
    Effect.fn("ProjectArtifactService.resolveArtifactAndVersion")(
      function* (projectId, artifactIdOrSlug, requestedVersion) {
        const artifactRows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND (id = ${artifactIdOrSlug} OR slug = ${artifactIdOrSlug})
        LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.resolve.meta", cause }),
          ),
        );
        const artifactRow = artifactRows[0];
        if (artifactRow === undefined) {
          return yield* new ProjectHubNotFoundError({
            entity: "ProjectArtifact",
            id: artifactIdOrSlug,
          });
        }
        const targetVersion = requestedVersion ?? Number(artifactRow.current_version);
        const versionRows = yield* db.sql<ArtifactVersionRow>`
        SELECT * FROM hub_artifact_versions
        WHERE artifact_id = ${artifactRow.id} AND version = ${targetVersion}
        LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.resolve.version", cause }),
          ),
        );
        const versionRow = versionRows[0];
        if (versionRow === undefined) {
          return yield* new ProjectHubNotFoundError({
            entity: "ProjectArtifactVersion",
            id: `${artifactRow.slug}@v${targetVersion}`,
          });
        }
        return {
          artifact: decodeArtifact(artifactRow),
          version: decodeVersion(versionRow),
        };
      },
    );

  const hydrateCommentThreads = Effect.fn("ProjectArtifactService.hydrateCommentThreads")(
    function* (
      projectId: ProjectId,
      anchorRows: ReadonlyArray<ArtifactCommentAnchorRow>,
      options?: { readonly includeHidden?: boolean | undefined },
    ) {
      if (anchorRows.length === 0) {
        return [] as ReadonlyArray<ProjectArtifactCommentThread>;
      }
      const includeHidden = options?.includeHidden === true;
      const anchorIds = anchorRows.map((row) => row.id);
      const rootPostIds = anchorRows.map((row) => row.root_post_id);

      const rootPlaceholders = rootPostIds.map(() => "?").join(", ");
      const rootPostRows = yield* db.sql
        .unsafe<BoardPostRow>(
          `SELECT * FROM hub_posts WHERE project_id = ? AND id IN (${rootPlaceholders})`,
          [projectId, ...rootPostIds],
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comments.rootPosts", cause }),
          ),
        );
      const rootPostById = new Map<string, ProjectBoardPost>(
        rootPostRows.map((row) => [row.id, decodeBoardPost(row)]),
      );

      const anchorPlaceholders = anchorIds.map(() => "?").join(", ");
      const replyRows = yield* db.sql
        .unsafe<ArtifactCommentReplyPostRow>(
          `SELECT r.anchor_id, p.id, p.project_id, p.channel_id, p.task_id,
                  p.author_kind, p.author_thread_id, p.author_label, p.kind,
                  p.body, p.artifact_ids_json, p.mentions_json, p.created_at
           FROM hub_artifact_comment_replies r
           INNER JOIN hub_posts p ON p.id = r.post_id
           WHERE r.project_id = ? AND r.anchor_id IN (${anchorPlaceholders})
           ORDER BY r.created_at ASC, r.id ASC`,
          [projectId, ...anchorIds],
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comments.replies", cause }),
          ),
        );

      const externalMapRows = yield* db.sql
        .unsafe<ExternalCommentMapRow>(
          `SELECT cloud_comment_id, share_id, local_anchor_id, local_post_id,
                  origin, external_author_user_id, external_author_email,
                  hidden_at, hidden_by, deleted_at
           FROM hub_artifact_external_comment_map
           WHERE project_id = ?
             AND local_anchor_id IN (${anchorPlaceholders})
             AND local_post_id IS NOT NULL`,
          [projectId, ...anchorIds],
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comments.externalMap", cause }),
          ),
        );

      const mapByPostId = new Map<string, ExternalCommentMapRow>();
      const shareIds = new Set<string>();
      for (const mapRow of externalMapRows) {
        mapByPostId.set(mapRow.local_post_id, mapRow);
        shareIds.add(mapRow.share_id);
      }

      const activeShareIds = new Set<string>();
      if (shareIds.size > 0) {
        const shareIdList = Array.from(shareIds);
        const sharePlaceholders = shareIdList.map(() => "?").join(", ");
        const activeShares = yield* db.sql
          .unsafe<{ readonly share_id: string }>(
            `SELECT share_id FROM hub_artifact_shares WHERE project_id = ? AND share_id IN (${sharePlaceholders})`,
            [projectId, ...shareIdList],
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "artifact.comments.activeShares", cause }),
            ),
          );
        for (const share of activeShares) {
          activeShareIds.add(share.share_id);
        }
      }

      const toExternalInfo = (row: ExternalCommentMapRow): ProjectArtifactExternalCommentInfo => ({
        cloudCommentId: row.cloud_comment_id,
        shareId: row.share_id,
        origin: (row.origin === "hub" ? "hub" : "external") satisfies ShareCommentOrigin,
        authorUserId: row.external_author_user_id,
        authorEmail: row.external_author_email,
        hiddenAt: row.hidden_at,
        hiddenBy: row.hidden_by,
        deletedAt: row.deleted_at,
      });

      const repliesByAnchor = new Map<string, Array<ProjectBoardPost>>();
      for (const row of replyRows) {
        const mapRow = mapByPostId.get(row.id);
        if (mapRow?.deleted_at !== undefined && mapRow.deleted_at !== null) {
          continue;
        }
        if (!includeHidden && mapRow?.hidden_at !== undefined && mapRow.hidden_at !== null) {
          continue;
        }
        const list = repliesByAnchor.get(row.anchor_id);
        const post = decodeBoardPost(row);
        if (list === undefined) {
          repliesByAnchor.set(row.anchor_id, [post]);
        } else {
          list.push(post);
        }
      }

      const threads: Array<ProjectArtifactCommentThread> = [];
      for (const row of anchorRows) {
        const rootPost = rootPostById.get(row.root_post_id);
        if (rootPost === undefined) continue;
        const rootMap = mapByPostId.get(rootPost.id);
        if (rootMap?.deleted_at !== undefined && rootMap.deleted_at !== null) {
          continue;
        }
        if (!includeHidden && rootMap?.hidden_at !== undefined && rootMap.hidden_at !== null) {
          continue;
        }
        const replies = repliesByAnchor.get(row.id) ?? [];
        const commentsByPostId: Record<string, ProjectArtifactExternalCommentInfo> = {};
        if (rootMap !== undefined) {
          commentsByPostId[rootPost.id] = toExternalInfo(rootMap);
        }
        for (const reply of replies) {
          const replyMap = mapByPostId.get(reply.id);
          if (replyMap !== undefined) {
            commentsByPostId[reply.id] = toExternalInfo(replyMap);
          }
        }
        const sharedThread: ProjectArtifactSharedThreadMeta | undefined =
          rootMap !== undefined
            ? {
                shareId: rootMap.share_id,
                shareActive: activeShareIds.has(rootMap.share_id),
                rootCloudCommentId: rootMap.cloud_comment_id,
                hiddenAt: rootMap.hidden_at,
                hiddenBy: rootMap.hidden_by,
                deletedAt: rootMap.deleted_at,
                commentsByPostId,
              }
            : undefined;
        threads.push({
          anchor: decodeArtifactCommentAnchor(row),
          rootPost,
          replies,
          ...(sharedThread === undefined ? {} : { sharedThread }),
        });
      }
      return threads;
    },
  );

  const listComments: ProjectArtifactService["Service"]["listComments"] = Effect.fn(
    "ProjectArtifactService.listComments",
  )(function* (projectId, artifactIdOrSlug, options) {
    const artifactRows = yield* db.sql<ArtifactRow>`
      SELECT * FROM hub_artifacts
      WHERE project_id = ${projectId} AND (id = ${artifactIdOrSlug} OR slug = ${artifactIdOrSlug})
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.comments.lookup", cause }),
      ),
    );
    const artifactRow = artifactRows[0];
    if (artifactRow === undefined) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectArtifact",
        id: artifactIdOrSlug,
      });
    }
    const includeResolved = options?.includeResolved === true;
    const anchorRows = includeResolved
      ? yield* db.sql<ArtifactCommentAnchorRow>`
          SELECT * FROM hub_artifact_comment_anchors
          WHERE project_id = ${projectId} AND artifact_id = ${artifactRow.id}
          ORDER BY created_at ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.comments.list", cause }),
          ),
        )
      : yield* db.sql<ArtifactCommentAnchorRow>`
          SELECT * FROM hub_artifact_comment_anchors
          WHERE project_id = ${projectId}
            AND artifact_id = ${artifactRow.id}
            AND resolved_at IS NULL
          ORDER BY created_at ASC, id ASC
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "artifact.comments.list", cause }),
          ),
        );
    return yield* hydrateCommentThreads(projectId, anchorRows, {
      includeHidden: options?.includeHidden === true,
    });
  });

  const getCommentThread: ProjectArtifactService["Service"]["getCommentThread"] = Effect.fn(
    "ProjectArtifactService.getCommentThread",
  )(function* (projectId, anchorId, options) {
    const rows = yield* db.sql<ArtifactCommentAnchorRow>`
      SELECT * FROM hub_artifact_comment_anchors
      WHERE project_id = ${projectId} AND id = ${anchorId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.comment.get", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectArtifactCommentAnchor",
        id: anchorId,
      });
    }
    const threads = yield* hydrateCommentThreads(projectId, [row], {
      includeHidden: options?.includeHidden === true,
    });
    const thread = threads[0];
    if (thread === undefined) {
      return yield* new ProjectHubNotFoundError({
        entity: "ProjectArtifactCommentAnchor",
        id: anchorId,
      });
    }
    return thread;
  });

  const getCommentRoutingContextByPostId: ProjectArtifactService["Service"]["getCommentRoutingContextByPostId"] =
    Effect.fn("ProjectArtifactService.getCommentRoutingContextByPostId")(
      function* (projectId, postId) {
        const rootRows = yield* db.sql<ArtifactCommentAnchorRow>`
        SELECT * FROM hub_artifact_comment_anchors
        WHERE project_id = ${projectId} AND root_post_id = ${postId}
        LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comment.routing.root", cause }),
          ),
        );
        let anchorRow = rootRows[0];
        let isReply = false;
        if (anchorRow === undefined) {
          const replyAnchorRows = yield* db.sql<ArtifactCommentAnchorRow>`
          SELECT a.*
          FROM hub_artifact_comment_replies r
          INNER JOIN hub_artifact_comment_anchors a ON a.id = r.anchor_id
          WHERE r.project_id = ${projectId} AND r.post_id = ${postId}
          LIMIT 1
        `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "artifact.comment.routing.reply", cause }),
            ),
          );
          anchorRow = replyAnchorRows[0];
          isReply = anchorRow !== undefined;
        }
        if (anchorRow === undefined) {
          return null;
        }
        const artifactRows = yield* db.sql<ArtifactRow>`
        SELECT * FROM hub_artifacts
        WHERE project_id = ${projectId} AND id = ${anchorRow.artifact_id}
        LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comment.routing.artifact", cause }),
          ),
        );
        const artifactRow = artifactRows[0];
        if (artifactRow === undefined) {
          return null;
        }
        const versionRows = yield* db.sql<{ readonly created_by_thread_id: string | null }>`
        SELECT created_by_thread_id
        FROM hub_artifact_versions
        WHERE artifact_id = ${anchorRow.artifact_id} AND version = ${anchorRow.artifact_version}
        LIMIT 1
      `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "artifact.comment.routing.version", cause }),
          ),
        );
        return {
          anchor: decodeArtifactCommentAnchor(anchorRow),
          artifact: decodeArtifact(artifactRow),
          versionAuthorThreadId: (versionRows[0]?.created_by_thread_id ?? null) as ThreadId | null,
          isReply,
        };
      },
    );

  const insertCommentAnchorInTx: ProjectArtifactService["Service"]["insertCommentAnchorInTx"] =
    Effect.fn("ProjectArtifactService.insertCommentAnchorInTx")(function* (input) {
      const id = input.id ?? (yield* nextUuid());
      const anchorKind: ProjectArtifactCommentAnchorKind = input.anchorKind ?? "text_range";
      yield* db.sql`
        INSERT INTO hub_artifact_comment_anchors (
          id,
          project_id,
          artifact_id,
          artifact_version,
          root_post_id,
          anchor_kind, element_selector,
          quote,
          prefix_context,
          suffix_context,
          start_offset,
          end_offset,
          resolved_at,
          resolved_by,
          created_at,
          updated_at
        ) VALUES (
          ${id},
          ${input.projectId},
          ${input.artifactId},
          ${input.artifactVersion},
          ${input.rootPostId},
          ${storedCommentAnchorKind(anchorKind)}, ${input.elementSelector ?? null},
          ${input.quote},
          ${input.prefixContext},
          ${input.suffixContext},
          ${input.startOffset},
          ${input.endOffset},
          ${null},
          ${null},
          ${input.createdAt},
          ${input.createdAt}
        )
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "artifact.comment.insert", cause }),
        ),
      );
      return {
        id,
        projectId: input.projectId,
        artifactId: input.artifactId,
        artifactVersion: input.artifactVersion,
        rootPostId: input.rootPostId,
        anchorKind,
        ...(input.elementSelector ? { elementSelector: input.elementSelector } : {}),
        quote: input.quote,
        prefixContext: input.prefixContext,
        suffixContext: input.suffixContext,
        startOffset: input.startOffset,
        endOffset: input.endOffset,
        resolvedAt: null,
        resolvedBy: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      };
    });

  const insertCommentReplyInTx: ProjectArtifactService["Service"]["insertCommentReplyInTx"] =
    Effect.fn("ProjectArtifactService.insertCommentReplyInTx")(function* (input) {
      const id = yield* nextUuid();
      yield* db.sql`
        INSERT INTO hub_artifact_comment_replies (
          id,
          project_id,
          anchor_id,
          post_id,
          created_at
        ) VALUES (
          ${id},
          ${input.projectId},
          ${input.anchorId},
          ${input.postId},
          ${input.createdAt}
        )
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "artifact.comment.insertReply", cause }),
        ),
      );
      yield* db.sql`
        UPDATE hub_artifact_comment_anchors
        SET updated_at = ${input.createdAt}
        WHERE project_id = ${input.projectId} AND id = ${input.anchorId}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "artifact.comment.touchAnchor", cause }),
        ),
      );
    });

  const resolveComment: ProjectArtifactService["Service"]["resolveComment"] = Effect.fn(
    "ProjectArtifactService.resolveComment",
  )(function* (input) {
    const includeHidden = input.includeHidden === true;
    if (!includeHidden) {
      yield* getCommentThread(input.projectId, input.anchorId, { includeHidden: false });
    }
    const now = yield* nowIso;
    const resolvedAt = input.resolved ? now : null;
    const resolvedBy = input.resolved ? (input.resolvedBy ?? "You") : null;
    yield* db.sql`
      UPDATE hub_artifact_comment_anchors
      SET resolved_at = ${resolvedAt}, resolved_by = ${resolvedBy}, updated_at = ${now}
      WHERE project_id = ${input.projectId} AND id = ${input.anchorId}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "artifact.comment.resolve", cause }),
      ),
    );
    const updated = yield* getCommentThread(input.projectId, input.anchorId, {
      includeHidden,
    });
    yield* configService.notifyChange({ projectId: input.projectId, area: "artifacts" });
    return updated;
  });

  return ProjectArtifactService.of({
    list,
    read,
    validatePublishInput,
    publish,
    registerCanvasPublishCoordinator,
    registerCanvasArchiveCoordinator,
    pin,
    archive,
    history,
    resolveArtifactAndVersion,
    listComments,
    getCommentThread,
    getCommentRoutingContextByPostId,
    insertCommentAnchorInTx,
    insertCommentReplyInTx,
    resolveComment,
  });
});

export const layer = Layer.effect(ProjectArtifactService, make);
