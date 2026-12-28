import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectArtifactContent,
  type ProjectArtifactKind,
  ProjectBoardTask,
  type ProjectBoardTaskStatus,
  ProjectInboxEvent,
  type ProjectInboxEventKind,
  type ProjectInboxEventSourceType,
  ProjectMemoryFile,
  type ProjectMemoryActorKind,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Activity from "effect/workflow/Activity";
import * as DurableDeferred from "effect/workflow/DurableDeferred";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import { decodeJson, encodeJson, makeSha256Hasher, nowIso } from "./projectHubUtils.ts";

const BOARD_TASK_DEFERRED_PREFIX = "project-hub/board-task/";
const EPISODIC_DIR_PREFIX = "episodic/";

export const ProjectHubWorkflowError = Schema.Union([
  ProjectHubNotFoundError,
  ProjectHubConflictError,
  ProjectHubValidationError,
  ProjectHubNotEnabledError,
  ProjectHubStorageError,
]);
export type ProjectHubWorkflowError = typeof ProjectHubWorkflowError.Type;

export const CreateBoardTaskResult = Schema.Struct({
  task: ProjectBoardTask,
  created: Schema.Boolean,
});
export type CreateBoardTaskResult = typeof CreateBoardTaskResult.Type;

export const BoardTaskCompletedOutcome = Schema.Struct({
  status: Schema.Literal("completed"),
  task: ProjectBoardTask,
});
export type BoardTaskCompletedOutcome = typeof BoardTaskCompletedOutcome.Type;

/** Only for waiters that opt in with `until: "delivered"`: the branch is delivered but not landed. */
export const BoardTaskDeliveredOutcome = Schema.Struct({
  status: Schema.Literal("delivered"),
  task: ProjectBoardTask,
});
export type BoardTaskDeliveredOutcome = typeof BoardTaskDeliveredOutcome.Type;

export const BoardTaskFailedOutcome = Schema.Struct({
  status: Schema.Literal("failed"),
  task: ProjectBoardTask,
  reason: Schema.NullOr(Schema.String),
});
export type BoardTaskFailedOutcome = typeof BoardTaskFailedOutcome.Type;

export const BoardTaskCanceledOutcome = Schema.Struct({
  status: Schema.Literal("canceled"),
  task: ProjectBoardTask,
  reason: Schema.NullOr(Schema.String),
});
export type BoardTaskCanceledOutcome = typeof BoardTaskCanceledOutcome.Type;

export const BoardTaskOutcome = Schema.Union([
  BoardTaskCompletedOutcome,
  BoardTaskDeliveredOutcome,
  BoardTaskFailedOutcome,
  BoardTaskCanceledOutcome,
]);
export type BoardTaskOutcome = typeof BoardTaskOutcome.Type;

export const PublishArtifactResult = Schema.Struct({
  content: ProjectArtifactContent,
  created: Schema.Boolean,
});
export type PublishArtifactResult = typeof PublishArtifactResult.Type;

export const AppendEpisodicMemoryResult = Schema.Struct({
  file: ProjectMemoryFile,
  appended: Schema.Boolean,
});
export type AppendEpisodicMemoryResult = typeof AppendEpisodicMemoryResult.Type;

export const EnqueueInboxEventResult = Schema.Struct({
  event: ProjectInboxEvent,
  enqueued: Schema.Boolean,
});
export type EnqueueInboxEventResult = typeof EnqueueInboxEventResult.Type;

const BoardTaskWaitRegistration = Schema.Union([
  Schema.TaggedStruct("terminal", {
    outcome: BoardTaskOutcome,
  }),
  Schema.TaggedStruct("waiting", {}),
]);
type BoardTaskWaitRegistration = typeof BoardTaskWaitRegistration.Type;

export interface BoardTaskWaiterRegisteredSignal {
  readonly projectId: ProjectId;
  readonly taskId: string;
  readonly token: DurableDeferred.Token;
}

interface IdempotencyRow {
  readonly project_id: string;
  readonly operation: string;
  readonly idempotency_key: string;
  readonly entity_id: string;
  readonly metadata_json: string;
  readonly created_at: string;
}

export type BoardTaskWaitUntil = "landed" | "delivered";

interface WaiterRow {
  readonly token: string;
  readonly project_id: string;
  readonly task_id: string;
  readonly deferred_name: string;
  readonly until_state?: BoardTaskWaitUntil | null;
  readonly created_at: string;
}

interface InboxEventRow {
  readonly id: string;
  readonly project_id: string;
  readonly kind: ProjectInboxEventKind;
  readonly source_type: ProjectInboxEventSourceType;
  readonly source_id: string | null;
  readonly dedupe_key: string | null;
  readonly priority: number;
  readonly payload_json: string;
  readonly status: ProjectInboxEvent["status"];
  readonly coalesced_into_batch_id: string | null;
  readonly coordinator_run_id: string | null;
  readonly created_at: string;
  readonly processed_at: string | null;
}

export interface CreateBoardTaskInput {
  readonly projectId: ProjectId;
  readonly idempotencyKey: string;
  readonly channelName?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly priority?: number | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly targetEnvironmentId?: EnvironmentId | null | undefined;
  readonly createdByThreadId?: ThreadId | null | undefined;
}

