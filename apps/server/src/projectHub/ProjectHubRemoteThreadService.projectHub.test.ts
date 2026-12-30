import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  MAX_REMOTE_THREAD_LABEL_CHARS,
  MAX_REMOTE_THREAD_TITLE_CHARS,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRemoteThreadService from "./ProjectHubRemoteThreadService.ts";
import * as ProjectHubService from "./ProjectHubService.ts";

const LOCAL_ENV = EnvironmentId.make("env-devbox");
const REMOTE_ENV = EnvironmentId.make("env-macbook");

const localDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: LOCAL_ENV,
  label: "Devbox",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: false },
};

const makeTestLayer = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-hub-remote-threads-${suffix}-`,
      });
      const serverEnv = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(LOCAL_ENV),
          getDescriptor: Effect.succeed(localDescriptor),
        }),
      );
      return ProjectHubLayer.layerTest(rootDir).pipe(Layer.provideMerge(serverEnv));
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("applies migration 033_RemoteThreads with constraints, cascades, and index", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

    const migration = yield* db.sql<{ readonly version: number; readonly name: string }>`
      SELECT version, name FROM hub_schema_migrations WHERE version = 33
    `;
    expect(migration).toEqual([{ version: 33, name: "033_RemoteThreads" }]);

    const indexRows = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name = 'idx_hub_remote_threads_project_updated'
    `;
    expect(indexRows.map((row) => row.name)).toEqual(["idx_hub_remote_threads_project_updated"]);

    const projectId = ProjectId.make("project-v33-schema");
    yield* config.upsert({ projectId, enabled: true, goal: "Schema checks" });
    const task = yield* board.createTask({ projectId, title: "Remote task" });

    const created = yield* remoteThreads.upsertRemoteThread({
      projectId,
      remoteEnvironmentId: REMOTE_ENV,
      remoteThreadId: ThreadId.make("thread-remote-1"),
      remoteEnvironmentLabel: "MacBook Pro",
      title: "Build iOS app",
      sourceKind: "delegate_task",
      boardTaskId: task.id,
      lastStatus: "working",
    });
    expect(created.boardTaskId).toBe(task.id);

    const badSource = yield* db.sql`
      UPDATE hub_remote_threads SET source_kind = 'bogus'
      WHERE project_id = ${projectId}
    `.pipe(Effect.result);
    expect(badSource._tag).toBe("Failure");

    const badStatus = yield* db.sql`
      UPDATE hub_remote_threads SET last_status = 'bogus'
      WHERE project_id = ${projectId}
    `.pipe(Effect.result);
    expect(badStatus._tag).toBe("Failure");

    // Deleting the referenced Board task sets board_task_id to NULL rather than deleting the row.
    yield* db.sql`DELETE FROM hub_tasks WHERE id = ${task.id}`;
    const afterTaskDelete = yield* remoteThreads.listRemoteThreads(projectId);
    expect(afterTaskDelete).toHaveLength(1);
    expect(afterTaskDelete[0]?.boardTaskId).toBeNull();

    // Deleting the Hub project cascades to hub_remote_threads.
    yield* db.sql`DELETE FROM hub_projects WHERE project_id = ${projectId}`;
    const afterProjectDelete = yield* remoteThreads.listRemoteThreads(projectId);
    expect(afterProjectDelete).toEqual([]);
  }).pipe(Effect.provide(makeTestLayer("v33-schema"))),
);

