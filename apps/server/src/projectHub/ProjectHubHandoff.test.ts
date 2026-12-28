import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return ProjectHubLayer.layerTest(
        path.join(NodeOS.tmpdir(), `t3-project-hub-handoff-${suffix}-${process.pid}`),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("a handed-off Hub stays disabled until re-enabled with confirmMovedTo", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const projectId = ProjectId.make("proj-handoff");

    yield* hub.enable({ projectId, goal: "Move me", createCoordinatorThread: false });
    const tombstoned = yield* config.markHandedOff({ projectId, movedTo: " vps-west " });
    expect(tombstoned.enabled).toBe(false);
    expect(tombstoned.handoffTombstone?.movedTo).toBe("vps-west");
    expect(config.isEnabledSync(projectId)).toBe(false);
    expect((yield* config.listSummaries())[0]?.handoffTombstone?.movedTo).toBe("vps-west");

    // Unrelated config edits keep the tombstone and leave the Hub off.
    const edited = yield* hub.updateConfig({ projectId, goal: "Still here" });
    expect(edited.enabled).toBe(false);
    expect(edited.handoffTombstone?.movedTo).toBe("vps-west");

    for (const attempt of [
      hub.enable({ projectId, createCoordinatorThread: false }),
      hub.enable({ projectId, createCoordinatorThread: false, confirmMovedTo: "laptop" }),
      hub.updateConfig({ projectId, enabled: true }),
    ]) {
      const error = yield* Effect.flip(attempt);
      expect(error._tag).toBe("ProjectHubConflictError");
      expect(error.message).toContain("moved to environment 'vps-west'");
    }
    expect((yield* config.get(projectId))?.enabled).toBe(false);

    const reenabled = yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      confirmMovedTo: "vps-west",
    });
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.handoffTombstone).toBeNull();
    expect((yield* config.get(projectId))?.handoffTombstone).toBeNull();
    expect(config.isEnabledSync(projectId)).toBe(true);

    // A plain disable/enable cycle needs no confirmation once the tombstone is cleared.
    yield* hub.updateConfig({ projectId, enabled: false });
    expect((yield* hub.updateConfig({ projectId, enabled: true })).enabled).toBe(true);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("reenable"))),
);

it.effect("timers on a disabled Hub do not fire until it is re-enabled", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const timers = yield* ProjectTimerService.ProjectTimerService;
    const projectId = ProjectId.make("proj-handoff-timers");

    yield* hub.enable({
      projectId,
      createCoordinatorThread: false,
      dreamConfig: { enabled: false },
    });
    yield* timers.create({
      projectId,
      kind: "followup",
      title: "Check build",
      promptHint: "Verify build passed",
      schedule: { type: "once", runAt: "2020-01-01T00:00:00.000Z" },
    });
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });

    expect(yield* timers.fireDueTimers("2020-01-01T00:05:00.000Z")).toHaveLength(0);

    yield* hub.updateConfig({ projectId, enabled: true, confirmMovedTo: "vps-west" });
    expect(yield* timers.fireDueTimers("2020-01-01T00:06:00.000Z")).toHaveLength(1);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("timers"))),
);

it.effect("markHandedOff fails for a project without a Hub", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;

    const error = yield* Effect.flip(
      config.markHandedOff({ projectId: ProjectId.make("proj-missing"), movedTo: "vps-west" }),
    );
    expect(error._tag).toBe("ProjectHubNotFoundError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("missing"))),
);

// The same transfer service, except its tombstone write fails like a crash before the commit.
const transferWithFailingTombstone = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    // Fresh, or the memoized service from the test env (with the real config) is reused.
    return Layer.fresh(ProjectHubTransferService.layer).pipe(
      Layer.provide(
        Layer.succeed(ProjectHubConfigService.ProjectHubConfigService, {
          ...config,
          markHandedOff: () =>
            Effect.fail(new ProjectHubStorageError({ operation: "test.crash", cause: "injected" })),
        }),
      ),
      Layer.provide(NodeCrypto.layer),
    );
  }),
);

