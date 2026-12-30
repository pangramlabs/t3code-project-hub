import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import { makeSha256Hasher } from "./projectHubUtils.ts";

const makeTestLayer = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-db-test-${suffix}`);
      return ProjectHubConfigService.layer.pipe(
        Layer.provideMerge(ProjectHubDb.layerMemory(rootDir)),
      );
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("initializes isolated project-hub schema and persists config + summaries", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
    const fs = yield* FileSystem.FileSystem;

    const projectId = ProjectId.make("proj-1");
    expect(yield* configService.isEnabled(projectId)).toBe(false);

    const created = yield* configService.upsert({
      projectId,
      goal: "Build T3 Project Hub",
      coordinatorThreadId: ThreadId.make("thread-coord-1"),
    });
    expect(created.enabled).toBe(true);
    expect(created.goal).toBe("Build T3 Project Hub");
    expect(created.coordinatorThreadId).toBe("thread-coord-1");
    expect(created.workerModelPreferences).toEqual({ implementation: null, review: null });
    expect(yield* configService.isEnabled(projectId)).toBe(true);

    const updated = yield* configService.updateExisting({
      projectId,
      workerModelPreferences: {
        implementation: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        },
        review: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
      },
    });
    expect(updated.workerModelPreferences).toEqual({
      implementation: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
      review: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });

    const reloaded = yield* configService.get(projectId);
    expect(reloaded?.workerModelPreferences).toEqual(updated.workerModelPreferences);

    const cleared = yield* configService.updateExisting({
      projectId,
      workerModelPreferences: { implementation: null, review: null },
    });
    expect(cleared.workerModelPreferences).toEqual({ implementation: null, review: null });
    expect((yield* configService.get(projectId))?.workerModelPreferences).toEqual({
      implementation: null,
      review: null,
    });

    const summaries = yield* configService.listSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      projectId: "proj-1",
      enabled: true,
      readyTaskCount: 0,
      unreadOutboxCount: 0,
    });

    const tables = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'hub_%'
    `;
    const names = tables.map((row) => row.name);
    expect(names).toContain("hub_projects");
    expect(names).toContain("hub_inbox_events");
    expect(names).toContain("hub_timers");
    expect(names).toContain("hub_memory_files");
    expect(names).toContain("hub_artifacts");
    expect(names).toContain("hub_tasks");
    expect(names).toContain("hub_outbox_messages");
    expect(names).toContain("hub_slack_workspace");
    expect(names).toContain("hub_slack_users");
    expect(names).toContain("hub_slack_hubs");
    expect(names).toContain("hub_slack_threads");
    expect(names).toContain("hub_slack_messages");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestLayer("init-1"))),
);

