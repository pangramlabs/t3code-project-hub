// oxlint-disable-next-line effecttsgo/node-builtin-import -- spies on NodeFSP.open/rmdir to verify staged FileHandle close ordering.
import type * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubConflictError, ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { makeSha256Hasher } from "./projectHubUtils.ts";

const openObserver = vi.hoisted(() => ({
  onOpen: undefined as ((openPath: string, handle: NodeFSP.FileHandle) => void) | undefined,
}));

const rmdirObserver = vi.hoisted(() => ({
  onRmdir: undefined as
    | ((targetPath: string, runActual: () => Promise<void>) => Promise<void>)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    openObserver.onOpen?.(String(args[0]), handle);
    return handle;
  };
  const rmdir: typeof actual.rmdir = async (...args) => {
    const runActual = () => actual.rmdir(...args);
    if (rmdirObserver.onRmdir !== undefined) {
      return rmdirObserver.onRmdir(String(args[0]), runActual);
    }
    return runActual();
  };
  return { ...actual, open, rmdir };
});

const MODEL: ModelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

type FileSystemOverride = Layer.Layer<FileSystem.FileSystem, never, FileSystem.FileSystem>;

const simulatedFailure = (
  method: string,
  pathOrDescriptor: string,
  description = `simulated ${method} failure`,
) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor,
    description,
  });

/** A worker thread that starts and never settles; tests write its edits and call finishDream. */
const scriptedDreamWorker = (): ProjectDreamService.ProjectDreamExecutorPort => {
  let started = 0;
  return {
    start: () =>
      Effect.sync(() => {
        started += 1;
        return { threadId: ThreadId.make(`dream-thread-${started}`) };
      }),
    isSettled: () => Effect.succeed(false),
    stop: () => Effect.void,
    archive: () => Effect.void,
  };
};

/** A Hub stack on an on-disk database, so a second build of it boots against the same state. */
const buildStack = (
  rootDir: string,
  overrides?: {
    readonly fs?: FileSystemOverride;
    readonly random?: Layer.Layer<SecureRandom.SecureRandom>;
  },
) => {
  const platform =
    overrides?.fs === undefined
      ? NodeServices.layer
      : Layer.mergeAll(NodeServices.layer, overrides.fs.pipe(Layer.provide(NodeServices.layer)));
  const dbLayer = ProjectHubDb.layerAtDir(rootDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
  const core = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
    ProjectTimerService.layer,
    ProjectOutboxService.layer,
    ProjectHubTransferService.layer,
  ).pipe(Layer.provideMerge(inboxLayer));
  const dreamLayer = ProjectDreamService.layer.pipe(
    Layer.provide(Layer.succeed(ProjectDreamService.ProjectDreamExecutor, scriptedDreamWorker())),
    Layer.provideMerge(core),
  );
  const rotationLayer = ProjectCoordinatorRotationService.layer.pipe(
    Layer.provide(ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort),
    Layer.provideMerge(dreamLayer),
  );
  const base =
    overrides?.random === undefined
      ? Layer.mergeAll(platform, NodeCrypto.layer)
      : Layer.mergeAll(platform, NodeCrypto.layer, overrides.random);
  return ProjectHubService.layer.pipe(Layer.provideMerge(rotationLayer), Layer.provideMerge(base));
};

const makeRootDir = (prefix: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.makeTempDirectoryScoped({ prefix: `t3-memory-safety-${prefix}-` }),
  );

const enableHub = Effect.fn("test.enableHub")(function* (projectId: ProjectId) {
  const hub = yield* ProjectHubService.ProjectHubService;
  yield* hub.enable({
    projectId,
    coordinatorModelSelection: null,
    dreamConfig: { modelSelection: MODEL },
    createCoordinatorThread: false,
  });
});

interface DreamUpdate {
  readonly relPath: string;
  readonly content: string;
  readonly summary?: string;
  readonly pinned?: boolean;
}

/** Runs a dream whose worker writes `updates`, then finishes it. */
const runDream = Effect.fn("test.runDream")(function* (
  projectId: ProjectId,
  updates: ReadonlyArray<DreamUpdate>,
) {
  const memory = yield* ProjectMemoryService.ProjectMemoryService;
  const dreams = yield* ProjectDreamService.ProjectDreamService;
  const run = yield* dreams.triggerDream({ projectId, trigger: "manual" });
  expect(run.status).toBe("running");
  for (const update of updates) {
    const current = (yield* memory.list(projectId)).find((meta) => meta.relPath === update.relPath);
    yield* memory.write({
      projectId,
      ...update,
      expectedRevision: current?.revision ?? 0,
      actorKind: "dream",
      dreamRunId: run.id,
    });
  }
  const finished = yield* dreams.finishDream({
    projectId,
    dreamRunId: run.id,
    summary: "Dream done.",
  });
  expect(finished.status).toBe("completed");
  return finished;
});

const expectConflict = (exit: Exit.Exit<unknown, unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Cause.squash(exit.cause)).toBeInstanceOf(ProjectHubConflictError);
  }
};