it.effect(
  "a handoff publishes its bundle only after the tombstone commits, and a retry finishes it",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
      const projectId = ProjectId.make("proj-handoff-publish");
      const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-out-" });
      const outFile = path.join(outDir, "bundle.json");

      yield* hub.enable({ projectId, goal: "Move me", createCoordinatorThread: false });

      // Crash before the tombstone commits: nothing is published and the Hub still runs here.
      const beforeCommit = yield* Effect.flip(
        Effect.gen(function* () {
          const failing = yield* ProjectHubTransferService.ProjectHubTransferService;
          return yield* failing.exportProjectHubBundleToFile(projectId, outFile, {
            handoffTo: "vps-west",
          });
        }).pipe(Effect.provide(transferWithFailingTombstone)),
      );
      expect(beforeCommit._tag).toBe("ProjectHubStorageError");
      expect(yield* fs.readDirectory(outDir)).toEqual([]);
      expect((yield* config.get(projectId))?.enabled).toBe(true);
      expect((yield* config.get(projectId))?.handoffTombstone).toBeNull();

      // Crash after the commit, before publication (the rename onto a directory fails).
      yield* fs.makeDirectory(path.join(outFile, "blocker"), { recursive: true });
      const beforePublish = yield* Effect.flip(
        transfer.exportProjectHubBundleToFile(projectId, outFile, { handoffTo: "vps-west" }),
      );
      expect(beforePublish._tag).toBe("ProjectHubStorageError");
      const tombstoned = yield* config.get(projectId);
      expect(tombstoned?.enabled).toBe(false);
      expect(tombstoned?.handoffTombstone?.movedTo).toBe("vps-west");
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);

      // Retrying to the same destination publishes a bundle the destination imports enabled.
      yield* fs.remove(outFile, { recursive: true });
      const finished = yield* transfer.exportProjectHubBundleToFile(projectId, outFile, {
        handoffTo: "vps-west",
      });
      expect(finished.handoffTombstone).toEqual(tombstoned?.handoffTombstone);
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);
      const published = yield* ProjectHubTransferService.validateProjectHubBundleFile(outFile).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(published.bundle.payload.config.enabled).toBe(true);
      expect(published.bundle.payload.config.goal).toBe("Move me");

      // A second handoff to another destination is refused and leaves the bundle alone.
      const elsewhere = yield* Effect.flip(
        transfer.exportProjectHubBundleToFile(projectId, path.join(outDir, "other.json"), {
          handoffTo: "laptop",
        }),
      );
      expect(elsewhere._tag).toBe("ProjectHubConflictError");
      expect(elsewhere.message).toContain("already moved to environment 'vps-west'");
      const concurrent = yield* Effect.flip(config.markHandedOff({ projectId, movedTo: "laptop" }));
      expect(concurrent._tag).toBe("ProjectHubConflictError");
      expect(yield* fs.readDirectory(outDir)).toEqual(["bundle.json"]);
      expect((yield* config.get(projectId))?.handoffTombstone?.movedTo).toBe("vps-west");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("publish"))),
);

it.effect("import --overwrite onto a handed-off Hub keeps it tombstoned unless confirmed", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
    const projectId = ProjectId.make("proj-handoff-import");

    yield* hub.enable({ projectId, goal: "Round trip", createCoordinatorThread: false });
    const bundle = yield* transfer.exportProjectHubBundle(projectId);
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });

    const kept = yield* transfer.importProjectHubBundle(projectId, bundle, {
      overwrite: true,
      createCoordinatorThread: true,
    });
    expect(kept.handoffTombstone?.movedTo).toBe("vps-west");
    expect(kept.coordinatorLaunchStatus).toBe("skipped");
    const afterKept = yield* config.get(projectId);
    expect(afterKept?.enabled).toBe(false);
    expect(afterKept?.handoffTombstone?.movedTo).toBe("vps-west");
    expect(config.isEnabledSync(projectId)).toBe(false);

    const wrong = yield* Effect.flip(
      transfer.importProjectHubBundle(projectId, bundle, {
        overwrite: true,
        confirmMovedTo: "laptop",
      }),
    );
    expect(wrong._tag).toBe("ProjectHubConflictError");
    expect((yield* config.get(projectId))?.handoffTombstone?.movedTo).toBe("vps-west");

    const confirmed = yield* transfer.importProjectHubBundle(projectId, bundle, {
      overwrite: true,
      confirmMovedTo: "vps-west",
    });
    expect(confirmed.handoffTombstone).toBeNull();
    const afterConfirmed = yield* config.get(projectId);
    expect(afterConfirmed?.enabled).toBe(true);
    expect(afterConfirmed?.handoffTombstone).toBeNull();

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("import"))),
);

