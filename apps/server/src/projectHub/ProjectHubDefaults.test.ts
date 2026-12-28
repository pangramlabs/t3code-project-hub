import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROJECT_HUB_MODEL_DEFAULTS,
  ProjectHubUpdateConfigInput,
} from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeUpdateConfigInput = Schema.decodeUnknownSync(ProjectHubUpdateConfigInput);

const provider = (instanceId: string, models: ReadonlyArray<string>, status = "ready") =>
  decodeServerProvider({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status,
    auth: { status: "authenticated" },
    checkedAt: "2026-11-30T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  });

const projectSonnet: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-5-5",
};

const makeEnv = (
  providers: ReadonlyArray<ServerProvider>,
  projectDefaults: Readonly<Record<string, ModelSelection>> = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-defaults-" });
      return ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "App",
                  workspaceRoot: "/home/user/code/app",
                  defaultModelSelection: projectDefaults[id] ?? null,
                  deletedAt: null,
                } as never),
            }),
          ),
        ),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const allReady = [
  provider("claudeAgent", ["claude-sonnet-5-5", "claude-opus-5-5"]),
  provider("codex", ["gpt-6.2-sol"]),
];

const dreamTimers = (hub: ProjectHubService.ProjectHubService["Service"], projectId: ProjectId) =>
  hub.timers.list(projectId).pipe(Effect.map((list) => list.filter((t) => t.kind === "dream")));

const enabledDreamIds = (
  hub: ProjectHubService.ProjectHubService["Service"],
  projectId: ProjectId,
) =>
  dreamTimers(hub, projectId).pipe(
    Effect.map((list) =>
      list
        .filter((t) => t.enabled)
        .map((t) => t.id)
        .toSorted(),
    ),
  );

const dailyDream = (
  hub: ProjectHubService.ProjectHubService["Service"],
  projectId: ProjectId,
  title: string,
  timeOfDay: string,
) =>
  hub.timers.create({
    projectId,
    kind: "dream",
    title,
    promptHint: "",
    schedule: { type: "fixed_time", timeOfDay, timezone: "America/New_York" },
  });

it.effect("a new Hub starts with the default models, Dreaming on, and one nightly dream", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-defaults");

    const config = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(config.coordinatorModelSelection).toEqual(
      DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator,
    );
    expect(config.workerModelPreferences).toEqual({
      implementation: DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.implementation,
      review: DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review,
    });
    expect(config.dreamConfig).toMatchObject({ enabled: true, modelSelection: null });

    const [nightly, ...extra] = yield* dreamTimers(hub, projectId);
    expect(extra).toEqual([]);
    expect(nightly).toMatchObject({
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "03:00" },
    });
    expect((yield* hub.getSnapshot(projectId)).nightlyDreamTimerId).toBe(nightly?.id);

    // Re-enabling is not a new Hub: stored worker models and the single timer stay as they are.
    yield* hub.updateConfig({ projectId, workerModelPreferences: { implementation: null } });
    yield* hub.updateConfig({ projectId, enabled: false });
    const reenabled = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(reenabled.workerModelPreferences.implementation).toBeNull();
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(1);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect(
  "the project's own default model wins; a Hub without one gets the Coordinator default",
  () =>
    Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const ownDefault = ProjectId.make("proj-own-default");
      const legacy = ProjectId.make("proj-legacy-null-model");

      const own = yield* hub.enable({ projectId: ownDefault, createCoordinatorThread: false });
      expect(own.coordinatorModelSelection).toEqual(projectSonnet);

      // A Hub stored before any default existed re-enables onto the Coordinator default.
      yield* hub.enable({ projectId: legacy, createCoordinatorThread: false });
      yield* db.sql`UPDATE hub_projects SET coordinator_model_json = NULL WHERE project_id = ${legacy}`;
      yield* hub.updateConfig({ projectId: legacy, enabled: false });
      const reenabled = yield* hub.enable({ projectId: legacy, createCoordinatorThread: false });
      expect(reenabled.coordinatorModelSelection).toEqual(
        DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.coordinator,
      );
    }).pipe(Effect.provide(makeEnv(allReady, { "proj-own-default": projectSonnet }))),
);

