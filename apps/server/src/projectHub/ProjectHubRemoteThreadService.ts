import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_REMOTE_THREAD_ERROR_CHARS,
  MAX_REMOTE_THREAD_LABEL_CHARS,
  MAX_REMOTE_THREAD_TITLE_CHARS,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
  type ProjectHubRegisterRemoteThreadInput,
  type ProjectHubRemoteThread,
  type ProjectHubRemoteThreadSourceKind,
  type ProjectHubRemoteThreadStatus,
  type ProjectHubSettleRemoteThreadInput,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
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

const MAX_REMOTE_THREAD_META_ID_CHARS = 160;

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
      const delegatedTaskId = clampNullableText(
        input.delegatedTaskId,
        MAX_REMOTE_THREAD_META_ID_CHARS,
      );
      const boardTaskId = clampNullableText(input.boardTaskId, MAX_REMOTE_THREAD_META_ID_CHARS);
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
                  WHEN hub_remote_threads.settled_at IS NOT NULL
                    AND excluded.last_status NOT IN ('working', 'waiting')
                  THEN 'settled'
                  ELSE excluded.last_status
                END,
                last_error = CASE
                  WHEN excluded.last_status IN ('working', 'waiting', 'idle', 'completed', 'settled')
                  THEN NULL
                  ELSE COALESCE(excluded.last_error, hub_remote_threads.last_error)
                END,
                updated_at = excluded.updated_at,
                settled_at = CASE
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
      if (
        input.delegatedTaskId !== undefined &&
        input.delegatedTaskId !== null &&
        input.delegatedTaskId.length > MAX_REMOTE_THREAD_META_ID_CHARS
      ) {
        return yield* new ProjectHubValidationError({
          field: "delegatedTaskId",
          reason: `must be at most ${MAX_REMOTE_THREAD_META_ID_CHARS} characters`,
        });
      }
      if (
        input.boardTaskId !== undefined &&
        input.boardTaskId !== null &&
        input.boardTaskId.length > MAX_REMOTE_THREAD_META_ID_CHARS
      ) {
        return yield* new ProjectHubValidationError({
          field: "boardTaskId",
          reason: `must be at most ${MAX_REMOTE_THREAD_META_ID_CHARS} characters`,
        });
      }

      return yield* upsertRemoteThread({
        projectId: input.projectId,
        remoteEnvironmentId: input.remoteEnvironmentId,
        remoteThreadId: input.remoteThreadId,
        remoteProjectId: input.remoteProjectId,
        remoteEnvironmentLabel: input.remoteEnvironmentLabel,
        title: input.title,
        sourceKind: input.sourceKind ?? "human_launch",
        sourceThreadId: input.sourceThreadId,
        delegatedTaskId: input.delegatedTaskId,
        boardTaskId: input.boardTaskId,
        lastStatus: input.lastStatus ?? "working",
      });
    });

  const updateRemoteThreadStatus: ProjectHubRemoteThreadService["Service"]["updateRemoteThreadStatus"] =
    Effect.fn("ProjectHubRemoteThreadService.updateRemoteThreadStatus")(function* (input) {
      const currentIso = yield* nowIso;
      const lastError =
        input.lastStatus === "failed" || input.lastStatus === "cancelled"
          ? clampNullableText(input.lastError, MAX_REMOTE_THREAD_ERROR_CHARS)
          : null;

      const rows = yield* db.sql<RemoteThreadRow>`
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
      `.pipe(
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
      return rows.map(hydrateRow);
    });

  return ProjectHubRemoteThreadService.of({
    upsertRemoteThread,
    upsertRemoteThreadIfHubEnabled,
    registerRemoteThread,
    updateRemoteThreadStatus,
    settleRemoteThread,
    listRemoteThreads,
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
