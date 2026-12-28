import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ProjectHubConfigService } from "./ProjectHubConfigService.ts";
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

it.effect("rejects a paired bearer with an unknown device type", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const paired = {
      subject: "one-time-token",
      method: "bearer-access-token",
      deviceType: "unknown",
    } as const;
    for (const change of [{ voiceAutoRun: true }, { voiceCallUsd: 9 }]) {
      expect((yield* Effect.flip(hub.updateConfig({ projectId, ...change }, paired)))._tag).toBe(
        "ProjectHubValidationError",
      );
    }
  }).pipe(Effect.provide(layer)),
);

const browser = { subject: "browser", deviceType: "desktop" } as const;
const projectId = ProjectId.make("voice-policy");
it.effect.each([undefined, "cli-issued-session", "mcp-client", "guest:viewer"])(
  "rejects voice auto-run changes without an interactive subject (%s)",
  (subject) =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const error = yield* Effect.flip(
        hub.updateConfig(
          { projectId, voiceAutoRun: true },
          subject
            ? { subject, deviceType: subject === "cli-issued-session" ? "bot" : "desktop" }
            : undefined,
        ),
      );
      expect(error._tag).toBe("ProjectHubValidationError");
    }).pipe(Effect.provide(layer)),
);

it.effect("preserves interactive opt-in across unrelated Hub updates", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, voiceAutoRun: true }, browser);
    expect(
      (yield* hub.updateConfig({ projectId, reviewPolicy: { maxRounds: 3 } })).voiceAutoRun,
    ).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect("turn-off waits for dispatch to release the project lock", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService;
    const configs = yield* ProjectHubConfigService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, voiceAutoRun: true }, browser);
    const update = yield* configs.withProjectLock(
      projectId,
      Effect.gen(function* () {
        const pending = yield* hub
          .updateConfig({ projectId, voiceAutoRun: false }, browser)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(0);
        expect(pending.pollUnsafe()).toBeUndefined();
        return pending;
      }),
    );
    expect((yield* Fiber.join(update)).voiceAutoRun).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([undefined, "cli-issued-session", "mcp-client", "agent:worker"])(
  "rejects a paid limit from %s",
  (subject) =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const error = yield* Effect.flip(
        hub.updateConfig(
          { projectId, voiceCallUsd: 9, voiceCallMinutes: 20 },
          subject
            ? { subject, deviceType: subject === "cli-issued-session" ? "bot" : "desktop" }
            : undefined,
        ),
      );
      expect(error._tag).toBe("ProjectHubValidationError");
    }).pipe(Effect.provide(layer)),
);
it.effect("preserves human limits across review policy edits", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, voiceCallUsd: 2, voiceCallMinutes: 30 }, browser);
    expect(yield* hub.updateConfig({ projectId, reviewPolicy: { maxRounds: 3 } })).toMatchObject({
      voiceCallUsd: 2,
      voiceCallMinutes: 30,
    });
  }).pipe(Effect.provide(layer)),
);