it.effect("a default model whose provider is not ready falls back to today's pick", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-defaults-fallback");

    const config = yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(config.coordinatorModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    });
    expect(config.workerModelPreferences).toEqual({
      implementation: null,
      review: null,
    });
  }).pipe(
    Effect.provide(
      makeEnv([
        provider("claudeAgent", ["claude-opus-5-5"], "error"),
        provider("codex", ["gpt-6.2-sol"]),
      ]),
    ),
  ),
);

it.effect("Dreaming adopts exactly one hand-made daily timer and only ever switches that one", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-adopt");

    yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    expect(yield* dreamTimers(hub, projectId)).toEqual([]);

    const stale = yield* dailyDream(hub, projectId, "Old nightly dream", "02:00");
    yield* hub.timers.cancel(projectId, stale.id);
    yield* TestClock.adjust("1 hour");
    const nightly = yield* dailyDream(hub, projectId, "Nightly dream", "03:00");
    yield* TestClock.adjust("1 hour");
    const evening = yield* dailyDream(hub, projectId, "Evening dream", "17:00");
    const weekly = yield* hub.timers.create({
      projectId,
      kind: "dream",
      title: "Weekly dream",
      promptHint: "",
      schedule: { type: "fixed_time", timeOfDay: "04:00", weekdays: [1] },
    });
    const othersOn = [evening.id, weekly.id];

    // Saves while Dreaming is off adopt nothing and leave hand-made timers running.
    yield* hub.updateConfig({ projectId, goal: "Ship the app" });
    expect(yield* enabledDreamIds(hub, projectId)).toEqual([nightly.id, ...othersOn].toSorted());

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(4);
    expect((yield* hub.getSnapshot(projectId)).nightlyDreamTimerId).toBe(nightly.id);
    expect((yield* dreamTimers(hub, projectId)).find((t) => t.id === nightly.id)).toMatchObject({
      enabled: true,
      schedule: nightly.schedule,
      nextFireAt: nightly.nextFireAt,
    });

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: false } });
    expect(yield* enabledDreamIds(hub, projectId)).toEqual(othersOn.toSorted());

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(4);
    expect(yield* enabledDreamIds(hub, projectId)).toEqual([nightly.id, ...othersOn].toSorted());

    // The time of day moves the owned timer and keeps its own timezone.
    yield* hub.updateConfig({ projectId, nightlyDreamTime: "05:30" });
    const moved = (yield* dreamTimers(hub, projectId)).find((t) => t.id === nightly.id);
    expect(moved?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "05:30",
      timezone: "America/New_York",
    });

    // A bad time changes nothing.
    const error = yield* Effect.flip(
      hub.updateConfig({ projectId, dreamConfig: { minEvents: 9 }, nightlyDreamTime: "25:00" }),
    );
    expect(error._tag).toBe("ProjectHubValidationError");
    expect((yield* hub.getConfig(projectId))?.dreamConfig.minEvents).toBe(5);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("the nightly dream timer cannot become another schedule or be cancelled while on", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-managed-timer");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const timerId = (yield* hub.getSnapshot(projectId)).nightlyDreamTimerId ?? "";

    for (const schedule of [
      { type: "fixed_time" as const, timeOfDay: "03:00", weekdays: [1] },
      { type: "interval" as const, everyMs: 3_600_000 },
    ]) {
      const error = yield* Effect.flip(hub.timers.update({ projectId, timerId, schedule }));
      expect(error._tag).toBe("ProjectHubValidationError");
      expect(error.message).toContain("nightlyDreamTime");
    }
    expect((yield* Effect.flip(hub.timers.cancel(projectId, timerId)))._tag).toBe(
      "ProjectHubValidationError",
    );

    // A daily time change and a rename are fine, and with Dreaming off a cancel is allowed.
    yield* hub.timers.update({
      projectId,
      timerId,
      title: "Night shift",
      schedule: { type: "fixed_time", timeOfDay: "01:00" },
    });
    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: false } });
    yield* hub.timers.cancel(projectId, timerId);
    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });
    expect(yield* dreamTimers(hub, projectId)).toMatchObject([
      { id: timerId, enabled: true, title: "Night shift", schedule: { timeOfDay: "01:00" } },
    ]);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("a failed timer write is repaired by the next enable", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const db = yield* ProjectHubDb.ProjectHubDb;
    const projectId = ProjectId.make("proj-retry");

    yield* db.sql`ALTER TABLE project_hub_nightly_dreams RENAME TO nightly_dreams_offline`;
    const failed = yield* Effect.flip(hub.enable({ projectId, createCoordinatorThread: false }));
    expect(failed._tag).toBe("ProjectHubStorageError");
    expect((yield* hub.getConfig(projectId))?.dreamConfig.enabled).toBe(true);
    expect(yield* enabledDreamIds(hub, projectId)).toEqual([]);

    yield* db.sql`ALTER TABLE nightly_dreams_offline RENAME TO project_hub_nightly_dreams`;
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    expect(yield* enabledDreamIds(hub, projectId)).toHaveLength(1);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("concurrent Dreaming saves leave the timer matching the final flag", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-concurrent");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    for (let round = 0; round < 10; round++) {
      yield* Effect.all(
        [
          hub.updateConfig({ projectId, dreamConfig: { enabled: round % 2 === 0 } }),
          hub.updateConfig({ projectId, dreamConfig: { enabled: round % 2 === 1 } }),
        ],
        { concurrency: "unbounded" },
      );
      const flag = (yield* hub.getConfig(projectId))?.dreamConfig.enabled;
      expect((yield* enabledDreamIds(hub, projectId)).length).toBe(flag === true ? 1 : 0);
    }
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(1);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("bootstrap sets up one nightly dream, replays without a copy, and honors overrides", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const projectId = ProjectId.make("proj-bootstrap-defaults");

    const first = yield* hub.bootstrapProject({
      projectId,
      goal: "Ship it",
      createCoordinatorThread: false,
      bootstrapKey: "boot-1",
    });
    expect(first.config.dreamConfig.enabled).toBe(true);
    expect(first.config.workerModelPreferences.review).toEqual(
      DEFAULT_PROJECT_HUB_MODEL_DEFAULTS.review,
    );
    yield* hub.bootstrapProject({
      projectId,
      goal: "Ship it",
      createCoordinatorThread: false,
      bootstrapKey: "boot-1",
    });
    expect(yield* dreamTimers(hub, projectId)).toHaveLength(1);

    const optedOut = ProjectId.make("proj-bootstrap-opt-out");
    const implementation = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
    };
    const result = yield* hub.bootstrapProject({
      projectId: optedOut,
      createCoordinatorThread: false,
      workerModelPreferences: { implementation },
      dreamConfig: { enabled: false, minEvents: 3 },
    });
    expect(result.config.workerModelPreferences.implementation).toEqual(implementation);
    expect((yield* hub.getConfig(optedOut))?.dreamConfig).toMatchObject({
      enabled: false,
      minEvents: 3,
    });
    expect(yield* dreamTimers(hub, optedOut)).toEqual([]);
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it("config patches cannot carry the server-owned dream watermark", () => {
  const decoded = decodeUpdateConfigInput({
    projectId: "proj-watermark",
    dreamConfig: { enabled: true, lastDreamAt: "2099-01-01T00:00:00.000Z" },
  });
  expect(decoded.dreamConfig).toEqual({ enabled: true });
});

it.effect("event-key cancellation never turns off the nightly dream", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const db = yield* ProjectHubDb.ProjectHubDb;
    const projectId = ProjectId.make("proj-event-cancel");
    const taskKey = "task:t-1:completed";

    yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    const handMade = yield* hub.timers.create({
      projectId,
      kind: "dream",
      title: "Nightly dream",
      promptHint: "",
      schedule: { type: "fixed_time", timeOfDay: "03:00" },
      cancelOnEventKey: taskKey,
    });
    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: true } });

    // Adoption clears the key, and a key written behind the service's back is ignored too.
    expect((yield* dreamTimers(hub, projectId))[0]?.cancelOnEventKey).toBeNull();
    yield* db.sql`UPDATE hub_timers SET cancel_on_event_key = ${taskKey} WHERE id = ${handMade.id}`;
    expect(yield* hub.timers.cancelByEventKey(projectId, taskKey)).toBe(0);
    expect(yield* enabledDreamIds(hub, projectId)).toEqual([handMade.id]);

    const error = yield* Effect.flip(
      hub.timers.update({ projectId, timerId: handMade.id, cancelOnEventKey: taskKey }),
    );
    expect(error._tag).toBe("ProjectHubValidationError");
  }).pipe(Effect.provide(makeEnv(allReady))),
);