export interface ReadArtifactInput {
  readonly projectId: ProjectId;
  readonly artifactIdOrSlug: string;
  readonly version?: number | undefined;
}

export interface PublishArtifactInput {
  readonly projectId: ProjectId;
  readonly idempotencyKey: string;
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
}

export interface AppendEpisodicMemoryInput {
  readonly projectId: ProjectId;
  readonly idempotencyKey: string;
  readonly text: string;
  readonly relPath?: string | undefined;
  readonly reason?: string | undefined;
  readonly actorThreadId?: ThreadId | null | undefined;
  readonly actorKind?: ProjectMemoryActorKind | undefined;
}

export interface EnqueueInboxEventInput {
  readonly projectId: ProjectId;
  readonly kind: ProjectInboxEventKind;
  readonly sourceType?: ProjectInboxEventSourceType | undefined;
  readonly sourceId?: string | null | undefined;
  readonly dedupeKey: string;
  readonly priority?: number | undefined;
  readonly payload: Schema.Json;
}

const isTerminalTaskStatus = (
  status: ProjectBoardTaskStatus,
): status is "completed" | "failed" | "canceled" =>
  status === "completed" || status === "failed" || status === "canceled";

const toBoardTaskOutcome = (
  task: ProjectBoardTask,
  until: BoardTaskWaitUntil,
): BoardTaskOutcome | null => {
  if (task.status === "completed") {
    return { status: "completed", task };
  }
  if (until === "delivered" && task.review !== undefined) {
    return { status: "delivered", task };
  }
  if (task.status === "failed") {
    return { status: "failed", task, reason: task.resultSummary };
  }
  if (task.status === "canceled") {
    return { status: "canceled", task, reason: task.resultSummary };
  }
  return null;
};

const boardTaskDeferredName = (name: string): string => `${BOARD_TASK_DEFERRED_PREFIX}${name}`;

/** DevOps fix tasks are approved and merged after the loop, so their waiters resume on delivery. */
export const DEVOPS_FIX_TASK_WAIT_NAME = "await-fix-task";

// Fix waiters registered before waiters recorded a mode were stored as `landed` and would never wake.
const waiterUntil = (
  deferredName: string,
  recorded: BoardTaskWaitUntil | null | undefined,
): BoardTaskWaitUntil =>
  deferredName === boardTaskDeferredName(DEVOPS_FIX_TASK_WAIT_NAME)
    ? "delivered"
    : (recorded ?? "landed");

const makeBoardTaskDeferred = (deferredName: string) =>
  DurableDeferred.make(deferredName, {
    success: BoardTaskOutcome,
    error: ProjectHubWorkflowError,
  });

const episodicMemoryMarker = (hash: string): string => `<!-- workflow-memory:${hash} -->`;

const decodeInboxEventRow = (row: InboxEventRow): ProjectInboxEvent => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  kind: row.kind,
  sourceType: row.source_type,
  sourceId: row.source_id,
  dedupeKey: row.dedupe_key,
  priority: Number(row.priority),
  payload: decodeJson<Schema.Json>(row.payload_json),
  status: row.status,
  coalescedIntoBatchId: row.coalesced_into_batch_id,
  coordinatorRunId: row.coordinator_run_id as RunId | null,
  createdAt: row.created_at,
  processedAt: row.processed_at,
});

// ClusterWorkflowEngine reads its own 64-bit ids with SafeIntegers=true; Project Hub tables use plain JS numbers.
const withHubSql = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  effect.pipe(Effect.provideService(SqlClient.SafeIntegers, false));

const withWorkflowEngine = <A, E>(
  engine: WorkflowEngine.WorkflowEngine["Service"],
  effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>,
): Effect.Effect<A, E> =>
  effect.pipe(
    Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
    Effect.provideService(SqlClient.SafeIntegers, true),
  );

const requireNonEmpty = (
  field: string,
  value: string,
): Effect.Effect<string, ProjectHubValidationError> => {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Effect.fail(new ProjectHubValidationError({ field, reason: "must not be empty" }));
  }
  return Effect.succeed(trimmed);
};