it.effect(
  "upgrades a v1 project-hub SQLite database to v2 with worker_model_preferences_json",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-v1-upgrade-",
        });
        const dbPath = path.join(rootDir, "project-hub.sqlite");

        // Seed a legacy v1 database (without worker_model_preferences_json) and close it.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sqlCtx = yield* Layer.build(
              NodeSqliteClient.layer({
                filename: dbPath,
                readerWorker: false,
                writerWorker: false,
              }),
            );
            const sql = Context.get(sqlCtx, SqlClient.SqlClient);
            yield* sql`
            CREATE TABLE hub_schema_migrations (
              version INTEGER PRIMARY KEY,
              name TEXT NOT NULL,
              applied_at TEXT NOT NULL
            )
          `;
            yield* sql`
            CREATE TABLE hub_projects (
              project_id TEXT PRIMARY KEY,
              enabled INTEGER NOT NULL DEFAULT 1,
              goal TEXT NOT NULL DEFAULT '',
              coordinator_thread_id TEXT,
              coordinator_model_json TEXT,
              attention_policy_json TEXT NOT NULL,
              dream_config_json TEXT NOT NULL,
              inbox_coalesce_ms INTEGER NOT NULL DEFAULT 5000,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
          `;
            yield* sql`
            CREATE TABLE hub_outbox_messages (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
              level TEXT NOT NULL,
              title TEXT NOT NULL,
              body TEXT NOT NULL,
              dedupe_key TEXT,
              source_run_id TEXT,
              related_task_id TEXT,
              related_artifact_id TEXT,
              status TEXT NOT NULL,
              created_at TEXT NOT NULL,
              delivered_at TEXT,
              read_at TEXT
            )
          `;
            yield* sql`
            CREATE TABLE hub_channels (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              description TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL,
              UNIQUE (project_id, name)
            )
          `;
            yield* sql`
            CREATE TABLE hub_tasks (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
              channel_id TEXT NOT NULL REFERENCES hub_channels(id) ON DELETE CASCADE,
              seq INTEGER NOT NULL,
              title TEXT NOT NULL,
              description TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL,
              priority INTEGER NOT NULL DEFAULT 50,
              labels_json TEXT NOT NULL DEFAULT '[]',
              claimed_by_thread_id TEXT,
              lease_token TEXT,
              lease_expires_at TEXT,
              result_summary TEXT,
              result_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
              linked_pr_url TEXT,
              linked_branch TEXT,
              created_by_thread_id TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              completed_at TEXT,
              UNIQUE (project_id, seq)
            )
          `;
            yield* sql`
            CREATE TABLE hub_task_deps (
              task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
              depends_on_task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
              PRIMARY KEY (task_id, depends_on_task_id)
            )
          `;
            yield* sql`
            INSERT INTO hub_schema_migrations (version, name, applied_at)
            VALUES (1, '001_InitialProjectHub', '2026-01-01T00:00:00.000Z')
          `;
            yield* sql`
            INSERT INTO hub_projects (
              project_id,
              enabled,
              goal,
              coordinator_thread_id,
              coordinator_model_json,
              attention_policy_json,
              dream_config_json,
              inbox_coalesce_ms,
              created_at,
              updated_at
            ) VALUES (
              'proj-v1',
              1,
              'Legacy v1 goal',
              NULL,
              NULL,
              '{"mode":"balanced","digestIntervalMinutes":60}',
              '{"enabled":false,"modelSelection":null,"idleMinutes":30,"minEvents":5,"lastDreamAt":null}',
              5000,
              '2026-01-01T00:00:00.000Z',
              '2026-01-01T00:00:00.000Z'
            )
          `;
            yield* sql`
            INSERT INTO hub_channels (id, project_id, name, description, created_at)
            VALUES ('chan-v1', 'proj-v1', 'tasks', 'Tasks', '2026-01-01T00:00:00.000Z')
          `;
            yield* sql`
            INSERT INTO hub_tasks (
              id, project_id, channel_id, seq, title, description, status, priority,
              labels_json, result_artifact_ids_json, created_at, updated_at
            ) VALUES (
              'task-v1', 'proj-v1', 'chan-v1', 1, 'Legacy v1 task', '', 'ready', 50,
              '[]', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            )
          `;
          }),
        );

        // Reopen via ProjectHubDb.layerAtDir and verify migrations v2 and v6 run cleanly.
        const upgradedLayer = ProjectBoardService.layer.pipe(
          Layer.provideMerge(ProjectHubConfigService.layer),
          Layer.provideMerge(ProjectHubDb.layerAtDir(rootDir)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const boardService = yield* ProjectBoardService.ProjectBoardService;

          const migrations = yield* db.sql<{ readonly version: number; readonly name: string }>`
          SELECT version, name FROM hub_schema_migrations ORDER BY version ASC
        `;
          expect(migrations.map((row) => Number(row.version))).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
            25, 26, 27, 28, 29, 30, 31, 32, 33,
          ]);
          expect(migrations[1]?.name).toBe("002_WorkerModelPreferences");
          expect(migrations[2]?.name).toBe("003_ProjectDreamRuns");
          expect(migrations[3]?.name).toBe("004_OutboxAttentionEngine");
          expect(migrations[4]?.name).toBe("005_CoordinatorRotationConfig");
          expect(migrations[5]?.name).toBe("006_BoardTaskTargetEnvironment");
          expect(migrations[6]?.name).toBe("007_CrossProjectMessaging");
          expect(migrations[7]?.name).toBe("008_BootstrapReceiptOwnership");
          expect(migrations[8]?.name).toBe("009_CircuitBreakerMaxWakesPerHour");
          expect(migrations[9]?.name).toBe("010_ReviewConvergencePolicy");
          expect(migrations[10]?.name).toBe("011_UserVisitTracking");
          expect(migrations[11]?.name).toBe("012_ArtifactCommentAnchors");
          expect(migrations[12]?.name).toBe("013_OutboxQuestionOptions");
          expect(migrations[13]?.name).toBe("014_RelayClaims");
          expect(migrations[14]?.name).toBe("015_HandoffTombstone");
          expect(migrations[15]?.name).toBe("016_BoardTaskReview");
          expect(migrations[16]?.name).toBe("017_AgenticDreaming");
          expect(migrations[17]?.name).toBe("018_DreamArchivePending");
          expect(migrations[18]?.name).toBe("019_ProvisionalHabits");
          expect(migrations[19]?.name).toBe("020_ReviewRoundCounter");

          const reviewRoundColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_review_rounds)
          `;
          expect(reviewRoundColumns.map((col) => col.name)).toEqual(
            expect.arrayContaining([
              "project_id",
              "scope_key",
              "dispatched_count",
              "bonus_rounds",
              "updated_at",
            ]),
          );

          const habitColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_provisional_habits)
          `;
          expect(habitColumns.map((col) => col.name)).toEqual(
            expect.arrayContaining([
              "id",
              "project_id",
              "title",
              "rule_text",
              "rationale",
              "source",
              "source_model_key",
              "status",
              "stale_reason",
              "created_at",
              "updated_at",
              "last_confirmed_at",
            ]),
          );

          const dreamRunColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_dream_runs)
          `;
          expect(dreamRunColumns.map((col) => col.name)).toContain("archive_pending_since");

          const dreamPendingIndex = yield* db.sql<{
            readonly name: string;
            readonly sql: string | null;
          }>`
            SELECT name, sql FROM sqlite_master
            WHERE type = 'index' AND name = 'idx_hub_dream_runs_archive_pending'
          `;
          expect(dreamPendingIndex).toHaveLength(1);
          expect(dreamPendingIndex[0]?.sql).toContain("WHERE archive_pending_since IS NOT NULL");

          const anchorColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_artifact_comment_anchors)
          `;
          expect(anchorColumns.map((col) => col.name)).toEqual([
            "id",
            "project_id",
            "artifact_id",
            "artifact_version",
            "root_post_id",
            "quote",
            "prefix_context",
            "suffix_context",
            "start_offset",
            "end_offset",
            "resolved_at",
            "resolved_by",
            "created_at",
            "updated_at",
            "anchor_kind",
            "element_selector",
          ]);
          expect(migrations[20]?.name).toBe("021_ArtifactShares");
          expect(migrations[21]?.name).toBe("022_ArtifactShareComments");
          expect(migrations[22]?.name).toBe("023_SlackIntegration");
          expect(migrations[23]?.name).toBe("024_SlackRelayTransport");
          const slackWorkspaceColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_slack_workspace)
          `;
          expect(slackWorkspaceColumns.map((col) => col.name)).toEqual(
            expect.arrayContaining([
              "team_id",
              "team_name",
              "app_id",
              "bot_user_id",
              "enabled",
              "updated_at",
              "transport_mode",
              "installed_by_user_id",
              "reauth_reason",
            ]),
          );
          const anchorForeignKeys = yield* db.sql<{
            readonly table: string;
            readonly from: string;
            readonly to: string;
          }>`
            PRAGMA foreign_key_list(hub_artifact_comment_anchors)
          `;
          expect(
            anchorForeignKeys.some(
              (fk) =>
                fk.table === "hub_artifact_versions" &&
                fk.from === "artifact_version" &&
                fk.to === "version",
            ),
          ).toBe(true);
          expect(
            anchorForeignKeys.some(
              (fk) =>
                fk.table === "hub_artifact_versions" &&
                fk.from === "artifact_id" &&
                fk.to === "artifact_id",
            ),
          ).toBe(true);

          const replyColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_artifact_comment_replies)
          `;
          expect(replyColumns.map((col) => col.name)).toEqual([
            "id",
            "project_id",
            "anchor_id",
            "post_id",
            "created_at",
          ]);

          const receiptColumns = yield* db.sql<{ readonly name: string }>`
            PRAGMA table_info(hub_bootstrap_receipts)
          `;
          expect(receiptColumns.some((col) => col.name === "source_environment_id")).toBe(true);
          expect(receiptColumns.some((col) => col.name === "source_project_id")).toBe(true);
          expect(receiptColumns.some((col) => col.name === "create_coordinator_thread")).toBe(true);

          const columns = yield* db.sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
          expect(columns.some((col) => col.name === "worker_model_preferences_json")).toBe(true);
          expect(columns.some((col) => col.name === "rotation_config_json")).toBe(true);
          expect(columns.some((col) => col.name === "max_wakes_per_hour")).toBe(true);
          expect(columns.some((col) => col.name === "review_policy_json")).toBe(true);

          const outboxColumns = yield* db.sql<{ readonly name: string }>`
          PRAGMA table_info(hub_outbox_messages)
        `;
          expect(outboxColumns.some((col) => col.name === "deliver_after")).toBe(true);
          expect(outboxColumns.some((col) => col.name === "digest_batch_id")).toBe(true);

          const taskColumns = yield* db.sql<{ readonly name: string }>`
          PRAGMA table_info(hub_tasks)
        `;
          expect(taskColumns.some((col) => col.name === "target_environment_id")).toBe(true);
          expect(taskColumns.some((col) => col.name === "review_round")).toBe(true);

          const legacyProjectId = ProjectId.make("proj-v1");
          const legacyTask = yield* boardService.getTask(legacyProjectId, "task-v1");
          expect(legacyTask.targetEnvironmentId).toBeNull();
          expect(legacyTask.reviewRound).toBe(0);

          const devboxEnv = EnvironmentId.make("env-devbox");
          const updatedLegacyTask = yield* boardService.updateTask({
            projectId: legacyProjectId,
            taskId: "task-v1",
            targetEnvironmentId: devboxEnv,
            reviewRound: 2,
          });
          expect(updatedLegacyTask.targetEnvironmentId).toBe(devboxEnv);
          expect(updatedLegacyTask.reviewRound).toBe(2);
          const legacyConfig = yield* configService.get(legacyProjectId);
          expect(legacyConfig).not.toBeNull();
          expect(legacyConfig?.goal).toBe("Legacy v1 goal");
          expect(legacyConfig?.maxWakesPerHour).toBe(50);
          expect(legacyConfig?.reviewPolicy).toEqual({
            maxRounds: 2,
            escalateUnresolvedP1: true,
          });
          expect(legacyConfig?.workerModelPreferences).toEqual({
            implementation: null,
            review: null,
          });

          const patchedReviewPolicy = yield* configService.updateExisting({
            projectId: legacyProjectId,
            reviewPolicy: { maxRounds: 3 },
          });
          expect(patchedReviewPolicy.reviewPolicy).toEqual({
            maxRounds: 3,
            escalateUnresolvedP1: true,
          });
          const patchedEscalation = yield* configService.updateExisting({
            projectId: legacyProjectId,
            reviewPolicy: { escalateUnresolvedP1: false },
          });
          expect(patchedEscalation.reviewPolicy).toEqual({
            maxRounds: 3,
            escalateUnresolvedP1: false,
          });

          // Concurrent per-role patches must both stick without clobbering each other.
          yield* Effect.all(
            [
              configService.updateExisting({
                projectId: legacyProjectId,
                workerModelPreferences: {
                  implementation: {
                    instanceId: ProviderInstanceId.make("antigravity"),
                    model: "gemini-4-neon",
                    options: [{ id: "thought_level", value: "high" }],
                  },
                },
              }),
              configService.updateExisting({
                projectId: legacyProjectId,
                workerModelPreferences: {
                  review: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-6.2-sol",
                    options: [{ id: "reasoningEffort", value: "high" }],
                  },
                },
              }),
            ],
            { concurrency: "unbounded" },
          );
          const merged = yield* configService.get(legacyProjectId);
          expect(merged?.workerModelPreferences).toEqual({
            implementation: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
            review: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          });

          // Malformed role falls back independently while legacy provider key normalizes.
          const mixedRaw = JSON.stringify({
            implementation: { instanceId: "antigravity", model: "gemini-4-neon", options: [null] },
            review: { provider: "codex", model: "gpt-6.2-sol" },
          });
          yield* db.sql`
            UPDATE hub_projects
            SET worker_model_preferences_json = ${mixedRaw}
            WHERE project_id = ${legacyProjectId}
          `;
          const decoded = yield* configService.get(legacyProjectId);
          expect(decoded?.workerModelPreferences).toEqual({
            implementation: null,
            review: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
            },
          });
        }).pipe(Effect.provide(upgradedLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "upgrades a v2 database to v6 idempotently even when target_environment_id already exists",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-v2-v6-upgrade-",
        });
        const dbPath = path.join(rootDir, "project-hub.sqlite");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const sqlCtx = yield* Layer.build(
              NodeSqliteClient.layer({
                filename: dbPath,
                readerWorker: false,
                writerWorker: false,
              }),
            );
            const sql = Context.get(sqlCtx, SqlClient.SqlClient);
            yield* sql`
              CREATE TABLE hub_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE TABLE hub_projects (
                project_id TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 1,
                goal TEXT NOT NULL DEFAULT '',
                coordinator_thread_id TEXT,
                coordinator_model_json TEXT,
                worker_model_preferences_json TEXT,
                attention_policy_json TEXT NOT NULL,
                dream_config_json TEXT NOT NULL,
                inbox_coalesce_ms INTEGER NOT NULL DEFAULT 5000,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE TABLE hub_outbox_messages (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                level TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                dedupe_key TEXT,
                source_run_id TEXT,
                related_task_id TEXT,
                related_artifact_id TEXT,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                delivered_at TEXT,
                read_at TEXT
              )
            `;
            yield* sql`
              CREATE TABLE hub_channels (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE (project_id, name)
              )
            `;
            yield* sql`
              CREATE TABLE hub_tasks (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                channel_id TEXT NOT NULL REFERENCES hub_channels(id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 50,
                labels_json TEXT NOT NULL DEFAULT '[]',
                claimed_by_thread_id TEXT,
                lease_token TEXT,
                lease_expires_at TEXT,
                result_summary TEXT,
                result_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
                linked_pr_url TEXT,
                linked_branch TEXT,
                target_environment_id TEXT,
                created_by_thread_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT,
                UNIQUE (project_id, seq)
              )
            `;
            yield* sql`
              CREATE TABLE hub_task_deps (
                task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
                depends_on_task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
                PRIMARY KEY (task_id, depends_on_task_id)
              )
            `;
            yield* sql`
              INSERT INTO hub_schema_migrations (version, name, applied_at)
              VALUES
                (1, '001_InitialProjectHub', '2026-01-01T00:00:00.000Z'),
                (2, '002_WorkerModelPreferences', '2026-01-02T00:00:00.000Z')
            `;
            yield* sql`
              INSERT INTO hub_projects (
                project_id, enabled, goal, attention_policy_json, dream_config_json, created_at, updated_at
              ) VALUES (
                'proj-v2', 1, 'v2 goal',
                '{"mode":"balanced","digestIntervalMinutes":60}',
                '{"enabled":false,"modelSelection":null,"idleMinutes":30,"minEvents":5,"lastDreamAt":null}',
                '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
              )
            `;
            yield* sql`
              INSERT INTO hub_channels (id, project_id, name, description, created_at)
              VALUES ('chan-v2', 'proj-v2', 'tasks', 'Tasks', '2026-01-02T00:00:00.000Z')
            `;
            yield* sql`
              INSERT INTO hub_tasks (
                id, project_id, channel_id, seq, title, status, priority,
                labels_json, result_artifact_ids_json, target_environment_id, created_at, updated_at
              ) VALUES (
                'task-v2', 'proj-v2', 'chan-v2', 1, 'Pre-existing column task', 'ready', 50,
                '[]', '[]', 'env-devbox', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
              )
            `;
          }),
        );

        const upgradedLayer = ProjectBoardService.layer.pipe(
          Layer.provideMerge(ProjectHubConfigService.layer),
          Layer.provideMerge(ProjectHubDb.layerAtDir(rootDir)),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const board = yield* ProjectBoardService.ProjectBoardService;

          const migrations = yield* db.sql<{ readonly version: number }>`
            SELECT version FROM hub_schema_migrations ORDER BY version ASC
          `;
          expect(migrations.map((row) => Number(row.version))).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
            25, 26, 27, 28, 29, 30, 31, 32, 33,
          ]);

          const existing = yield* board.getTask(ProjectId.make("proj-v2"), "task-v2");
          expect(existing.targetEnvironmentId).toBe(EnvironmentId.make("env-devbox"));

          const created = yield* board.createTask({
            projectId: ProjectId.make("proj-v2"),
            title: "Target remote build",
            targetEnvironmentId: EnvironmentId.make("env-linux-box"),
          });
          expect(created.targetEnvironmentId).toBe(EnvironmentId.make("env-linux-box"));

          const cleared = yield* board.updateTask({
            projectId: ProjectId.make("proj-v2"),
            taskId: created.id,
            targetEnvironmentId: null,
          });
          expect(cleared.targetEnvironmentId).toBeNull();
        }).pipe(Effect.provide(upgradedLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "Finding #8: migration v3 backfills summary and pinned into latest pre-upgrade revisions so first Dream revert restores metadata",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-v2-backfill-",
        });
        const dbPath = path.join(rootDir, "project-hub.sqlite");
        const projectId = ProjectId.make("proj-v2-upgrade");
        const memDir = path.join(rootDir, "projects", "proj-v2-upgrade", "memory");
        yield* fs.makeDirectory(memDir, { recursive: true });
        yield* fs.writeFileString(path.join(memDir, "MEMORY.md"), "# Legacy Memory v2\n");
        yield* fs.writeFileString(path.join(memDir, "decisions.md"), "# Legacy Decisions v1\n");

        // Seed a legacy v2 database (without hub_dream_runs or summary/pinned columns on hub_memory_revisions).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sqlCtx = yield* Layer.build(
              NodeSqliteClient.layer({
                filename: dbPath,
                readerWorker: false,
                writerWorker: false,
              }),
            );
            const sql = Context.get(sqlCtx, SqlClient.SqlClient);
            yield* sql`
              CREATE TABLE hub_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE TABLE hub_projects (
                project_id TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 1,
                goal TEXT NOT NULL DEFAULT '',
                coordinator_thread_id TEXT,
                coordinator_model_json TEXT,
                worker_model_preferences_json TEXT,
                attention_policy_json TEXT NOT NULL,
                dream_config_json TEXT NOT NULL,
                inbox_coalesce_ms INTEGER NOT NULL DEFAULT 5000,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE TABLE hub_memory_files (
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                sha256 TEXT NOT NULL,
                byte_size INTEGER NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                pinned INTEGER NOT NULL DEFAULT 0,
                updated_by_thread_id TEXT,
                updated_by_actor TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (project_id, rel_path)
              )
            `;
            yield* sql`
              CREATE TABLE hub_memory_revisions (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL,
                revision INTEGER NOT NULL,
                content TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                actor_thread_id TEXT,
                actor_kind TEXT NOT NULL,
                created_at TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE VIRTUAL TABLE hub_memory_fts USING fts5(
                project_id UNINDEXED,
                rel_path,
                content
              )
            `;
            yield* sql`
              CREATE TABLE hub_artifacts (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                slug TEXT NOT NULL,
                title TEXT NOT NULL,
                kind TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                pinned INTEGER NOT NULL DEFAULT 0,
                current_version INTEGER NOT NULL DEFAULT 1,
                source_thread_id TEXT,
                source_run_id TEXT,
                source_path TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived_at TEXT,
                UNIQUE (project_id, slug)
              )
            `;
            yield* sql`
              CREATE TABLE hub_channels (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE (project_id, name)
              )
            `;
            yield* sql`
              CREATE TABLE hub_tasks (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                channel_id TEXT NOT NULL REFERENCES hub_channels(id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 50,
                labels_json TEXT NOT NULL DEFAULT '[]',
                claimed_by_thread_id TEXT,
                lease_token TEXT,
                lease_expires_at TEXT,
                result_summary TEXT,
                result_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
                linked_pr_url TEXT,
                linked_branch TEXT,
                created_by_thread_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT,
                UNIQUE (project_id, seq)
              )
            `;
            yield* sql`
              CREATE TABLE hub_inbox_events (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                kind TEXT NOT NULL,
                source_type TEXT NOT NULL,
                source_id TEXT,
                dedupe_key TEXT,
                priority INTEGER NOT NULL DEFAULT 50,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL,
                coalesced_into_batch_id TEXT,
                coordinator_run_id TEXT,
                created_at TEXT NOT NULL,
                processed_at TEXT
              )
            `;
            yield* sql`
              CREATE TABLE hub_outbox_messages (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                level TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                dedupe_key TEXT,
                source_run_id TEXT,
                related_task_id TEXT,
                related_artifact_id TEXT,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                delivered_at TEXT,
                read_at TEXT
              )
            `;
            yield* sql`
              INSERT INTO hub_schema_migrations (version, name, applied_at)
              VALUES
                (1, '001_InitialProjectHub', '2026-01-01T00:00:00.000Z'),
                (2, '002_WorkerModelPreferences', '2026-01-02T00:00:00.000Z')
            `;
            yield* sql`
              INSERT INTO hub_projects (
                project_id, enabled, goal, coordinator_thread_id, coordinator_model_json,
                worker_model_preferences_json, attention_policy_json, dream_config_json,
                inbox_coalesce_ms, created_at, updated_at
              ) VALUES (
                ${projectId}, 1, 'Legacy v2 project', NULL, NULL,
                NULL,
                '{"mode":"balanced","digestIntervalMinutes":60}',
                '{"enabled":false,"modelSelection":{"instanceId":"claude","model":"haiku"},"idleMinutes":30,"minEvents":5,"lastDreamAt":null}',
                5000, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
              )
            `;
            const sha256Hex = yield* makeSha256Hasher;
            const memV2Hash = yield* sha256Hex("# Legacy Memory v2\n");
            const decV1Hash = yield* sha256Hex("# Legacy Decisions v1\n");
            yield* sql`
              INSERT INTO hub_memory_files (
                project_id, rel_path, revision, sha256, byte_size, summary, pinned,
                updated_by_thread_id, updated_by_actor, updated_at
              ) VALUES
                (${projectId}, 'MEMORY.md', 2, ${memV2Hash}, 19, 'Custom pre-upgrade index', 1, NULL, 'user', '2026-01-02T00:00:00.000Z'),
                (${projectId}, 'decisions.md', 1, ${decV1Hash}, 22, 'Custom pre-upgrade decisions', 0, NULL, 'user', '2026-01-02T00:00:00.000Z')
            `;
            yield* sql`
              INSERT INTO hub_memory_revisions (
                id, project_id, rel_path, revision, content, reason, actor_thread_id, actor_kind, created_at
              ) VALUES
                ('rev-mem-1', ${projectId}, 'MEMORY.md', 1, '# Legacy Memory v1\n', 'v1', NULL, 'system', '2026-01-01T00:00:00.000Z'),
                ('rev-mem-2', ${projectId}, 'MEMORY.md', 2, '# Legacy Memory v2\n', 'v2', NULL, 'user', '2026-01-02T00:00:00.000Z'),
                ('rev-dec-1', ${projectId}, 'decisions.md', 1, '# Legacy Decisions v1\n', 'v1', NULL, 'user', '2026-01-02T00:00:00.000Z')
            `;
          }),
        );

        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const memoryLayer = ProjectMemoryService.layer.pipe(Layer.provideMerge(configLayer));
        const artifactLayer = ProjectArtifactService.layer.pipe(Layer.provideMerge(configLayer));
        const boardLayer = ProjectBoardService.layer.pipe(Layer.provideMerge(configLayer));
        const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
        // The dream worker rewrites both files' content, summary and pinned.
        const execLayer = Layer.effect(
          ProjectDreamService.ProjectDreamExecutor,
          Effect.gen(function* () {
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            return {
              start: ({ dreamRunId }) =>
                Effect.gen(function* () {
                  for (const [relPath, content, summary, pinned] of [
                    ["MEMORY.md", "# Dream Overwritten Index\n", "Dream index summary", false],
                    [
                      "decisions.md",
                      "# Dream Overwritten Decisions\n",
                      "Dream decisions summary",
                      true,
                    ],
                  ] as const) {
                    const file = yield* memory.read(projectId, relPath);
                    yield* memory.write({
                      projectId,
                      relPath,
                      content,
                      summary,
                      pinned,
                      expectedRevision: file.revision,
                      actorKind: "dream",
                      dreamRunId,
                    });
                  }
                  return { threadId: ThreadId.make("dream-thread") };
                }).pipe(Effect.orDie),
              isSettled: () => Effect.succeed(false),
              stop: () => Effect.void,
              archive: () => Effect.void,
            };
          }),
        ).pipe(Layer.provide(memoryLayer));
        const upgradedLayer = ProjectDreamService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              dbLayer,
              configLayer,
              memoryLayer,
              artifactLayer,
              boardLayer,
              inboxLayer,
              execLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const dreams = yield* ProjectDreamService.ProjectDreamService;

          // Verify migration v3 backfilled ONLY each file's current revision from hub_memory_files.
          const revRows = yield* db.sql<{
            readonly id: string;
            readonly summary: string | null;
            readonly pinned: number | null;
          }>`
            SELECT id, summary, pinned FROM hub_memory_revisions
            WHERE project_id = ${projectId}
            ORDER BY id ASC
          `;
          const byId = new Map(revRows.map((row) => [row.id, row]));
          expect(byId.get("rev-mem-1")).toEqual({
            id: "rev-mem-1",
            summary: null,
            pinned: null,
          });
          expect(byId.get("rev-mem-2")).toEqual({
            id: "rev-mem-2",
            summary: "Custom pre-upgrade index",
            pinned: 1,
          });
          expect(byId.get("rev-dec-1")).toEqual({
            id: "rev-dec-1",
            summary: "Custom pre-upgrade decisions",
            pinned: 0,
          });

          // First Dream run mutates content, summary, and pinned -> revert restores all pre-upgrade metadata!
          const started = yield* dreams.triggerDream({ projectId, trigger: "manual" });
          const run = yield* dreams.finishDream({
            projectId,
            dreamRunId: started.id,
            summary: "First post-upgrade dream",
          });
          expect(run.status).toBe("completed");
          expect((yield* memory.read(projectId, "MEMORY.md")).pinned).toBe(false);
          expect((yield* memory.read(projectId, "decisions.md")).pinned).toBe(true);

          const reverted = yield* dreams.revertDreamRun({ projectId, dreamRunId: run.id });
          expect(reverted.status).toBe("reverted");

          const restoredMem = yield* memory.read(projectId, "MEMORY.md");
          expect(restoredMem.content).toBe("# Legacy Memory v2\n");
          expect(restoredMem.summary).toBe("Custom pre-upgrade index");
          expect(restoredMem.pinned).toBe(true);

          const restoredDec = yield* memory.read(projectId, "decisions.md");
          expect(restoredDec.content).toBe("# Legacy Decisions v1\n");
          expect(restoredDec.summary).toBe("Custom pre-upgrade decisions");
          expect(restoredDec.pinned).toBe(false);
        }).pipe(Effect.provide(upgradedLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "migration v7 adds allow_cross_project_messages defaulting to true and persists opt-out",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-m7-" });
        const dbPath = path.join(rootDir, "project-hub.sqlite");
        const projectId = ProjectId.make("proj-m7");

        // Seed a pre-v7 database without allow_cross_project_messages.
        const rawSqlLayer = NodeSqliteClient.layer({ filename: dbPath });
        const rawCtx = yield* Layer.build(rawSqlLayer);
        const rawSql = Context.get(rawCtx, SqlClient.SqlClient);
        yield* rawSql`
          CREATE TABLE hub_schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          )
        `;
        yield* rawSql`
          CREATE TABLE hub_projects (
            project_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL DEFAULT 1,
            goal TEXT NOT NULL DEFAULT '',
            coordinator_thread_id TEXT,
            coordinator_model_json TEXT,
            worker_model_preferences_json TEXT,
            attention_policy_json TEXT NOT NULL,
            dream_config_json TEXT NOT NULL,
            rotation_config_json TEXT,
            inbox_coalesce_ms INTEGER NOT NULL DEFAULT 5000,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* rawSql`
          INSERT INTO hub_schema_migrations (version, name, applied_at) VALUES
            (1, '001_InitialProjectHub', '2026-01-01T00:00:00.000Z'),
            (2, '002_WorkerModelPreferences', '2026-01-01T00:00:00.000Z'),
            (3, '003_ProjectDreamRuns', '2026-01-01T00:00:00.000Z'),
            (4, '004_OutboxAttentionEngine', '2026-01-01T00:00:00.000Z'),
            (5, '005_CoordinatorRotationConfig', '2026-01-01T00:00:00.000Z'),
            (6, '006_BoardTaskTargetEnvironment', '2026-01-01T00:00:00.000Z')
        `;
        yield* rawSql`
          INSERT INTO hub_projects (
            project_id, enabled, goal, coordinator_thread_id, coordinator_model_json,
            worker_model_preferences_json, attention_policy_json, dream_config_json,
            rotation_config_json, inbox_coalesce_ms, created_at, updated_at
          ) VALUES (
            ${projectId}, 1, 'Legacy Goal', NULL, NULL, NULL,
            '{"mode":"balanced","digestIntervalMinutes":60}',
            '{"enabled":false,"modelSelection":null,"idleMinutes":30,"minEvents":5,"lastDreamAt":null}',
            NULL, 5000, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;

        const upgradedLayer = ProjectHubConfigService.layer.pipe(
          Layer.provideMerge(ProjectHubDb.layerAtDir(rootDir)),
        );
        yield* Effect.gen(function* () {
          const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
          const legacy = yield* configService.get(projectId);
          expect(legacy?.allowCrossProjectMessages).toBe(true);

          const optedOut = yield* configService.updateExisting({
            projectId,
            allowCrossProjectMessages: false,
          });
          expect(optedOut.allowCrossProjectMessages).toBe(false);
          expect((yield* configService.get(projectId))?.allowCrossProjectMessages).toBe(false);

          const db = yield* ProjectHubDb.ProjectHubDb;
          const tables = yield* db.sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hub_bootstrap_receipts'
          `;
          expect(tables.map((t) => t.name)).toEqual(["hub_bootstrap_receipts"]);
        }).pipe(Effect.provide(upgradedLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "upgrades a v23 hub_slack_workspace row to v24 with socket_mode default and nullable relay metadata",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-m24-",
        });
        const dbPath = path.join(rootDir, "project-hub.sqlite");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const rawCtx = yield* Layer.build(
              NodeSqliteClient.layer({
                filename: dbPath,
                readerWorker: false,
                writerWorker: false,
              }),
            );
            const rawSql = Context.get(rawCtx, SqlClient.SqlClient);
            yield* rawSql`
              CREATE TABLE hub_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
              )
            `;
            yield* rawSql`
              CREATE TABLE hub_slack_workspace (
                team_id TEXT PRIMARY KEY,
                team_name TEXT NOT NULL DEFAULT '',
                app_id TEXT NOT NULL,
                bot_user_id TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL
              )
            `;
            for (let v = 1; v <= 23; v += 1) {
              yield* rawSql`
                INSERT INTO hub_schema_migrations (version, name, applied_at)
                VALUES (${v}, ${`m_${v}`}, '2026-12-08T00:00:00.000Z')
              `;
            }
            yield* rawSql`
              INSERT INTO hub_slack_workspace (team_id, team_name, app_id, bot_user_id, enabled, updated_at)
              VALUES ('T01LEGACY', 'Legacy BYO', 'A01LEGACY', 'U01BOT', 1, '2026-12-08T00:00:00.000Z')
            `;
          }),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const rows = yield* db.sql<{
            readonly team_id: string;
            readonly transport_mode: string;
            readonly installed_by_user_id: string | null;
            readonly reauth_reason: string | null;
          }>`
            SELECT team_id, transport_mode, installed_by_user_id, reauth_reason
            FROM hub_slack_workspace
            WHERE team_id = 'T01LEGACY'
          `;
          expect(rows).toEqual([
            {
              team_id: "T01LEGACY",
              transport_mode: "socket_mode",
              installed_by_user_id: null,
              reauth_reason: null,
            },
          ]);
        }).pipe(Effect.provide(ProjectHubDb.layerAtDir(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "upgrades a v30 hub_slack_messages table to v31 preserving rows, allowing multi-Hub inbound rows, and keeping outbound ts unique",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hub-m31-",
        });
        const dbPath = path.join(rootDir, "project-hub.sqlite");

        // Seed a v30 database with the old PRIMARY KEY (team_id, channel_id, ts) on hub_slack_messages.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rawCtx = yield* Layer.build(
              NodeSqliteClient.layer({
                filename: dbPath,
                readerWorker: false,
                writerWorker: false,
              }),
            );
            const rawSql = Context.get(rawCtx, SqlClient.SqlClient);
            yield* rawSql`PRAGMA foreign_keys = ON;`;
            yield* rawSql`
              CREATE TABLE hub_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
              )
            `;
            yield* rawSql`
              CREATE TABLE hub_projects (
                project_id TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 1,
                goal TEXT NOT NULL DEFAULT '',
                coordinator_thread_id TEXT,
                coordinator_model_json TEXT,
                attention_policy_json TEXT NOT NULL,
                dream_config_json TEXT NOT NULL,
                inbox_coalesce_ms INTEGER NOT NULL DEFAULT 5000,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
              )
            `;
            yield* rawSql`
              CREATE TABLE hub_slack_messages (
                team_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                ts TEXT NOT NULL,
                thread_ts TEXT NOT NULL,
                project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
                direction TEXT NOT NULL,
                inbox_event_id TEXT,
                outbox_id TEXT,
                outbox_revision INTEGER,
                delivery_state TEXT NOT NULL DEFAULT 'accepted',
                action_handles_json TEXT,
                created_at TEXT NOT NULL,
                PRIMARY KEY (team_id, channel_id, ts)
              )
            `;
            for (let v = 1; v <= 30; v += 1) {
              yield* rawSql`
                INSERT INTO hub_schema_migrations (version, name, applied_at)
                VALUES (${v}, ${`m_${v}`}, '2026-12-26T00:00:00.000Z')
              `;
            }
            yield* rawSql`
              INSERT INTO hub_projects (project_id, enabled, goal, attention_policy_json, dream_config_json, created_at, updated_at)
              VALUES
                ('proj-a', 1, 'A', '{}', '{}', '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z'),
                ('proj-b', 1, 'B', '{}', '{}', '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')
            `;
            yield* rawSql`
              INSERT INTO hub_slack_messages (
                team_id, channel_id, ts, thread_ts, project_id, direction, inbox_event_id, delivery_state, created_at
              ) VALUES
                ('T01', 'C01', '1700000000.0001', '1700000000.0001', 'proj-a', 'inbound', 'evt-a', 'accepted', '2026-12-26T00:00:00.000Z'),
                ('T01', 'C01', '1700000000.0002', '1700000000.0001', 'proj-a', 'outbound', NULL, 'sent', '2026-12-26T00:00:01.000Z')
            `;
          }),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;

          // Existing rows survive migration 31 verbatim.
          const preserved = yield* db.sql<{
            readonly ts: string;
            readonly project_id: string;
            readonly direction: string;
          }>`
            SELECT ts, project_id, direction
            FROM hub_slack_messages
            ORDER BY ts ASC, project_id ASC
          `;
          expect(preserved).toEqual([
            { ts: "1700000000.0001", project_id: "proj-a", direction: "inbound" },
            { ts: "1700000000.0002", project_id: "proj-a", direction: "outbound" },
          ]);

          // Inbound multi-Hub fan-out can store a sibling row for the same (team_id, channel_id, ts).
          yield* db.sql`
            INSERT INTO hub_slack_messages (
              team_id, channel_id, ts, thread_ts, project_id, direction, inbox_event_id, delivery_state, created_at
            ) VALUES (
              'T01', 'C01', '1700000000.0001', '1700000000.0001', 'proj-b', 'inbound', 'evt-b', 'accepted', '2026-12-26T00:00:02.000Z'
            )
          `;
          const inboundForTs = yield* db.sql<{ readonly project_id: string }>`
            SELECT project_id FROM hub_slack_messages
            WHERE team_id = 'T01' AND channel_id = 'C01' AND ts = '1700000000.0001'
            ORDER BY project_id ASC
          `;
          expect(inboundForTs.map((r) => r.project_id)).toEqual(["proj-a", "proj-b"]);

          // Outbound ts remains unique across projects via partial unique index.
          const dupOutbound = yield* db.sql`
            INSERT INTO hub_slack_messages (
              team_id, channel_id, ts, thread_ts, project_id, direction, outbox_id, delivery_state, created_at
            ) VALUES (
              'T01', 'C01', '1700000000.0002', '1700000000.0001', 'proj-b', 'outbound', 'out-b', 'sent', '2026-12-26T00:00:03.000Z'
            )
          `.pipe(Effect.exit);
          expect(dupOutbound._tag).toBe("Failure");
        }).pipe(Effect.provide(ProjectHubDb.layerAtDir(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