it.effect(
  "revisions stay monotonic across delete and recreate, and a revert restores summary and pinned",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* makeRootDir("monotonic");
      yield* Effect.gen(function* () {
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const projectId = ProjectId.make("proj-monotonic-rev");
        yield* enableHub(projectId);

        const v1 = yield* memory.write({
          projectId,
          relPath: "topics/reborn.md",
          content: "# Version 1\n",
          summary: "Pinned summary v1",
          pinned: true,
          actorKind: "user",
        });
        expect(v1.revision).toBe(1);
        expect(v1.revisionId.length).toBeGreaterThan(0);

        const v2 = yield* memory.write({
          projectId,
          relPath: "topics/reborn.md",
          content: "# Version 2\n",
          summary: "Unpinned summary v2",
          pinned: false,
          expectedRevision: 1,
          actorKind: "dream",
        });
        expect(v2.revision).toBe(2);

        const v3 = yield* memory.revert({
          projectId,
          relPath: "topics/reborn.md",
          targetRevision: 1,
          expectedRevision: 2,
          actorKind: "user",
        });
        expect(v3.revision).toBe(3);
        expect(v3.content).toBe("# Version 1\n");
        expect(v3.summary).toBe("Pinned summary v1");
        expect(v3.pinned).toBe(true);

        const removed = yield* memory.remove({
          projectId,
          relPath: "topics/reborn.md",
          expectedRevision: 3,
        });
        expect(removed.removed).toBe(true);
        expect(removed.previousRevision).toBe(3);

        // Recreating the path continues at 4, so revision 1 still names the original.
        const v4 = yield* memory.write({
          projectId,
          relPath: "topics/reborn.md",
          content: "# Recreated Version 4\n",
          expectedRevision: 0,
          actorKind: "user",
        });
        expect(v4.revision).toBe(4);
        const history = yield* memory.history(projectId, "topics/reborn.md");
        expect(history.map((h) => h.revision)).toEqual([4, 3, 2, 1]);

        const v5 = yield* memory.revert({
          projectId,
          relPath: "topics/reborn.md",
          targetRevision: 1,
          expectedRevision: 4,
          actorKind: "user",
        });
        expect(v5.revision).toBe(5);
        expect(v5.content).toBe("# Version 1\n");
        expect(v5.summary).toBe("Pinned summary v1");
        expect(v5.pinned).toBe(true);
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "case-insensitive path collisions are rejected and a multi-file dream revert is atomic against a concurrent write",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* makeRootDir("case-atomic");
      yield* Effect.gen(function* () {
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const projectId = ProjectId.make("proj-case-atomic");
        yield* enableHub(projectId);

        const memoryInitial = yield* memory.read(projectId, "MEMORY.md");

        for (const expectedRevision of [0, undefined]) {
          const collision = yield* Effect.exit(
            memory.write({
              projectId,
              relPath: "memory.md",
              content: "bypass attempt",
              expectedRevision,
              actorKind: "worker",
            }),
          );
          expect(Exit.isFailure(collision)).toBe(true);
        }
        const unchanged = yield* memory.read(projectId, "MEMORY.md");
        expect(unchanged.content).toBe(memoryInitial.content);
        expect(unchanged.revision).toBe(memoryInitial.revision);

        yield* memory.write({
          projectId,
          relPath: "topics/Auth.md",
          content: "# Auth\nOriginal\n",
          actorKind: "user",
        });
        const topicCollision = yield* Effect.exit(
          memory.append({
            projectId,
            relPath: "topics/auth.md",
            text: "Should collide",
            actorKind: "worker",
          }),
        );
        expect(Exit.isFailure(topicCollision)).toBe(true);
        expect((yield* memory.read(projectId, "topics/Auth.md")).content).toBe(
          "# Auth\nOriginal\n",
        );

        const run = yield* runDream(projectId, [
          { relPath: "MEMORY.md", content: "# Memory Index (Dream)\n", pinned: false },
          { relPath: "decisions.md", content: "# Decisions\n\n- Dream consolidated entry\n" },
          { relPath: "topics/atomic-revert.md", content: "# Atomic Revert Topic\n" },
        ]);
        expect(run.changedPaths.toSorted()).toEqual([
          "MEMORY.md",
          "decisions.md",
          "topics/atomic-revert.md",
        ]);

        // Hold the write lock so the revert and a concurrent write queue up together.
        const lockHeld = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        const holderFiber = yield* Effect.forkChild(
          memory.withWriteLock(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(lockHeld, undefined);
              yield* Deferred.await(releaseLock);
            }),
          ),
        );
        yield* Deferred.await(lockHeld);

        const revertFiber = yield* Effect.forkChild(
          Effect.exit(dreams.revertDreamRun({ projectId, dreamRunId: run.id })),
        );
        const writeFiber = yield* Effect.forkChild(
          memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Decisions\n\n- Concurrent edit during revert\n",
            actorKind: "user",
          }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseLock, undefined);

        yield* Fiber.join(holderFiber);
        const [revertExit, concurrentWrite] = yield* Effect.all([
          Fiber.join(revertFiber),
          Fiber.join(writeFiber),
        ]);
        expect(concurrentWrite.content).toContain("Concurrent edit during revert");

        const latestRun = (yield* dreams.listRuns(projectId))[0];
        if (Exit.isSuccess(revertExit)) {
          // The revert won: every file reverted, then the write applied.
          expect(latestRun?.status).toBe("reverted");
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(memoryInitial.content);
          expect(
            Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/atomic-revert.md"))),
          ).toBe(true);
        } else {
          // The write won: the revert failed with no partial changes.
          expect(latestRun?.status).toBe("completed");
          expect((yield* memory.read(projectId, "MEMORY.md")).content).toBe(
            "# Memory Index (Dream)\n",
          );
          expect((yield* memory.read(projectId, "topics/atomic-revert.md")).content).toBe(
            "# Atomic Revert Topic\n",
          );
        }
        expect((yield* memory.read(projectId, "decisions.md")).content).toContain(
          "Concurrent edit during revert",
        );
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "staged writes never touch the live file on a DB failure, and a post-commit rename failure is healed at startup",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* makeRootDir("staged");
      const path = yield* Path.Path;
      const projectId = ProjectId.make("proj-staged-crash");
      const strayTempName = ".MEMORY.md.tmp-orphaned-crash";

      let failDecisionsRename = false;
      const failRenameFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (failDecisionsRename && newPath.endsWith("decisions.md")) {
                return Effect.fail(simulatedFailure("rename", newPath));
              }
              return realFs.rename(oldPath, newPath);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      // A failed revision insert leaves the live file and no temp file behind.
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        const original = yield* memory.read(projectId, "MEMORY.md");

        yield* db.sql`
          CREATE TRIGGER fail_memory_revision_insert
          BEFORE INSERT ON hub_memory_revisions
          WHEN NEW.rel_path = 'MEMORY.md'
          BEGIN
            SELECT RAISE(ABORT, 'simulated db tx failure');
          END
        `;
        const failedWrite = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: "# Corrupted write that failed DB commit\n",
            expectedRevision: original.revision,
            actorKind: "dream",
          }),
        );
        expect(Exit.isFailure(failedWrite)).toBe(true);
        yield* db.sql`DROP TRIGGER fail_memory_revision_insert`;

        expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "MEMORY.md"))).toBe(
          original.content,
        );
        expect((yield* memory.read(projectId, "MEMORY.md")).revision).toBe(original.revision);
        const entries = yield* fs.readDirectory(db.memoryDir(projectId));
        expect(entries.some((name) => name.includes(".tmp-"))).toBe(false);

        yield* fs.writeFileString(
          path.join(db.memoryDir(projectId), strayTempName),
          "# stray temp file\n",
        );
      }).pipe(Effect.provide(buildStack(rootDir)));

      // Startup repair leaves a temp file it does not own alone; then a rename fails post-commit.
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const strayPath = path.join(db.memoryDir(projectId), strayTempName);
        expect(yield* fs.readFileString(strayPath)).toBe("# stray temp file\n");
        yield* fs.remove(strayPath, { force: true });

        const before = yield* memory.read(projectId, "decisions.md");
        failDecisionsRename = true;
        const postCommitWrite = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Committed but never renamed\n",
            expectedRevision: before.revision,
            actorKind: "coordinator",
          }),
        );
        failDecisionsRename = false;
        // Post-commit disk mirror rename failures are non-fatal; SQLite is authoritative and startup repair heals disk.
        expect(Exit.isSuccess(postCommitWrite)).toBe(true);

        // SQLite committed first, so reads see the new revision while disk is stale.
        const committed = yield* memory.read(projectId, "decisions.md");
        expect(committed.revision).toBe(before.revision + 1);
        expect(committed.content).toBe("# Committed but never renamed\n");
        const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
        expect(yield* fs.readFileString(decisionsPath)).toBe(before.content);
        const entries = yield* fs.readDirectory(db.memoryDir(projectId));
        expect(entries.some((name) => name.includes(".tmp-"))).toBe(false);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: failRenameFs })));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "decisions.md"))).toBe(
          "# Committed but never renamed\n",
        );
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "revertDreamRun commits SQLite before touching disk, and startup repair heals post-commit disk failures",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("revert");
      const externalDir = yield* makeRootDir("revert-external");

      const liveRenameCalls: Array<string> = [];
      const liveRemoveCalls: Array<string> = [];
      let failRenameSuffix: string | null = null;
      let failRemoveSuffix: string | null = null;
      const isTempFileName = (targetPath: string): boolean => {
        const base = path.basename(targetPath);
        return base.startsWith(".") && (base.includes(".tmp-") || base.includes(".restore-"));
      };
      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (!isTempFileName(newPath)) liveRenameCalls.push(newPath);
              if (failRenameSuffix !== null && newPath.endsWith(failRenameSuffix)) {
                return Effect.fail(simulatedFailure("rename", newPath));
              }
              return realFs.rename(oldPath, newPath);
            },
            remove: (targetPath, options) => {
              if (!isTempFileName(targetPath)) liveRemoveCalls.push(targetPath);
              if (failRemoveSuffix !== null && targetPath.endsWith(failRemoveSuffix)) {
                return Effect.fail(simulatedFailure("remove", targetPath));
              }
              return realFs.remove(targetPath, options);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );
      const dreamUpdates: ReadonlyArray<DreamUpdate> = [
        {
          relPath: "MEMORY.md",
          content: "# Dream Memory Content\n",
          summary: "Dream index",
          pinned: false,
        },
        {
          relPath: "decisions.md",
          content: "# Dream Decisions Content\n",
          summary: "Dream decisions",
          pinned: true,
        },
        { relPath: "topics/created-retry.md", content: "# Dream Created Topic\n" },
      ];

      const projectSqlFail = ProjectId.make("proj-revert-sql-first");
      const projectPostCommit = ProjectId.make("proj-revert-post-commit");
      let instructionsBeforePost = "";
      let memBeforePost = "";
      let decBeforePost = "";
      const externalTargetPath = path.join(externalDir, "outside-secret.md");
      yield* nodeFs.writeFileString(externalTargetPath, "# Outside secret\n");

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;

        // A failed status update inside applyRevertBatch makes no live disk change at all.
        yield* enableHub(projectSqlFail);
        const memBeforeSql = yield* memory.read(projectSqlFail, "MEMORY.md");
        const decBeforeSql = yield* memory.read(projectSqlFail, "decisions.md");
        const runSql = yield* runDream(projectSqlFail, dreamUpdates);
        const memDream = yield* memory.read(projectSqlFail, "MEMORY.md");
        const decDream = yield* memory.read(projectSqlFail, "decisions.md");
        const topicDream = yield* memory.read(projectSqlFail, "topics/created-retry.md");
        const memHistoryCount = (yield* memory.history(projectSqlFail, "MEMORY.md")).length;

        yield* db.sql`
          CREATE TRIGGER fail_dream_revert_status_update
          BEFORE UPDATE ON hub_dream_runs
          WHEN NEW.status = 'reverted'
          BEGIN
            SELECT RAISE(ABORT, 'simulated dream revert status failure');
          END
        `;
        liveRenameCalls.length = 0;
        liveRemoveCalls.length = 0;
        const failedSqlRevert = yield* Effect.exit(
          dreams.revertDreamRun({ projectId: projectSqlFail, dreamRunId: runSql.id }),
        );
        yield* db.sql`DROP TRIGGER fail_dream_revert_status_update`;
        expect(Exit.isFailure(failedSqlRevert)).toBe(true);
        expect(liveRenameCalls).toEqual([]);
        expect(liveRemoveCalls).toEqual([]);

        const sqlDir = db.memoryDir(projectSqlFail);
        expect((yield* memory.read(projectSqlFail, "MEMORY.md")).revision).toBe(memDream.revision);
        expect((yield* memory.history(projectSqlFail, "MEMORY.md")).length).toBe(memHistoryCount);
        expect((yield* memory.read(projectSqlFail, "decisions.md")).revision).toBe(
          decDream.revision,
        );
        expect((yield* memory.read(projectSqlFail, "topics/created-retry.md")).revision).toBe(
          topicDream.revision,
        );
        expect(yield* fs.readFileString(path.join(sqlDir, "MEMORY.md"))).toBe(memDream.content);
        expect(yield* fs.readFileString(path.join(sqlDir, "decisions.md"))).toBe(decDream.content);
        expect(yield* fs.readFileString(path.join(sqlDir, "topics/created-retry.md"))).toBe(
          topicDream.content,
        );
        expect((yield* fs.readDirectory(sqlDir)).some((name) => name.includes(".tmp-"))).toBe(
          false,
        );
        expect((yield* dreams.listRuns(projectSqlFail))[0]?.status).toBe("completed");

        // A clean retry reverts everything.
        const retried = yield* dreams.revertDreamRun({
          projectId: projectSqlFail,
          dreamRunId: runSql.id,
        });
        expect(retried.status).toBe("reverted");
        expect(retried.revertedAt).not.toBeNull();
        const memReverted = yield* memory.read(projectSqlFail, "MEMORY.md");
        expect(memReverted.content).toBe(memBeforeSql.content);
        expect(memReverted.pinned).toBe(memBeforeSql.pinned);
        expect((yield* memory.read(projectSqlFail, "decisions.md")).content).toBe(
          decBeforeSql.content,
        );
        expect(
          Exit.isFailure(
            yield* Effect.exit(memory.read(projectSqlFail, "topics/created-retry.md")),
          ),
        ).toBe(true);
        expect(yield* fs.exists(path.join(sqlDir, "topics/created-retry.md"))).toBe(false);

        // Post-commit rename and remove failures propagate after SQLite has the reverted state.
        yield* enableHub(projectPostCommit);
        instructionsBeforePost = (yield* memory.read(projectPostCommit, "INSTRUCTIONS.md")).content;
        memBeforePost = (yield* memory.read(projectPostCommit, "MEMORY.md")).content;
        decBeforePost = (yield* memory.read(projectPostCommit, "decisions.md")).content;
        const runPost = yield* runDream(projectPostCommit, dreamUpdates);

        failRenameSuffix = "decisions.md";
        failRemoveSuffix = "created-retry.md";
        const failedDiskRevert = yield* Effect.exit(
          dreams.revertDreamRun({ projectId: projectPostCommit, dreamRunId: runPost.id }),
        );
        failRenameSuffix = null;
        failRemoveSuffix = null;
        expect(Exit.isFailure(failedDiskRevert)).toBe(true);

        const postRuns = yield* dreams.listRuns(projectPostCommit);
        expect(postRuns[0]?.status).toBe("reverted");
        expect(postRuns[0]?.revertedAt).not.toBeNull();
        expect(
          Exit.isFailure(
            yield* Effect.exit(memory.read(projectPostCommit, "topics/created-retry.md")),
          ),
        ).toBe(true);
        const postDir = db.memoryDir(projectPostCommit);
        expect(yield* fs.readFileString(path.join(postDir, "decisions.md"))).toBe(
          "# Dream Decisions Content\n",
        );
        expect(yield* fs.exists(path.join(postDir, "topics/created-retry.md"))).toBe(true);

        // Also a missing live file, a stray temp file, and a symlink escaping memory/.
        yield* fs.remove(path.join(postDir, "INSTRUCTIONS.md"), { force: true });
        yield* fs.writeFileString(
          path.join(postDir, ".MEMORY.md.tmp-post-commit-crash"),
          "stray temp",
        );
        yield* fs.symlink(externalTargetPath, path.join(postDir, "escape-link.md"));
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));

      // A fresh boot runs reconcileAllProjectsDisk.
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const postDir = db.memoryDir(projectPostCommit);

        expect((yield* memory.read(projectPostCommit, "MEMORY.md")).content).toBe(memBeforePost);
        expect((yield* memory.read(projectPostCommit, "decisions.md")).content).toBe(decBeforePost);
        expect((yield* memory.read(projectPostCommit, "INSTRUCTIONS.md")).content).toBe(
          instructionsBeforePost,
        );
        expect(yield* fs.readFileString(path.join(postDir, "decisions.md"))).toBe(decBeforePost);
        expect(yield* fs.readFileString(path.join(postDir, "INSTRUCTIONS.md"))).toBe(
          instructionsBeforePost,
        );
        expect(yield* fs.exists(path.join(postDir, "topics/created-retry.md"))).toBe(false);
        expect(yield* fs.exists(path.join(postDir, "topics"))).toBe(false);
        expect(
          yield* fs.readFileString(path.join(postDir, ".MEMORY.md.tmp-post-commit-crash")),
        ).toBe("stray temp");
        expect(yield* fs.readFileString(externalTargetPath)).toBe("# Outside secret\n");
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "an orphan file left by a failed remove is deleted by startup repair and reconcileProjectDisk",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("orphan");
      const projectId = ProjectId.make("proj-orphan");

      const failOrphanRemoveFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            remove: (targetPath, options) =>
              targetPath.endsWith("orphan-remove.md")
                ? Effect.fail(simulatedFailure("remove", targetPath))
                : realFs.remove(targetPath, options),
          } satisfies FileSystem.FileSystem;
        }),
      );

      let decisionsBefore = "";
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        decisionsBefore = (yield* memory.read(projectId, "decisions.md")).content;
        const created = yield* memory.write({
          projectId,
          relPath: "topics/orphan-remove.md",
          content: "# Removed from SQLite, stranded on disk\n",
          actorKind: "user",
        });
        const removeExit = yield* Effect.exit(
          memory.remove({
            projectId,
            relPath: "topics/orphan-remove.md",
            expectedRevision: created.revision,
          }),
        );
        expect(Exit.isFailure(removeExit)).toBe(true);
        expect(
          Exit.isFailure(yield* Effect.exit(memory.read(projectId, "topics/orphan-remove.md"))),
        ).toBe(true);
        expect(
          yield* fs.exists(path.join(db.memoryDir(projectId), "topics/orphan-remove.md")),
        ).toBe(true);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: failOrphanRemoveFs })));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const memoryDir = db.memoryDir(projectId);

        expect(yield* fs.exists(path.join(memoryDir, "topics/orphan-remove.md"))).toBe(false);
        expect(yield* fs.exists(path.join(memoryDir, "topics"))).toBe(false);
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decisionsBefore);

        // Nested orphans and empty dirs go; temp files it does not own stay.
        const nestedDir = path.join(memoryDir, "topics", "nested", "deep");
        yield* fs.makeDirectory(nestedDir, { recursive: true });
        yield* fs.writeFileString(path.join(nestedDir, "stray-orphan.md"), "# orphan\n");
        yield* fs.writeFileString(
          path.join(memoryDir, ".decisions.md.restore-999"),
          "# stray restore\n",
        );
        yield* memory.reconcileProjectDisk(projectId);
        expect(yield* fs.exists(path.join(nestedDir, "stray-orphan.md"))).toBe(false);
        expect(yield* fs.exists(path.join(memoryDir, "topics"))).toBe(false);
        expect(yield* fs.readFileString(path.join(memoryDir, ".decisions.md.restore-999"))).toBe(
          "# stray restore\n",
        );
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decisionsBefore);
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Unicode case and NFC/NFD aliases collide, and revisions stay monotonic across aliases",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* makeRootDir("unicode");
      yield* Effect.gen(function* () {
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const projectId = ProjectId.make("proj-unicode-collision");
        yield* enableHub(projectId);

        const nfcUpper = "topics/É.md";
        const nfcLower = "topics/é.md";
        const nfdLower = "topics/é.md";
        const nfdUpper = "topics/É.md";

        const v1 = yield* memory.write({
          projectId,
          relPath: nfcUpper,
          content: "# Unicode Original v1\n",
          actorKind: "user",
        });
        expect(v1.revision).toBe(1);
        const v2 = yield* memory.write({
          projectId,
          relPath: nfcUpper,
          content: "# Unicode Original v2\n",
          expectedRevision: 1,
          actorKind: "user",
        });
        expect(v2.revision).toBe(2);

        for (const alias of [nfcLower, nfdLower, nfdUpper]) {
          for (const expectedRevision of [0, undefined]) {
            const writeExit = yield* Effect.exit(
              memory.write({
                projectId,
                relPath: alias,
                content: "# Alias bypass attempt\n",
                expectedRevision,
                actorKind: "worker",
              }),
            );
            expect(Exit.isFailure(writeExit)).toBe(true);
          }
          const appendExit = yield* Effect.exit(
            memory.append({
              projectId,
              relPath: alias,
              text: "Should collide",
              actorKind: "worker",
            }),
          );
          expect(Exit.isFailure(appendExit)).toBe(true);
        }

        const intact = yield* memory.read(projectId, nfcUpper);
        expect(intact.revision).toBe(2);
        expect(intact.content).toBe("# Unicode Original v2\n");

        yield* memory.remove({ projectId, relPath: nfcUpper, expectedRevision: 2 });
        const recreatedAlias = yield* memory.write({
          projectId,
          relPath: nfdLower,
          content: "# Recreated under NFD alias\n",
          expectedRevision: 0,
          actorKind: "user",
        });
        expect(recreatedAlias.revision).toBe(3);
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "startup repair refuses to write outside memory/ through a symlinked parent dir or leaf",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("symlink");
      const externalDir = yield* makeRootDir("symlink-external");
      const projectId = ProjectId.make("proj-tracked-symlink-escape");

      const externalTrackedFile = path.join(externalDir, "tracked-escape.md");
      const externalLeafFile = path.join(externalDir, "outside-leaf.md");
      yield* nodeFs.writeFileString(externalTrackedFile, "# Outside tracked sentinel\n");
      yield* nodeFs.writeFileString(externalLeafFile, "# Outside leaf sentinel\n");

      const expectExternalUntouched = Effect.gen(function* () {
        expect(yield* nodeFs.readFileString(externalTrackedFile)).toBe(
          "# Outside tracked sentinel\n",
        );
        expect(yield* nodeFs.readFileString(externalLeafFile)).toBe("# Outside leaf sentinel\n");
        expect((yield* nodeFs.readDirectory(externalDir)).toSorted()).toEqual([
          "outside-leaf.md",
          "tracked-escape.md",
        ]);
      });

      let decisionsCommitted = "";
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        yield* memory.write({
          projectId,
          relPath: "topics/tracked-escape.md",
          content: "# Tracked memory content that must NEVER be written outside memory/\n",
          actorKind: "user",
        });
        decisionsCommitted = (yield* memory.read(projectId, "decisions.md")).content;

        const memoryDir = db.memoryDir(projectId);
        yield* fs.remove(path.join(memoryDir, "topics"), { recursive: true, force: true });
        yield* fs.symlink(externalDir, path.join(memoryDir, "topics"));
        yield* fs.remove(path.join(memoryDir, "INSTRUCTIONS.md"), { force: true });
        yield* fs.symlink(externalLeafFile, path.join(memoryDir, "INSTRUCTIONS.md"));
        yield* fs.writeFileString(
          path.join(memoryDir, "decisions.md"),
          "# Stale corrupted decisions on disk\n",
        );
      }).pipe(Effect.provide(buildStack(rootDir)));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;

        yield* expectExternalUntouched;
        // A healthy tracked file is still repaired.
        expect(yield* fs.readFileString(path.join(db.memoryDir(projectId), "decisions.md"))).toBe(
          decisionsCommitted,
        );

        expect(Exit.isFailure(yield* Effect.exit(memory.reconcileProjectDisk(projectId)))).toBe(
          true,
        );
        const writeExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "topics/tracked-escape.md",
            content: "# Should never reach externalDir\n",
            actorKind: "user",
          }),
        );
        expect(Exit.isFailure(writeExit)).toBe(true);
        yield* expectExternalUntouched;
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "read and append after a post-commit revert rename failure use committed content, never the reverted dream bytes",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("post-commit-append");
      const projectId = ProjectId.make("proj-post-commit-read-append");

      let failRenameSuffix: string | null = null;
      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) =>
              failRenameSuffix !== null && newPath.endsWith(failRenameSuffix)
                ? Effect.fail(simulatedFailure("rename", newPath))
                : realFs.rename(oldPath, newPath),
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        yield* enableHub(projectId);
        const before = yield* memory.read(projectId, "decisions.md");

        const dreamRun = yield* runDream(projectId, [
          {
            relPath: "decisions.md",
            content: "# Dream Decisions Content (MUST NOT RESURRECT)\n",
            summary: "Dream decisions summary",
            pinned: true,
          },
        ]);
        const afterDream = yield* memory.read(projectId, "decisions.md");

        failRenameSuffix = "decisions.md";
        const revertExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
        );
        failRenameSuffix = null;
        expect(Exit.isFailure(revertExit)).toBe(true);
        const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
        expect(yield* fs.readFileString(decisionsPath)).toBe(
          "# Dream Decisions Content (MUST NOT RESURRECT)\n",
        );

        const readAfterRevert = yield* memory.read(projectId, "decisions.md");
        expect(readAfterRevert.content).toBe(before.content);
        expect(readAfterRevert.summary).toBe(before.summary);
        expect(readAfterRevert.pinned).toBe(before.pinned);
        expect(readAfterRevert.revision).toBe(afterDream.revision + 1);

        const appended = yield* memory.append({
          projectId,
          relPath: "decisions.md",
          text: "Post-revert follow-up note.",
          reason: "Append after transient disk error",
          actorKind: "user",
        });
        const expectedAppended = `${before.content}\nPost-revert follow-up note.`;
        expect(appended.revision).toBe(readAfterRevert.revision + 1);
        expect(appended.content).toBe(expectedAppended);
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(expectedAppended);
        expect(yield* fs.readFileString(decisionsPath)).toBe(expectedAppended);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "swapping a parent dir for an external symlink after staging blocks rename and temp cleanup outside memory/",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("toctou");
      const externalDir = yield* makeRootDir("toctou-external");
      const projectId = ProjectId.make("proj-toctou-cleanup");

      const externalTargetFile = path.join(externalDir, "toctou-swap.md");
      yield* nodeFs.writeFileString(externalTargetFile, "# External target sentinel\n");

      let armSwapForFile: string | null = null;
      let swapCount = 0;
      const externalVictimFiles: Array<string> = [];
      const attemptedExternalRemoves: Array<string> = [];
      const topicsSuffix = `${path.sep}topics`;

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            lstat: (targetPath: string) => {
              if (armSwapForFile !== null && targetPath.endsWith(topicsSuffix)) {
                const prefix = `.${armSwapForFile}.tmp-`;
                return Effect.gen(function* () {
                  const currentInfo = yield* realFs.lstat(targetPath);
                  if (currentInfo.type !== "Directory") return currentInfo;
                  const entries = yield* realFs.readDirectory(targetPath);
                  const stagedTempName = entries.find((entry) => entry.startsWith(prefix));
                  if (stagedTempName === undefined) return currentInfo;
                  armSwapForFile = null;
                  const victimPath = path.join(externalDir, stagedTempName);
                  yield* realFs.remove(targetPath, { recursive: true, force: true });
                  yield* realFs.symlink(externalDir, targetPath);
                  yield* realFs.writeFileString(
                    victimPath,
                    "# External temp-named victim sentinel (MUST NOT BE DELETED)\n",
                  );
                  externalVictimFiles.push(victimPath);
                  swapCount += 1;
                  return yield* realFs.lstat(targetPath);
                });
              }
              return realFs.lstat(targetPath);
            },
            remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
              const [targetPath] = args;
              if (
                targetPath.startsWith(externalDir) ||
                path.basename(targetPath).startsWith(".toctou-swap.md.tmp-")
              ) {
                attemptedExternalRemoves.push(targetPath);
              }
              return realFs.remove(...args);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        yield* enableHub(projectId);
        yield* memory.write({
          projectId,
          relPath: "topics/toctou-swap.md",
          content: "# Initial tracked content\n",
          actorKind: "user",
        });
        const topicsDir = path.join(db.memoryDir(projectId), "topics");
        const trackedFile = path.join(topicsDir, "toctou-swap.md");

        // 1. reconcileProjectDisk.
        yield* nodeFs.writeFileString(trackedFile, "# Corrupted on disk\n");
        armSwapForFile = "toctou-swap.md";
        const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
        armSwapForFile = null;
        expect(Exit.isFailure(reconcileExit)).toBe(true);
        expect(swapCount).toBe(1);

        // 2. write.
        yield* nodeFs.remove(topicsDir, { force: true });
        yield* nodeFs.makeDirectory(topicsDir, { recursive: true });
        yield* nodeFs.writeFileString(trackedFile, "# Initial tracked content\n");
        armSwapForFile = "toctou-swap.md";
        const writeExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "topics/toctou-swap.md",
            content: "# Write attempt that must not reach externalDir\n",
            actorKind: "user",
          }),
        );
        armSwapForFile = null;
        // SQLite commits before the mirror rename; the unsafe rename is blocked without touching externalDir.
        expect(Exit.isSuccess(writeExit)).toBe(true);
        expect(swapCount).toBe(2);

        // 3. applyRevertBatch, through revertDreamRun.
        yield* nodeFs.remove(topicsDir, { force: true });
        yield* nodeFs.makeDirectory(topicsDir, { recursive: true });
        yield* memory.reconcileProjectDisk(projectId);
        const dreamRun = yield* runDream(projectId, [
          {
            relPath: "topics/toctou-swap.md",
            content: "# Dream updated toctou-swap content\n",
            summary: "Dream toctou summary",
            pinned: false,
          },
        ]);
        armSwapForFile = "toctou-swap.md";
        const revertExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
        );
        armSwapForFile = null;
        expect(Exit.isFailure(revertExit)).toBe(true);
        expect(swapCount).toBe(3);

        expect(attemptedExternalRemoves).toEqual([]);
        expect(yield* nodeFs.readFileString(externalTargetFile)).toBe(
          "# External target sentinel\n",
        );
        expect(externalVictimFiles).toHaveLength(3);
        for (const victimPath of externalVictimFiles) {
          expect(yield* nodeFs.readFileString(victimPath)).toBe(
            "# External temp-named victim sentinel (MUST NOT BE DELETED)\n",
          );
        }
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "duplicate revision rows with tied created_at resolve to the bytes matching hub_memory_files.sha256",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("dup-rev");
      const projectId = ProjectId.make("proj-dup-revisions");

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const sha256Hex = yield* makeSha256Hasher;
        yield* enableHub(projectId);

        const committedContent = "# Committed Revision 9 Decisions\nExact committed bytes.\n";
        const wrongDuplicateContent =
          "# Wrong Duplicate Revision 9 Content (MUST NEVER BE SELECTED)\n";
        const committedHash = yield* sha256Hex(committedContent);
        const tiedTimestamp = "2026-01-10T00:00:00.000Z";

        // The older rowid matches hub_memory_files.sha256; the newer one has other bytes.
        yield* db.sql`
          INSERT INTO hub_memory_revisions (
            id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
          ) VALUES
            ('rev-dup-older-committed', ${projectId}, 'decisions.md', 9, ${committedContent}, 'Committed summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
            ('rev-dup-newer-wrong', ${projectId}, 'decisions.md', 9, ${wrongDuplicateContent}, 'Wrong summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
        `;
        yield* db.sql`
          UPDATE hub_memory_files
          SET
            revision = 9,
            sha256 = ${committedHash},
            byte_size = ${Buffer.byteLength(committedContent, "utf8")},
            summary = 'Committed summary',
            pinned = 1,
            updated_at = ${tiedTimestamp}
          WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
        `;
        const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
        yield* nodeFs.writeFileString(decisionsPath, "# Stale Corrupted Disk Content\n");

        const readResult = yield* memory.read(projectId, "decisions.md");
        expect(readResult.revision).toBe(9);
        expect(readResult.sha256).toBe(committedHash);
        expect(readResult.content).toBe(committedContent);

        yield* memory.reconcileProjectDisk(projectId);
        expect(yield* nodeFs.readFileString(decisionsPath)).toBe(committedContent);

        yield* nodeFs.writeFileString(decisionsPath, "# Corrupted Again Before Append\n");
        const appended = yield* memory.append({
          projectId,
          relPath: "decisions.md",
          text: "Appended onto exact committed revision.",
          actorKind: "user",
        });
        const expectedAppended = `${committedContent}\nAppended onto exact committed revision.`;
        expect(appended.revision).toBe(10);
        expect(appended.content).toBe(expectedAppended);
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(expectedAppended);
        expect(yield* nodeFs.readFileString(decisionsPath)).toBe(expectedAppended);
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "an EEXIST on the exclusive temp open never deletes the existing file, and a replaced parent dir blocks rename and cleanup",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("eexist");
      const projectId = ProjectId.make("proj-eexist-ownership");

      const queuedUuids: Array<string> = [];
      let plantOnRead: {
        readonly readSuffix: string;
        readonly preExistingPath: string;
        readonly sentinel: string;
      } | null = null;
      let armInodeSwapForFile: string | null = null;
      let inodeSwapCount = 0;
      let replacementDirVictimPath: string | null = null;
      const topicsSuffix = `${path.sep}topics`;

      const deterministicRandom = Layer.effect(
        SecureRandom.SecureRandom,
        Effect.gen(function* () {
          const realRandom = yield* SecureRandom.SecureRandom;
          return {
            ...realRandom,
            uuidV4: () => {
              const next = queuedUuids.shift();
              return next !== undefined ? Effect.succeed(next) : realRandom.uuidV4();
            },
          };
        }),
      ).pipe(Layer.provide(NodeCrypto.layer));

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            readFile: (targetPath: string) => {
              if (plantOnRead !== null && targetPath.endsWith(plantOnRead.readSuffix)) {
                const planted = plantOnRead;
                plantOnRead = null;
                return Effect.gen(function* () {
                  const bytes = yield* realFs.readFile(targetPath);
                  yield* realFs.writeFileString(planted.preExistingPath, planted.sentinel);
                  return bytes;
                });
              }
              return realFs.readFile(targetPath);
            },
            lstat: (targetPath: string) => {
              if (armInodeSwapForFile !== null && targetPath.endsWith(topicsSuffix)) {
                const prefix = `.${armInodeSwapForFile}.tmp-`;
                return Effect.gen(function* () {
                  const currentInfo = yield* realFs.lstat(targetPath);
                  if (currentInfo.type !== "Directory") return currentInfo;
                  const entries = yield* realFs.readDirectory(targetPath);
                  const stagedTempName = entries.find((entry) => entry.startsWith(prefix));
                  if (stagedTempName === undefined) return currentInfo;
                  armInodeSwapForFile = null;
                  // A new real directory (new inode) holding a foreign file with the temp's name.
                  yield* realFs.remove(targetPath, { recursive: true, force: true });
                  yield* realFs.makeDirectory(targetPath, { recursive: false });
                  const victimPath = path.join(targetPath, stagedTempName);
                  yield* realFs.writeFileString(
                    victimPath,
                    "# Foreign file inside replaced directory (MUST NOT BE DELETED)\n",
                  );
                  replacementDirVictimPath = victimPath;
                  inodeSwapCount += 1;
                  return yield* realFs.lstat(targetPath);
                });
              }
              return realFs.lstat(targetPath);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        yield* enableHub(projectId);
        const memoryRoot = db.memoryDir(projectId);

        // 1. write.
        const writeUuid = "11111111-1111-4111-8111-111111111111";
        const writePreexisting = path.join(memoryRoot, `.decisions.md.tmp-${writeUuid}`);
        const writeSentinel = "# Pre-existing temp collision for write (MUST SURVIVE)\n";
        yield* nodeFs.writeFileString(writePreexisting, writeSentinel);
        queuedUuids.push(writeUuid);
        const writeExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Should fail with EEXIST without removing preexisting temp\n",
            actorKind: "user",
          }),
        );
        expect(Exit.isFailure(writeExit)).toBe(true);
        expect(yield* nodeFs.readFileString(writePreexisting)).toBe(writeSentinel);
        yield* nodeFs.remove(writePreexisting, { force: true });

        // 2. applyRevertBatch, through revertDreamRun.
        const dreamRun = yield* runDream(projectId, [
          {
            relPath: "decisions.md",
            content: "# Dream consolidated decisions\n",
            summary: "Dream summary",
            pinned: false,
          },
        ]);
        const revertUuid = "22222222-2222-4222-8222-222222222222";
        const revertPreexisting = path.join(memoryRoot, `.decisions.md.tmp-${revertUuid}`);
        const revertSentinel = "# Pre-existing temp collision for revert batch (MUST SURVIVE)\n";
        yield* nodeFs.writeFileString(revertPreexisting, revertSentinel);
        queuedUuids.push(revertUuid);
        const revertExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
        );
        expect(Exit.isFailure(revertExit)).toBe(true);
        expect(yield* nodeFs.readFileString(revertPreexisting)).toBe(revertSentinel);
        yield* nodeFs.remove(revertPreexisting, { force: true });

        // 3. reconcileProjectDisk: plant the colliding temp right before staging.
        const decisionsPath = path.join(memoryRoot, "decisions.md");
        yield* nodeFs.writeFileString(decisionsPath, "# Corrupted on disk\n");
        const reconcileUuid = "33333333-3333-4333-8333-333333333333";
        const reconcilePreexisting = path.join(memoryRoot, `.decisions.md.tmp-${reconcileUuid}`);
        const reconcileSentinel = "# Pre-existing temp collision for reconcile (MUST SURVIVE)\n";
        plantOnRead = {
          readSuffix: `${path.sep}decisions.md`,
          preExistingPath: reconcilePreexisting,
          sentinel: reconcileSentinel,
        };
        queuedUuids.push(reconcileUuid);
        const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
        expect(Exit.isFailure(reconcileExit)).toBe(true);
        expect(yield* nodeFs.readFileString(reconcilePreexisting)).toBe(reconcileSentinel);
        yield* nodeFs.remove(reconcilePreexisting, { force: true });

        // 4. A parent dir replaced (new dev/ino) between staging and rename.
        yield* memory.write({
          projectId,
          relPath: "topics/inode-check.md",
          content: "# Initial inode check content\n",
          actorKind: "user",
        });
        armInodeSwapForFile = "inode-check.md";
        const inodeSwapExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "topics/inode-check.md",
            content: "# Updated content that must fail on parent dir inode change\n",
            actorKind: "user",
          }),
        );
        // SQLite commits before the mirror rename; the replaced parent dir blocks rename and cleanup.
        expect(Exit.isSuccess(inodeSwapExit)).toBe(true);
        expect(inodeSwapCount).toBe(1);
        expect(replacementDirVictimPath).not.toBeNull();
        expect(yield* nodeFs.readFileString(replacementDirVictimPath!)).toBe(
          "# Foreign file inside replaced directory (MUST NOT BE DELETED)\n",
        );
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs, random: deterministicRandom })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a dream revert restores the committed bytes among duplicate revision rows, and reverts fail closed when no row matches the target SHA-256",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("sha256");
      const projectId = ProjectId.make("proj-sha256-revert");

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const sha256Hex = yield* makeSha256Hasher;
        yield* enableHub(projectId);

        const preDreamContent =
          "# Exact Pre-Dream Revision 9 Decisions\nMust be restored verbatim.\n";
        const wrongHistoricalDuplicate =
          "# Wrong Historical Revision 9 Duplicate (MUST NEVER BE RESTORED)\n";
        const preDreamSha256 = yield* sha256Hex(preDreamContent);
        const tiedTimestamp = "2026-01-12T00:00:00.000Z";

        // Duplicate revision-9 rows with tied created_at: the older rowid holds the committed bytes,
        // the newer one other bytes.
        yield* db.sql`
        INSERT INTO hub_memory_revisions (
          id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
        ) VALUES
          ('rev-r7-older-exact', ${projectId}, 'decisions.md', 9, ${preDreamContent}, 'Exact pre-dream summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
          ('rev-r7-newer-wrong', ${projectId}, 'decisions.md', 9, ${wrongHistoricalDuplicate}, 'Wrong duplicate summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
      `;
        yield* db.sql`
        UPDATE hub_memory_files
        SET
          revision = 9,
          sha256 = ${preDreamSha256},
          byte_size = ${Buffer.byteLength(preDreamContent, "utf8")},
          summary = 'Exact pre-dream summary',
          pinned = 1,
          updated_at = ${tiedTimestamp}
        WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
      `;
        const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
        yield* nodeFs.writeFileString(decisionsPath, preDreamContent);

        // The run records the committed row as its before state, not the newer duplicate.
        const dreamRun = yield* runDream(projectId, [
          {
            relPath: "decisions.md",
            content: "# Dream Revision 10 Decisions\n",
            summary: "Dream summary rev 10",
            pinned: false,
          },
        ]);
        expect(dreamRun.revisions).toHaveLength(1);
        expect(dreamRun.revisions[0]!.beforeRevision).toBe(9);
        expect(dreamRun.revisions[0]!.beforeRevisionId).toBe("rev-r7-older-exact");
        expect(dreamRun.revisions[0]!.beforeSha256).toBe(preDreamSha256);
        expect(dreamRun.revisions[0]!.afterRevision).toBe(10);

        const reverted = yield* dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id });
        expect(reverted.status).toBe("reverted");
        const afterRevert = yield* memory.read(projectId, "decisions.md");
        expect(afterRevert.content).toBe(preDreamContent);
        expect(afterRevert.sha256).toBe(preDreamSha256);
        expect(afterRevert.summary).toBe("Exact pre-dream summary");
        expect(afterRevert.pinned).toBe(true);
        expect(yield* nodeFs.readFileString(decisionsPath)).toBe(preDreamContent);

        // revert with an expected SHA-256 that no row has.
        expectConflict(
          yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: 9,
              expectedTargetSha256: "0".repeat(64),
              actorKind: "user",
            }),
          ),
        );

        // revertDreamRun whose recorded beforeSha256 matches no row aborts before any change.
        const dreamRun2 = yield* runDream(projectId, [
          { relPath: "decisions.md", content: "# Dream Decisions 2\n" },
        ]);
        yield* db.sql`
          UPDATE hub_dream_runs
          SET revisions_json = ${JSON.stringify(
            dreamRun2.revisions.map((entry) => ({ ...entry, beforeSha256: "f".repeat(64) })),
          )}
          WHERE id = ${dreamRun2.id}
        `;
        expectConflict(
          yield* Effect.exit(dreams.revertDreamRun({ projectId, dreamRunId: dreamRun2.id })),
        );
        const runs = yield* dreams.listRuns(projectId);
        expect(runs.find((r) => r.id === dreamRun2.id)?.status).toBe("completed");
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(
          "# Dream Decisions 2\n",
        );

        // Targeting the current revision whose committed SHA-256 matches no row.
        const currentRev = (yield* memory.read(projectId, "decisions.md")).revision;
        yield* db.sql`
          UPDATE hub_memory_files
          SET sha256 = ${"e".repeat(64)}
          WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
        `;
        expectConflict(
          yield* Effect.exit(
            memory.revert({
              projectId,
              relPath: "decisions.md",
              targetRevision: currentRev,
              actorKind: "user",
            }),
          ),
        );
        expectConflict(
          yield* Effect.exit(
            memory.withWriteLock((locked) =>
              locked.applyRevertBatch({
                projectId,
                operations: [
                  {
                    kind: "revert",
                    relPath: "decisions.md",
                    targetRevision: currentRev,
                    expectedRevision: currentRev,
                    actorKind: "user",
                  },
                ],
                onInTransaction: () => Effect.succeed("should-not-commit"),
              }),
            ),
          ),
        );
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "replacing a staged temp file with another regular file blocks rename and cleanup and leaves the replacement",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("temp-ino");
      const projectId = ProjectId.make("proj-temp-ino");

      let armTempInodeSwapForFile: string | null = null;
      let replacementSentinel = "";
      let swapCount = 0;
      let swappedTempPath: string | null = null;
      let swappedReplacementIno: bigint | null = null;
      let swappedTempLstatCalls = 0;
      const attemptedSwappedRenames: Array<string> = [];
      const attemptedSwappedRemoves: Array<string> = [];

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            lstat: (targetPath: string) => {
              if (
                armTempInodeSwapForFile !== null &&
                path.basename(targetPath).startsWith(`.${armTempInodeSwapForFile}.tmp-`)
              ) {
                const sentinel = replacementSentinel;
                armTempInodeSwapForFile = null;
                return Effect.gen(function* () {
                  const origInfo = yield* realFs.lstat(targetPath);
                  // Rename a sibling over the temp so it gets a different inode in the same dir.
                  const siblingSwapPath = `${targetPath}.swap-src`;
                  yield* realFs.writeFileString(siblingSwapPath, sentinel);
                  yield* realFs.rename(siblingSwapPath, targetPath);
                  const replacedInfo = yield* realFs.lstat(targetPath);
                  expect(replacedInfo.type).toBe("File");
                  expect(replacedInfo.ino).not.toEqual(origInfo.ino);
                  swappedTempPath = targetPath;
                  swappedReplacementIno =
                    replacedInfo.ino._tag === "Some" ? replacedInfo.ino.value : null;
                  swappedTempLstatCalls = 1;
                  swapCount += 1;
                  return replacedInfo;
                });
              }
              if (swappedTempPath !== null && targetPath === swappedTempPath) {
                swappedTempLstatCalls += 1;
              }
              return realFs.lstat(targetPath);
            },
            rename: (oldPath: string, newPath: string) => {
              if (swappedTempPath !== null && oldPath === swappedTempPath) {
                attemptedSwappedRenames.push(oldPath);
              }
              return realFs.rename(oldPath, newPath);
            },
            remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
              const [targetPath] = args;
              if (swappedTempPath !== null && targetPath === swappedTempPath) {
                attemptedSwappedRemoves.push(targetPath);
              }
              return realFs.remove(...args);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        yield* enableHub(projectId);
        yield* memory.write({
          projectId,
          relPath: "topics/ino-swap.md",
          content: "# Initial tracked content\n",
          actorKind: "user",
        });
        const trackedFile = path.join(db.memoryDir(projectId), "topics", "ino-swap.md");

        const verifyReplacementUntouched = Effect.fn("test.verifyReplacementUntouched")(function* (
          exit: Exit.Exit<unknown, unknown>,
          expectedSentinel: string,
          expectFailure = true,
        ) {
          if (expectFailure) {
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const error = Cause.squash(exit.cause);
              expect(error).toBeInstanceOf(ProjectHubStorageError);
              if (isProjectHubStorageError(error)) {
                expect(String(error.cause)).toContain("changed identity (dev/ino mismatch)");
              }
            }
          } else {
            expect(Exit.isSuccess(exit)).toBe(true);
          }
          expect(swappedTempLstatCalls).toBeGreaterThanOrEqual(2);
          expect(attemptedSwappedRenames).toEqual([]);
          expect(attemptedSwappedRemoves).toEqual([]);
          expect(swappedTempPath).not.toBeNull();
          expect(yield* nodeFs.readFileString(swappedTempPath!)).toBe(expectedSentinel);
          const postInfo = yield* nodeFs.lstat(swappedTempPath!);
          expect(postInfo.ino._tag === "Some" ? postInfo.ino.value : null).toBe(
            swappedReplacementIno,
          );
          yield* nodeFs.remove(swappedTempPath!, { force: true });
          swappedTempPath = null;
          swappedReplacementIno = null;
          swappedTempLstatCalls = 0;
        });

        // 1. write (post-commit mirror rename failure is non-fatal, but swapped temp file stays untouched).
        replacementSentinel = "# Replacement regular file during write (MUST SURVIVE)\n";
        armTempInodeSwapForFile = "ino-swap.md";
        const writeExit = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "topics/ino-swap.md",
            content: "# Write whose staged temp was replaced\n",
            actorKind: "user",
          }),
        );
        expect(swapCount).toBe(1);
        yield* verifyReplacementUntouched(writeExit, replacementSentinel, false);

        // 2. reconcileProjectDisk.
        yield* nodeFs.writeFileString(trackedFile, "# Corrupted on disk\n");
        replacementSentinel = "# Replacement regular file during reconcile (MUST SURVIVE)\n";
        armTempInodeSwapForFile = "ino-swap.md";
        const reconcileExit = yield* Effect.exit(memory.reconcileProjectDisk(projectId));
        expect(swapCount).toBe(2);
        yield* verifyReplacementUntouched(reconcileExit, replacementSentinel);

        // 3. applyRevertBatch, through revertDreamRun.
        yield* memory.reconcileProjectDisk(projectId);
        const dreamRun = yield* runDream(projectId, [
          {
            relPath: "topics/ino-swap.md",
            content: "# Dream updated ino-swap content\n",
            summary: "Dream summary",
            pinned: false,
          },
        ]);
        replacementSentinel = "# Replacement regular file during revert (MUST SURVIVE)\n";
        armTempInodeSwapForFile = "ino-swap.md";
        const revertExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: dreamRun.id }),
        );
        expect(swapCount).toBe(3);
        yield* verifyReplacementUntouched(revertExit, replacementSentinel);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "beforeRevisionId restores exact summary and pinned, ambiguous duplicates fail closed, and runs without it still revert",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("rev-id");
      const projectId = ProjectId.make("proj-before-revision-id");

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const sha256Hex = yield* makeSha256Hasher;
        yield* enableHub(projectId);
        let dreamCounter = 0;
        const dreamOnDecisions = Effect.suspend(() => {
          dreamCounter += 1;
          return runDream(projectId, [
            {
              relPath: "decisions.md",
              content: `# Dream Consolidated Decisions #${dreamCounter}\n`,
              summary: `Dream summary #${dreamCounter}`,
              pinned: false,
            },
          ]);
        });
        const stripRevisionsTo = (
          dreamRunId: string,
          revisions: ReadonlyArray<Record<string, unknown>>,
        ) => db.sql`
          UPDATE hub_dream_runs SET revisions_json = ${JSON.stringify(revisions)} WHERE id = ${dreamRunId}
        `;

        // Two revision-9 rows with identical bytes and created_at: the older has the committed
        // summary and pinned state, the newer different ones.
        const preDreamContent = "# Same-Bytes Revision 9 Decisions\nIdentical bytes.\n";
        const preDreamSha = yield* sha256Hex(preDreamContent);
        const tiedTimestamp = "2026-01-15T00:00:00.000Z";
        yield* db.sql`
          INSERT INTO hub_memory_revisions (
            id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
          ) VALUES
            ('rev-r8-exact-meta', ${projectId}, 'decisions.md', 9, ${preDreamContent}, 'Exact pre-dream summary', 1, 'committed', NULL, 'user', ${tiedTimestamp}),
            ('rev-r8-wrong-meta', ${projectId}, 'decisions.md', 9, ${preDreamContent}, 'Wrong duplicate summary', 0, 'legacy-dup', NULL, 'user', ${tiedTimestamp})
        `;
        yield* db.sql`
          UPDATE hub_memory_files
          SET
            revision = 9,
            sha256 = ${preDreamSha},
            byte_size = ${Buffer.byteLength(preDreamContent, "utf8")},
            summary = 'Exact pre-dream summary',
            pinned = 1,
            updated_at = ${tiedTimestamp}
          WHERE project_id = ${projectId} AND rel_path = 'decisions.md'
        `;
        yield* nodeFs.writeFileString(
          path.join(db.memoryDir(projectId), "decisions.md"),
          preDreamContent,
        );

        // 1. The run records the exact beforeRevisionId.
        const targetRevision = 9;
        const dreamRun1 = yield* dreamOnDecisions;
        expect(dreamRun1.revisions[0]!.beforeRevision).toBe(targetRevision);
        expect(dreamRun1.revisions[0]!.beforeRevisionId).toBe("rev-r8-exact-meta");
        expect(dreamRun1.revisions[0]!.beforeSha256).toBe(preDreamSha);

        // 2. Without beforeRevisionId, same-bytes duplicates that disagree on metadata fail closed.
        yield* stripRevisionsTo(
          dreamRun1.id,
          dreamRun1.revisions.map((entry) => ({
            relPath: entry.relPath,
            revisionId: entry.revisionId,
            beforeRevision: entry.beforeRevision,
            beforeSha256: entry.beforeSha256,
            afterRevision: entry.afterRevision,
          })),
        );
        const ambiguousRunExit = yield* Effect.exit(
          dreams.revertDreamRun({ projectId, dreamRunId: dreamRun1.id }),
        );
        expectConflict(ambiguousRunExit);
        expect(String(ambiguousRunExit)).toContain("ambiguous duplicate revision rows");

        // With its recorded beforeRevisionId, the same run reverts to the exact metadata.
        yield* stripRevisionsTo(dreamRun1.id, dreamRun1.revisions);
        expect((yield* dreams.revertDreamRun({ projectId, dreamRunId: dreamRun1.id })).status).toBe(
          "reverted",
        );
        const afterRevert1 = yield* memory.read(projectId, "decisions.md");
        expect(afterRevert1.content).toBe(preDreamContent);
        expect(afterRevert1.summary).toBe("Exact pre-dream summary");
        expect(afterRevert1.pinned).toBe(true);

        // 3. A beforeRevisionId that no row has fails closed.
        const dreamRunMissingId = yield* dreamOnDecisions;
        yield* stripRevisionsTo(
          dreamRunMissingId.id,
          dreamRunMissingId.revisions.map((entry) => ({
            ...entry,
            beforeRevisionId: "rev-does-not-exist",
          })),
        );
        expectConflict(
          yield* Effect.exit(
            dreams.revertDreamRun({ projectId, dreamRunId: dreamRunMissingId.id }),
          ),
        );

        // 4. A manual revert over disagreeing duplicates (summary, pinned, or content) fails closed.
        const ambiguousManualExit = yield* Effect.exit(
          memory.revert({
            projectId,
            relPath: "decisions.md",
            targetRevision,
            expectedTargetSha256: preDreamSha,
            actorKind: "user",
          }),
        );
        expectConflict(ambiguousManualExit);
        expect(String(ambiguousManualExit)).toContain("ambiguous duplicate revision rows");
        yield* db.sql`
          INSERT INTO hub_memory_revisions (
            id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
          ) VALUES
            ('rev-pin-a', ${projectId}, 'decisions.md', 50, '# Same Content\n', 'Same Summary', 1, 'a', NULL, 'user', ${tiedTimestamp}),
            ('rev-pin-b', ${projectId}, 'decisions.md', 50, '# Same Content\n', 'Same Summary', 0, 'b', NULL, 'user', ${tiedTimestamp}),
            ('rev-content-a', ${projectId}, 'decisions.md', 51, '# Content A\n', 'Same Summary', 1, 'a', NULL, 'user', ${tiedTimestamp}),
            ('rev-content-b', ${projectId}, 'decisions.md', 51, '# Content B\n', 'Same Summary', 1, 'b', NULL, 'user', ${tiedTimestamp})
        `;
        for (const revision of [50, 51]) {
          expectConflict(
            yield* Effect.exit(
              memory.revert({
                projectId,
                relPath: "decisions.md",
                targetRevision: revision,
                actorKind: "user",
              }),
            ),
          );
        }

        // 5. Runs without beforeRevisionId or beforeSha256 still revert an unambiguous target,
        //    including one with an identical duplicate row.
        const cleanWrite = yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Clean Unambiguous Pre-Dream\n",
          summary: "Clean summary",
          pinned: true,
          actorKind: "user",
        });
        const revertBare = Effect.fn("test.revertBare")(function* () {
          const run = yield* dreamOnDecisions;
          yield* stripRevisionsTo(
            run.id,
            run.revisions.map((entry) => ({
              relPath: entry.relPath,
              revisionId: entry.revisionId,
              beforeRevision: entry.beforeRevision,
              afterRevision: entry.afterRevision,
            })),
          );
          expect((yield* dreams.revertDreamRun({ projectId, dreamRunId: run.id })).status).toBe(
            "reverted",
          );
          const after = yield* memory.read(projectId, "decisions.md");
          expect(after.content).toBe(cleanWrite.content);
          expect(after.summary).toBe("Clean summary");
          expect(after.pinned).toBe(true);
          return after;
        });
        const afterSingle = yield* revertBare();
        yield* db.sql`
          INSERT INTO hub_memory_revisions (
            id, project_id, rel_path, revision, content, summary, pinned, reason, actor_thread_id, actor_kind, created_at
          ) VALUES (
            'rev-identical-dup', ${projectId}, 'decisions.md', ${afterSingle.revision},
            ${afterSingle.content}, ${afterSingle.summary}, ${afterSingle.pinned ? 1 : 0},
            'identical-dup', NULL, 'user', ${tiedTimestamp}
          )
        `;
        yield* revertBare();
      }).pipe(Effect.provide(buildStack(rootDir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "temp and staging names match case-insensitively, survive reconcile as files or dirs, and empty-dir removal never wipes a late arrival",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("case-dir");
      const projectId = ProjectId.make("proj-case-dir");

      const queuedUuids: Array<string> = [];
      const attemptedProtectedRemoves: Array<string> = [];
      const protectedPaths = new Set<string>();
      let racyEmptyDirPath: string | null = null;
      let injectedLateFile = false;

      const deterministicRandom = Layer.effect(
        SecureRandom.SecureRandom,
        Effect.gen(function* () {
          const realRandom = yield* SecureRandom.SecureRandom;
          return {
            ...realRandom,
            uuidV4: () => {
              const next = queuedUuids.shift();
              return next !== undefined ? Effect.succeed(next) : realRandom.uuidV4();
            },
          };
        }),
      ).pipe(Layer.provide(NodeCrypto.layer));

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            readDirectory: (targetPath: string) =>
              Effect.gen(function* () {
                const entries = yield* realFs.readDirectory(targetPath);
                // A file arrives in an apparently empty directory right before rmdir.
                if (
                  racyEmptyDirPath !== null &&
                  targetPath === racyEmptyDirPath &&
                  entries.length === 0 &&
                  !injectedLateFile
                ) {
                  injectedLateFile = true;
                  yield* realFs.writeFileString(
                    path.join(targetPath, "late-arrival.md"),
                    "# Appeared right before rmdir (MUST SURVIVE)\n",
                  );
                }
                return entries;
              }),
            remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
              const [targetPath] = args;
              if (protectedPaths.has(targetPath.toLowerCase())) {
                attemptedProtectedRemoves.push(targetPath);
              }
              return realFs.remove(...args);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        const memoryRoot = db.memoryDir(projectId);
        const decBefore = yield* memory.read(projectId, "decisions.md");

        const probeLower = path.join(rootDir, ".case-probe");
        yield* nodeFs.writeFileString(probeLower, "probe");
        const isCaseInsensitiveFs = yield* nodeFs.exists(path.join(rootDir, ".CASE-PROBE"));
        yield* nodeFs.remove(probeLower, { force: true });

        // 1. An uppercase variant of the staged temp name survives the EEXIST it causes.
        const collidingUuid = "ffffffff-ffff-4fff-8fff-fffffffffff1";
        const upperTempPath = path.join(
          memoryRoot,
          `.DECISIONS.MD.TMP-${collidingUuid.toUpperCase()}`,
        );
        const upperSentinel = "# Uppercase pre-existing EEXIST file (MUST SURVIVE)\n";
        yield* nodeFs.writeFileString(upperTempPath, upperSentinel);
        protectedPaths.add(upperTempPath.toLowerCase());
        if (!isCaseInsensitiveFs) {
          // Case-sensitive volumes also need the exact lowercase path for O_EXCL to reject.
          yield* nodeFs.writeFileString(
            path.join(memoryRoot, `.decisions.md.tmp-${collidingUuid}`),
            "# Lowercase EEXIST trigger\n",
          );
        }
        queuedUuids.push(collidingUuid);
        const failedWrite = yield* Effect.exit(
          memory.write({
            projectId,
            relPath: "decisions.md",
            content: "# Write rejected by EEXIST\n",
            actorKind: "user",
          }),
        );
        expect(Exit.isFailure(failedWrite)).toBe(true);
        expect(attemptedProtectedRemoves).toEqual([]);
        expect(yield* nodeFs.readFileString(upperTempPath)).toBe(upperSentinel);
        expect((yield* memory.read(projectId, "decisions.md")).content).toBe(decBefore.content);

        const upperDotTmp = path.join(memoryRoot, ".MEMORY.MD.TMP");
        const upperDottedTmp = path.join(memoryRoot, ".MEMORY.MD.TMP.EXT");
        const upperRestore = path.join(memoryRoot, ".MEMORY.MD.RESTORE-999");
        yield* nodeFs.writeFileString(upperDotTmp, "# upper .TMP\n");
        yield* nodeFs.writeFileString(upperDottedTmp, "# upper .TMP.\n");
        yield* nodeFs.writeFileString(upperRestore, "# upper .RESTORE-\n");

        // 2. Empty dirs at temp names survive; an ordinary empty orphan dir does not.
        const rootTempEmptyDir = path.join(memoryRoot, ".decisions.md.tmp-empty-dir");
        const nestedParentDir = path.join(memoryRoot, "nested-holder");
        const nestedUpperTempEmptyDir = path.join(nestedParentDir, ".NOTE.MD.TMP-EMPTY-DIR");
        const nestedUpperRestoreEmptyDir = path.join(nestedParentDir, ".NOTE.MD.RESTORE-EMPTY-DIR");
        const ordinaryEmptyOrphanDir = path.join(memoryRoot, "ordinary-empty-orphan");
        for (const dir of [
          rootTempEmptyDir,
          nestedUpperTempEmptyDir,
          nestedUpperRestoreEmptyDir,
          ordinaryEmptyOrphanDir,
        ]) {
          yield* nodeFs.makeDirectory(dir, { recursive: true });
        }

        // 3. rmdir fails with ENOTEMPTY rather than wiping a late arrival.
        const racyDir = path.join(memoryRoot, "racy-empty-dir");
        yield* nodeFs.makeDirectory(racyDir, { recursive: true });
        racyEmptyDirPath = racyDir;

        yield* memory.reconcileProjectDisk(projectId);

        expect(yield* nodeFs.readFileString(upperTempPath)).toBe(upperSentinel);
        expect(yield* nodeFs.readFileString(upperDotTmp)).toBe("# upper .TMP\n");
        expect(yield* nodeFs.readFileString(upperDottedTmp)).toBe("# upper .TMP.\n");
        expect(yield* nodeFs.readFileString(upperRestore)).toBe("# upper .RESTORE-\n");
        for (const dir of [
          rootTempEmptyDir,
          nestedParentDir,
          nestedUpperTempEmptyDir,
          nestedUpperRestoreEmptyDir,
        ]) {
          expect((yield* nodeFs.lstat(dir)).type).toBe("Directory");
        }
        expect(yield* nodeFs.exists(ordinaryEmptyOrphanDir)).toBe(false);
        expect(injectedLateFile).toBe(true);
        expect(yield* nodeFs.readFileString(path.join(racyDir, "late-arrival.md"))).toBe(
          "# Appeared right before rmdir (MUST SURVIVE)\n",
        );
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs, random: deterministicRandom })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "interrupting reconcileProjectDisk mid-rename waits for the rename, closes the staged FD after it, skips cleanup, and holds the write lock",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("reconcile-interrupt");
      const projectId = ProjectId.make("proj-reconcile-interrupt");

      const renameStarted = yield* Deferred.make<void>();
      const releaseRename = yield* Deferred.make<void>();
      const mutexAcquired = yield* Deferred.make<void>();
      const events: Array<string> = [];
      let stagedTempPath: string | null = null;
      let stagedHandleClosed = false;
      let interceptRepair = false;
      const attemptedTempRemoves: Array<string> = [];

      openObserver.onOpen = (openPath, handle) => {
        if (interceptRepair && path.basename(openPath).startsWith(".decisions.md.tmp-")) {
          stagedTempPath = openPath;
          events.push("open");
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            stagedHandleClosed = true;
            events.push("close");
            return originalClose();
          };
        }
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          openObserver.onOpen = undefined;
        }),
      );

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            rename: (oldPath: string, newPath: string) => {
              if (
                interceptRepair &&
                stagedTempPath !== null &&
                oldPath === stagedTempPath &&
                newPath.endsWith("decisions.md")
              ) {
                return Effect.gen(function* () {
                  events.push("rename:start");
                  yield* Deferred.succeed(renameStarted, undefined);
                  yield* Deferred.await(releaseRename);
                  yield* realFs.rename(oldPath, newPath);
                  events.push("rename:resolved");
                });
              }
              return realFs.rename(oldPath, newPath);
            },
            remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
              const [targetPath] = args;
              if (stagedTempPath !== null && targetPath === stagedTempPath) {
                attemptedTempRemoves.push(targetPath);
              }
              return realFs.remove(...args);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        const committed = yield* memory.write({
          projectId,
          relPath: "decisions.md",
          content: "# Committed Decisions Content\nAuthoritative SQLite revision.\n",
          actorKind: "user",
        });
        const decisionsPath = path.join(db.memoryDir(projectId), "decisions.md");
        yield* nodeFs.writeFileString(decisionsPath, "# Corrupted on-disk copy\n");

        interceptRepair = true;
        const reconcileFiber = yield* Effect.forkChild(memory.reconcileProjectDisk(projectId));
        yield* Deferred.await(renameStarted);
        const mutexWaiterFiber = yield* Effect.forkChild(
          memory.withWriteLock(() =>
            Effect.gen(function* () {
              events.push("mutex:acquired");
              yield* Deferred.succeed(mutexAcquired, undefined);
            }),
          ),
        );
        const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(reconcileFiber));

        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        expect(stagedHandleClosed).toBe(false);
        expect(attemptedTempRemoves).toEqual([]);
        expect(yield* Deferred.isDone(mutexAcquired)).toBe(false);
        expect(events).toEqual(["open", "rename:start"]);

        yield* Deferred.succeed(releaseRename, undefined);
        yield* Fiber.join(interruptFiber);
        const reconcileExit = yield* Fiber.await(reconcileFiber);
        yield* Fiber.join(mutexWaiterFiber);

        expect(Exit.isFailure(reconcileExit)).toBe(true);
        if (Exit.isFailure(reconcileExit)) {
          expect(Cause.hasInterrupts(reconcileExit.cause)).toBe(true);
        }
        expect(stagedHandleClosed).toBe(true);
        expect(attemptedTempRemoves).toEqual([]);
        expect(events).toEqual([
          "open",
          "rename:start",
          "rename:resolved",
          "close",
          "mutex:acquired",
        ]);
        expect(yield* nodeFs.readFileString(decisionsPath)).toBe(committed.content);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "interrupting reconcileProjectDisk during an orphan rmdir or remove holds the write lock until the removal settles",
  () =>
    Effect.gen(function* () {
      const nodeFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* makeRootDir("walk-interrupt");
      const projectId = ProjectId.make("proj-walk-interrupt");

      let gatedRemovePath: string | null = null;
      let removeStarted: Deferred.Deferred<void> | null = null;
      let releaseRemove: Deferred.Deferred<void> | null = null;
      let removeEvents: Array<string> = [];

      const faultFs: FileSystemOverride = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          return {
            ...realFs,
            remove: (...args: Parameters<FileSystem.FileSystem["remove"]>) => {
              const [targetPath] = args;
              if (
                gatedRemovePath !== null &&
                targetPath === gatedRemovePath &&
                removeStarted !== null &&
                releaseRemove !== null
              ) {
                const started = removeStarted;
                const release = releaseRemove;
                return Effect.gen(function* () {
                  removeEvents.push("remove:start");
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  yield* realFs.remove(...args);
                  removeEvents.push("remove:resolved");
                });
              }
              return realFs.remove(...args);
            },
          } satisfies FileSystem.FileSystem;
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          rmdirObserver.onRmdir = undefined;
        }),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        yield* enableHub(projectId);
        const memoryRoot = db.memoryDir(projectId);

        // A. Gate rmdir of an empty orphan directory.
        const orphanEmptyDir = path.join(memoryRoot, "orphan-empty-dir");
        yield* nodeFs.makeDirectory(orphanEmptyDir, { recursive: true });
        const rmdirEvents: Array<string> = [];
        const rmdirMutexAcquired = yield* Deferred.make<void>();
        let markRmdirStarted: (() => void) | undefined;
        const rmdirStartedPromise = new Promise<void>((resolve) => {
          markRmdirStarted = resolve;
        });
        let releaseRmdirGate: (() => void) | undefined;
        const rmdirGatePromise = new Promise<void>((resolve) => {
          releaseRmdirGate = resolve;
        });
        rmdirObserver.onRmdir = async (targetPath, runActual) => {
          if (targetPath === orphanEmptyDir) {
            rmdirEvents.push("rmdir:start");
            markRmdirStarted?.();
            await rmdirGatePromise;
            await runActual();
            rmdirEvents.push("rmdir:resolved");
            return;
          }
          await runActual();
        };

        const rmdirReconcileFiber = yield* Effect.forkChild(memory.reconcileProjectDisk(projectId));
        yield* Effect.promise(() => rmdirStartedPromise);
        const rmdirWaiterFiber = yield* Effect.forkChild(
          memory.withWriteLock(() =>
            Effect.gen(function* () {
              rmdirEvents.push("mutex:acquired");
              yield* Deferred.succeed(rmdirMutexAcquired, undefined);
            }),
          ),
        );
        const rmdirInterruptFiber = yield* Effect.forkChild(Fiber.interrupt(rmdirReconcileFiber));
        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        expect(yield* Deferred.isDone(rmdirMutexAcquired)).toBe(false);
        expect(rmdirEvents).toEqual(["rmdir:start"]);

        releaseRmdirGate?.();
        yield* Fiber.join(rmdirInterruptFiber);
        const rmdirExit = yield* Fiber.await(rmdirReconcileFiber);
        yield* Fiber.join(rmdirWaiterFiber);
        rmdirObserver.onRmdir = undefined;
        expect(Exit.isFailure(rmdirExit)).toBe(true);
        if (Exit.isFailure(rmdirExit)) {
          expect(Cause.hasInterrupts(rmdirExit.cause)).toBe(true);
        }
        expect(rmdirEvents).toEqual(["rmdir:start", "rmdir:resolved", "mutex:acquired"]);
        expect(yield* nodeFs.exists(orphanEmptyDir)).toBe(false);

        // B. Gate remove of an orphan file.
        const orphanFilePath = path.join(memoryRoot, "orphan-untracked.md");
        yield* nodeFs.writeFileString(orphanFilePath, "# Orphan file to remove\n");
        removeEvents = [];
        removeStarted = yield* Deferred.make<void>();
        releaseRemove = yield* Deferred.make<void>();
        gatedRemovePath = orphanFilePath;
        const removeMutexAcquired = yield* Deferred.make<void>();

        const removeReconcileFiber = yield* Effect.forkChild(
          memory.reconcileProjectDisk(projectId),
        );
        yield* Deferred.await(removeStarted);
        const removeWaiterFiber = yield* Effect.forkChild(
          memory.withWriteLock(() =>
            Effect.gen(function* () {
              removeEvents.push("mutex:acquired");
              yield* Deferred.succeed(removeMutexAcquired, undefined);
            }),
          ),
        );
        const removeInterruptFiber = yield* Effect.forkChild(Fiber.interrupt(removeReconcileFiber));
        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        expect(yield* Deferred.isDone(removeMutexAcquired)).toBe(false);
        expect(removeEvents).toEqual(["remove:start"]);

        yield* Deferred.succeed(releaseRemove, undefined);
        yield* Fiber.join(removeInterruptFiber);
        const removeExit = yield* Fiber.await(removeReconcileFiber);
        yield* Fiber.join(removeWaiterFiber);
        gatedRemovePath = null;
        expect(Exit.isFailure(removeExit)).toBe(true);
        if (Exit.isFailure(removeExit)) {
          expect(Cause.hasInterrupts(removeExit.cause)).toBe(true);
        }
        expect(removeEvents).toEqual(["remove:start", "remove:resolved", "mutex:acquired"]);
        expect(yield* nodeFs.exists(orphanFilePath)).toBe(false);
      }).pipe(Effect.provide(buildStack(rootDir, { fs: faultFs })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
