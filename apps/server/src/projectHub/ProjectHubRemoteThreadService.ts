import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isValidRemoteThreadRoutingId,
  MAX_REMOTE_THREAD_ERROR_CHARS,
  MAX_REMOTE_THREAD_LABEL_CHARS,
  MAX_REMOTE_THREAD_ROUTING_ID_CHARS,
  MAX_REMOTE_THREAD_TITLE_CHARS,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_MAX_BYTES,
  type ProjectHubRegisterRemoteThreadInput,
  type ProjectHubRemoteThread,
  type ProjectHubRemoteThreadSourceKind,
  type ProjectHubRemoteThreadStatus,
  type ProjectHubSettleRemoteThreadInput,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { nowIso } from "./projectHubUtils.ts";

interface RemoteThreadRow {
  readonly project_id: string;
  readonly remote_environment_id: string;
  readonly remote_thread_id: string;
  readonly remote_project_id: string | null;
  readonly remote_environment_label: string;
  readonly title: string;
  readonly source_kind: ProjectHubRemoteThreadSourceKind;
  readonly source_thread_id: string | null;
  readonly delegated_task_id: string | null;
  readonly board_task_id: string | null;
  readonly last_status: ProjectHubRemoteThreadStatus;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly settled_at: string | null;
}

const clampText = (value: string, maxChars: number): string => {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars);
};

const clampNullableText = (value: string | null | undefined, maxChars: number): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
};

const normalizeNullableId = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

const hydrateRow = (row: RemoteThreadRow): ProjectHubRemoteThread => ({
  projectId: row.project_id as ProjectId,
  remoteEnvironmentId: row.remote_environment_id as EnvironmentId,
  remoteThreadId: row.remote_thread_id as ThreadId,
  remoteProjectId: row.remote_project_id as ProjectId | null,
  remoteEnvironmentLabel: row.remote_environment_label,
  title: row.title,
  sourceKind: row.source_kind,
  sourceThreadId: row.source_thread_id as ThreadId | null,
  delegatedTaskId: row.delegated_task_id,
  boardTaskId: row.board_task_id,
  lastStatus: row.last_status,
  lastError: row.last_error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  settledAt: row.settled_at,
});

const fitRowsWithinUtf8ByteBudget = (
  rows: ReadonlyArray<ProjectHubRemoteThread>,
  maxBytes: number,
): ReadonlyArray<ProjectHubRemoteThread> => {
  const selected: ProjectHubRemoteThread[] = [];
  // Account for JSON array framing `[]` plus `,` separators between complete elements.
  let usedBytes = 2;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
    const separatorBytes = selected.length > 0 ? 1 : 0;
    if (usedBytes + separatorBytes + rowBytes > maxBytes) {
      break;
    }
    selected.push(row);
    usedBytes += separatorBytes + rowBytes;
  }
  return selected;
};

export interface UpsertRemoteThreadInput {
  readonly projectId: ProjectId;
  readonly remoteEnvironmentId: EnvironmentId;
  readonly remoteThreadId: ThreadId;
  readonly remoteProjectId?: ProjectId | null | undefined;
  readonly remoteEnvironmentLabel?: string | undefined;
  readonly title?: string | undefined;
  readonly sourceKind: ProjectHubRemoteThreadSourceKind;
  readonly sourceThreadId?: ThreadId | null | undefined;
  readonly delegatedTaskId?: string | null | undefined;
  readonly boardTaskId?: string | null | undefined;
  readonly lastStatus?: ProjectHubRemoteThreadStatus | undefined;
  readonly lastError?: string | null | undefined;
  readonly localEnvironmentId?: EnvironmentId | null | undefined;
}

export interface UpdateRemoteThreadStatusInput {
  readonly projectId: ProjectId;
  readonly remoteEnvironmentId: EnvironmentId;
  readonly remoteThreadId: ThreadId;
  readonly lastStatus: ProjectHubRemoteThreadStatus;
  readonly lastError?: string | null | undefined;
  readonly expectedDelegatedTaskId?: string | null | undefined;
}

export interface RecordDelegatedRemoteThreadStatusInput {
  readonly projectId: ProjectId;
  readonly localEnvironmentId?: EnvironmentId | null | undefined;
  readonly remoteEnvironmentId: EnvironmentId;
  readonly remoteThreadId: ThreadId;
  readonly remoteProjectId?: ProjectId | null | undefined;
  readonly remoteEnvironmentLabel?: string | undefined;
  readonly title?: string | undefined;
  readonly sourceThreadId?: ThreadId | null | undefined;
  readonly delegatedTaskId: string;
  readonly lastStatus: ProjectHubRemoteThreadStatus;
  readonly lastError?: string | null | undefined;
  readonly insertOnly?: boolean | undefined;
}

