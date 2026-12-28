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