export class ProjectHubWorkflowBridge extends Context.Service<
  ProjectHubWorkflowBridge,
  {
    readonly waiterRegistered: Stream.Stream<BoardTaskWaiterRegisteredSignal>;
    readonly createBoardTask: (
      input: CreateBoardTaskInput,
    ) => Effect.Effect<CreateBoardTaskResult, ProjectHubWorkflowError>;
    readonly readArtifact: (
      input: ReadArtifactInput,
    ) => Effect.Effect<ProjectArtifactContent, ProjectHubWorkflowError>;
    readonly publishArtifact: (
      input: PublishArtifactInput,
    ) => Effect.Effect<PublishArtifactResult, ProjectHubWorkflowError>;
    readonly appendEpisodicMemory: (
      input: AppendEpisodicMemoryInput,
    ) => Effect.Effect<AppendEpisodicMemoryResult, ProjectHubWorkflowError>;
    readonly enqueueInboxEvent: (
      input: EnqueueInboxEventInput,
    ) => Effect.Effect<EnqueueInboxEventResult, ProjectHubWorkflowError>;
    readonly registerBoardTaskWaiter: (input: {
      readonly projectId: ProjectId;
      readonly taskId: string;
      readonly deferredName: string;
      readonly token: DurableDeferred.Token;
      readonly until?: BoardTaskWaitUntil | undefined;
    }) => Effect.Effect<BoardTaskWaitRegistration, ProjectHubWorkflowError>;
    readonly reconcilePendingWaiters: (
      engine: WorkflowEngine.WorkflowEngine["Service"],
      filter?: { readonly projectId?: ProjectId; readonly taskId?: string },
    ) => Effect.Effect<number, ProjectHubStorageError>;
    readonly watchWorkflowEngine: (
      engine: WorkflowEngine.WorkflowEngine["Service"],
    ) => Effect.Effect<void, ProjectHubStorageError, Scope.Scope>;
    readonly ensureWorkflowEngineWatcher: (
      engine: WorkflowEngine.WorkflowEngine["Service"],
    ) => Effect.Effect<void>;
  }
