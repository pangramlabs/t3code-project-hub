import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectBoardService from "../projectHub/ProjectBoardService.ts";
import * as ProjectContextBuilder from "../projectHub/ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubLayer from "../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe("2026-12-30T19:00:00.000Z");
const localEnvId = EnvironmentId.make("env-review-cap-reg-local");
const remoteEnvId = EnvironmentId.make("env-review-cap-reg-remote");
const hubProjectId = ProjectId.make("proj-review-cap-reg-hub");
const parentThreadId = ThreadId.make("thread-review-cap-reg-parent");
const childThreadId = ThreadId.make("thread-review-cap-reg-child");
const activeRunId = RunId.make("run-review-cap-reg-active");
const rootNodeId = NodeId.make("node-review-cap-reg-root");
const subagentNodeId = NodeId.make("node-review-cap-reg-subagent");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const makeScope = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: localEnvId,
  requestNamespace: "provider-session-review-cap-reg",
  thread: {
    threadId,
    providerSessionId: "provider-session-review-cap-reg",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeProvider = (): ServerProvider => ({
  instanceId: codexInstanceId,
  driver: codexDriver,
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-30T19:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const makeParentProjection = (
  projectId: ProjectId,
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: parentThreadId,
      projectId,
      title: "Coordinator",
      createdBy: "user",
      creationSource: "ui",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: parentThreadId,
      },
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: codexInstanceId,
      createdAt: now,
      updatedAt: now,
    },
    runs: [
      {
        id: activeRunId,
        threadId: parentThreadId,
        ordinal: 1,
        status: "running",
        rootNodeId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        interactionMode: "default",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        errorMessage: null,
      } as never,
    ],
    subagents,
    messages: [],
    turnItems: [],
    contextTransfers: [],
    runtimeRequests: [],
    providerThreads: [],
    checkpoints: [],
    pendingRequests: [],
    activities: [],
    planSnapshots: [],
    usage: null,
    usageTotals: null,
  }) as unknown as OrchestrationV2ThreadProjection;

const makeChildProjection = (projectId: ProjectId): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: childThreadId,
      projectId,
      title: "Review child",
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId,
        relationshipToParent: "delegated_task",
        rootThreadId: parentThreadId,
      },
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: codexInstanceId,
      createdAt: now,
      updatedAt: now,
    },
    runs: [],
    subagents: [],
    messages: [],
    turnItems: [],
    contextTransfers: [],
    runtimeRequests: [],
    providerThreads: [],
    checkpoints: [],
    pendingRequests: [],
    activities: [],
    planSnapshots: [],
    usage: null,
    usageTotals: null,
  }) as unknown as OrchestrationV2ThreadProjection;

const makeSubagent = (projectId: ProjectId, remote = false): OrchestrationV2Subagent =>
  ({
    id: subagentNodeId,
    threadId: parentThreadId,
    runId: activeRunId,
    parentNodeId: rootNodeId,
    origin: "app_owned",
    status: "running",
    label: "Review child",
    childThreadId: remote ? null : childThreadId,
    childProjectId: projectId,
    ...(remote
      ? {
          remoteChild: {
            environmentId: remoteEnvId,
            threadId: childThreadId,
            projectId,
            status: "running",
          },
        }
      : {}),
    createdAt: now,
    updatedAt: now,
  }) as unknown as OrchestrationV2Subagent;