it.effect(
  "upsertRemoteThread preserves delegate_task sourceKind and non-empty labels/titles on board_claim merge and rejects local env",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-merge");
      yield* config.upsert({ projectId, enabled: true, goal: "Merge semantics" });
      const task = yield* board.createTask({ projectId, title: "Verify Xcode build" });
      const remoteThreadId = ThreadId.make("thread-mac-worker-1");

      // Local environment must be rejected.
      const sameEnvResult = yield* remoteThreads
        .upsertRemoteThread({
          projectId,
          remoteEnvironmentId: LOCAL_ENV,
          remoteThreadId,
          sourceKind: "delegate_task",
        })
        .pipe(Effect.result);
      expect(sameEnvResult._tag).toBe("Failure");
      if (sameEnvResult._tag === "Failure") {
        expect(sameEnvResult.failure._tag).toBe("ProjectHubValidationError");
      }

      // First upsert from delegate_task records label, title, sourceThreadId, and delegatedTaskId.
      const delegated = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteProjectId: ProjectId.make("project-mac"),
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Delegated iOS build",
        sourceKind: "delegate_task",
        sourceThreadId: ThreadId.make("thread-coordinator"),
        delegatedTaskId: "node-delegated-1",
        lastStatus: "working",
      });
      expect(delegated.sourceKind).toBe("delegate_task");
      expect(delegated.boardTaskId).toBeNull();

      // Subsequent board_claim attaches boardTaskId without clobbering sourceKind, title, or label.
      const merged = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "",
        title: "",
        sourceKind: "board_claim",
        boardTaskId: task.id,
        lastStatus: "working",
      });
      expect(merged.sourceKind).toBe("delegate_task");
      expect(merged.remoteEnvironmentLabel).toBe("MacBook Pro");
      expect(merged.title).toBe("Delegated iOS build");
      expect(merged.remoteProjectId).toBe(ProjectId.make("project-mac"));
      expect(merged.delegatedTaskId).toBe("node-delegated-1");
      expect(merged.boardTaskId).toBe(task.id);
    }).pipe(Effect.provide(makeTestLayer("merge"))),
);

it.effect(
  "ProjectBoardService claimTask and completeTask track remote workers without tracking local workers or mismatched unclaimed tasks",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-board-hooks");
      yield* config.upsert({ projectId, enabled: true, goal: "Board hooks" });

      // Seed a delegated remote thread before it claims its Board task.
      const remoteWorkerThreadId = ThreadId.make("thread-remote-worker");
      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: remoteWorkerThreadId,
        remoteEnvironmentLabel: "Mac Studio",
        title: "Original delegate title",
        sourceKind: "delegate_task",
        lastStatus: "working",
      });

      const remoteTask = yield* board.createTask({
        projectId,
        title: "Run simulator check",
        targetEnvironmentId: REMOTE_ENV,
      });
      const claim = yield* board.claimTask({
        projectId,
        taskId: remoteTask.id,
        claimedByThreadId: remoteWorkerThreadId,
        claimedByEnvironmentId: REMOTE_ENV,
        localEnvironmentId: LOCAL_ENV,
      });
      expect(claim).not.toBeNull();

      const afterClaim = yield* remoteThreads.listRemoteThreads(projectId);
      expect(afterClaim).toHaveLength(1);
      expect(afterClaim[0]).toMatchObject({
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: remoteWorkerThreadId,
        sourceKind: "delegate_task",
        boardTaskId: remoteTask.id,
        lastStatus: "working",
      });

      yield* board.completeTask({
        projectId,
        taskId: remoteTask.id,
        leaseToken: claim!.leaseToken,
        actorThreadId: remoteWorkerThreadId,
        actorEnvironmentId: REMOTE_ENV,
        localEnvironmentId: LOCAL_ENV,
        resultSummary: "All simulator checks green",
      });
      const afterComplete = yield* remoteThreads.listRemoteThreads(projectId);
      expect(afterComplete[0]?.lastStatus).toBe("completed");

      // Local worker claiming/completing a task must NOT create a remote thread entry.
      const localTask = yield* board.createTask({ projectId, title: "Local task" });
      const localClaim = yield* board.claimTask({
        projectId,
        taskId: localTask.id,
        claimedByThreadId: ThreadId.make("thread-local-worker"),
        claimedByEnvironmentId: LOCAL_ENV,
        localEnvironmentId: LOCAL_ENV,
      });
      yield* board.completeTask({
        projectId,
        taskId: localTask.id,
        leaseToken: localClaim!.leaseToken,
        actorThreadId: ThreadId.make("thread-local-worker"),
        actorEnvironmentId: LOCAL_ENV,
        localEnvironmentId: LOCAL_ENV,
      });

      // Local Coordinator force-completing an unclaimed remote-targeted task must NOT fabricate
      // a remote thread entry using the local Coordinator's thread ID.
      const unclaimedRemoteTask = yield* board.createTask({
        projectId,
        title: "Unclaimed remote task",
        targetEnvironmentId: REMOTE_ENV,
      });
      yield* board.completeTask({
        projectId,
        taskId: unclaimedRemoteTask.id,
        actorThreadId: ThreadId.make("thread-local-coordinator"),
        actorEnvironmentId: LOCAL_ENV,
        localEnvironmentId: LOCAL_ENV,
        force: true,
      });

      const finalRows = yield* remoteThreads.listRemoteThreads(projectId);
      expect(finalRows.map((r) => r.remoteThreadId)).toEqual([remoteWorkerThreadId]);
    }).pipe(Effect.provide(makeTestLayer("board-hooks"))),
);