>()("t3/projectHub/ProjectHubWorkflowBridge") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const board = yield* ProjectBoardService.ProjectBoardService;
  const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const inbox = yield* ProjectInboxService.ProjectInboxService;
  const sha256Hex = yield* makeSha256Hasher;
  const bridgeScope = yield* Scope.Scope;

  const mutationMutex = Semaphore.makeUnsafe(1);
  const reconcileMutex = Semaphore.makeUnsafe(1);
  const watchedEngines = new WeakSet<WorkflowEngine.WorkflowEngine["Service"]>();
  const waiterRegisteredPubSub = yield* PubSub.unbounded<BoardTaskWaiterRegisteredSignal>();

  // Bridge tables use a non-`hub_` prefix so ProjectHubDb's schema migrations and `hub_%` table layout remain untouched.
  yield* withHubSql(
    Effect.gen(function* () {
      yield* db.sql`
        CREATE TABLE IF NOT EXISTS project_hub_workflow_idempotency (
          project_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, operation, idempotency_key)
        )
      `;
      yield* db.sql`
        CREATE TABLE IF NOT EXISTS project_hub_workflow_waiters (
          token TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          deferred_name TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `;
      yield* db.sql`
        CREATE INDEX IF NOT EXISTS idx_project_hub_workflow_waiters_task
          ON project_hub_workflow_waiters(project_id, task_id)
      `;
      const waiterColumns = yield* db.sql<{ readonly name: string }>`
        PRAGMA table_info(project_hub_workflow_waiters)
      `;
      if (!waiterColumns.some((column) => column.name === "until_state")) {
        yield* db.sql`
          ALTER TABLE project_hub_workflow_waiters
            ADD COLUMN until_state TEXT NOT NULL DEFAULT 'landed'
        `;
      }
    }),
  ).pipe(
    Effect.mapError(
      (cause) => new ProjectHubStorageError({ operation: "workflowBridge.initSchema", cause }),
    ),
  );

  const ensureEnabled = Effect.fn("ProjectHubWorkflowBridge.ensureEnabled")(function* (
    projectId: ProjectId,
  ) {
    const enabled = yield* withHubSql(configService.isEnabled(projectId));
    if (!enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
  });

  const lookupIdempotency = Effect.fn("ProjectHubWorkflowBridge.lookupIdempotency")(function* (
    projectId: ProjectId,
    operation: string,
    idempotencyKey: string,
  ) {
    const rows = yield* withHubSql(
      db.sql<IdempotencyRow>`
        SELECT * FROM project_hub_workflow_idempotency
        WHERE project_id = ${projectId}
          AND operation = ${operation}
          AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: `workflowBridge.idempotency.lookup.${operation}`,
            cause,
          }),
      ),
    );
    return rows[0] ?? null;
  });

  const insertIdempotencyInTx = Effect.fn("ProjectHubWorkflowBridge.insertIdempotencyInTx")(
    function* (
      projectId: ProjectId,
      operation: string,
      idempotencyKey: string,
      entityId: string,
      metadata: Record<string, unknown>,
    ) {
      const createdAt = yield* nowIso;
      yield* withHubSql(
        db.sql`
          INSERT INTO project_hub_workflow_idempotency (
            project_id,
            operation,
            idempotency_key,
            entity_id,
            metadata_json,
            created_at
          ) VALUES (
            ${projectId},
            ${operation},
            ${idempotencyKey},
            ${entityId},
            ${encodeJson(metadata)},
            ${createdAt}
          )
        `,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: `workflowBridge.idempotency.record.${operation}`,
              cause,
            }),
        ),
      );
    },
  );

  const recordIdempotency = Effect.fn("ProjectHubWorkflowBridge.recordIdempotency")(function* (
    projectId: ProjectId,
    operation: string,
    idempotencyKey: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ) {
    const createdAt = yield* nowIso;
    yield* withHubSql(
      db.sql`
        INSERT OR IGNORE INTO project_hub_workflow_idempotency (
          project_id,
          operation,
          idempotency_key,
          entity_id,
          metadata_json,
          created_at
        ) VALUES (
          ${projectId},
          ${operation},
          ${idempotencyKey},
          ${entityId},
          ${encodeJson(metadata)},
          ${createdAt}
        )
      `,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectHubStorageError({
            operation: `workflowBridge.idempotency.record.${operation}`,
            cause,
          }),
      ),
    );
  });

  const createBoardTask: ProjectHubWorkflowBridge["Service"]["createBoardTask"] = Effect.fn(
    "ProjectHubWorkflowBridge.createBoardTask",
  )(function* (input) {
    const idempotencyKey = yield* requireNonEmpty("idempotencyKey", input.idempotencyKey);
    const title = yield* requireNonEmpty("title", input.title);
    yield* ensureEnabled(input.projectId);

    return yield* mutationMutex.withPermits(1)(
      withHubSql(
        Effect.gen(function* () {
          const existingRecord = yield* lookupIdempotency(
            input.projectId,
            "create_board_task",
            idempotencyKey,
          );
          if (existingRecord !== null) {
            const task = yield* board.getTask(input.projectId, existingRecord.entity_id);
            return { task, created: false };
          }

          const task = yield* board.createTask({
            projectId: input.projectId,
            channelName: input.channelName,
            title,
            description: input.description,
            priority: input.priority,
            labels: input.labels,
            dependsOn: input.dependsOn,
            targetEnvironmentId: input.targetEnvironmentId,
            createdByThreadId: input.createdByThreadId,
            onInTransaction: (createdTask) =>
              insertIdempotencyInTx(
                input.projectId,
                "create_board_task",
                idempotencyKey,
                createdTask.id,
                { taskId: createdTask.id },
              ),
          });
          return { task, created: true };
        }),
      ),
    );
  });

  const readArtifact: ProjectHubWorkflowBridge["Service"]["readArtifact"] = Effect.fn(
    "ProjectHubWorkflowBridge.readArtifact",
  )(function* (input) {
    const artifactIdOrSlug = yield* requireNonEmpty("artifactIdOrSlug", input.artifactIdOrSlug);
    yield* ensureEnabled(input.projectId);
    return yield* withHubSql(artifacts.read(input.projectId, artifactIdOrSlug, input.version));
  });

  const publishArtifact: ProjectHubWorkflowBridge["Service"]["publishArtifact"] = Effect.fn(
    "ProjectHubWorkflowBridge.publishArtifact",
  )(function* (input) {
    const idempotencyKey = yield* requireNonEmpty("idempotencyKey", input.idempotencyKey);
    const title = yield* requireNonEmpty("title", input.title);
    yield* ensureEnabled(input.projectId);

    return yield* mutationMutex.withPermits(1)(
      withHubSql(
        Effect.gen(function* () {
          const existingRecord = yield* lookupIdempotency(
            input.projectId,
            "publish_artifact",
            idempotencyKey,
          );
          if (existingRecord !== null) {
            const meta = decodeJson<{ readonly artifactId?: string; readonly version?: number }>(
              existingRecord.metadata_json,
            );
            const content = yield* artifacts.read(
              input.projectId,
              meta.artifactId ?? existingRecord.entity_id,
              meta.version,
            );
            return { content, created: false };
          }

          const published = yield* artifacts.publish({
            projectId: input.projectId,
            slug: input.slug,
            title,
            kind: input.kind,
            mimeType: input.mimeType,
            summary: input.summary,
            tags: input.tags,
            pinned: input.pinned,
            content: input.content,
            changeNote: input.changeNote,
            sourceThreadId: input.sourceThreadId,
            sourceRunId: input.sourceRunId,
            sourcePath: input.sourcePath,
            onInTransaction: (committed) =>
              insertIdempotencyInTx(
                input.projectId,
                "publish_artifact",
                idempotencyKey,
                committed.artifact.id,
                {
                  artifactId: committed.artifact.id,
                  version: committed.version.version,
                  sha256: committed.version.sha256,
                },
              ),
          });
          return { content: published, created: true };
        }),
      ),
    );
  });

  const appendEpisodicMemory: ProjectHubWorkflowBridge["Service"]["appendEpisodicMemory"] =
    Effect.fn("ProjectHubWorkflowBridge.appendEpisodicMemory")(function* (input) {
      const idempotencyKey = yield* requireNonEmpty("idempotencyKey", input.idempotencyKey);
      const text = yield* requireNonEmpty("text", input.text);
      yield* ensureEnabled(input.projectId);

      const requestedRelPath =
        input.relPath === undefined
          ? undefined
          : yield* ProjectMemoryService.normalizeMemoryRelPath(input.relPath);
      if (requestedRelPath !== undefined && !requestedRelPath.startsWith(EPISODIC_DIR_PREFIX)) {
        return yield* new ProjectHubValidationError({
          field: "relPath",
          reason: `episodic memory path must be under '${EPISODIC_DIR_PREFIX}'`,
        });
      }

      return yield* mutationMutex.withPermits(1)(
        withHubSql(
          memory.withWriteLock((locked) =>
            Effect.gen(function* () {
              const existingRecord = yield* lookupIdempotency(
                input.projectId,
                "append_episodic_memory",
                idempotencyKey,
              );
              if (existingRecord !== null) {
                const meta = decodeJson<{
                  readonly relPath?: string;
                  readonly revision?: number;
                }>(existingRecord.metadata_json);
                const recordedPath = meta.relPath ?? existingRecord.entity_id;
                const existingFile = yield* locked.read(input.projectId, recordedPath);
                return { file: existingFile, appended: false };
              }

              const dateStamp = (yield* nowIso).slice(0, 10);
              const targetRelPath = requestedRelPath ?? `${EPISODIC_DIR_PREFIX}${dateStamp}.md`;
              const marker = episodicMemoryMarker((yield* sha256Hex(idempotencyKey)).slice(0, 32));

              const existing = yield* locked.read(input.projectId, targetRelPath).pipe(
                Effect.catchTags({
                  ProjectHubNotFoundError: () => Effect.succeed(null),
                }),
              );
              if (existing !== null && existing.content.includes(marker)) {
                yield* recordIdempotency(
                  input.projectId,
                  "append_episodic_memory",
                  idempotencyKey,
                  targetRelPath,
                  { relPath: targetRelPath, revision: existing.revision },
                );
                return { file: existing, appended: false };
              }

              const separator =
                existing === null || existing.content.length === 0
                  ? ""
                  : existing.content.endsWith("\n")
                    ? "\n"
                    : "\n\n";
              const nextContent = `${existing?.content ?? ""}${separator}${text}\n${marker}\n`;
              const { revisionId: _revisionId, ...file } = yield* locked.write({
                projectId: input.projectId,
                relPath: targetRelPath,
                content: nextContent,
                ...(existing === null ? {} : { expectedRevision: existing.revision }),
                reason: input.reason ?? "Workflow episodic memory entry",
                actorThreadId: input.actorThreadId,
                actorKind: input.actorKind ?? "system",
                onInTransaction: (written) =>
                  insertIdempotencyInTx(
                    input.projectId,
                    "append_episodic_memory",
                    idempotencyKey,
                    written.relPath,
                    { relPath: written.relPath, revision: written.revision },
                  ),
              });
              return { file, appended: true };
            }),
          ),
        ),
      );
    });

  const enqueueInboxEvent: ProjectHubWorkflowBridge["Service"]["enqueueInboxEvent"] = Effect.fn(
    "ProjectHubWorkflowBridge.enqueueInboxEvent",
  )(function* (input) {
    const dedupeKey = yield* requireNonEmpty("dedupeKey", input.dedupeKey);
    yield* ensureEnabled(input.projectId);

    return yield* mutationMutex.withPermits(1)(
      withHubSql(
        Effect.gen(function* () {
          const existingRecord = yield* lookupIdempotency(
            input.projectId,
            "enqueue_inbox_event",
            dedupeKey,
          );
          if (existingRecord !== null) {
            const rows = yield* db.sql<InboxEventRow>`
              SELECT * FROM hub_inbox_events
              WHERE project_id = ${input.projectId}
                AND id = ${existingRecord.entity_id}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({
                    operation: "workflowBridge.inbox.lookupById",
                    cause,
                  }),
              ),
            );
            const existingRow = rows[0];
            if (existingRow === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectInboxEvent",
                id: existingRecord.entity_id,
              });
            }
            return { event: decodeInboxEventRow(existingRow), enqueued: false };
          }

          const inserted = yield* inbox.enqueueIfUnseen({
            projectId: input.projectId,
            kind: input.kind,
            sourceType: input.sourceType ?? "system",
            sourceId: input.sourceId ?? null,
            dedupeKey,
            ...(input.priority === undefined ? {} : { priority: input.priority }),
            payload: input.payload,
            includeAllStatuses: true,
            onInTransaction: (event) =>
              insertIdempotencyInTx(input.projectId, "enqueue_inbox_event", dedupeKey, event.id, {
                eventId: event.id,
              }),
          });
          if (inserted !== null) {
            return { event: inserted, enqueued: true };
          }

          const rows = yield* db.sql<InboxEventRow>`
            SELECT * FROM hub_inbox_events
            WHERE project_id = ${input.projectId}
              AND dedupe_key = ${dedupeKey}
            ORDER BY CASE status
              WHEN 'pending' THEN 0
              WHEN 'processing' THEN 1
              WHEN 'completed' THEN 2
              WHEN 'failed' THEN 3
              ELSE 4
            END, created_at DESC
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({
                  operation: "workflowBridge.inbox.lookupExisting",
                  cause,
                }),
            ),
          );
          const existingRow = rows[0];
          if (existingRow === undefined) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectInboxEvent",
              id: dedupeKey,
            });
          }
          yield* recordIdempotency(
            input.projectId,
            "enqueue_inbox_event",
            dedupeKey,
            existingRow.id,
            { eventId: existingRow.id },
          );
          return { event: decodeInboxEventRow(existingRow), enqueued: false };
        }),
      ),
    );
  });

  const deleteWaiter = Effect.fn("ProjectHubWorkflowBridge.deleteWaiter")(function* (
    token: string,
  ) {
    yield* withHubSql(db.sql`DELETE FROM project_hub_workflow_waiters WHERE token = ${token}`).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "workflowBridge.deleteWaiter", cause }),
      ),
    );
  });

  const registerBoardTaskWaiter: ProjectHubWorkflowBridge["Service"]["registerBoardTaskWaiter"] =
    Effect.fn("ProjectHubWorkflowBridge.registerBoardTaskWaiter")(function* (input) {
      yield* ensureEnabled(input.projectId);
      return yield* withHubSql(
        Effect.gen(function* () {
          const until = waiterUntil(input.deferredName, input.until);
          const currentTask = yield* board.getTask(input.projectId, input.taskId);
          const immediateOutcome = toBoardTaskOutcome(currentTask, until);
          if (immediateOutcome !== null) {
            return { _tag: "terminal" as const, outcome: immediateOutcome };
          }

          const createdAt = yield* nowIso;
          yield* db.sql`
            INSERT INTO project_hub_workflow_waiters (
              token,
              project_id,
              task_id,
              deferred_name,
              until_state,
              created_at
            ) VALUES (
              ${input.token},
              ${input.projectId},
              ${input.taskId},
              ${input.deferredName},
              ${until},
              ${createdAt}
            )
            ON CONFLICT(token) DO UPDATE SET until_state = excluded.until_state
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectHubStorageError({ operation: "workflowBridge.registerWaiter", cause }),
            ),
          );

          // Re-check after inserting the waiter row so a terminal transition racing with registration cannot be missed.
          const rechecked = yield* board.getTask(input.projectId, input.taskId);
          const racedOutcome = toBoardTaskOutcome(rechecked, until);
          if (racedOutcome !== null) {
            yield* deleteWaiter(input.token);
            return { _tag: "terminal" as const, outcome: racedOutcome };
          }

          yield* PubSub.publish(waiterRegisteredPubSub, {
            projectId: input.projectId,
            taskId: input.taskId,
            token: input.token,
          });
          return { _tag: "waiting" as const };
        }),
      );
    });

  const listWaiters = Effect.fn("ProjectHubWorkflowBridge.listWaiters")(function* (filter?: {
    readonly projectId?: ProjectId;
    readonly taskId?: string;
  }) {
    const query =
      filter?.projectId !== undefined && filter.taskId !== undefined
        ? db.sql<WaiterRow>`
            SELECT * FROM project_hub_workflow_waiters
            WHERE project_id = ${filter.projectId} AND task_id = ${filter.taskId}
          `
        : filter?.projectId !== undefined
          ? db.sql<WaiterRow>`
              SELECT * FROM project_hub_workflow_waiters
              WHERE project_id = ${filter.projectId}
            `
          : db.sql<WaiterRow>`SELECT * FROM project_hub_workflow_waiters`;
    return yield* withHubSql(query).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "workflowBridge.listWaiters", cause }),
      ),
    );
  });

  const settleWaiter = Effect.fn("ProjectHubWorkflowBridge.settleWaiter")(function* (
    engine: WorkflowEngine.WorkflowEngine["Service"],
    waiter: WaiterRow,
  ) {
    const lookup = yield* withHubSql(
      board.getTask(waiter.project_id as ProjectId, waiter.task_id),
    ).pipe(
      Effect.map((task) => ({ _tag: "found" as const, task })),
      Effect.catchTags({
        ProjectHubNotFoundError: (error) => Effect.succeed({ _tag: "missing" as const, error }),
      }),
    );

    const deferred = makeBoardTaskDeferred(waiter.deferred_name);
    const token = waiter.token as DurableDeferred.Token;

    if (lookup._tag === "missing") {
      yield* withWorkflowEngine(
        engine,
        DurableDeferred.fail(deferred, { token, error: lookup.error }),
      );
      yield* deleteWaiter(waiter.token);
      return true;
    }

    const outcome = toBoardTaskOutcome(
      lookup.task,
      waiterUntil(waiter.deferred_name, waiter.until_state),
    );
    if (outcome === null) {
      return false;
    }

    // Delete only after DurableDeferred.succeed completes so crashes preserve at-least-once wake delivery.
    yield* withWorkflowEngine(engine, DurableDeferred.succeed(deferred, { token, value: outcome }));
    yield* deleteWaiter(waiter.token);
    return true;
  });

  const reconcilePendingWaiters: ProjectHubWorkflowBridge["Service"]["reconcilePendingWaiters"] =
    Effect.fn("ProjectHubWorkflowBridge.reconcilePendingWaiters")(function* (engine, filter) {
      return yield* reconcileMutex.withPermits(1)(
        Effect.gen(function* () {
          const waiters = yield* listWaiters(filter);
          let woken = 0;
          for (const waiter of waiters) {
            if (yield* settleWaiter(engine, waiter)) {
              woken += 1;
            }
          }
          return woken;
        }),
      );
    });

  const watchWorkflowEngine: ProjectHubWorkflowBridge["Service"]["watchWorkflowEngine"] = Effect.fn(
    "ProjectHubWorkflowBridge.watchWorkflowEngine",
  )(function* (engine) {
    const watchScope = yield* Scope.Scope;
    watchedEngines.add(engine);
    yield* Scope.addFinalizer(
      watchScope,
      Effect.sync(() => {
        watchedEngines.delete(engine);
      }),
    );

    // Subscribe before the startup sweep so events emitted during reconciliation are never dropped.
    const boardEventsFiber = yield* board.events.pipe(
      Stream.filter(
        (event) =>
          event.type === "task_completed" ||
          event.type === "task_delivered" ||
          event.type === "task_failed",
      ),
      Stream.mapEffect((event) =>
        reconcilePendingWaiters(engine, {
          projectId: event.projectId,
          taskId: event.task.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning(
                  "ProjectHubWorkflowBridge failed to reconcile board task event",
                  cause,
                ),
          ),
        ),
      ),
      Stream.runDrain,
      Effect.forkIn(watchScope, { startImmediately: true }),
    );

    // `updateTask({ status: "canceled" })` notifies configService.changes(area: "board") without emitting on board.events.
    const boardChangesFiber = yield* configService.changes.pipe(
      Stream.filter((signal) => signal.area === "board"),
      Stream.mapEffect((signal) =>
        reconcilePendingWaiters(engine, { projectId: signal.projectId }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning(
                  "ProjectHubWorkflowBridge failed to reconcile board change signal",
                  cause,
                ),
          ),
        ),
      ),
      Stream.runDrain,
      Effect.forkIn(watchScope, { startImmediately: true }),
    );

    yield* Scope.addFinalizer(
      watchScope,
      Effect.all([Fiber.interrupt(boardEventsFiber), Fiber.interrupt(boardChangesFiber)], {
        concurrency: "unbounded",
      }).pipe(Effect.asVoid),
    );

    yield* reconcilePendingWaiters(engine);
  });

  const ensureWorkflowEngineWatcher: ProjectHubWorkflowBridge["Service"]["ensureWorkflowEngineWatcher"] =
    Effect.fn("ProjectHubWorkflowBridge.ensureWorkflowEngineWatcher")(function* (engine) {
      if (watchedEngines.has(engine)) return;
      yield* watchWorkflowEngine(engine).pipe(
        Scope.provide(bridgeScope),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning(
                "ProjectHubWorkflowBridge failed to start workflow engine watcher",
                cause,
              ),
        ),
      );
    });

  return ProjectHubWorkflowBridge.of({
    waiterRegistered: Stream.fromPubSub(waiterRegisteredPubSub),
    createBoardTask,
    readArtifact,
    publishArtifact,
    appendEpisodicMemory,
    enqueueInboxEvent,
    registerBoardTaskWaiter,
    reconcilePendingWaiters,
    watchWorkflowEngine,
    ensureWorkflowEngineWatcher,
  });
});