it.effect("export and import keep which timer is the nightly dream", () =>
  Effect.gen(function* () {
    const sourceId = ProjectId.make("proj-transfer-source");
    const targetId = ProjectId.make("proj-transfer-target");

    const exported = yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      yield* hub.enable({
        projectId: sourceId,
        createCoordinatorThread: false,
        dreamConfig: { enabled: false },
      });
      yield* hub.updateConfig({ projectId: sourceId, nightlyDreamTime: "05:30" });
      const ownedId = (yield* hub.getSnapshot(sourceId)).nightlyDreamTimerId;
      expect(ownedId).not.toBeNull();
      return { bundle: yield* hub.exportBundle(sourceId), ownedId };
    }).pipe(Effect.provide(makeEnv(allReady)));

    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      yield* hub.importBundle(targetId, exported.bundle);
      expect((yield* hub.getSnapshot(targetId)).nightlyDreamTimerId).toBe(exported.ownedId);

      yield* hub.updateConfig({ projectId: targetId, dreamConfig: { enabled: true } });
      expect(yield* dreamTimers(hub, targetId)).toMatchObject([
        { id: exported.ownedId, enabled: true, schedule: { timeOfDay: "05:30" } },
      ]);
    }).pipe(Effect.provide(makeEnv(allReady)));
  }),
);

