import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "./ServerEnvironment.ts";
import * as StateOwnership from "./StateOwnership.ts";

const original = EnvironmentId.make("environment:original");
const copy = EnvironmentId.make("environment:copy");

/** One server start: the state database at `databasePath`, run as `environmentId`. */
const start = (
  databasePath: string,
  environmentId: EnvironmentId,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    return (yield* StateOwnership.StateOwnership).copiedFrom;
  }).pipe(
    Effect.provide(
      StateOwnership.layer.pipe(
        Layer.provide(NodeSqliteClient.layer({ filename: databasePath })),
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironmentIdentity,
            ServerEnvironment.ServerEnvironmentIdentity.of({
              getEnvironmentId: Effect.succeed(environmentId),
            }),
          ),
        ),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      ),
    ),
  );

it.layer(NodeServices.layer)("StateOwnership", (it) => {
  it.effect("keeps the original server the owner and finds a copy of its database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const live = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-state-live-" });
      const sibling = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-state-copy-" });
      const liveDatabase = path.join(live, "statev2.sqlite");
      const copiedDatabase = path.join(sibling, "statev2.sqlite");

      assert.isNull(yield* start(liveDatabase, original));
      assert.isNull(yield* start(liveDatabase, original));

      // A copy has the database but a new environment-id file.
      yield* fs.copyFile(liveDatabase, copiedDatabase);
      assert.equal(yield* start(copiedDatabase, copy), original);
      // It stays a copy across restarts until someone adopts it.
      assert.equal(yield* start(copiedDatabase, copy), original);
      assert.isNull(yield* start(liveDatabase, original));

      assert.isNull(
        yield* start(copiedDatabase, copy, { [StateOwnership.ADOPT_COPIED_STATE_ENV]: "true" }),
      );
      assert.isNull(yield* start(copiedDatabase, copy));
      // The adopted copy no longer claims the original's database.
      assert.isNull(yield* start(liveDatabase, original));
    }),
  );
});
