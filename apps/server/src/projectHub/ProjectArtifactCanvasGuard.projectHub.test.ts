import * as Digest from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubCoordinatorDispatcher } from "./ProjectHubRuntime.ts";
import { ProjectHubService } from "./ProjectHubService.ts";

const projectId = ProjectId.make("canvas-guard");

function testLayer(root: string) {
  return ProjectHubLayer.layerTest(
    root,
    Layer.succeed(ProjectHubCoordinatorDispatcher, {
      wakeCoordinator: () => Effect.succeed({ runId: RunId.make("coordinator") }),
      notifyWorker: () => Effect.succeed({ delivered: true, runId: RunId.make("worker") }),
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, Digest.layer)));
}

it.effect("fails closed when publishing kind: canvas before Slice 1B enables canvas support", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-canvas-guard-" });
    const exit = yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, goal: "Canvas guard test" });
      return yield* hub.publishArtifact({
        projectId,
        slug: "roadmap-board",
        title: "Roadmap Board",
        kind: "canvas",
        content: "{}",
        sourceThreadId: ThreadId.make("author"),
      });
    }).pipe(Effect.provide(testLayer(root)), Effect.exit);

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error._tag).toBe("ProjectHubValidationError");
        if (err.error._tag === "ProjectHubValidationError") {
          expect(err.error.field).toBe("kind");
        }
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