it.effect("isDisabledHubCoordinator reads the persisted Hub state", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const projectId = ProjectId.make("proj-handoff-coordinator");
    const coordinator = ThreadId.make("thread-coordinator");

    yield* config.upsert({ projectId, enabled: true, coordinatorThreadId: coordinator });
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(false);
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(true);
    expect(yield* config.isDisabledHubCoordinator(ThreadId.make("thread-other"))).toBe(false);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("coordinator"))),
);

it.effect(
  "a handoff bundle imports enabled only on another environment under the source project id",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hub = yield* ProjectHubService.ProjectHubService;
      const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
      const projectId = ProjectId.make("proj-handoff-copy");
      const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-copy-" });
      const outFile = path.join(outDir, "bundle.json");

      yield* hub.enable({ projectId, goal: "One copy", createCoordinatorThread: false });
      yield* transfer.exportProjectHubBundleToFile(projectId, outFile, {
        handoffTo: "vps-west",
        sourceEnvironmentId: "env-source",
      });
      const { bundle } = yield* ProjectHubTransferService.validateProjectHubBundleFile(
        outFile,
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(bundle.payload.config.handoff).toEqual({
        sourceEnvironmentId: "env-source",
        movedTo: "vps-west",
      });

      const importElsewhere = (
        suffix: string,
        targetProjectId: ProjectId,
        options: ProjectHubTransferService.ProjectHubImportOptions,
      ) =>
        Effect.gen(function* () {
          const destDb = yield* ProjectHubDb.ProjectHubDb;
          const destHub = yield* ProjectHubService.ProjectHubService;
          const destTransfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const destConfig = yield* ProjectHubConfigService.ProjectHubConfigService;
          const result = yield* destTransfer
            .importProjectHubBundle(targetProjectId, bundle, options)
            .pipe(Effect.result);
          const imported = yield* destConfig.get(targetProjectId);
          const reenable = yield* destHub
            .enable({ projectId: targetProjectId, createCoordinatorThread: false })
            .pipe(Effect.result);
          yield* fs.remove(destDb.rootDir, { recursive: true, force: true });
          return { result, imported, reenable };
        }).pipe(Effect.provide(makeTestEnv(suffix), { local: true }));

      // The intended path: another environment, same project id.
      const destination = yield* importElsewhere("copy-dest", projectId, {
        currentEnvironmentId: "env-destination",
      });
      expect(destination.imported?.enabled).toBe(true);
      expect(destination.imported?.handoffTombstone).toBeNull();

      // A second copy: another project id, the source environment, or an unknown environment.
      for (const [suffix, targetProjectId, options] of [
        ["copy-newid", ProjectId.make("proj-handoff-copy-2"), { currentEnvironmentId: "env-dest" }],
        ["copy-source", projectId, { currentEnvironmentId: "env-source" }],
        ["copy-unknown", projectId, {}],
      ] as const) {
        const copy = yield* importElsewhere(suffix, targetProjectId, options);
        expect(copy.imported?.enabled).toBe(false);
        expect(copy.imported?.handoffTombstone?.movedTo).toBe("vps-west");
        expect(copy.reenable._tag).toBe("Failure");
      }

      // The explicit flag still imports a copy enabled; a wrong destination is refused.
      const copyId = ProjectId.make("proj-handoff-copy-3");
      const wrong = yield* importElsewhere("copy-wrong", copyId, { confirmMovedTo: "laptop" });
      expect(wrong.result._tag).toBe("Failure");
      expect(wrong.imported).toBeNull();
      const confirmed = yield* importElsewhere("copy-confirmed", copyId, {
        confirmMovedTo: "vps-west",
      });
      expect(confirmed.imported?.enabled).toBe(true);
      expect(confirmed.imported?.handoffTombstone).toBeNull();

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("copy"))),
);

