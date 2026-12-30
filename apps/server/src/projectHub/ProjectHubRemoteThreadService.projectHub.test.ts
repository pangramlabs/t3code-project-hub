import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  MAX_REMOTE_THREAD_LABEL_CHARS,
  MAX_REMOTE_THREAD_ROUTING_ID_CHARS,
  MAX_REMOTE_THREAD_TITLE_CHARS,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_MAX_BYTES,
  ProjectHubRegisterRemoteThreadInput,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
  "owner-fenced delegation updates preserve ~200-char IDs untruncated and prevent older follow-up A from clobbering newer follow-up B",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-owner-fence");
      yield* config.upsert({ projectId, enabled: true, goal: "Owner fencing" });

      const remoteThreadId = ThreadId.make("thread-shared-remote");
      // Realistic ~200-char Coordinator follow-up IDs sharing a 170-char prefix.
      const sharedPrefix = `node:command:remote-followup:${"a".repeat(141)}:`;
      const taskIdA = `${sharedPrefix}followup-A-0001`;
      const taskIdB = `${sharedPrefix}followup-B-0002`;
      expect(taskIdA.length).toBeGreaterThan(180);
      expect(taskIdB.length).toBeGreaterThan(180);

      // Delegation A starts on the shared remote thread.
      const rowA = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Shared remote worker",
        sourceKind: "delegate_task",
        delegatedTaskId: taskIdA,
        lastStatus: "working",
      });
      expect(rowA.delegatedTaskId).toBe(taskIdA);

      // Follow-up B takes ownership of the same remote thread.
      const rowB = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Shared remote worker",
        sourceKind: "delegate_task",
        delegatedTaskId: taskIdB,
        lastStatus: "working",
      });
      expect(rowB.delegatedTaskId).toBe(taskIdB);
      expect(rowB.lastStatus).toBe("working");

      // Stale completion and question sync from A must be ignored because B owns the row.
      const staleComplete = yield* remoteThreads.recordDelegatedThreadStatus({
        projectId,
        localEnvironmentId: LOCAL_ENV,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        delegatedTaskId: taskIdA,
        lastStatus: "completed",
      });
      expect(staleComplete).toBeNull();

      const staleWaiting = yield* remoteThreads.recordDelegatedThreadStatus({
        projectId,
        localEnvironmentId: LOCAL_ENV,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        delegatedTaskId: taskIdA,
        lastStatus: "waiting",
      });
      expect(staleWaiting).toBeNull();

      const current = (yield* remoteThreads.listRemoteThreads(projectId))[0];
      expect(current?.delegatedTaskId).toBe(taskIdB);
      expect(current?.lastStatus).toBe("working");

      // Competing terminal status on the persisted task wins in makeDelegationRemoteThreadTracker.
      const now = yield* DateTime.now;
      const tracker = ProjectHubRemoteThreadService.makeDelegationRemoteThreadTracker(
        Option.some(remoteThreads),
        LOCAL_ENV,
        () =>
          Effect.succeed({
            thread: { id: ThreadId.make("thread-coord"), projectId },
            tasks: [
              {
                id: taskIdB,
                title: "Shared remote worker",
                status: "cancelled",
                result: "User cancelled",
                startedAt: now,
                updatedAt: now,
                remoteChild: {
                  environmentId: REMOTE_ENV,
                  threadId: remoteThreadId,
                  label: "MacBook Pro",
                },
              },
            ],
          }),
      );
      yield* tracker.recordCompletion(
        ThreadId.make("thread-coord"),
        taskIdB,
        "completed",
        "Stale completion text",
      );
      const afterCompetingCancel = (yield* remoteThreads.listRemoteThreads(projectId))[0];
      expect(afterCompetingCancel?.lastStatus).toBe("cancelled");
    }).pipe(Effect.provide(makeTestLayer("owner-fence"))),
);