export class ProjectHubRemoteThreadService extends Context.Service<
  ProjectHubRemoteThreadService,
  {
    readonly upsertRemoteThread: (
      input: UpsertRemoteThreadInput,
    ) => Effect.Effect<
      ProjectHubRemoteThread,
      ProjectHubNotEnabledError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly upsertRemoteThreadIfHubEnabled: (
      input: UpsertRemoteThreadInput,
    ) => Effect.Effect<ProjectHubRemoteThread | null, ProjectHubStorageError>;
    readonly registerRemoteThread: (
      input: ProjectHubRegisterRemoteThreadInput,
    ) => Effect.Effect<
      ProjectHubRemoteThread,
      ProjectHubNotEnabledError | ProjectHubValidationError | ProjectHubStorageError
    >;
    readonly updateRemoteThreadStatus: (
      input: UpdateRemoteThreadStatusInput,
    ) => Effect.Effect<ProjectHubRemoteThread | null, ProjectHubStorageError>;
    readonly recordDelegatedThreadStatus: (
      input: RecordDelegatedRemoteThreadStatusInput,
    ) => Effect.Effect<ProjectHubRemoteThread | null, ProjectHubStorageError>;
    readonly settleRemoteThread: (
      input: ProjectHubSettleRemoteThreadInput,
    ) => Effect.Effect<
      ProjectHubRemoteThread,
      ProjectHubNotEnabledError | ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly listRemoteThreads: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectHubRemoteThread>, ProjectHubStorageError>;
    readonly listActiveRemoteThreads: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectHubRemoteThread>, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectHubRemoteThreadService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const serverEnvironmentOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);

  const resolveLocalEnvironmentId = (explicit?: EnvironmentId | null) =>
    explicit != null
      ? Effect.succeed(explicit)
      : Option.isSome(serverEnvironmentOpt)
        ? serverEnvironmentOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);

  const requireEnabledHub = Effect.fn("ProjectHubRemoteThreadService.requireEnabledHub")(function* (
    projectId: ProjectId,
  ) {
    const config = yield* configService.get(projectId);
    if (config === null || !config.enabled) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
    return config;
  });

  const validateClientRoutingId = Effect.fn(
    "ProjectHubRemoteThreadService.validateClientRoutingId",
  )(function* (field: string, value: string) {
    if (!isValidRemoteThreadRoutingId(value)) {
      return yield* new ProjectHubValidationError({
        field,
        reason: `must be 1-${MAX_REMOTE_THREAD_ROUTING_ID_CHARS} characters without ASCII control characters`,
      });
    }
  });

  const upsertRemoteThread: ProjectHubRemoteThreadService["Service"]["upsertRemoteThread"] =
    Effect.fn("ProjectHubRemoteThreadService.upsertRemoteThread")(function* (input) {
      yield* requireEnabledHub(input.projectId);
      const localEnvironmentId = yield* resolveLocalEnvironmentId(input.localEnvironmentId);
      if (localEnvironmentId !== null && input.remoteEnvironmentId === localEnvironmentId) {
        return yield* new ProjectHubValidationError({
          field: "remoteEnvironmentId",
          reason: "must differ from the local Hub environment",
        });
      }

      const currentIso = yield* nowIso;
      const remoteEnvironmentLabel = clampText(
        input.remoteEnvironmentLabel ?? "",
        MAX_REMOTE_THREAD_LABEL_CHARS,
      );
      const title = clampText(input.title ?? "", MAX_REMOTE_THREAD_TITLE_CHARS);
      const remoteProjectId = input.remoteProjectId ?? null;
      const sourceThreadId = input.sourceThreadId ?? null;
      const delegatedTaskId = normalizeNullableId(input.delegatedTaskId);
      const boardTaskId = normalizeNullableId(input.boardTaskId);
      const lastStatus: ProjectHubRemoteThreadStatus = input.lastStatus ?? "working";
      const lastError =
        lastStatus === "failed" || lastStatus === "cancelled"
          ? clampNullableText(input.lastError, MAX_REMOTE_THREAD_ERROR_CHARS)
          : null;
      const settledAt = lastStatus === "settled" ? currentIso : null;

      const row = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            if (boardTaskId !== null) {
              const taskRows = yield* db.sql<{ readonly id: string }>`
                SELECT id FROM hub_tasks
                WHERE id = ${boardTaskId} AND project_id = ${input.projectId}
                LIMIT 1
              `;
              if (taskRows[0] === undefined) {
                return { _tag: "invalid_board_task" as const };
              }
            }

            // Replaying the exact same delegate_task ID must stay idempotent and never resurrect a
            // completed/failed/settled row back to working; only a genuinely new delegated_task_id
            // (e.g. a follow-up) transitions status back to working and clears settled_at.
            const rows = yield* db.sql<RemoteThreadRow>`
              INSERT INTO hub_remote_threads (
                project_id,
                remote_environment_id,
                remote_thread_id,
                remote_project_id,
                remote_environment_label,
                title,
                source_kind,
                source_thread_id,
                delegated_task_id,
                board_task_id,
                last_status,
                last_error,
                created_at,
                updated_at,
                settled_at
              ) VALUES (
                ${input.projectId},
                ${input.remoteEnvironmentId},
                ${input.remoteThreadId},
                ${remoteProjectId},
                ${remoteEnvironmentLabel},
                ${title},
                ${input.sourceKind},
                ${sourceThreadId},
                ${delegatedTaskId},
                ${boardTaskId},
                ${lastStatus},
                ${lastError},
                ${currentIso},
                ${currentIso},
                ${settledAt}
              )
              ON CONFLICT (project_id, remote_environment_id, remote_thread_id)
              DO UPDATE SET
                remote_project_id = COALESCE(
                  excluded.remote_project_id,
                  hub_remote_threads.remote_project_id
                ),
                remote_environment_label = CASE
                  WHEN excluded.remote_environment_label != '' THEN excluded.remote_environment_label
                  ELSE hub_remote_threads.remote_environment_label
                END,
                title = CASE
                  WHEN excluded.title != '' THEN excluded.title
                  ELSE hub_remote_threads.title
                END,
                source_kind = CASE
                  WHEN hub_remote_threads.source_kind = 'board_claim' THEN excluded.source_kind
                  ELSE hub_remote_threads.source_kind
                END,
                source_thread_id = COALESCE(
                  excluded.source_thread_id,
                  hub_remote_threads.source_thread_id
                ),
                delegated_task_id = COALESCE(
                  excluded.delegated_task_id,
                  hub_remote_threads.delegated_task_id
                ),
                board_task_id = COALESCE(
                  excluded.board_task_id,
                  hub_remote_threads.board_task_id
                ),
                last_status = CASE
                  WHEN excluded.source_kind = 'delegate_task'
                    AND excluded.delegated_task_id IS NOT NULL
                    AND hub_remote_threads.delegated_task_id = excluded.delegated_task_id
                  THEN hub_remote_threads.last_status
                  WHEN hub_remote_threads.settled_at IS NOT NULL
                    AND excluded.last_status NOT IN ('working', 'waiting')
                  THEN 'settled'
                  ELSE excluded.last_status
                END,
                last_error = CASE
                  WHEN excluded.source_kind = 'delegate_task'
                    AND excluded.delegated_task_id IS NOT NULL
                    AND hub_remote_threads.delegated_task_id = excluded.delegated_task_id
                  THEN hub_remote_threads.last_error
                  WHEN excluded.last_status IN ('working', 'waiting', 'idle', 'completed', 'settled')
                  THEN NULL
                  ELSE COALESCE(excluded.last_error, hub_remote_threads.last_error)
                END,
                updated_at = CASE
                  WHEN excluded.source_kind = 'delegate_task'
                    AND excluded.delegated_task_id IS NOT NULL
                    AND hub_remote_threads.delegated_task_id = excluded.delegated_task_id
                  THEN hub_remote_threads.updated_at
                  ELSE excluded.updated_at
                END,
                settled_at = CASE
                  WHEN excluded.source_kind = 'delegate_task'
                    AND excluded.delegated_task_id IS NOT NULL
                    AND hub_remote_threads.delegated_task_id = excluded.delegated_task_id
                  THEN hub_remote_threads.settled_at
                  WHEN excluded.last_status = 'settled'
                  THEN COALESCE(hub_remote_threads.settled_at, excluded.settled_at, excluded.updated_at)
                  WHEN excluded.last_status IN ('working', 'waiting')
                  THEN NULL
                  ELSE hub_remote_threads.settled_at
                END
              RETURNING *
            `;
            const saved = rows[0];
            if (saved === undefined) {
              return { _tag: "missing" as const };
            }
            return { _tag: "ok" as const, row: saved };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "remoteThreads.upsert",
                cause,
              }),
          ),
        );

      if (row._tag === "invalid_board_task") {
        return yield* new ProjectHubValidationError({
          field: "boardTaskId",
          reason: "must reference a task in this project",
        });
      }
      if (row._tag === "missing") {
        return yield* new ProjectHubStorageError({
          operation: "remoteThreads.upsert",
          cause: new Error("upsert did not return a row"),
        });
      }

      yield* configService.notifyChange({ projectId: input.projectId, area: "remote_threads" });
      return hydrateRow(row.row);
    });

  const upsertRemoteThreadIfHubEnabled: ProjectHubRemoteThreadService["Service"]["upsertRemoteThreadIfHubEnabled"] =
    Effect.fn("ProjectHubRemoteThreadService.upsertRemoteThreadIfHubEnabled")(function* (input) {
      if (!configService.isEnabledSync(input.projectId)) {
        return null;
      }
      const localEnvironmentId = yield* resolveLocalEnvironmentId(input.localEnvironmentId);
      if (localEnvironmentId !== null && input.remoteEnvironmentId === localEnvironmentId) {
        return null;
      }
      return yield* upsertRemoteThread({
        ...input,
        localEnvironmentId,
      }).pipe(
        Effect.catchTags({
          ProjectHubNotEnabledError: () => Effect.succeed(null),
          ProjectHubValidationError: () => Effect.succeed(null),
        }),
      );
    });

  const registerRemoteThread: ProjectHubRemoteThreadService["Service"]["registerRemoteThread"] =
    Effect.fn("ProjectHubRemoteThreadService.registerRemoteThread")(function* (input) {
      yield* requireEnabledHub(input.projectId);
      yield* validateClientRoutingId("remoteEnvironmentId", input.remoteEnvironmentId);
      yield* validateClientRoutingId("remoteThreadId", input.remoteThreadId);
      if (input.remoteProjectId !== undefined && input.remoteProjectId !== null) {
        yield* validateClientRoutingId("remoteProjectId", input.remoteProjectId);
      }
      if (
        input.remoteEnvironmentLabel !== undefined &&
        input.remoteEnvironmentLabel.length > MAX_REMOTE_THREAD_LABEL_CHARS
      ) {
        return yield* new ProjectHubValidationError({
          field: "remoteEnvironmentLabel",
          reason: `must be at most ${MAX_REMOTE_THREAD_LABEL_CHARS} characters`,
        });
      }
      if (input.title !== undefined && input.title.length > MAX_REMOTE_THREAD_TITLE_CHARS) {
        return yield* new ProjectHubValidationError({
          field: "title",
          reason: `must be at most ${MAX_REMOTE_THREAD_TITLE_CHARS} characters`,
        });
      }

      const localEnvironmentId = yield* resolveLocalEnvironmentId();
      if (localEnvironmentId !== null && input.remoteEnvironmentId === localEnvironmentId) {
        return yield* new ProjectHubValidationError({
          field: "remoteEnvironmentId",
          reason: "must differ from the local Hub environment",
        });
      }

      const currentIso = yield* nowIso;
      const remoteProjectId = input.remoteProjectId ?? null;
      const remoteEnvironmentLabel = clampText(
        input.remoteEnvironmentLabel ?? "",
        MAX_REMOTE_THREAD_LABEL_CHARS,
      );
      const title = clampText(input.title ?? "", MAX_REMOTE_THREAD_TITLE_CHARS);

      // Client-driven human_launch registration may create a new row or backfill empty
      // label/title/project metadata, but must never overwrite server-owned fields or status.
      const rows = yield* db.sql<RemoteThreadRow>`
        INSERT INTO hub_remote_threads (
          project_id,
          remote_environment_id,
          remote_thread_id,
          remote_project_id,
          remote_environment_label,
          title,
          source_kind,
          source_thread_id,
          delegated_task_id,
          board_task_id,
          last_status,
          last_error,
          created_at,
          updated_at,
          settled_at
        ) VALUES (
          ${input.projectId},
          ${input.remoteEnvironmentId},
          ${input.remoteThreadId},
          ${remoteProjectId},
          ${remoteEnvironmentLabel},
          ${title},
          'human_launch',
          NULL,
          NULL,
          NULL,
          'working',
          NULL,
          ${currentIso},
          ${currentIso},
          NULL
        )
        ON CONFLICT (project_id, remote_environment_id, remote_thread_id)
        DO UPDATE SET
          remote_project_id = COALESCE(
            hub_remote_threads.remote_project_id,
            excluded.remote_project_id
          ),
          remote_environment_label = CASE
            WHEN hub_remote_threads.remote_environment_label != ''
            THEN hub_remote_threads.remote_environment_label
            ELSE excluded.remote_environment_label
          END,
          title = CASE
            WHEN hub_remote_threads.title != ''
            THEN hub_remote_threads.title
            ELSE excluded.title
          END
        RETURNING *
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "remoteThreads.register",
              cause,
            }),
        ),
      );

      const saved = rows[0];
      if (saved === undefined) {
        return yield* new ProjectHubStorageError({
          operation: "remoteThreads.register",
          cause: new Error("register did not return a row"),
        });
      }

      yield* configService.notifyChange({ projectId: input.projectId, area: "remote_threads" });
      return hydrateRow(saved);
    });

  const updateRemoteThreadStatus: ProjectHubRemoteThreadService["Service"]["updateRemoteThreadStatus"] =
    Effect.fn("ProjectHubRemoteThreadService.updateRemoteThreadStatus")(function* (input) {
      const currentIso = yield* nowIso;
      const lastError =
        input.lastStatus === "failed" || input.lastStatus === "cancelled"
          ? clampNullableText(input.lastError, MAX_REMOTE_THREAD_ERROR_CHARS)
          : null;
      const expectedDelegatedTaskId = normalizeNullableId(input.expectedDelegatedTaskId);

      const rows = yield* (
        expectedDelegatedTaskId === null
          ? db.sql<RemoteThreadRow>`
              UPDATE hub_remote_threads
              SET
                last_status = CASE
                  WHEN settled_at IS NOT NULL
                    AND ${input.lastStatus} NOT IN ('working', 'waiting')
                  THEN 'settled'
                  ELSE ${input.lastStatus}
                END,
                last_error = CASE
                  WHEN ${input.lastStatus} IN ('working', 'waiting', 'idle', 'completed', 'settled')
                  THEN NULL
                  ELSE ${lastError}
                END,
                updated_at = ${currentIso},
                settled_at = CASE
                  WHEN ${input.lastStatus} IN ('working', 'waiting') THEN NULL
                  WHEN ${input.lastStatus} = 'settled' THEN COALESCE(settled_at, ${currentIso})
                  ELSE settled_at
                END
              WHERE project_id = ${input.projectId}
                AND remote_environment_id = ${input.remoteEnvironmentId}
                AND remote_thread_id = ${input.remoteThreadId}
              RETURNING *
            `
          : db.sql<RemoteThreadRow>`
              UPDATE hub_remote_threads
              SET
                delegated_task_id = COALESCE(delegated_task_id, ${expectedDelegatedTaskId}),
                last_status = CASE
                  WHEN settled_at IS NOT NULL
                    AND ${input.lastStatus} NOT IN ('working', 'waiting')
                  THEN 'settled'
                  ELSE ${input.lastStatus}
                END,
                last_error = CASE
                  WHEN ${input.lastStatus} IN ('working', 'waiting', 'idle', 'completed', 'settled')
                  THEN NULL
                  ELSE ${lastError}
                END,
                updated_at = ${currentIso},
                settled_at = CASE
                  WHEN ${input.lastStatus} IN ('working', 'waiting') THEN NULL
                  WHEN ${input.lastStatus} = 'settled' THEN COALESCE(settled_at, ${currentIso})
                  ELSE settled_at
                END
              WHERE project_id = ${input.projectId}
                AND remote_environment_id = ${input.remoteEnvironmentId}
                AND remote_thread_id = ${input.remoteThreadId}
                AND (delegated_task_id IS NULL OR delegated_task_id = ${expectedDelegatedTaskId})
              RETURNING *
            `
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "remoteThreads.updateStatus",
              cause,
            }),
        ),
      );

      const updated = rows[0];
      if (updated === undefined) {
        return null;
      }

      yield* configService.notifyChange({ projectId: input.projectId, area: "remote_threads" });
      return hydrateRow(updated);
    });

  const recordDelegatedThreadStatus: ProjectHubRemoteThreadService["Service"]["recordDelegatedThreadStatus"] =
    Effect.fn("ProjectHubRemoteThreadService.recordDelegatedThreadStatus")(function* (input) {
      if (!configService.isEnabledSync(input.projectId)) {
        return null;
      }
      const localEnvironmentId = yield* resolveLocalEnvironmentId(input.localEnvironmentId);
      if (localEnvironmentId !== null && input.remoteEnvironmentId === localEnvironmentId) {
        return null;
      }
      const delegatedTaskId = normalizeNullableId(input.delegatedTaskId);
      if (delegatedTaskId === null) {
        return null;
      }

      const currentIso = yield* nowIso;
      const lastError =
        input.lastStatus === "failed" || input.lastStatus === "cancelled"
          ? clampNullableText(input.lastError, MAX_REMOTE_THREAD_ERROR_CHARS)
          : null;
      const settledAt = input.lastStatus === "settled" ? currentIso : null;
      const remoteEnvironmentLabel = clampText(
        input.remoteEnvironmentLabel ?? "",
        MAX_REMOTE_THREAD_LABEL_CHARS,
      );
      const title = clampText(input.title ?? "", MAX_REMOTE_THREAD_TITLE_CHARS);
      const sourceThreadId = input.sourceThreadId ?? null;

      const outcome = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const existingRows = yield* db.sql<{ readonly delegated_task_id: string | null }>`
              SELECT delegated_task_id FROM hub_remote_threads
              WHERE project_id = ${input.projectId}
                AND remote_environment_id = ${input.remoteEnvironmentId}
                AND remote_thread_id = ${input.remoteThreadId}
              LIMIT 1
            `;
            const existing = existingRows[0];

            if (existing !== undefined) {
              if (
                input.insertOnly === true ||
                (existing.delegated_task_id !== null &&
                  existing.delegated_task_id !== delegatedTaskId)
              ) {
                return { _tag: "not_owner" as const };
              }
              const updatedRows = yield* db.sql<RemoteThreadRow>`
                UPDATE hub_remote_threads
                SET
                  delegated_task_id = COALESCE(delegated_task_id, ${delegatedTaskId}),
                  last_status = CASE
                    WHEN settled_at IS NOT NULL
                      AND ${input.lastStatus} NOT IN ('working', 'waiting')
                    THEN 'settled'
                    ELSE ${input.lastStatus}
                  END,
                  last_error = CASE
                    WHEN ${input.lastStatus} IN ('working', 'waiting', 'idle', 'completed', 'settled')
                    THEN NULL
                    ELSE ${lastError}
                  END,
                  updated_at = ${currentIso},
                  settled_at = CASE
                    WHEN ${input.lastStatus} IN ('working', 'waiting') THEN NULL
                    WHEN ${input.lastStatus} = 'settled' THEN COALESCE(settled_at, ${currentIso})
                    ELSE settled_at
                  END
                WHERE project_id = ${input.projectId}
                  AND remote_environment_id = ${input.remoteEnvironmentId}
                  AND remote_thread_id = ${input.remoteThreadId}
                  AND (delegated_task_id IS NULL OR delegated_task_id = ${delegatedTaskId})
                RETURNING *
              `;
              const updated = updatedRows[0];
              return updated === undefined
                ? { _tag: "not_owner" as const }
                : { _tag: "changed" as const, row: updated };
            }

            // Backfill missing row (e.g. thread was delegated before v33 migration/restart).
            const projectRows = yield* db.sql<{ readonly enabled: number }>`
              SELECT enabled FROM hub_projects
              WHERE project_id = ${input.projectId}
              LIMIT 1
            `;
            if (Number(projectRows[0]?.enabled ?? 0) !== 1) {
              return { _tag: "skipped" as const };
            }
            const insertedRows = yield* db.sql<RemoteThreadRow>`
              INSERT OR IGNORE INTO hub_remote_threads (
                project_id,
                remote_environment_id,
                remote_thread_id,
                remote_project_id,
                remote_environment_label,
                title,
                source_kind,
                source_thread_id,
                delegated_task_id,
                board_task_id,
                last_status,
                last_error,
                created_at,
                updated_at,
                settled_at
              ) VALUES (
                ${input.projectId},
                ${input.remoteEnvironmentId},
                ${input.remoteThreadId},
                ${input.remoteProjectId ?? null},
                ${remoteEnvironmentLabel},
                ${title},
                'delegate_task',
                ${sourceThreadId},
                ${delegatedTaskId},
                NULL,
                ${input.lastStatus},
                ${lastError},
                ${currentIso},
                ${currentIso},
                ${settledAt}
              )
              RETURNING *
            `;
            const inserted = insertedRows[0];
            return inserted === undefined
              ? { _tag: "not_owner" as const }
              : { _tag: "changed" as const, row: inserted };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "remoteThreads.recordDelegatedStatus",
                cause,
              }),
          ),
        );

      if (outcome._tag !== "changed") {
        return null;
      }

      yield* configService.notifyChange({ projectId: input.projectId, area: "remote_threads" });
      return hydrateRow(outcome.row);
    });

  const settleRemoteThread: ProjectHubRemoteThreadService["Service"]["settleRemoteThread"] =
    Effect.fn("ProjectHubRemoteThreadService.settleRemoteThread")(function* (input) {
      yield* requireEnabledHub(input.projectId);
      const currentIso = yield* nowIso;

      const outcome = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const existingRows = yield* db.sql<RemoteThreadRow>`
              SELECT * FROM hub_remote_threads
              WHERE project_id = ${input.projectId}
                AND remote_environment_id = ${input.remoteEnvironmentId}
                AND remote_thread_id = ${input.remoteThreadId}
              LIMIT 1
            `;
            const existing = existingRows[0];
            if (existing === undefined) {
              return { _tag: "not_found" as const };
            }

            const nextSettledAt = input.settled ? (existing.settled_at ?? currentIso) : null;
            const nextStatus: ProjectHubRemoteThreadStatus = input.settled
              ? "settled"
              : existing.last_status === "settled"
                ? existing.last_error !== null
                  ? "failed"
                  : "idle"
                : existing.last_status;

            const updatedRows = yield* db.sql<RemoteThreadRow>`
              UPDATE hub_remote_threads
              SET
                last_status = ${nextStatus},
                settled_at = ${nextSettledAt},
                updated_at = ${currentIso}
              WHERE project_id = ${input.projectId}
                AND remote_environment_id = ${input.remoteEnvironmentId}
                AND remote_thread_id = ${input.remoteThreadId}
              RETURNING *
            `;
            const updated = updatedRows[0];
            if (updated === undefined) {
              return { _tag: "not_found" as const };
            }
            return { _tag: "ok" as const, row: updated };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({
                operation: "remoteThreads.settle",
                cause,
              }),
          ),
        );

      if (outcome._tag === "not_found") {
        return yield* new ProjectHubNotFoundError({
          entity: "RemoteThread",
          id: `${input.remoteEnvironmentId}:${input.remoteThreadId}`,
        });
      }

      yield* configService.notifyChange({ projectId: input.projectId, area: "remote_threads" });
      return hydrateRow(outcome.row);
    });

  const listRemoteThreads: ProjectHubRemoteThreadService["Service"]["listRemoteThreads"] =
    Effect.fn("ProjectHubRemoteThreadService.listRemoteThreads")(function* (
      projectId,
      limit = PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
    ) {
      const clampedLimit = Number.isFinite(limit)
        ? Math.max(1, Math.min(PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT, Math.floor(limit)))
        : PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT;
      const rows = yield* db.sql<RemoteThreadRow>`
        SELECT * FROM hub_remote_threads
        WHERE project_id = ${projectId}
        ORDER BY (settled_at IS NOT NULL) ASC, updated_at DESC, created_at DESC
        LIMIT ${clampedLimit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "remoteThreads.list",
              cause,
            }),
        ),
      );
      return fitRowsWithinUtf8ByteBudget(
        rows.map(hydrateRow),
        PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_MAX_BYTES,
      );
    });

  const listActiveRemoteThreads: ProjectHubRemoteThreadService["Service"]["listActiveRemoteThreads"] =
    Effect.fn("ProjectHubRemoteThreadService.listActiveRemoteThreads")(function* (
      projectId,
      limit = PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
    ) {
      const clampedLimit = Number.isFinite(limit)
        ? Math.max(1, Math.min(PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT, Math.floor(limit)))
        : PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT;
      const rows = yield* db.sql<RemoteThreadRow>`
        SELECT * FROM hub_remote_threads
        WHERE project_id = ${projectId}
          AND settled_at IS NULL
          AND last_status IN ('working', 'waiting', 'idle')
        ORDER BY updated_at DESC, created_at DESC
        LIMIT ${clampedLimit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "remoteThreads.listActive",
              cause,
            }),
        ),
      );
      return rows.map(hydrateRow);
    });

  return ProjectHubRemoteThreadService.of({
    upsertRemoteThread,
    upsertRemoteThreadIfHubEnabled,
    registerRemoteThread,
    updateRemoteThreadStatus,
    recordDelegatedThreadStatus,
    settleRemoteThread,
    listRemoteThreads,
    listActiveRemoteThreads,
  });
});

export const layer = Layer.effect(ProjectHubRemoteThreadService, make);

const trackRemoteThreadBestEffort = <A, E>(
  logKey: string,
  run: (service: ProjectHubRemoteThreadService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.serviceOption(ProjectHubRemoteThreadService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (service) =>
          run(service).pipe(
            Effect.tapError((cause) => Effect.logWarning(logKey, { cause })),
            Effect.ignore,
          ),
      }),
    ),
  );

interface TrackedDelegatedSubagent {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
  readonly result: string | null;
  readonly startedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
  readonly remoteChild?:
    | {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
        readonly title?: string | undefined;
      }
    | undefined;
}

const persistedDelegationStatus = (
  task: Pick<TrackedDelegatedSubagent, "status" | "result"> | undefined,
): { readonly lastStatus: ProjectHubRemoteThreadStatus; readonly lastError: string | null } => {
  if (task === undefined) return { lastStatus: "working", lastError: null };
  if (task.status === "completed") return { lastStatus: "completed", lastError: null };
  if (task.status === "failed") return { lastStatus: "failed", lastError: task.result };
  if (task.status === "cancelled" || task.status === "interrupted") {
    return { lastStatus: "cancelled", lastError: null };
  }
  if (task.status === "waiting") return { lastStatus: "waiting", lastError: null };
  return { lastStatus: "working", lastError: null };
};

// A queued follow-up (`startedAt === null`) is strictly newer than an already-running task on the same thread.
const isNewerDelegation = (
  candidate: TrackedDelegatedSubagent,
  current: TrackedDelegatedSubagent,
): boolean => {
  const candidateQueued = candidate.startedAt === null ? 1 : 0;
  const currentQueued = current.startedAt === null ? 1 : 0;
  if (candidateQueued !== currentQueued) return candidateQueued > currentQueued;
  if (candidate.startedAt !== null && current.startedAt !== null) {
    const startDiff =
      DateTime.toEpochMillis(candidate.startedAt) - DateTime.toEpochMillis(current.startedAt);
    if (startDiff !== 0) return startDiff > 0;
  }
  const updatedDiff =
    DateTime.toEpochMillis(candidate.updatedAt) - DateTime.toEpochMillis(current.updatedAt);
  if (updatedDiff !== 0) return updatedDiff > 0;
  return candidate.id > current.id;
};

export const makeDelegationRemoteThreadTracker = <E>(
  serviceOpt: Option.Option<ProjectHubRemoteThreadService["Service"]>,
  localEnvironmentId: EnvironmentId,
  readTasks: (
    parentThreadId: ThreadId,
    taskIds: ReadonlyArray<string>,
  ) => Effect.Effect<
    {
      readonly thread: { readonly id: ThreadId; readonly projectId: ProjectId };
      readonly tasks: ReadonlyArray<TrackedDelegatedSubagent>;
    },
    E
  >,
) => {
  const readTask = (parentThreadId: ThreadId, taskId: string) =>
    readTasks(parentThreadId, [taskId]).pipe(
      Effect.map(({ thread, tasks }) => ({
        thread,
        task: tasks.find((entry) => entry.id === taskId),
      })),
    );
  const runBestEffort = <A, E2>(
    run: (service: ProjectHubRemoteThreadService["Service"]) => Effect.Effect<A, E2>,
  ) =>
    Option.isSome(serviceOpt)
      ? run(serviceOpt.value).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.hub-track-failed", { cause }),
          ),
          Effect.ignore,
        )
      : Effect.void;

  return {
    recordStart: (input: {
      readonly projectId: ProjectId;
      readonly remoteEnvironmentId: EnvironmentId;
      readonly remoteThreadId: ThreadId;
      readonly remoteProjectId?: ProjectId | null | undefined;
      readonly remoteEnvironmentLabel: string;
      readonly title: string;
      readonly sourceThreadId: ThreadId;
      readonly delegatedTaskId: string;
      readonly replayed?: boolean | undefined;
    }) =>
      runBestEffort((svc) =>
        input.replayed === true
          ? readTask(input.sourceThreadId, input.delegatedTaskId).pipe(
              Effect.flatMap(({ task }) => {
                const resolved = persistedDelegationStatus(task);
                return svc.recordDelegatedThreadStatus({
                  projectId: input.projectId,
                  localEnvironmentId,
                  remoteEnvironmentId: input.remoteEnvironmentId,
                  remoteThreadId: input.remoteThreadId,
                  remoteProjectId: input.remoteProjectId ?? null,
                  remoteEnvironmentLabel: input.remoteEnvironmentLabel,
                  title: input.title,
                  sourceThreadId: input.sourceThreadId,
                  delegatedTaskId: input.delegatedTaskId,
                  lastStatus: resolved.lastStatus,
                  lastError: resolved.lastError,
                  insertOnly: true,
                });
              }),
            )
          : svc.upsertRemoteThreadIfHubEnabled({
              ...input,
              sourceKind: "delegate_task",
              lastStatus: "working",
              localEnvironmentId,
            }),
      ),
    recordRecovered: (parentThreadId: ThreadId, taskIds: ReadonlyArray<string>) =>
      taskIds.length === 0
        ? Effect.void
        : runBestEffort((svc) =>
            readTasks(parentThreadId, taskIds).pipe(
              Effect.flatMap(({ thread, tasks }) => {
                const newestByRemote = new Map<string, TrackedDelegatedSubagent>();
                for (const task of tasks) {
                  if (task.remoteChild === undefined || task.result !== null) continue;
                  const key = `${task.remoteChild.environmentId}\0${task.remoteChild.threadId}`;
                  const existing = newestByRemote.get(key);
                  if (existing === undefined || isNewerDelegation(task, existing)) {
                    newestByRemote.set(key, task);
                  }
                }
                return Effect.forEach(
                  newestByRemote.values(),
                  (task) => {
                    const remoteChild = task.remoteChild!;
                    const resolved = persistedDelegationStatus(task);
                    return svc.upsertRemoteThreadIfHubEnabled({
                      projectId: thread.projectId,
                      remoteEnvironmentId: remoteChild.environmentId,
                      remoteThreadId: remoteChild.threadId,
                      remoteEnvironmentLabel: remoteChild.label,
                      title: remoteChild.title ?? task.title ?? "",
                      sourceKind: "delegate_task",
                      sourceThreadId: thread.id,
                      delegatedTaskId: task.id,
                      lastStatus: resolved.lastStatus,
                      lastError: resolved.lastError,
                      localEnvironmentId,
                    });
                  },
                  { discard: true },
                );
              }),
            ),
          ),
    recordWaiting: (
      projectId: ProjectId,
      sourceThreadId: ThreadId,
      delegatedTaskId: string,
      remoteChild: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
        readonly title?: string | undefined;
      },
      taskTitle: string | null,
    ) =>
      runBestEffort((svc) =>
        svc.recordDelegatedThreadStatus({
          projectId,
          localEnvironmentId,
          remoteEnvironmentId: remoteChild.environmentId,
          remoteThreadId: remoteChild.threadId,
          remoteEnvironmentLabel: remoteChild.label,
          title: remoteChild.title ?? taskTitle ?? "",
          sourceThreadId,
          delegatedTaskId,
          lastStatus: "waiting",
        }),
      ),
    recordQuestionCleared: (parentThreadId: ThreadId, delegatedTaskId: string) =>
      runBestEffort((svc) =>
        readTask(parentThreadId, delegatedTaskId).pipe(
          Effect.flatMap(({ thread, task }) =>
            task?.remoteChild === undefined || task.result !== null
              ? Effect.void
              : svc
                  .recordDelegatedThreadStatus({
                    projectId: thread.projectId,
                    localEnvironmentId,
                    remoteEnvironmentId: task.remoteChild.environmentId,
                    remoteThreadId: task.remoteChild.threadId,
                    remoteEnvironmentLabel: task.remoteChild.label,
                    title: task.remoteChild.title ?? task.title ?? "",
                    sourceThreadId: thread.id,
                    delegatedTaskId,
                    lastStatus: "working",
                  })
                  .pipe(Effect.asVoid),
          ),
        ),
      ),
    recordCompletion: (
      parentThreadId: ThreadId,
      delegatedTaskId: string,
      fallbackStatus: "completed" | "failed" | "cancelled" | "interrupted",
      fallbackResult: string,
    ) =>
      runBestEffort((svc) =>
        readTask(parentThreadId, delegatedTaskId).pipe(
          Effect.flatMap(({ thread, task }) => {
            if (task?.remoteChild === undefined) return Effect.void;
            const resolved =
              task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
                ? task.status
                : fallbackStatus;
            const lastStatus: ProjectHubRemoteThreadStatus =
              resolved === "interrupted" ? "cancelled" : resolved;
            const lastError = lastStatus === "failed" ? (task.result ?? fallbackResult) : null;
            return svc
              .recordDelegatedThreadStatus({
                projectId: thread.projectId,
                localEnvironmentId,
                remoteEnvironmentId: task.remoteChild.environmentId,
                remoteThreadId: task.remoteChild.threadId,
                remoteEnvironmentLabel: task.remoteChild.label,
                title: task.remoteChild.title ?? task.title ?? "",
                sourceThreadId: thread.id,
                delegatedTaskId,
                lastStatus,
                lastError,
              })
              .pipe(Effect.asVoid);
          }),
        ),
      ),
  };
};

export const trackLaunchedRemoteThreadBestEffort = (input: {
  readonly projectId: ProjectId;
  readonly localEnvironmentId: EnvironmentId;
  readonly remoteEnvironmentId: EnvironmentId;
  readonly remoteThreadId: ThreadId;
  readonly remoteProjectId: ProjectId | null;
  readonly title: string;
  readonly sourceThreadId: ThreadId;
  readonly hasActiveRun: boolean;
}) =>
  input.remoteEnvironmentId === input.localEnvironmentId
    ? Effect.void
    : trackRemoteThreadBestEffort("t3_thread_launch.hub-track-failed", (service) =>
        Effect.serviceOption(PeerLinks.PeerLinks).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.undefined,
              onSome: (peerLinks) =>
                peerLinks.get(input.remoteEnvironmentId).pipe(
                  Effect.map(Option.getOrUndefined),
                  Effect.orElseSucceed(() => undefined),
                ),
            }),
          ),
          Effect.flatMap((link) =>
            service.upsertRemoteThreadIfHubEnabled({
              projectId: input.projectId,
              remoteEnvironmentId: input.remoteEnvironmentId,
              remoteThreadId: input.remoteThreadId,
              remoteProjectId: input.remoteProjectId,
              remoteEnvironmentLabel: link?.label ?? "",
              title: input.title,
              sourceKind: "thread_launch",
              sourceThreadId: input.sourceThreadId,
              lastStatus: input.hasActiveRun ? "working" : "idle",
              localEnvironmentId: input.localEnvironmentId,
            }),
          ),
        ),
      );
