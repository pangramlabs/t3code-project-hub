import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";

const makeTestLayer = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-db-v25-${suffix}`);
      const dbLayer = ProjectHubDb.layerMemory(rootDir);
      const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
      return configLayer;
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("applies migration 025_SlackHubUsers and cascades deletes from hub_projects", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const fs = yield* FileSystem.FileSystem;

    const migrations = yield* db.sql<{ readonly version: number; readonly name: string }>`
      SELECT version, name FROM hub_schema_migrations WHERE version = 25
    `;
    expect(migrations).toEqual([{ version: 25, name: "025_SlackHubUsers" }]);

    const tables = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hub_slack_hub_users'
    `;
    expect(tables.map((row) => row.name)).toEqual(["hub_slack_hub_users"]);

    const indexes = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_hub_slack_hub_users_team_user'
    `;
    expect(indexes.map((row) => row.name)).toEqual(["idx_hub_slack_hub_users_team_user"]);

    const projectId = ProjectId.make("project-cascade-test");
    yield* config.upsert({ projectId, goal: "Cascade check" });

    yield* db.sql`
      INSERT INTO hub_slack_hub_users (
        project_id,
        team_id,
        user_id,
        display_name,
        role,
        added_by,
        added_at
      ) VALUES (
        ${projectId},
        'T01TEAM',
        'U02BOB',
        'Bob',
        'chat',
        'settings',
        '2026-12-09T16:00:00.000Z'
      )
    `;

    const beforeDelete = yield* db.sql<{ readonly user_id: string }>`
      SELECT user_id FROM hub_slack_hub_users WHERE project_id = ${projectId}
    `;
    expect(beforeDelete).toEqual([{ user_id: "U02BOB" }]);

    yield* db.sql`DELETE FROM hub_projects WHERE project_id = ${projectId}`;

    const afterDelete = yield* db.sql<{ readonly user_id: string }>`
      SELECT user_id FROM hub_slack_hub_users WHERE project_id = ${projectId}
    `;
    expect(afterDelete).toEqual([]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestLayer("cascade"))),
);

it.effect("applies migration 032_CanvasRooms and enforces room_authority + artifact cascade", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const fs = yield* FileSystem.FileSystem;

    const latest = yield* db.sql<{ readonly version: number; readonly name: string }>`
      SELECT version, name FROM hub_schema_migrations ORDER BY version DESC LIMIT 1
    `;
    expect(latest).toEqual([{ version: 32, name: "032_CanvasRooms" }]);

    const tables = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hub_canvas_rooms'
    `;
    expect(tables.map((row) => row.name)).toEqual(["hub_canvas_rooms"]);

    const indexes = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_hub_canvas_rooms_project'
    `;
    expect(indexes.map((row) => row.name)).toEqual(["idx_hub_canvas_rooms_project"]);

    const projectId = ProjectId.make("project-canvas-room-v32");
    yield* config.upsert({ projectId, goal: "Canvas room migration check" });

    yield* db.sql`
      INSERT INTO hub_artifacts (
        id, project_id, slug, title, kind, mime_type, summary, tags_json, pinned,
        current_version, created_at, updated_at
      ) VALUES (
        'art-canvas-1', ${projectId}, 'board', 'Board', 'canvas',
        'application/vnd.t3.canvas+json', '', '[]', 0, 1,
        '2026-12-29T18:00:00.000Z', '2026-12-29T18:00:00.000Z'
      )
    `;

    const stateBytes = new Uint8Array([1, 2, 3, 4]);
    yield* db.sql`
      INSERT INTO hub_canvas_rooms (
        artifact_id, project_id, room_authority, relay_share_id, yjs_state,
        last_checkpoint_version, updated_at
      ) VALUES (
        'art-canvas-1', ${projectId}, 'local', ${null}, ${stateBytes}, 1,
        '2026-12-29T18:00:00.000Z'
      )
    `;

    const badAuthority = yield* db.sql`
      INSERT INTO hub_canvas_rooms (
        artifact_id, project_id, room_authority, relay_share_id, yjs_state,
        last_checkpoint_version, updated_at
      ) VALUES (
        'art-canvas-2', ${projectId}, 'invalid', ${null}, ${stateBytes}, 1,
        '2026-12-29T18:00:00.000Z'
      )
    `.pipe(Effect.result);
    expect(badAuthority._tag).toBe("Failure");

    yield* db.sql`DELETE FROM hub_artifacts WHERE id = 'art-canvas-1'`;
    const afterDelete = yield* db.sql<{ readonly artifact_id: string }>`
      SELECT artifact_id FROM hub_canvas_rooms WHERE artifact_id = 'art-canvas-1'
    `;
    expect(afterDelete).toEqual([]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestLayer("v32-canvas-rooms"))),
);