export const layer = Layer.effect(ProjectHubWorkflowBridge, make);

export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const bridge = yield* ProjectHubWorkflowBridge;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    yield* bridge.watchWorkflowEngine(engine);
  }),
);

export const createBoardTask = Effect.fn("ProjectHubWorkflowBridge.activity.createBoardTask")(
  function* (
    input: Omit<CreateBoardTaskInput, "idempotencyKey"> & {
      readonly name: string;
      readonly idempotencyKey?: string | undefined;
    },
  ) {
    const activityName = `project-hub/create-board-task/${yield* requireNonEmpty("name", input.name)}`;
    const bridge = yield* ProjectHubWorkflowBridge;
    const idempotencyKey = input.idempotencyKey ?? (yield* Activity.idempotencyKey(activityName));
    return yield* Activity.make({
      name: activityName,
      success: CreateBoardTaskResult,
      error: ProjectHubWorkflowError,
      execute: bridge.createBoardTask({
        projectId: input.projectId,
        idempotencyKey,
        channelName: input.channelName,
        title: input.title,
        description: input.description,
        priority: input.priority,
        labels: input.labels,
        dependsOn: input.dependsOn,
        targetEnvironmentId: input.targetEnvironmentId,
        createdByThreadId: input.createdByThreadId,
      }),
    });
  },
);

