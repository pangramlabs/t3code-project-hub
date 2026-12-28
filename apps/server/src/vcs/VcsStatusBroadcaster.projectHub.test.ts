import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";

it.effect("enables auto-pull when any active project sharing a workspace root enables it", () => {
  const firstId = ProjectId.make("project:autopull:first");
  const secondId = ProjectId.make("project:autopull:second");
  const layer = VcsStatusBroadcaster.layerAutoPullPolicy.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listActiveByWorkspaceRoot: (cwd) =>
            Effect.succeed(
              cwd === "/repo"
                ? [
                    { projectId: firstId, workspaceRoot: "/repo" } as ProjectStore.ProjectRow,
                    { projectId: secondId, workspaceRoot: "/repo" } as ProjectStore.ProjectRow,
                  ]
                : [],
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            defaultAutoPull: false,
            projectSettingsOverrides: {
              [secondId]: { defaultAutoPull: true },
            },
          }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const policy = yield* VcsStatusBroadcaster.VcsAutoPullPolicy;
    assert.isTrue(yield* policy.isEnabled("/repo"));
    assert.isFalse(yield* policy.isEnabled("/other"));
  }).pipe(Effect.provide(layer));
});