it.effect("an adopted hand-made nightly timer survives export and import", () =>
  Effect.gen(function* () {
    const sourceId = ProjectId.make("proj-transfer-adopted-source");
    const targetId = ProjectId.make("proj-transfer-adopted-target");

    const exported = yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      yield* hub.enable({
        projectId: sourceId,
        createCoordinatorThread: false,
        dreamConfig: { enabled: false },
      });
      const handMade = yield* dailyDream(hub, sourceId, "Nightly dream", "04:45");
      yield* hub.updateConfig({ projectId: sourceId, dreamConfig: { enabled: true } });
      const bundle = yield* hub.exportBundle(sourceId);
      expect(bundle.payload.nightlyDreamTimerId).toBe(handMade.id);
      // Servers on schema 13 or older strip unknown fields before checking the digest.
      const forOlder = yield* hub.exportBundle(sourceId, { targetSchemaVersion: 13 });
      expect(Object.keys(forOlder.payload)).not.toContain("nightlyDreamTimerId");
      return { bundle, handMadeId: handMade.id };
    }).pipe(Effect.provide(makeEnv(allReady)));

    yield* Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      yield* hub.importBundle(targetId, exported.bundle);
      yield* hub.updateConfig({ projectId: targetId, dreamConfig: { enabled: true } });
      expect(yield* enabledDreamIds(hub, targetId)).toEqual([exported.handMadeId]);
      expect(yield* dreamTimers(hub, targetId)).toHaveLength(1);
    }).pipe(Effect.provide(makeEnv(allReady)));
  }),
);

it.effect("a nightly dream queued before Dreaming is turned off does not run", () =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const dreams = yield* ProjectDreamService.ProjectDreamService;
    const projectId = ProjectId.make("proj-queued-then-off");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const fired = yield* hub.timers.fireDueTimers("1970-01-02T00:00:00.000Z");
    expect(fired.map((timer) => timer.kind)).toEqual(["dream"]);
    expect((yield* hub.listDreamRuns(projectId)).map((run) => run.status)).toEqual(["queued"]);

    yield* hub.updateConfig({ projectId, dreamConfig: { enabled: false } });
    expect(yield* dreams.processQueuedDreamsForProject(projectId)).toEqual([]);
    expect(yield* hub.listDreamRuns(projectId)).toEqual([]);

    // An explicit dream still runs with Dreaming off.
    expect((yield* hub.triggerDream({ projectId })).status).toBe("completed");
  }).pipe(Effect.provide(makeEnv([]))),
);