it.effect(
  "registerRemoteThread & settleRemoteThread enforce auth/validation, broadcast snapshots, and cap at 50 rows",
  () =>
    Effect.gen(function* () {
      // Static RPC + auth scope contract checks.
      expect(WsRpcGroup.requests.get(WS_METHODS.projectHubRegisterRemoteThread)).toBeDefined();
      expect(WsRpcGroup.requests.get(WS_METHODS.projectHubSettleRemoteThread)).toBeDefined();
      expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubRegisterRemoteThread]).toBe(
        AuthOrchestrationOperateScope,
      );
      expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubSettleRemoteThread]).toBe(
        AuthOrchestrationOperateScope,
      );

      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-rpc-snapshot");
      const otherProjectId = ProjectId.make("project-other");

      // Disabled / unconfigured Hub is rejected.
      const unconfigured = yield* hub
        .registerRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-1"),
        })
        .pipe(Effect.result);
      expect(unconfigured._tag).toBe("Failure");
      if (unconfigured._tag === "Failure") {
        expect(unconfigured.failure._tag).toBe("ProjectHubNotEnabledError");
      }

      yield* config.upsert({ projectId, enabled: true, goal: "RPC & snapshot" });
      yield* config.upsert({ projectId: otherProjectId, enabled: true, goal: "Other Hub" });
      const otherTask = yield* board.createTask({
        projectId: otherProjectId,
        title: "Foreign task",
      });

      // Local environment ID is rejected.
      const localRejected = yield* hub
        .registerRemoteThread({
          projectId,
          remoteEnvironmentId: LOCAL_ENV,
          remoteThreadId: ThreadId.make("thread-local"),
        })
        .pipe(Effect.result);
      expect(localRejected._tag).toBe("Failure");
      if (localRejected._tag === "Failure") {
        expect(localRejected.failure._tag).toBe("ProjectHubValidationError");
      }

      // Cross-project boardTaskId is rejected.
      const foreignTaskRejected = yield* hub
        .registerRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-foreign-task"),
          boardTaskId: otherTask.id,
        })
        .pipe(Effect.result);
      expect(foreignTaskRejected._tag).toBe("Failure");
      if (foreignTaskRejected._tag === "Failure") {
        expect(foreignTaskRejected.failure._tag).toBe("ProjectHubValidationError");
      }

      // Overlong fields are rejected.
      const overlongLabel = yield* hub
        .registerRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-overlong"),
          remoteEnvironmentLabel: "a".repeat(MAX_REMOTE_THREAD_LABEL_CHARS + 1),
        })
        .pipe(Effect.result);
      expect(overlongLabel._tag).toBe("Failure");

      const overlongTitle = yield* hub
        .registerRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-overlong-title"),
          title: "b".repeat(MAX_REMOTE_THREAD_TITLE_CHARS + 1),
        })
        .pipe(Effect.result);
      expect(overlongTitle._tag).toBe("Failure");

      // Reactive watchSnapshot receives updates on register and settle.
      const snapshotFiber = yield* hub
        .watchSnapshot(projectId)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      // Let initial snapshot subscribe before mutations.
      yield* Effect.yieldNow;

      const registered = yield* hub.registerRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-human-1"),
        remoteEnvironmentLabel: "Ben MacBook",
        title: "Interactive Chrome debug",
      });
      expect(registered.sourceKind).toBe("human_launch");
      expect(registered.lastStatus).toBe("working");
      expect(registered.settledAt).toBeNull();

      // Mark failed, then settle and unsettle to verify status restoration.
      yield* remoteThreads.updateRemoteThreadStatus({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: registered.remoteThreadId,
        lastStatus: "failed",
        lastError: "Chrome crashed",
      });
      const settled = yield* hub.settleRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: registered.remoteThreadId,
        settled: true,
      });
      expect(settled.lastStatus).toBe("settled");
      expect(settled.settledAt).not.toBeNull();

      const unsettled = yield* hub.settleRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: registered.remoteThreadId,
        settled: false,
      });
      expect(unsettled.settledAt).toBeNull();
      expect(unsettled.lastStatus).toBe("failed");

      const collectedSnapshots = yield* Fiber.join(snapshotFiber);
      expect(collectedSnapshots.length).toBe(3);
      expect(collectedSnapshots[0]?.supportsRemoteThreads).toBe(true);
      expect(
        collectedSnapshots.some((snap) =>
          snap.remoteThreads?.some((rt) => rt.remoteThreadId === registered.remoteThreadId),
        ),
      ).toBe(true);

      // Insert 55 remote threads (5 settled + 50 active) and verify snapshot cap (50) and ordering.
      for (let i = 0; i < 55; i += 1) {
        const tid = ThreadId.make(`thread-bulk-${String(i).padStart(2, "0")}`);
        yield* hub.registerRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: tid,
          title: `Worker ${i}`,
          lastStatus: i < 5 ? "settled" : "working",
        });
      }

      const cappedSnapshot = yield* hub.getSnapshot(projectId);
      expect(cappedSnapshot.supportsRemoteThreads).toBe(true);
      expect(cappedSnapshot.remoteThreads).toHaveLength(PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT);
      // All 50 returned rows should be unsettled (active) since 51 active rows outrank settled ones.
      expect(cappedSnapshot.remoteThreads?.every((row) => row.settledAt === null)).toBe(true);
    }).pipe(Effect.provide(makeTestLayer("rpc-snapshot"))),
);

