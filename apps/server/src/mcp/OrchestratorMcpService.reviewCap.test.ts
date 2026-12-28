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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { describe, expect } from "vite-plus/test";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectBoardService from "../projectHub/ProjectBoardService.ts";
import * as ProjectHubLayer from "../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe("2026-12-03T12:00:00.000Z");
const localEnvId = EnvironmentId.make("env-review-cap-local");
const remoteEnvId = EnvironmentId.make("env-review-cap-remote");
const hubProjectId = ProjectId.make("proj-review-cap-hub");
const plainProjectId = ProjectId.make("proj-review-cap-plain");
const parentThreadId = ThreadId.make("thread-review-cap-parent");
const childThreadId = ThreadId.make("thread-review-cap-child");
const activeRunId = RunId.make("run-review-cap-active");
const rootNodeId = NodeId.make("node-review-cap-root");
const subagentNodeId = NodeId.make("node-review-cap-subagent");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const makeScope = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: localEnvId,
  requestNamespace: "provider-session-review-cap",
  thread: {
    threadId,
    providerSessionId: "provider-session-review-cap",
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
  checkedAt: "2026-12-03T12:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: null,
    },
  ],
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

describe("OrchestratorMcpService review round circuit breaker", () => {
  it.effect(
    "enforces Hub maxRounds on delegateTask(role: review), injects final-round banner, skips replay double-count, and unlocks via grantReviewRound",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-review-cap-" });
          const dispatchedTasks = yield* Ref.make<ReadonlyArray<string>>([]);
          const seenCommandIds = new Set<string>();
          let hasDelegated = false;

          const subagent = makeSubagent(hubProjectId);
          const hubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(NodeCrypto.layer),
          );

          const deps = Layer.mergeAll(
            hubLayer,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-cap-test-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: (commandId) => Effect.succeed(seenCommandIds.has(commandId)),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? makeParentProjection(hubProjectId, hasDelegated ? [subagent] : [])
                    : makeChildProjection(hubProjectId),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  const req = command as { readonly commandId: string; readonly task: string };
                  seenCommandIds.add(req.commandId);
                  hasDelegated = true;
                  yield* Ref.update(dispatchedTasks, (items) => [...items, req.task]);
                  return {
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: req.commandId,
                        event: { type: "subagent.updated", payload: subagent },
                      },
                    ],
                  } as never;
                }),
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
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          const layer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps));

          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

            yield* hub.enable({
              projectId: hubProjectId,
              goal: "Test review cap",
              createCoordinatorThread: false,
            });
            const createdTask = yield* board.createTask({
              projectId: hubProjectId,
              title: "Ship lean review cap",
            });
            const task = yield* board.updateTask({
              projectId: hubProjectId,
              taskId: createdTask.id,
              linkedBranch: "t3/t133-lean-review-cap",
            });

            const scope = makeScope(parentThreadId);

            // R1: allowed, injects Full Review banner, syncs Board reviewRound to 1.
            yield* mcp.delegateTask(scope, {
              title: `Review #${task.seq} (R1)`,
              task: "Review initial implementation.",
              role: "review",
              mode: "async",
              clientRequestId: "rev-r1",
            });
            expect((yield* board.getTask(hubProjectId, task.id)).reviewRound).toBe(1);
            const afterR1 = yield* Ref.get(dispatchedTasks);
            expect(afterR1).toHaveLength(1);
            expect(afterR1[0]).toContain("[Project Hub Review - Round 1/2 (Full Review):");
            expect(afterR1[0]).not.toContain("Final Round");

            // Replay of already-accepted R1 must NOT consume R2.
            yield* mcp.delegateTask(scope, {
              title: `Review #${task.seq} (R1)`,
              task: "Review initial implementation.",
              role: "review",
              mode: "async",
              clientRequestId: "rev-r1",
            });
            expect((yield* board.getTask(hubProjectId, task.id)).reviewRound).toBe(1);

            // R2: allowed (final round under default maxRounds = 2), injects final-round banner.
            yield* mcp.delegateTask(scope, {
              title: `Review #${task.seq} (R2)`,
              task: "Verify R1 fixes.",
              role: "review",
              mode: "async",
              clientRequestId: "rev-r2",
            });
            expect((yield* board.getTask(hubProjectId, task.id)).reviewRound).toBe(2);
            const afterR2 = yield* Ref.get(dispatchedTasks);
            expect(afterR2[2]).toContain(
              "[Project Hub Review - Final Round R2/2 (Blocker Verification Only):",
            );

            // R3: rejected with ReviewRoundCapExceeded.
            const capError = yield* mcp
              .delegateTask(scope, {
                title: `Review #${task.seq} (R3)`,
                task: "Another pass.",
                role: "review",
                mode: "async",
                clientRequestId: "rev-r3",
              })
              .pipe(Effect.flip);
            expect(capError.code).toBe("review_round_cap_exceeded");
            expect(capError.message).toContain("ReviewRoundCapExceeded: 2/2 review rounds used");

            // Non-review implementation delegations are unaffected by the review cap.
            yield* mcp.delegateTask(scope, {
              title: `Fix #${task.seq} P2`,
              task: "Apply narrow P2 fix.",
              role: "implementation",
              mode: "async",
              clientRequestId: "impl-1",
            });

            // Human grants +1 round via ProjectHubService.grantReviewRound -> unlocks R3 with R3/3 banner.
            yield* hub.grantReviewRound({ projectId: hubProjectId, taskId: task.id, rounds: 1 });
            yield* mcp.delegateTask(scope, {
              title: `Review #${task.seq} (R3)`,
              task: "Verify blocker fix after grant.",
              role: "review",
              mode: "async",
              clientRequestId: "rev-r3-unlocked",
            });
            expect((yield* board.getTask(hubProjectId, task.id)).reviewRound).toBe(3);
            const afterR3 = yield* Ref.get(dispatchedTasks);
            expect(afterR3[afterR3.length - 1]).toContain(
              "[Project Hub Review - Final Round R3/3 (Blocker Verification Only):",
            );
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("leaves non-Hub threads unaffected across unlimited review dispatches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-nonhub-" });
        const dispatchedTasks = yield* Ref.make<ReadonlyArray<string>>([]);
        let hasDelegated = false;
        const subagent = makeSubagent(plainProjectId);

        const deps = Layer.mergeAll(
          ProjectHubLayer.layerTest(rootDir).pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(NodeCrypto.layer),
          ),
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-cap-plain-test-" }).pipe(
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
                  ? makeParentProjection(plainProjectId, hasDelegated ? [subagent] : [])
                  : makeChildProjection(plainProjectId),
              ),
            dispatch: (command) =>
              Effect.gen(function* () {
                const req = command as { readonly commandId: string; readonly task: string };
                hasDelegated = true;
                yield* Ref.update(dispatchedTasks, (items) => [...items, req.task]);
                return {
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: req.commandId,
                      event: { type: "subagent.updated", payload: subagent },
                    },
                  ],
                } as never;
              }),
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
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        const layer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps));
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const scope = makeScope(parentThreadId);
          for (const round of [1, 2, 3]) {
            yield* mcp.delegateTask(scope, {
              title: `Review PR #77 (R${round})`,
              task: `Check PR #77 round ${round}`,
              role: "review",
              mode: "async",
              clientRequestId: `plain-r${round}`,
            });
          }
          const tasks = yield* Ref.get(dispatchedTasks);
          expect(tasks).toHaveLength(3);
          for (const taskText of tasks) {
            expect(taskText).not.toContain("[Project Hub Review -");
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect(
    "enforces review cap on remote delegateTask, skips retry double-count at cap, and does not charge remote worktree rejections",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-remote-cap-" });
          const remoteTasks = yield* Ref.make<ReadonlyArray<string>>([]);
          const seenRemoteReceipts = new Set<string>();
          const remoteSubagent = makeSubagent(hubProjectId, true);

          const deps = Layer.mergeAll(
            ProjectHubLayer.layerTest(rootDir).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(NodeCrypto.layer),
            ),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-cap-remote-test-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: (commandId) => Effect.succeed(seenRemoteReceipts.has(commandId)),
              getThreadRecords: () =>
                Effect.succeed(makeParentProjection(hubProjectId, [remoteSubagent])),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (scope, input) => {
                if (input.isolation === "worktree") {
                  return Effect.fail({
                    _tag: "OrchestratorMcpFailure",
                    code: "invalid_request",
                    message: "Remote worktree isolation is unsupported.",
                  } as never);
                }
                if (input.clientRequestId !== undefined) {
                  seenRemoteReceipts.add(
                    `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(input.clientRequestId)}`,
                  );
                }
                return Ref.update(remoteTasks, (items) => [...items, input.task]).pipe(
                  Effect.as({ taskId: subagentNodeId }),
                );
              },
            }),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          const layer = OrchestratorMcpService.layer.pipe(Layer.provideMerge(deps));
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* hub.enable({
              projectId: hubProjectId,
              goal: "Remote review cap",
              createCoordinatorThread: false,
            });
            const scope = makeScope(parentThreadId);

            // Unsupported remote worktree call must fail without consuming R1.
            const worktreeErr = yield* mcp
              .delegateTask(scope, {
                title: "Review PR #501 (R1)",
                task: "Remote worktree attempt",
                role: "review",
                isolation: "worktree",
                target: { environmentId: remoteEnvId },
                mode: "async",
              })
              .pipe(Effect.flip);
            expect(worktreeErr.code).toBe("invalid_request");

            yield* mcp.delegateTask(scope, {
              title: "Review PR #501 (R1)",
              task: "Remote review round 1",
              role: "review",
              target: { environmentId: remoteEnvId },
              mode: "async",
              clientRequestId: "remote-r1",
            });
            yield* mcp.delegateTask(scope, {
              title: "Review PR #501 (R2)",
              task: "Remote review round 2",
              role: "review",
              target: { environmentId: remoteEnvId },
              mode: "async",
              clientRequestId: "remote-r2",
            });

            // Retrying already-accepted remote R2 at cap replays cleanly without cap error.
            yield* mcp.delegateTask(scope, {
              title: "Review PR #501 (R2)",
              task: "Remote review round 2",
              role: "review",
              target: { environmentId: remoteEnvId },
              mode: "async",
              clientRequestId: "remote-r2",
            });

            // A fresh R3 call is still rejected at cap (2/2).
            const err = yield* mcp
              .delegateTask(scope, {
                title: "Review PR #501 (R3)",
                task: "Remote review round 3",
                role: "review",
                target: { environmentId: remoteEnvId },
                mode: "async",
                clientRequestId: "remote-r3",
              })
              .pipe(Effect.flip);

            expect(err.code).toBe("review_round_cap_exceeded");
            const sent = yield* Ref.get(remoteTasks);
            expect(sent).toHaveLength(3);
            expect(sent[0]).toContain("[Project Hub Review - Round 1/2 (Full Review):");
            expect(sent[1]).toContain(
              "[Project Hub Review - Final Round R2/2 (Blocker Verification Only):",
            );
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