it.effect(
  "replaying the same delegatedTaskId after completion is idempotent and does not resurrect working status",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-idempotent-retry");
      yield* config.upsert({ projectId, enabled: true, goal: "Idempotent retry" });

      const remoteThreadId = ThreadId.make("thread-retry-1");
      const taskId = "node-delegated-retry-1";

      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Build check",
        sourceKind: "delegate_task",
        delegatedTaskId: taskId,
        lastStatus: "working",
      });
      const completed = yield* remoteThreads.recordDelegatedThreadStatus({
        projectId,
        localEnvironmentId: LOCAL_ENV,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        delegatedTaskId: taskId,
        lastStatus: "completed",
      });
      expect(completed?.lastStatus).toBe("completed");

      // Re-upserting the exact same delegatedTaskId (e.g. clientRequestId retry) must NOT reset to working.
      const replayed = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Build check",
        sourceKind: "delegate_task",
        delegatedTaskId: taskId,
        lastStatus: "working",
      });
      expect(replayed.lastStatus).toBe("completed");
      expect(replayed.updatedAt).toBe(completed?.updatedAt);

      // A genuinely new follow-up delegatedTaskId DOES reopen the row to working.
      const followUp = yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Build check",
        sourceKind: "delegate_task",
        delegatedTaskId: "node-delegated-retry-2",
        lastStatus: "working",
      });
      expect(followUp.lastStatus).toBe("working");
      expect(followUp.delegatedTaskId).toBe("node-delegated-retry-2");
    }).pipe(Effect.provide(makeTestLayer("idempotent-retry"))),
);

