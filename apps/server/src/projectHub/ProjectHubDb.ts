import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerConfig from "../config.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import { nowIso } from "./projectHubUtils.ts";

const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export class ProjectHubDb extends Context.Service<
  ProjectHubDb,
  {
    readonly sql: SqlClient.SqlClient;
    readonly rootDir: string;
    readonly projectDir: (projectId: string) => string;
    readonly memoryDir: (projectId: string) => string;
    readonly artifactsDir: (projectId: string) => string;
  }
>()("t3/projectHub/ProjectHubDb") {}

const runProjectHubMigrations = Effect.fn("ProjectHubDb.runMigrations")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `;

  const applied = yield* sql<{ readonly version: number }>`
    SELECT version FROM hub_schema_migrations
  `;
  const appliedVersions = new Set(applied.map((row) => Number(row.version)));

  if (!appliedVersions.has(1)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_projects (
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
          CREATE TABLE IF NOT EXISTS hub_inbox_events (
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
          CREATE INDEX IF NOT EXISTS idx_hub_inbox_project_status
            ON hub_inbox_events(project_id, status, priority, created_at)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_inbox_dedupe
            ON hub_inbox_events(project_id, dedupe_key, status)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_timers (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            prompt_hint TEXT NOT NULL,
            schedule_json TEXT NOT NULL,
            cancel_on_event_key TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            next_fire_at TEXT,
            last_fired_at TEXT,
            created_by_thread_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_timers_due
            ON hub_timers(enabled, next_fire_at)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_memory_files (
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
          CREATE TABLE IF NOT EXISTS hub_memory_revisions (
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
          CREATE INDEX IF NOT EXISTS idx_hub_memory_revisions_lookup
            ON hub_memory_revisions(project_id, rel_path, revision DESC)
        `;

        yield* sql`
          CREATE VIRTUAL TABLE IF NOT EXISTS hub_memory_fts USING fts5(
            project_id UNINDEXED,
            rel_path,
            content
          )
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifacts (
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
          CREATE TABLE IF NOT EXISTS hub_artifact_versions (
            id TEXT PRIMARY KEY,
            artifact_id TEXT NOT NULL REFERENCES hub_artifacts(id) ON DELETE CASCADE,
            version INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            byte_size INTEGER NOT NULL,
            storage_rel_path TEXT NOT NULL,
            change_note TEXT NOT NULL DEFAULT '',
            created_by_thread_id TEXT,
            created_by_run_id TEXT,
            created_at TEXT NOT NULL,
            UNIQUE (artifact_id, version)
          )
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_channels (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            UNIQUE (project_id, name)
          )
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_tasks (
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
          CREATE INDEX IF NOT EXISTS idx_hub_tasks_project_status
            ON hub_tasks(project_id, status, priority, seq)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_tasks_leases
            ON hub_tasks(status, lease_expires_at)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_task_deps (
            task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
            depends_on_task_id TEXT NOT NULL REFERENCES hub_tasks(id) ON DELETE CASCADE,
            PRIMARY KEY (task_id, depends_on_task_id)
          )
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_posts (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            channel_id TEXT NOT NULL REFERENCES hub_channels(id) ON DELETE CASCADE,
            task_id TEXT REFERENCES hub_tasks(id) ON DELETE CASCADE,
            author_kind TEXT NOT NULL,
            author_thread_id TEXT,
            author_label TEXT NOT NULL,
            kind TEXT NOT NULL,
            body TEXT NOT NULL,
            artifact_ids_json TEXT NOT NULL DEFAULT '[]',
            mentions_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_posts_channel
            ON hub_posts(project_id, channel_id, created_at DESC)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_posts_task
            ON hub_posts(task_id, created_at ASC)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_outbox_messages (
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
          CREATE INDEX IF NOT EXISTS idx_hub_outbox_project_status
            ON hub_outbox_messages(project_id, status, created_at DESC)
        `;

        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (1, '001_InitialProjectHub', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(2)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((column) => column.name === "worker_model_preferences_json")) {
          yield* sql`
            ALTER TABLE hub_projects ADD COLUMN worker_model_preferences_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (2, '002_WorkerModelPreferences', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(3)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_dream_runs (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            trigger TEXT NOT NULL,
            status TEXT NOT NULL,
            model_selection_json TEXT,
            summary TEXT NOT NULL DEFAULT '',
            changed_paths_json TEXT NOT NULL DEFAULT '[]',
            revisions_json TEXT NOT NULL DEFAULT '[]',
            error_message TEXT,
            started_at TEXT NOT NULL,
            completed_at TEXT,
            reverted_at TEXT
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_dream_runs_project_started
            ON hub_dream_runs(project_id, started_at DESC)
        `;

        const memoryTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN ('hub_memory_revisions', 'hub_memory_files')
        `;
        const memoryTableNames = new Set(memoryTables.map((row) => row.name));
        if (memoryTableNames.has("hub_memory_revisions")) {
          const revColumns = yield* sql<{ readonly name: string }>`
            PRAGMA table_info(hub_memory_revisions)
          `;
          if (!revColumns.some((column) => column.name === "summary")) {
            yield* sql`ALTER TABLE hub_memory_revisions ADD COLUMN summary TEXT`;
          }
          if (!revColumns.some((column) => column.name === "pinned")) {
            yield* sql`ALTER TABLE hub_memory_revisions ADD COLUMN pinned INTEGER`;
          }
          if (memoryTableNames.has("hub_memory_files")) {
            yield* sql`
              UPDATE hub_memory_revisions
              SET
                summary = COALESCE(
                  summary,
                  (
                    SELECT f.summary
                    FROM hub_memory_files f
                    WHERE f.project_id = hub_memory_revisions.project_id
                      AND f.rel_path = hub_memory_revisions.rel_path
                      AND f.revision = hub_memory_revisions.revision
                  )
                ),
                pinned = COALESCE(
                  pinned,
                  (
                    SELECT f.pinned
                    FROM hub_memory_files f
                    WHERE f.project_id = hub_memory_revisions.project_id
                      AND f.rel_path = hub_memory_revisions.rel_path
                      AND f.revision = hub_memory_revisions.revision
                  )
                )
              WHERE (summary IS NULL OR pinned IS NULL)
                AND EXISTS (
                  SELECT 1
                  FROM hub_memory_files f
                  WHERE f.project_id = hub_memory_revisions.project_id
                    AND f.rel_path = hub_memory_revisions.rel_path
                    AND f.revision = hub_memory_revisions.revision
                )
            `;
          }
        }

        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (3, '003_ProjectDreamRuns', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(4)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const outboxColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_outbox_messages)
        `;
        if (!outboxColumns.some((column) => column.name === "deliver_after")) {
          yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN deliver_after TEXT`;
        }
        if (!outboxColumns.some((column) => column.name === "digest_batch_id")) {
          yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN digest_batch_id TEXT`;
        }
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_outbox_pending
            ON hub_outbox_messages(status, level, deliver_after, created_at)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_outbox_dedupe_window
            ON hub_outbox_messages(project_id, dedupe_key, created_at DESC)
        `;

        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (4, '004_OutboxAttentionEngine', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(5)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((col) => col.name === "rotation_config_json")) {
          yield* sql`
            ALTER TABLE hub_projects ADD COLUMN rotation_config_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (5, '005_CoordinatorRotationConfig', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(6)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_tasks)
        `;
        if (!columns.some((column) => column.name === "target_environment_id")) {
          yield* sql`
            ALTER TABLE hub_tasks ADD COLUMN target_environment_id TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (6, '006_BoardTaskTargetEnvironment', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(7)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((column) => column.name === "allow_cross_project_messages")) {
          yield* sql`
            ALTER TABLE hub_projects
            ADD COLUMN allow_cross_project_messages INTEGER NOT NULL DEFAULT 1
          `;
        }
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_bootstrap_receipts (
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            bootstrap_key TEXT NOT NULL,
            source_environment_id TEXT,
            source_project_id TEXT,
            create_coordinator_thread INTEGER NOT NULL DEFAULT 1,
            result_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (project_id, bootstrap_key)
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (7, '007_CrossProjectMessaging', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(8)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_bootstrap_receipts)
        `;
        if (!columns.some((column) => column.name === "source_environment_id")) {
          yield* sql`
            ALTER TABLE hub_bootstrap_receipts ADD COLUMN source_environment_id TEXT
          `;
        }
        if (!columns.some((column) => column.name === "source_project_id")) {
          yield* sql`
            ALTER TABLE hub_bootstrap_receipts ADD COLUMN source_project_id TEXT
          `;
        }
        if (!columns.some((column) => column.name === "create_coordinator_thread")) {
          yield* sql`
            ALTER TABLE hub_bootstrap_receipts
            ADD COLUMN create_coordinator_thread INTEGER NOT NULL DEFAULT 1
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (8, '008_BootstrapReceiptOwnership', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(9)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((column) => column.name === "max_wakes_per_hour")) {
          yield* sql`
            ALTER TABLE hub_projects
            ADD COLUMN max_wakes_per_hour INTEGER NOT NULL DEFAULT 50
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (9, '009_CircuitBreakerMaxWakesPerHour', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(10)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existingTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN ('hub_projects', 'hub_tasks')
        `;
        const tableNames = new Set(existingTables.map((row) => row.name));
        if (tableNames.has("hub_projects")) {
          const projectColumns = yield* sql<{ readonly name: string }>`
            PRAGMA table_info(hub_projects)
          `;
          if (!projectColumns.some((column) => column.name === "review_policy_json")) {
            yield* sql`
              ALTER TABLE hub_projects ADD COLUMN review_policy_json TEXT
            `;
          }
        }
        if (tableNames.has("hub_tasks")) {
          const taskColumns = yield* sql<{ readonly name: string }>`
            PRAGMA table_info(hub_tasks)
          `;
          if (!taskColumns.some((column) => column.name === "review_round")) {
            yield* sql`
              ALTER TABLE hub_tasks ADD COLUMN review_round INTEGER NOT NULL DEFAULT 0
            `;
          }
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (10, '010_ReviewConvergencePolicy', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(11)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((column) => column.name === "last_user_visit_at")) {
          yield* sql`
            ALTER TABLE hub_projects ADD COLUMN last_user_visit_at TEXT
          `;
        }
        if (!columns.some((column) => column.name === "active_catch_up_brief_json")) {
          yield* sql`
            ALTER TABLE hub_projects ADD COLUMN active_catch_up_brief_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (11, '011_UserVisitTracking', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(12)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_comment_anchors (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            artifact_id TEXT NOT NULL REFERENCES hub_artifacts(id) ON DELETE CASCADE,
            artifact_version INTEGER NOT NULL,
            root_post_id TEXT NOT NULL UNIQUE REFERENCES hub_posts(id) ON DELETE CASCADE,
            quote TEXT NOT NULL,
            prefix_context TEXT NOT NULL DEFAULT '',
            suffix_context TEXT NOT NULL DEFAULT '',
            start_offset INTEGER NOT NULL,
            end_offset INTEGER NOT NULL,
            resolved_at TEXT,
            resolved_by TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (artifact_id, artifact_version)
              REFERENCES hub_artifact_versions(artifact_id, version)
              ON DELETE CASCADE
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_comment_anchors_artifact
            ON hub_artifact_comment_anchors(project_id, artifact_id, created_at ASC)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_comment_anchors_root_post
            ON hub_artifact_comment_anchors(root_post_id)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_comment_replies (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            anchor_id TEXT NOT NULL REFERENCES hub_artifact_comment_anchors(id) ON DELETE CASCADE,
            post_id TEXT NOT NULL UNIQUE REFERENCES hub_posts(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_comment_replies_anchor
            ON hub_artifact_comment_replies(anchor_id, created_at ASC)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_comment_replies_post
            ON hub_artifact_comment_replies(post_id)
        `;

        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (12, '012_ArtifactCommentAnchors', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(13)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_outbox_messages)
        `;
        const has = (name: string) => columns.some((column) => column.name === name);
        // An empty table_info means the table is absent (partial legacy fixtures); nothing to alter.
        if (columns.length > 0) {
          if (!has("options_json")) {
            yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN options_json TEXT`;
          }
          if (!has("answer_option_id")) {
            yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN answer_option_id TEXT`;
          }
          if (!has("answered_at")) {
            yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN answered_at TEXT`;
          }
          if (!has("answer_revision")) {
            yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN answer_revision INTEGER`;
          }
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (13, '013_OutboxQuestionOptions', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(14)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Coordinator threads whose relay row the Hub owns, kept until a hand-back reaches the relay.
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_relay_claims (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            claimed_at TEXT NOT NULL
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (14, '014_RelayClaims', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(15)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (!columns.some((column) => column.name === "handoff_tombstone_json")) {
          yield* sql`
            ALTER TABLE hub_projects ADD COLUMN handoff_tombstone_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (15, '015_HandoffTombstone', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(16)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_tasks)
        `;
        if (columns.length > 0 && !columns.some((column) => column.name === "review_json")) {
          yield* sql`
            ALTER TABLE hub_tasks ADD COLUMN review_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (16, '016_BoardTaskReview', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(17)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const revisionColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_memory_revisions)
        `;
        if (
          revisionColumns.length > 0 &&
          !revisionColumns.some((column) => column.name === "dream_run_id")
        ) {
          yield* sql`ALTER TABLE hub_memory_revisions ADD COLUMN dream_run_id TEXT`;
        }
        if (revisionColumns.length > 0) {
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_memory_revisions_dream_run
              ON hub_memory_revisions(dream_run_id)
              WHERE dream_run_id IS NOT NULL
          `;
        }
        const runColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_dream_runs)
        `;
        if (runColumns.length > 0 && !runColumns.some((column) => column.name === "thread_id")) {
          yield* sql`ALTER TABLE hub_dream_runs ADD COLUMN thread_id TEXT`;
        }
        if (
          runColumns.length > 0 &&
          !runColumns.some((column) => column.name === "finish_rejections")
        ) {
          yield* sql`
            ALTER TABLE hub_dream_runs ADD COLUMN finish_rejections INTEGER NOT NULL DEFAULT 0
          `;
        }
        // Each file's state before a dream run first changed it, for reverting the run.
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_dream_run_files (
            dream_run_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            before_revision INTEGER,
            before_sha256 TEXT,
            before_summary TEXT,
            before_pinned INTEGER,
            PRIMARY KEY (dream_run_id, rel_path)
          )
        `;
        // One row per input item a dream has been served, at the version it saw.
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_dream_coverage (
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            item_id TEXT NOT NULL,
            version TEXT NOT NULL,
            dream_run_id TEXT,
            covered_at TEXT NOT NULL,
            PRIMARY KEY (project_id, kind, item_id)
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (17, '017_AgenticDreaming', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(18)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const runColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_dream_runs)
        `;
        if (
          runColumns.length > 0 &&
          !runColumns.some((column) => column.name === "archive_pending_since")
        ) {
          yield* sql`ALTER TABLE hub_dream_runs ADD COLUMN archive_pending_since TEXT`;
        }
        if (runColumns.length > 0) {
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_dream_runs_archive_pending
              ON hub_dream_runs(archive_pending_since)
              WHERE archive_pending_since IS NOT NULL
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (18, '018_DreamArchivePending', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(19)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_provisional_habits (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            rule_text TEXT NOT NULL,
            rationale TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL,
            source_model_key TEXT,
            status TEXT NOT NULL,
            stale_reason TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_confirmed_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_provisional_habits_project_status
            ON hub_provisional_habits(project_id, status, updated_at DESC)
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (19, '019_ProvisionalHabits', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(20)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_review_rounds (
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            scope_key TEXT NOT NULL,
            dispatched_count INTEGER NOT NULL DEFAULT 0,
            bonus_rounds INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (project_id, scope_key)
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (20, '020_ReviewRoundCounter', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(21)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_shares (
            artifact_id TEXT PRIMARY KEY REFERENCES hub_artifacts(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            share_id TEXT NOT NULL UNIQUE,
            share_url TEXT NOT NULL,
            access_mode TEXT NOT NULL,
            default_role TEXT NOT NULL,
            grants_json TEXT NOT NULL,
            published_version INTEGER NOT NULL,
            snapshot_seq INTEGER NOT NULL,
            last_comment_sync_seq INTEGER NOT NULL DEFAULT 0,
            last_synced_at TEXT,
            notify_mode TEXT NOT NULL DEFAULT 'digest',
            show_owner_name INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_shares_project
            ON hub_artifact_shares(project_id, updated_at DESC)
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_external_comment_map (
            cloud_comment_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            artifact_id TEXT NOT NULL REFERENCES hub_artifacts(id) ON DELETE CASCADE,
            share_id TEXT NOT NULL,
            local_anchor_id TEXT REFERENCES hub_artifact_comment_anchors(id) ON DELETE CASCADE,
            local_post_id TEXT REFERENCES hub_posts(id) ON DELETE CASCADE,
            origin TEXT NOT NULL,
            external_author_user_id TEXT,
            external_author_email TEXT,
            hidden_at TEXT,
            hidden_by TEXT,
            deleted_at TEXT,
            relay_seq INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_external_comment_map_share
            ON hub_artifact_external_comment_map(share_id)
        `;
        const anchorColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_artifact_comment_anchors)
        `;
        if (
          anchorColumns.length > 0 &&
          !anchorColumns.some((column) => column.name === "anchor_kind")
        ) {
          yield* sql`
            ALTER TABLE hub_artifact_comment_anchors
            ADD COLUMN anchor_kind TEXT NOT NULL DEFAULT 'text_range'
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (21, '021_ArtifactShares', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(22)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_external_comment_map_anchor
            ON hub_artifact_external_comment_map(local_anchor_id)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_external_comment_map_post
            ON hub_artifact_external_comment_map(local_post_id)
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_share_sync_cursors (
            scope_key TEXT PRIMARY KEY,
            last_seq INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_artifact_pending_share_replies (
            cloud_comment_id TEXT PRIMARY KEY,
            share_id TEXT NOT NULL,
            parent_cloud_comment_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_artifact_pending_share_replies_parent
            ON hub_artifact_pending_share_replies(share_id, parent_cloud_comment_id)
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (22, '022_ArtifactShareComments', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(23)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_workspace (
            team_id TEXT PRIMARY KEY,
            team_name TEXT NOT NULL DEFAULT '',
            app_id TEXT NOT NULL,
            bot_user_id TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_users (
            team_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            display_name TEXT NOT NULL DEFAULT '',
            added_by TEXT NOT NULL DEFAULT '',
            added_at TEXT NOT NULL,
            PRIMARY KEY (team_id, user_id)
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_hubs (
            project_id TEXT PRIMARY KEY REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            enabled INTEGER NOT NULL DEFAULT 0,
            handle TEXT UNIQUE,
            home_channel_id TEXT,
            mirror_outbox_mode TEXT NOT NULL DEFAULT 'correlated_only',
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_threads (
            team_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            thread_ts TEXT NOT NULL,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            initiator_user_id TEXT NOT NULL,
            linked_task_ids_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (team_id, channel_id, thread_ts)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_threads_project
            ON hub_slack_threads(project_id, updated_at DESC)
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_messages (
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
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_inbox
            ON hub_slack_messages(inbox_event_id)
            WHERE inbox_event_id IS NOT NULL
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_outbox
            ON hub_slack_messages(outbox_id)
            WHERE outbox_id IS NOT NULL
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_created
            ON hub_slack_messages(created_at)
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_delivery
            ON hub_slack_messages(direction, delivery_state, created_at)
        `;
        const outboxColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_outbox_messages)
        `;
        if (
          outboxColumns.length > 0 &&
          !outboxColumns.some((column) => column.name === "reply_to_inbox_event_id")
        ) {
          yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN reply_to_inbox_event_id TEXT`;
        }
        if (
          outboxColumns.length > 0 &&
          !outboxColumns.some((column) => column.name === "slack_reply_eligible")
        ) {
          yield* sql`
            ALTER TABLE hub_outbox_messages
            ADD COLUMN slack_reply_eligible INTEGER NOT NULL DEFAULT 0
          `;
        }
        if (
          outboxColumns.length > 0 &&
          !outboxColumns.some((column) => column.name === "slack_delivery_status")
        ) {
          yield* sql`
            ALTER TABLE hub_outbox_messages
            ADD COLUMN slack_delivery_status TEXT NOT NULL DEFAULT 'pending'
          `;
        }
        if (
          outboxColumns.length > 0 &&
          !outboxColumns.some((column) => column.name === "slack_sent_ts")
        ) {
          yield* sql`ALTER TABLE hub_outbox_messages ADD COLUMN slack_sent_ts TEXT`;
        }
        if (outboxColumns.length > 0) {
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_outbox_slack_recovery
              ON hub_outbox_messages(slack_delivery_status, created_at)
              WHERE slack_reply_eligible = 1
          `;
        }
        const taskColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_tasks)
        `;
        if (
          taskColumns.length > 0 &&
          !taskColumns.some((column) => column.name === "slack_routing_ambiguous")
        ) {
          yield* sql`
            ALTER TABLE hub_tasks
            ADD COLUMN slack_routing_ambiguous INTEGER NOT NULL DEFAULT 0
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (23, '023_SlackIntegration', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(24)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const workspaceColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_slack_workspace)
        `;
        if (
          workspaceColumns.length > 0 &&
          !workspaceColumns.some((column) => column.name === "transport_mode")
        ) {
          yield* sql`
            ALTER TABLE hub_slack_workspace
            ADD COLUMN transport_mode TEXT NOT NULL DEFAULT 'socket_mode'
          `;
        }
        if (
          workspaceColumns.length > 0 &&
          !workspaceColumns.some((column) => column.name === "installed_by_user_id")
        ) {
          yield* sql`
            ALTER TABLE hub_slack_workspace
            ADD COLUMN installed_by_user_id TEXT
          `;
        }
        if (
          workspaceColumns.length > 0 &&
          !workspaceColumns.some((column) => column.name === "reauth_reason")
        ) {
          yield* sql`
            ALTER TABLE hub_slack_workspace
            ADD COLUMN reauth_reason TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (24, '024_SlackRelayTransport', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(25)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_slack_hub_users (
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            team_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            display_name TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT 'chat',
            added_by TEXT NOT NULL DEFAULT '',
            added_at TEXT NOT NULL,
            PRIMARY KEY (project_id, team_id, user_id)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_slack_hub_users_team_user
            ON hub_slack_hub_users(team_id, user_id)
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (25, '025_SlackHubUsers', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(26)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(hub_artifact_comment_anchors)
      `;
        if (columns.length > 0 && !columns.some((column) => column.name === "element_selector")) {
          yield* sql`ALTER TABLE hub_artifact_comment_anchors ADD COLUMN element_selector TEXT`;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
        INSERT INTO hub_schema_migrations (version, name, applied_at)
        VALUES (26, '026_ArtifactElementComments', ${appliedAt})
      `;
      }),
    );
  }

  if (!appliedVersions.has(27)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_pr_stack_categories (
            scope_key TEXT PRIMARY KEY,
            fingerprint TEXT NOT NULL,
            categories_json TEXT NOT NULL,
            classifier_kind TEXT NOT NULL,
            model_id TEXT,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (27, '027_PrStackCategories', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(28)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_pr_stack_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            config_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (28, '028_PrStackSettings', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(29)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const workspaceColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_slack_workspace)
        `;
        if (
          workspaceColumns.length > 0 &&
          !workspaceColumns.some((column) => column.name === "granted_scopes_json")
        ) {
          yield* sql`
            ALTER TABLE hub_slack_workspace
            ADD COLUMN granted_scopes_json TEXT
          `;
        }

        const hubColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_slack_hubs)
        `;
        if (hubColumns.length > 0) {
          if (!hubColumns.some((column) => column.name === "access_policy_mode")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN access_policy_mode TEXT NOT NULL DEFAULT 'owner_only'
            `;
          }
          if (!hubColumns.some((column) => column.name === "include_guests")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN include_guests INTEGER NOT NULL DEFAULT 0
            `;
          }
          if (!hubColumns.some((column) => column.name === "shared_home_channel")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN shared_home_channel INTEGER NOT NULL DEFAULT 0
            `;
          }
          if (!hubColumns.some((column) => column.name === "access_user_group_ids_json")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN access_user_group_ids_json TEXT NOT NULL DEFAULT '[]'
            `;
          }
          if (!hubColumns.some((column) => column.name === "alias_subteam_id")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN alias_subteam_id TEXT
            `;
          }
          if (!hubColumns.some((column) => column.name === "persona_name")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN persona_name TEXT
            `;
          }
          if (!hubColumns.some((column) => column.name === "persona_emoji")) {
            yield* sql`
              ALTER TABLE hub_slack_hubs
              ADD COLUMN persona_emoji TEXT
            `;
          }
          yield* sql`
            UPDATE hub_slack_hubs
            SET access_policy_mode = 'selected'
            WHERE access_policy_mode = 'owner_only'
              AND EXISTS (
                SELECT 1
                FROM hub_slack_hub_users u
                WHERE u.project_id = hub_slack_hubs.project_id
              )
          `;
        }

        const threadColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_slack_threads)
        `;
        if (
          threadColumns.length > 0 &&
          !threadColumns.some((column) => column.name === "last_delivered_ts")
        ) {
          yield* sql`
            ALTER TABLE hub_slack_threads
            ADD COLUMN last_delivered_ts TEXT
          `;
        }

        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (29, '029_SlackErgonomics', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(30)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_projects)
        `;
        if (columns.length > 0 && !columns.some((column) => column.name === "pr_stack_cli")) {
          yield* sql`
            ALTER TABLE hub_projects
            ADD COLUMN pr_stack_cli TEXT NOT NULL DEFAULT 'default'
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (30, '030_PrStackCliPreference', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(31)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existingTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'hub_slack_messages'
        `;
        if (existingTables.length > 0) {
          yield* sql`
            CREATE TABLE hub_slack_messages_v31 (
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
              PRIMARY KEY (team_id, channel_id, ts, project_id)
            )
          `;
          yield* sql`
            INSERT INTO hub_slack_messages_v31 (
              team_id,
              channel_id,
              ts,
              thread_ts,
              project_id,
              direction,
              inbox_event_id,
              outbox_id,
              outbox_revision,
              delivery_state,
              action_handles_json,
              created_at
            )
            SELECT
              team_id,
              channel_id,
              ts,
              thread_ts,
              project_id,
              direction,
              inbox_event_id,
              outbox_id,
              outbox_revision,
              delivery_state,
              action_handles_json,
              created_at
            FROM hub_slack_messages
          `;
          yield* sql`DROP TABLE hub_slack_messages`;
          yield* sql`ALTER TABLE hub_slack_messages_v31 RENAME TO hub_slack_messages`;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_inbox
              ON hub_slack_messages(inbox_event_id)
              WHERE inbox_event_id IS NOT NULL
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_outbox
              ON hub_slack_messages(outbox_id)
              WHERE outbox_id IS NOT NULL
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_created
              ON hub_slack_messages(created_at)
          `;
          yield* sql`
            CREATE INDEX IF NOT EXISTS idx_hub_slack_messages_delivery
              ON hub_slack_messages(direction, delivery_state, created_at)
          `;
          yield* sql`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_slack_messages_outbound_ts
              ON hub_slack_messages(team_id, channel_id, ts)
              WHERE direction = 'outbound'
          `;
        }
        const taskColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(hub_tasks)
        `;
        if (
          taskColumns.length > 0 &&
          !taskColumns.some((column) => column.name === "slack_origin_thread_json")
        ) {
          yield* sql`
            ALTER TABLE hub_tasks
            ADD COLUMN slack_origin_thread_json TEXT
          `;
        }
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (31, '031_SlackMultiTargetMessages', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(32)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_canvas_rooms (
            artifact_id TEXT PRIMARY KEY REFERENCES hub_artifacts(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            room_authority TEXT NOT NULL DEFAULT 'local' CHECK (room_authority IN ('local', 'relay')),
            relay_share_id TEXT,
            yjs_state BLOB NOT NULL,
            last_checkpoint_version INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_canvas_rooms_project
            ON hub_canvas_rooms(project_id, updated_at DESC)
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (32, '032_CanvasRooms', ${appliedAt})
        `;
      }),
    );
  }

  if (!appliedVersions.has(33)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS hub_remote_threads (
            project_id TEXT NOT NULL REFERENCES hub_projects(project_id) ON DELETE CASCADE,
            remote_environment_id TEXT NOT NULL,
            remote_thread_id TEXT NOT NULL,
            remote_project_id TEXT,
            remote_environment_label TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            source_kind TEXT NOT NULL
              CHECK (source_kind IN ('delegate_task', 'thread_launch', 'board_claim', 'human_launch')),
            source_thread_id TEXT,
            delegated_task_id TEXT,
            board_task_id TEXT REFERENCES hub_tasks(id) ON DELETE SET NULL,
            last_status TEXT NOT NULL DEFAULT 'working'
              CHECK (last_status IN ('working', 'waiting', 'idle', 'completed', 'failed', 'cancelled', 'settled')),
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            settled_at TEXT,
            PRIMARY KEY (project_id, remote_environment_id, remote_thread_id)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_hub_remote_threads_project_updated
            ON hub_remote_threads(project_id, updated_at DESC)
        `;
        const appliedAt = yield* nowIso;
        yield* sql`
          INSERT INTO hub_schema_migrations (version, name, applied_at)
          VALUES (33, '033_RemoteThreads', ${appliedAt})
        `;
      }),
    );
  }
});

export const sanitizeProjectDirName = (projectId: string): string =>
  projectId.replace(/[^a-zA-Z0-9._-]/g, "_");

const setupSqlPragmas = Effect.fn("ProjectHubDb.setupSqlPragmas")(function* (
  sql: SqlClient.SqlClient,
  options: { readonly inMemory: boolean; readonly readonly: boolean },
) {
  yield* sql`PRAGMA busy_timeout = 5000;`;
  if (options.readonly) {
    yield* sql`PRAGMA query_only = ON;`;
    return;
  }
  yield* sql`PRAGMA foreign_keys = ON;`;
  if (!options.inMemory) {
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  }
  yield* runProjectHubMigrations(sql);
});

const makeProjectHubDb = Effect.fn("ProjectHubDb.make")(function* (options: {
  readonly rootDir: string;
  readonly inMemory: boolean;
  readonly readonly?: boolean | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readonly = options.readonly === true;
  if (!readonly) {
    yield* fs
      .makeDirectory(options.rootDir, { recursive: true })
      .pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "makeRootDir", cause })),
      );
  }
  const dbPath = options.inMemory ? ":memory:" : path.join(options.rootDir, "project-hub.sqlite");
  const sqlLayer = NodeSqliteClient.layer({
    filename: dbPath,
    readonly,
    readerWorker: !options.inMemory && !readonly,
    writerWorker: !options.inMemory && !readonly,
    spanAttributes: {
      "db.name": "project-hub.sqlite",
      "service.name": "t3code-project-hub",
    },
  });
  const sqlContext = yield* Layer.build(sqlLayer).pipe(
    Effect.mapError((cause) => new ProjectHubStorageError({ operation: "openDb", cause })),
  );
  const sql = Context.get(sqlContext, SqlClient.SqlClient);
  yield* setupSqlPragmas(sql, { inMemory: options.inMemory, readonly }).pipe(
    Effect.mapError((cause) => new ProjectHubStorageError({ operation: "migrate", cause })),
  );

  const projectDir = (projectId: string) =>
    path.join(options.rootDir, "projects", sanitizeProjectDirName(projectId));
  const memoryDir = (projectId: string) => path.join(projectDir(projectId), "memory");
  const artifactsDir = (projectId: string) => path.join(projectDir(projectId), "artifacts");

  return ProjectHubDb.of({
    sql,
    rootDir: options.rootDir,
    projectDir,
    memoryDir,
    artifactsDir,
  });
});

export const layer = Layer.effect(
  ProjectHubDb,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeProjectHubDb({
      rootDir: path.join(config.stateDir, "project-hub"),
      inMemory: false,
    });
  }),
);

export const layerMemory = (rootDir: string) =>
  Layer.effect(ProjectHubDb, makeProjectHubDb({ rootDir, inMemory: true }));

export const layerAtDir = (rootDir: string) =>
  Layer.effect(ProjectHubDb, makeProjectHubDb({ rootDir, inMemory: false }));

export const layerReadOnlyAtDir = (rootDir: string) =>
  Layer.effect(ProjectHubDb, makeProjectHubDb({ rootDir, inMemory: false, readonly: true }));