const awaitBoardTaskOutcome = Effect.fn("ProjectHubWorkflowBridge.activity.awaitBoardTaskOutcome")(
  function* (input: {
    readonly name: string;
    readonly projectId: ProjectId;
    readonly taskId: string;
    readonly until: BoardTaskWaitUntil;
  }) {
    const waitName = yield* requireNonEmpty("name", input.name);
    const bridge = yield* ProjectHubWorkflowBridge;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const deferredName = boardTaskDeferredName(waitName);
    const deferred = makeBoardTaskDeferred(deferredName);
    const token = yield* DurableDeferred.token(deferred);

    yield* bridge.ensureWorkflowEngineWatcher(engine);

    const registration = yield* Activity.make({
      name: `${deferredName}/register`,
      success: BoardTaskWaitRegistration,
      error: ProjectHubWorkflowError,
      execute: bridge.registerBoardTaskWaiter({
        projectId: input.projectId,
        taskId: input.taskId,
        deferredName,
        token,
        until: input.until,
      }),
    });
    if (registration._tag === "terminal") {
      return registration.outcome;
    }
    return yield* DurableDeferred.await(deferred);
  },
);

/** Waits until the task lands (`completed`), fails, or is canceled. */
export const awaitBoardTask = (input: {
  readonly name: string;
  readonly projectId: ProjectId;
  readonly taskId: string;
}) =>
  awaitBoardTaskOutcome({ ...input, until: "landed" }).pipe(
    Effect.filterOrElse(
      (outcome): outcome is Exclude<BoardTaskOutcome, BoardTaskDeliveredOutcome> =>
        outcome.status !== "delivered",
      () => Effect.die(new Error("landed waiter settled on a delivery")),
    ),
  );