it.effect(
  "recordDelegatedThreadStatus backfills a missing row on restart/upgrade for enabled Hubs only",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-backfill");
      yield* config.upsert({ projectId, enabled: true, goal: "Backfill missing row" });

      const backfilled = yield* remoteThreads.recordDelegatedThreadStatus({
        projectId,
        localEnvironmentId: LOCAL_ENV,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-pre-v33"),
        remoteEnvironmentLabel: "MacBook Pro",
        title: "Mid-flight task",
        sourceThreadId: ThreadId.make("thread-coord"),
        delegatedTaskId: "node-pre-v33",
        lastStatus: "completed",
      });
      expect(backfilled).toMatchObject({
        remoteThreadId: ThreadId.make("thread-pre-v33"),
        sourceKind: "delegate_task",
        delegatedTaskId: "node-pre-v33",
        lastStatus: "completed",
      });

      const nonHub = yield* remoteThreads.recordDelegatedThreadStatus({
        projectId: ProjectId.make("project-disabled"),
        localEnvironmentId: LOCAL_ENV,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: ThreadId.make("thread-nonhub"),
        delegatedTaskId: "node-nonhub",
        lastStatus: "completed",
      });
      expect(nonHub).toBeNull();
    }).pipe(Effect.provide(makeTestLayer("backfill"))),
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
  "registerRemoteThread protects server-owned metadata on conflict, validates routing IDs, and snapshots stay <= 8192 UTF-8 bytes",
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

      // Schema rejects control characters and oversized routing IDs.
      const decodeRegister = Schema.decodeUnknownExit(ProjectHubRegisterRemoteThreadInput);
      expect(
        Exit.isFailure(
          decodeRegister({
            projectId: "project-rpc-snapshot",
            remoteEnvironmentId: "env-bad\nid",
            remoteThreadId: "thread-1",
          }),
        ),
      ).toBe(true);
      expect(
        Exit.isFailure(
          decodeRegister({
            projectId: "project-rpc-snapshot",
            remoteEnvironmentId: "env-mac",
            remoteThreadId: "t".repeat(MAX_REMOTE_THREAD_ROUTING_ID_CHARS + 1),
          }),
        ),
      ).toBe(true);

      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;

      const projectId = ProjectId.make("project-rpc-snapshot");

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
      const boardTask = yield* board.createTask({ projectId, title: "Tracked board task" });

      // Local environment ID, control chars, oversized routing IDs, and overlong labels/titles are rejected.
      for (const badInput of [
        {
          projectId,
          remoteEnvironmentId: LOCAL_ENV,
          remoteThreadId: ThreadId.make("thread-local"),
        },
        {
          projectId,
          remoteEnvironmentId: EnvironmentId.make("env-ctrl\x00bad"),
          remoteThreadId: ThreadId.make("thread-ctrl"),
        },
        {
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("t".repeat(MAX_REMOTE_THREAD_ROUTING_ID_CHARS + 1)),
        },
        {
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-proj-ctrl"),
          remoteProjectId: ProjectId.make("proj\nbad"),
        },
        {
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-overlong"),
          remoteEnvironmentLabel: "a".repeat(MAX_REMOTE_THREAD_LABEL_CHARS + 1),
        },
        {
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make("thread-overlong-title"),
          title: "b".repeat(MAX_REMOTE_THREAD_TITLE_CHARS + 1),
        },
      ]) {
        const res = yield* hub.registerRemoteThread(badInput).pipe(Effect.result);
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure._tag).toBe("ProjectHubValidationError");
        }
      }

      // Calling registerRemoteThread on an existing settled/server-tracked row must NOT overwrite
      // sourceKind, delegatedTaskId, boardTaskId, lastStatus, settledAt, or non-empty title,
      // while backfilling empty remoteEnvironmentLabel / remoteProjectId.
      const existingServerThread = ThreadId.make("thread-server-owned");
      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: existingServerThread,
        remoteEnvironmentLabel: "",
        title: "Server-owned title",
        sourceKind: "delegate_task",
        sourceThreadId: ThreadId.make("thread-coord"),
        delegatedTaskId: "node-server-owned-1",
        boardTaskId: boardTask.id,
        lastStatus: "settled",
      });
      const beforeClientRegister = (yield* remoteThreads.listRemoteThreads(projectId))[0]!;

      const afterClientRegister = yield* hub.registerRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: existingServerThread,
        remoteProjectId: ProjectId.make("project-remote-backfill"),
        remoteEnvironmentLabel: "Backfilled MacBook",
        title: "Client attempted overwrite",
      });
      expect(afterClientRegister).toMatchObject({
        sourceKind: "delegate_task",
        sourceThreadId: ThreadId.make("thread-coord"),
        delegatedTaskId: "node-server-owned-1",
        boardTaskId: boardTask.id,
        lastStatus: "settled",
        settledAt: beforeClientRegister.settledAt,
        title: "Server-owned title",
        remoteEnvironmentLabel: "Backfilled MacBook",
        remoteProjectId: ProjectId.make("project-remote-backfill"),
      });

      // Reactive watchSnapshot receives updates on register and settle.
      const snapshotFiber = yield* hub
        .watchSnapshot(projectId)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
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

      // Insert 50+ populated rows (mix of settled and active) and verify <= 8192 UTF-8 byte budget,
      // <= 50 row ceiling, complete rows, and priority order (unsettled before settled).
      for (let i = 0; i < 55; i += 1) {
        const tid = ThreadId.make(`thread-bulk-${String(i).padStart(2, "0")}`);
        yield* remoteThreads.upsertRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: tid,
          remoteEnvironmentLabel: "Ben MacBook Pro",
          title: `Worker ${i} — running multi-machine build verification`,
          sourceKind: "delegate_task",
          lastStatus: i < 5 ? "settled" : "working",
        });
      }

      const cappedSnapshot = yield* hub.getSnapshot(projectId);
      const snapshotRows = cappedSnapshot.remoteThreads ?? [];
      expect(cappedSnapshot.supportsRemoteThreads).toBe(true);
      expect(snapshotRows.length).toBeGreaterThan(0);
      expect(snapshotRows.length).toBeLessThanOrEqual(PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT);
      expect(Buffer.byteLength(JSON.stringify(snapshotRows), "utf8")).toBeLessThanOrEqual(
        PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_MAX_BYTES,
      );
      // Every returned row in the top slice is unsettled (active rows outrank settled ones).
      expect(snapshotRows.every((row) => row.settledAt === null)).toBe(true);
    }).pipe(Effect.provide(makeTestLayer("rpc-snapshot"))),
);