/* oxlint-disable t3code/no-mock-soup-in-tests -- Exercises the real ProjectHubLayer SQLite services and OrchestratorMcpService review-cap wiring while deterministically injecting dispatch/remote-delegation outcomes without booting provider runtimes. */
const makeReviewCapTestLayer = (options: {
  readonly rootDir: string;
  readonly prefix: string;
  readonly dispatchedTasks?: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstLocalDispatch?: boolean;
  readonly failFirstRemoteDelegate?: boolean;
}) => {
  let failLocal = options.failFirstLocalDispatch === true;
  let failRemote = options.failFirstRemoteDelegate === true;
  let hasDelegated = false;
  const localSubagent = makeSubagent(hubProjectId);
  const remoteSubagent = makeSubagent(hubProjectId, true);

  const hubLayer = ProjectHubLayer.layerTest(options.rootDir).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  const deps = Layer.mergeAll(
    hubLayer,
    ServerConfig.layerTest(process.cwd(), { prefix: options.prefix }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeSqliteClient.layer({ filename: ":memory:" }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      hasReceipt: () => Effect.succeed(false),
      assertProviderInstanceEnabled: () => Effect.void,
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
      getThreadRecords: (threadId) =>
        Effect.succeed(
          threadId === parentThreadId
            ? makeParentProjection(
                hubProjectId,
                hasDelegated ? [localSubagent, remoteSubagent] : [],
              )
            : makeChildProjection(hubProjectId),
        ),
      dispatch: (command) => {
        if (failLocal) {
          failLocal = false;
          return Effect.fail(new Error("transient dispatch failure") as never);
        }
        return Effect.gen(function* () {
          const req = command as { readonly commandId: string; readonly task: string };
          hasDelegated = true;
          if (options.dispatchedTasks !== undefined) {
            yield* Ref.update(options.dispatchedTasks, (items) => [...items, req.task]);
          }
          return {
            sequence: 1,
            storedEvents: [
              {
                sequence: 1,
                commandId: req.commandId,
                event: { type: "subagent.updated", payload: localSubagent },
              },
            ],
          } as never;
        });
      },
    }),
    ServerSettings.layerTest(),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([makeProvider()]),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([codexInstanceId]),
    }),
    Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({
      delegate: () => {
        if (failRemote) {
          failRemote = false;
          return Effect.fail({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: "remote peer unreachable",
          } as never);
        }
        hasDelegated = true;
        return Effect.succeed({ taskId: subagentNodeId });
      },
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  );

  return OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps));
};
/* oxlint-enable t3code/no-mock-soup-in-tests */