/** Like `awaitBoardTask`, but also resumes with `delivered` once a worker delivers its branch. */
export const awaitBoardTaskDelivery = (input: {
  readonly name: string;
  readonly projectId: ProjectId;
  readonly taskId: string;
}) => awaitBoardTaskOutcome({ ...input, until: "delivered" });

export const readArtifact = Effect.fn("ProjectHubWorkflowBridge.activity.readArtifact")(function* (
  input: ReadArtifactInput & { readonly name: string },
) {
  const activityName = `project-hub/read-artifact/${yield* requireNonEmpty("name", input.name)}`;
  const bridge = yield* ProjectHubWorkflowBridge;
  return yield* Activity.make({
    name: activityName,
    success: ProjectArtifactContent,
    error: ProjectHubWorkflowError,
    execute: bridge.readArtifact({
      projectId: input.projectId,
      artifactIdOrSlug: input.artifactIdOrSlug,
      version: input.version,
    }),
  });
});

export const publishArtifact = Effect.fn("ProjectHubWorkflowBridge.activity.publishArtifact")(
  function* (
    input: Omit<PublishArtifactInput, "idempotencyKey"> & {
      readonly name: string;
      readonly idempotencyKey?: string | undefined;
    },
  ) {
    const activityName = `project-hub/publish-artifact/${yield* requireNonEmpty("name", input.name)}`;
    const bridge = yield* ProjectHubWorkflowBridge;
    const idempotencyKey = input.idempotencyKey ?? (yield* Activity.idempotencyKey(activityName));
    return yield* Activity.make({
      name: activityName,
      success: PublishArtifactResult,
      error: ProjectHubWorkflowError,
      execute: bridge.publishArtifact({
        projectId: input.projectId,
        idempotencyKey,
        slug: input.slug,
        title: input.title,
        kind: input.kind,
        mimeType: input.mimeType,
        summary: input.summary,
        tags: input.tags,
        pinned: input.pinned,
        content: input.content,
        changeNote: input.changeNote,
        sourceThreadId: input.sourceThreadId,
        sourceRunId: input.sourceRunId,
        sourcePath: input.sourcePath,
      }),
    });
  },
);