it.effect(
  "ProjectContextBuilder surfaces active unsettled remote threads directly from SQL even behind 55 newer completed rows",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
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

      // 1 older active working thread followed by 55 newer completed unsettled rows.
      const activeThreadId = ThreadId.make("thread-active-older");
      yield* remoteThreads.upsertRemoteThread({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: activeThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Long-running iOS build",
        sourceKind: "delegate_task",
        lastStatus: "working",
      });
      yield* db.sql`
        UPDATE hub_remote_threads
        SET updated_at = '2026-12-01T00:00:00.000Z'
        WHERE project_id = ${projectId} AND remote_thread_id = ${activeThreadId}
      `;

      for (let i = 1; i <= 55; i += 1) {
        yield* remoteThreads.upsertRemoteThread({
          projectId,
          remoteEnvironmentId: REMOTE_ENV,
          remoteThreadId: ThreadId.make(`thread-completed-${String(i).padStart(2, "0")}`),
          remoteEnvironmentLabel: "MacBook",
          title: `Completed job ${i}`,
          sourceKind: "delegate_task",
          lastStatus: "completed",
        });
      }

      // Plus 5 more active unsettled rows (total 6 active -> capped at 5 + "(+1 more)").
      for (let i = 1; i <= 5; i += 1) {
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

      // Ensure the single older active row is still returned when only 1 active + 55 newer completed exist
      // by querying listActiveRemoteThreads directly, and verify Coordinator cap of 5 + "(+1 more)".
      const activeList = yield* remoteThreads.listActiveRemoteThreads(projectId);
      expect(activeList.map((r) => r.remoteThreadId)).toContain(activeThreadId);
      expect(activeList).toHaveLength(6);

      const coordinatorCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(coordinatorCtx).toContain("Active remote threads:");
      expect(coordinatorCtx).toContain("MacBook (env-macbook)");
      expect(coordinatorCtx).toContain("(+1 more)");
      expect(coordinatorCtx).not.toContain("thread-completed-55");

      // Also prove that when ONLY the 1 older active worker exists behind 55 newer completed rows,
      // the Coordinator still sees it!
      yield* db.sql`
        DELETE FROM hub_remote_threads
        WHERE project_id = ${projectId} AND remote_thread_id LIKE 'thread-active-%' AND remote_thread_id != ${activeThreadId}
      `;
      const singleActiveCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: coordinatorThreadId,
      });
      expect(singleActiveCtx).toContain("Active remote threads:");
      expect(singleActiveCtx).toContain(activeThreadId);

      const workerCtx = yield* contextBuilder.buildTurnContext({
        projectId,
        threadId: workerThreadId,
      });
      expect(workerCtx).not.toContain("Active remote threads:");
    }).pipe(Effect.provide(makeTestLayer("context-builder"))),
);

