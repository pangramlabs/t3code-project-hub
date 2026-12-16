import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubService } from "./ProjectHubService.ts";

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return ProjectHubLayer.layerTest(yield* fs.makeTempDirectoryScoped());
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const projectId = ProjectId.make("voice-policy");
it.effect.each([undefined, "mcp-client", "guest:viewer"])(
  "rejects voice auto-run changes without an interactive subject (%s)",
  (subject) =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const error = yield* Effect.flip(
        hub.updateConfig({ projectId, voiceAutoRun: true }, subject),
      );
      expect(error._tag).toBe("ProjectHubValidationError");
    }).pipe(Effect.provide(layer)),
);

it.effect("preserves interactive opt-in across unrelated Hub updates", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, voiceAutoRun: true }, "browser");
    expect(
      (yield* hub.updateConfig({ projectId, reviewPolicy: { maxRounds: 3 } })).voiceAutoRun,
    ).toBe(true);
  }).pipe(Effect.provide(layer)),
);