describe("OrchestratorMcpService review round cap regressions (#337)", () => {
  it.effect(
    "does not double-count manual update_task(reviewRound) or complete_task(reviewRound) before delegate_task(role: review)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-revcap-double-" });
          const dispatchedTasks = yield* Ref.make<ReadonlyArray<string>>([]);
          const layer = makeReviewCapTestLayer({
            rootDir,
            prefix: "t3-revcap-double-",
            dispatchedTasks,
          });

          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

            yield* hub.enable({
              projectId: hubProjectId,
              goal: "Test no double count",
              createCoordinatorThread: false,
            });
            yield* config.updateExisting({
              projectId: hubProjectId,
              coordinatorThreadId: parentThreadId,
            });
            const created = yield* board.createTask({
              projectId: hubProjectId,
              title: "Fix canvas stability",
            });
            const workerThreadId = ThreadId.make("thread-worker-double-count");
            const claimed = yield* board.claimTask({
              projectId: hubProjectId,
              taskId: created.id,
              claimedByThreadId: workerThreadId,
            });
            const delivered = yield* board.completeTask({
              projectId: hubProjectId,
              taskId: created.id,
              leaseToken: claimed!.leaseToken,
              linkedBranch: "t3/t385-canvas-stability",
              headSha: "aaaa111",
              actorThreadId: workerThreadId,
              actorEnvironmentId: localEnvId,
            });

            // Coordinator manually sets reviewRound: 1 right before R1 (Dec 26 & Dec 30 repro).
            yield* board.updateTask({
              projectId: hubProjectId,
              taskId: created.id,
              reviewRound: 1,
              force: true,
            });

            const scope = makeScope(parentThreadId);
            yield* mcp.delegateTask(scope, {
              title: `Review Board Task #${created.seq} (R1)`,
              task: `Perform R1 review of Board task **#${created.seq}**.`,
              role: "review",
              mode: "async",
              clientRequestId: "dc-r1",
            });
            expect((yield* board.getTask(hubProjectId, created.id)).reviewRound).toBe(1);
            const afterR1 = yield* Ref.get(dispatchedTasks);
            expect(afterR1[0]).toContain("[Project Hub Review - Round 1/2 (Full Review):");

            // Fixer records updated headSha with reviewRound: 2 right before R2 (Dec 18 repro).
            yield* board.completeTask({
              projectId: hubProjectId,
              taskId: created.id,
              deliveryId: delivered.task.review!.deliveryId,
              headSha: "bbbb222",
              reviewRound: 2,
              actorThreadId: workerThreadId,
              actorEnvironmentId: localEnvId,
            });

            yield* mcp.delegateTask(scope, {
              title: `Review Board Task #${created.seq} (R2)`,
              task: `Perform R2 blocker verification of Board task **#${created.seq}**.`,
              role: "review",
              mode: "async",
              clientRequestId: "dc-r2",
            });
            expect((yield* board.getTask(hubProjectId, created.id)).reviewRound).toBe(2);
            const afterR2 = yield* Ref.get(dispatchedTasks);
            expect(afterR2[1]).toContain(
              "[Project Hub Review - Final Round R2/2 (Blocker Verification Only):",
            );

            // R3 is still blocked at 2/2, and update_task(reviewRound: 0) cannot bypass the cap.
            yield* board.updateTask({
              projectId: hubProjectId,
              taskId: created.id,
              reviewRound: 0,
              force: true,
            });
            expect((yield* board.getTask(hubProjectId, created.id)).reviewRound).toBe(2);
            const capErr = yield* mcp
              .delegateTask(scope, {
                title: `Review Board Task #${created.seq} (R3)`,
                task: `Third review of Board task #${created.seq}.`,
                role: "review",
                mode: "async",
                clientRequestId: "dc-r3",
              })
              .pipe(Effect.flip);
            expect(capErr.code).toBe("review_round_cap_exceeded");

            // Coordinator Review Policy explicitly instructs automatic reviewRound tracking.
            const ctx = yield* contextBuilder.buildTurnContext({
              projectId: hubProjectId,
              threadId: parentThreadId,
            });
            expect(ctx).toContain(
              '`delegate_task(role: "review")` tracks `reviewRound` on Board tasks automatically',
            );
            expect(ctx).toContain("do not manually bump `reviewRound` before delegating a review");
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "refunds consumed review rounds when local dispatch or remote delegation fails synchronously",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-revcap-refund-" });
          const layer = makeReviewCapTestLayer({
            rootDir,
            prefix: "t3-revcap-refund-",
            failFirstLocalDispatch: true,
            failFirstRemoteDelegate: true,
          });

          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

            yield* hub.enable({
              projectId: hubProjectId,
              goal: "Test refund on synchronous dispatch failure",
              createCoordinatorThread: false,
            });
            const localTask = yield* board.createTask({
              projectId: hubProjectId,
              title: "Local dispatch retry",
            });
            const remoteTask = yield* board.createTask({
              projectId: hubProjectId,
              title: "Remote delegation retry",
            });

            const scope = makeScope(parentThreadId);

            // Failed local dispatch must refund so retry still consumes Round 1 (not Round 2).
            const localFail = yield* mcp
              .delegateTask(scope, {
                title: `Review Board Task #${localTask.seq} (R1)`,
                task: `Review Board Task #${localTask.seq}.`,
                role: "review",
                mode: "async",
                clientRequestId: "local-fail-1",
              })
              .pipe(Effect.flip);
            expect(localFail.code).toBe("orchestration_error");
            expect((yield* board.getTask(hubProjectId, localTask.id)).reviewRound).toBe(0);

            yield* mcp.delegateTask(scope, {
              title: `Review Board Task #${localTask.seq} (R1)`,
              task: `Review Board Task #${localTask.seq}.`,
              role: "review",
              mode: "async",
              clientRequestId: "local-retry-1",
            });
            expect((yield* board.getTask(hubProjectId, localTask.id)).reviewRound).toBe(1);

            // Failed remote delegate must refund so retry still consumes Round 1 (not Round 2).
            const remoteFail = yield* mcp
              .delegateTask(scope, {
                title: `Review Board Task #${remoteTask.seq} (R1)`,
                task: `Review Board Task #${remoteTask.seq}.`,
                role: "review",
                target: { environmentId: remoteEnvId },
                mode: "async",
                clientRequestId: "remote-fail-1",
              })
              .pipe(Effect.flip);
            expect(remoteFail.code).toBe("orchestration_error");
            expect((yield* board.getTask(hubProjectId, remoteTask.id)).reviewRound).toBe(0);

            yield* mcp.delegateTask(scope, {
              title: `Review Board Task #${remoteTask.seq} (R1)`,
              task: `Review Board Task #${remoteTask.seq}.`,
              role: "review",
              target: { environmentId: remoteEnvId },
              mode: "async",
              clientRequestId: "remote-retry-1",
            });
            expect((yield* board.getTask(hubProjectId, remoteTask.id)).reviewRound).toBe(1);

            // grantReviewRound does not inflate dispatchedCount from manual task reviewRound.
            const manualTask = yield* board.createTask({
              projectId: hubProjectId,
              title: "Manual reviewRound task",
            });
            yield* board.updateTask({
              projectId: hubProjectId,
              taskId: manualTask.id,
              reviewRound: 2,
              force: true,
            });
            const grant = yield* hub.grantReviewRound({
              projectId: hubProjectId,
              taskId: manualTask.id,
              rounds: 1,
            });
            expect(grant.dispatchedCount).toBe(0);
            expect(grant.effectiveCap).toBe(3);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