it.effect("a disabled Hub stays disabled through a handoff, including a retried one", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
    const projectId = ProjectId.make("proj-handoff-paused");
    const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-paused-" });

    yield* hub.enable({ projectId, goal: "Paused", createCoordinatorThread: false });
    yield* hub.updateConfig({ projectId, enabled: false });

    for (const name of ["first.json", "retry.json"]) {
      const exported = yield* transfer.exportProjectHubBundleToFile(
        projectId,
        path.join(outDir, name),
        { handoffTo: "vps-west", sourceEnvironmentId: "env-source" },
      );
      expect(exported.bundle.payload.config.enabled).toBe(false);
      expect(exported.handoffTombstone?.wasEnabled).toBe(false);
    }
    expect((yield* config.get(projectId))?.handoffTombstone?.wasEnabled).toBe(false);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("paused"))),
);

it.effect("a handoff export for an older server lands disabled and omits the handoff record", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hub = yield* ProjectHubService.ProjectHubService;
    const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
    const projectId = ProjectId.make("proj-handoff-older");
    const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-older-" });

    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const exported = yield* transfer.exportProjectHubBundleToFile(
      projectId,
      path.join(outDir, "bundle.json"),
      { handoffTo: "vps-west", sourceEnvironmentId: "env-source", targetSchemaVersion: 13 },
    );
    expect(exported.bundle.payload.config.enabled).toBe(false);
    expect(exported.bundle.payload.config.handoff).toBeUndefined();

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("older"))),
);

it.effect("an unconfirmed overwrite of a handed-off Hub keeps its Coordinator gated", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
    const projectId = ProjectId.make("proj-handoff-gate");
    const coordinator = ThreadId.make("thread-old-coordinator");

    yield* config.upsert({ projectId, enabled: true, coordinatorThreadId: coordinator });
    const bundle = yield* transfer.exportProjectHubBundle(projectId);
    yield* config.markHandedOff({ projectId, movedTo: "vps-west" });

    const kept = yield* transfer.importProjectHubBundle(projectId, bundle, { overwrite: true });
    expect(kept.coordinatorThreadId).toBe(coordinator);
    expect((yield* config.get(projectId))?.coordinatorThreadId).toBe(coordinator);
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(true);

    // A confirmed overwrite re-enables the Hub and resets the Coordinator as before.
    const confirmed = yield* transfer.importProjectHubBundle(projectId, bundle, {
      overwrite: true,
      confirmMovedTo: "vps-west",
    });
    expect(confirmed.coordinatorThreadId).toBeNull();
    expect(yield* config.isDisabledHubCoordinator(coordinator)).toBe(false);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("gate"))),
);

it.effect("the handoff tombstone is checkpointed into the database file before it returns", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-handoff-durable-" });
    const walPath = path.join(rootDir, "project-hub.sqlite-wal");
    const projectId = ProjectId.make("proj-handoff-durable");

    yield* Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      yield* config.upsert({ projectId, enabled: true });
      expect(Number((yield* fs.stat(walPath)).size)).toBeGreaterThan(0);
      yield* config.markHandedOff({ projectId, movedTo: "vps-west" });
      // The commit lives in the fsynced main file, not only in a WAL power loss can drop.
      expect(Number((yield* fs.stat(walPath)).size)).toBe(0);
    }).pipe(
      Effect.provide(
        ProjectHubConfigService.layer.pipe(Layer.provideMerge(ProjectHubDb.layerAtDir(rootDir))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