export const appendEpisodicMemory = Effect.fn(
  "ProjectHubWorkflowBridge.activity.appendEpisodicMemory",
)(function* (
  input: Omit<AppendEpisodicMemoryInput, "idempotencyKey"> & {
    readonly name: string;
    readonly idempotencyKey?: string | undefined;
  },
) {
  const activityName = `project-hub/append-episodic-memory/${yield* requireNonEmpty("name", input.name)}`;
  const bridge = yield* ProjectHubWorkflowBridge;
  const idempotencyKey = input.idempotencyKey ?? (yield* Activity.idempotencyKey(activityName));
  return yield* Activity.make({
    name: activityName,
    success: AppendEpisodicMemoryResult,
    error: ProjectHubWorkflowError,
    execute: bridge.appendEpisodicMemory({
      projectId: input.projectId,
      idempotencyKey,
      text: input.text,
      relPath: input.relPath,
      reason: input.reason,
      actorThreadId: input.actorThreadId,
      actorKind: input.actorKind,
    }),
  });
});

export const enqueueInboxEvent = Effect.fn("ProjectHubWorkflowBridge.activity.enqueueInboxEvent")(
  function* (
    input: Omit<EnqueueInboxEventInput, "dedupeKey"> & {
      readonly name: string;
      readonly dedupeKey?: string | undefined;
    },
  ) {
    const activityName = `project-hub/enqueue-inbox-event/${yield* requireNonEmpty("name", input.name)}`;
    const bridge = yield* ProjectHubWorkflowBridge;
    const dedupeKey = input.dedupeKey ?? (yield* Activity.idempotencyKey(activityName));
    return yield* Activity.make({
      name: activityName,
      success: EnqueueInboxEventResult,
      error: ProjectHubWorkflowError,
      execute: bridge.enqueueInboxEvent({
        projectId: input.projectId,
        kind: input.kind,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        dedupeKey,
        priority: input.priority,
        payload: input.payload,
      }),
    });
  },
);

export const isTerminalBoardTaskStatus = isTerminalTaskStatus;