it.effect(
  "ProjectContextBuilder surfaces up to 5 active unsettled remote threads for Coordinator only",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
      const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

      const projectId = ProjectId.make("project-context-remote");
      const coordinatorThreadId = ThreadId.make("thread-coord");
      const workerThreadId = ThreadId.make("thread-local-worker");
      yield* config.upsert({
        projectId,
        enabled: true,
        goal: "Surface active remote threads",
        coordinatorThreadId,
      });

      // 6 active unsettled remote threads (should cap at 5 + "(+1 more)") + 2 non-active (settled, completed).
      for (let i = 1; i <= 6; i += 1) {
        yield* remoteThreads.upsertRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make(`thread-active-${i}`),
          remoteEnvironmentLabel: "MacBook",
          title: `Active job ${i}`,
          sourceKind: "delegate_task",
          lastStatus: i % 2 === 0 ? "waiting" : "working",
        });
      }
      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-settled-1"),
        remoteEnvironmentLabel: "MacBook",
        title: "Settled job",
        sourceKind: "human_launch",
        lastStatus: "settled",
      });
      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-completed-1"),
        remoteEnvironmentLabel: "MacBook",
        title: "Completed job",
        sourceKind: "delegate_task",
        lastStatus: "completed",
      });

      const coordinatorCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(coordinatorCtx).toContain("Active remote threads:");
      expect(coordinatorCtx).toContain("MacBook (env-macbook)");
      expect(coordinatorCtx).toContain("(+1 more)");
      expect(coordinatorCtx).not.toContain("thread-settled-1");
      expect(coordinatorCtx).not.toContain("thread-completed-1");

      const workerCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: workerThreadId,
      });
      expect(workerCtx).not.toContain("Active remote threads:");
    }).pipe(Effect.provide(makeTestLayer("context-builder"))),
);