it.live(
  "replayed recordStart never reclaims ownership from a newer follow-up and backfills missing rows with persisted status",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
      const projectId = ProjectId.make("proj-replay-fence");
      const sourceThreadId = ThreadId.make("thread-coordinator");
      const remoteThreadId = ThreadId.make("thread-mac-replay");
      const taskA = "node:delegated-task:old-a";
      const taskB = "node:delegated-task:new-b";
      yield* config.upsert({ projectId, enabled: true, goal: "Replay fence" });

      const now = yield* DateTime.now;
      const tracker = ProjectHubRemoteThreadService.makeDelegationRemoteThreadTracker(
        Option.some(remoteThreads),
        LOCAL_ENV,
        (_parentThreadId, taskIds) =>
          Effect.succeed({
            thread: { id: sourceThreadId, projectId },
            tasks: taskIds.map((id) => ({
              id,
              title: "Worker A",
              status: id === taskA ? "completed" : "waiting",
              result: id === taskA ? "Done" : null,
              startedAt: now,
              updatedAt: now,
              remoteChild: {
                environmentId: REMOTE_ENV,
                threadId: remoteThreadId,
                label: "MacBook",
              },
            })),
          }),
      );

      // B takes ownership and enters waiting.
      yield* tracker.recordStart({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Worker B",
        sourceThreadId,
        delegatedTaskId: taskB,
        replayed: false,
      });
      yield* tracker.recordWaiting(
        projectId,
        sourceThreadId,
        taskB,
        { environmentId: REMOTE_ENV, threadId: remoteThreadId, label: "MacBook" },
        "Worker B",
      );

      // Replayed start of older completed task A must NOT reclaim ownership or flip to working.
      yield* tracker.recordStart({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Worker A",
        sourceThreadId,
        delegatedTaskId: taskA,
        replayed: true,
      });

      const afterReplay = (yield* remoteThreads.listRemoteThreads(projectId))[0];
      expect(afterReplay?.delegatedTaskId).toBe(taskB);
      expect(afterReplay?.lastStatus).toBe("waiting");

      // On a separate thread with a missing row, a replayed start backfills using A's persisted completed status.
      const missingThreadId = ThreadId.make("thread-mac-missing-replay");
      yield* tracker.recordStart({
        projectId,
        remoteEnvironmentId: REMOTE_ENV,
        remoteThreadId: missingThreadId,
        remoteEnvironmentLabel: "MacBook",
        title: "Worker A",
        sourceThreadId,
        delegatedTaskId: taskA,
        replayed: true,
      });
      const backfilled = (yield* remoteThreads.listRemoteThreads(projectId)).find(
        (r) => r.remoteThreadId === missingThreadId,
      );
      expect(backfilled?.delegatedTaskId).toBe(taskA);
      expect(backfilled?.lastStatus).toBe("completed");
    }).pipe(Effect.provide(makeTestLayer("replay-fence"))),
);

it.live(
  "recordRecovered establishes newest queued follow-up as owner before followers report completion",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const remoteThreads = yield* ProjectHubRemoteThreadService.ProjectHubRemoteThreadService;
      const projectId = ProjectId.make("proj-recovery-order");
      const sourceThreadId = ThreadId.make("thread-coordinator");
      const remoteThreadId = ThreadId.make("thread-mac-recover");
      const taskA = "node:delegated-task:running-a";
      const taskB = "node:delegated-task:queued-b";
      yield* config.upsert({ projectId, enabled: true, goal: "Recovery order" });

      const startedA = yield* DateTime.now;
      const updatedA = DateTime.add(startedA, { seconds: 30 });
      const updatedB = DateTime.add(startedA, { seconds: 10 });

      const tasksById = new Map([
        [
          taskA,
          {
            id: taskA,
            title: "Run A",
            status: "running",
            result: null,
            startedAt: startedA,
            updatedAt: updatedA,
            remoteChild: {
              environmentId: REMOTE_ENV,
              threadId: remoteThreadId,
              label: "MacBook",
            },
          },
        ],
        [
          taskB,
          {
            id: taskB,
            title: "Queued follow-up B",
            status: "pending",
            result: null,
            startedAt: null,
            updatedAt: updatedB,
            remoteChild: {
              environmentId: REMOTE_ENV,
              threadId: remoteThreadId,
              label: "MacBook",
            },
          },
        ],
      ]);

      const tracker = ProjectHubRemoteThreadService.makeDelegationRemoteThreadTracker(
        Option.some(remoteThreads),
        LOCAL_ENV,
        (_parentThreadId, taskIds) =>
          Effect.succeed({
            thread: { id: sourceThreadId, projectId },
            tasks: taskIds
              .map((id) => tasksById.get(id))
              .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined),
          }),
      );

      // Recovery establishes queued B as owner before followers run.
      yield* tracker.recordRecovered(sourceThreadId, [taskA, taskB]);

      // Even if A completes first, the owner fence rejects A and preserves B as working.
      yield* tracker.recordCompletion(sourceThreadId, taskA, "completed", "A finished");

      const row = (yield* remoteThreads.listRemoteThreads(projectId))[0];
      expect(row?.delegatedTaskId).toBe(taskB);
      expect(row?.lastStatus).toBe("working");
    }).pipe(Effect.provide(makeTestLayer("recovery-order"))),
);
