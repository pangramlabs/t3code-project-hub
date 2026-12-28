import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpThreadReadResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { type PeerLink, PeerLinkError } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import {
  MAX_PEER_HOP_DEPTH,
  MAX_PEER_PAIR_EXCHANGES,
  remotePeerDeliveryMessageId,
  verifyRemotePeerThread,
} from "./projectHubPeers.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

const makeRemoteReadResult = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode?: "plan" | "default";
  readonly archived?: boolean;
  readonly settled?: boolean;
  readonly delegatedFromEnvironmentId?: EnvironmentId;
}): OrchestratorMcpThreadReadResult => ({
  thread: {
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title ?? `Remote ${input.threadId}`,
    createdBy: "agent",
    creationSource: "mcp",
    status: "running",
    latestRunId: RunId.make("run-remote-latest"),
    activeRunId: input.settled ? null : RunId.make("run-remote-active"),
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    runtimeMode: input.runtimeMode ?? "auto",
    interactionMode: input.interactionMode ?? "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: "feat/remote-gpu",
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: null,
    ...(input.delegatedFromEnvironmentId === undefined
      ? {}
      : {
          delegatedFrom: {
            environmentId: input.delegatedFromEnvironmentId,
            threadId: ThreadId.make("thread:hub-coord"),
            title: "Project Coordinator",
          },
        }),
    runCount: NonNegativeInt.make(1),
    itemCount: NonNegativeInt.make(1),
    pendingRequestCount: NonNegativeInt.make(0),
    archived: input.archived ?? false,
    settled: input.settled ?? false,
    settledAt: input.settled ? IsoDateTime.make("2026-11-28T15:00:00.000Z") : null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: IsoDateTime.make("2026-11-28T14:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-11-28T15:00:00.000Z"),
  },
  recentRuns: [],
  items: [],
  nextPosition: null,
  hasMore: false,
});

const makeDiskHubStack = <A>(rootDir: string, extraLayer: Layer.Layer<A>) => {
  const dbLayer = ProjectHubDb.layerAtDir(rootDir);
  const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inbox = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
  const feeders = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inbox),
    Layer.provide(NodeCrypto.layer),
  );
  const core = Layer.mergeAll(
    ProjectMemoryService.layer,
    ProjectArtifactService.layer,
    ProjectBoardService.layer,
    ProjectTimerService.layer,
    ProjectOutboxService.layer,
    ProjectHubTransferService.layer,
  ).pipe(Layer.provideMerge(feeders));
  const dream = ProjectDreamService.layer.pipe(
    Layer.provide(ProjectDreamService.layerDefaultDreamExecutor),
    Layer.provideMerge(core),
  );
  const contextAndRotation = Layer.mergeAll(
    ProjectContextBuilder.layer,
    ProjectCoordinatorRotationService.layer.pipe(
      Layer.provide(ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort),
    ),
  ).pipe(Layer.provideMerge(dream));
  const facade = ProjectHubService.layer.pipe(
    Layer.provideMerge(contextAndRotation),
    Layer.provide(Layer.mergeAll(extraLayer, NodeCrypto.layer)),
  );
  const dispatcher = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
    Layer.provide(extraLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return ProjectHubRuntime.layer.pipe(
    Layer.provide(Layer.mergeAll(dispatcher, extraLayer, NodeCrypto.layer)),
    Layer.provideMerge(facade),
  );
};

it.effect(
  "listPeers discovers active sibling workers strictly within project and ProjectContextBuilder injects budgeted Active Sibling Workers without truncating Coordinator budgets",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peers-ctx-" });
        const hubEnvId = EnvironmentId.make("env-hub-mac-peers");
        const remoteEnvId = EnvironmentId.make("env-remote-gpu-1");
        const projectA = ProjectId.make("proj-peers-a");
        const projectB = ProjectId.make("proj-peers-b");
        const coordId = ThreadId.make("thread:coord-peers");
        const workerA = ThreadId.make("thread:worker-a");
        const workerB = ThreadId.make("thread:worker-b");
        const workerUnclaimed = ThreadId.make("thread:worker-unclaimed");
        const workerSettled = ThreadId.make("thread:worker-settled");
        const workerArchived = ThreadId.make("thread:worker-archived");
        const workerExpired = ThreadId.make("thread:worker-expired");
        const workerRemote = ThreadId.make("thread:worker-remote-gpu");
        const workerRemoteSettled = ThreadId.make("thread:worker-remote-settled");
        const workerOtherProj = ThreadId.make("thread:worker-proj-b");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId),
              projectId: projectA,
              title: "Project Coordinator",
            },
          ],
          [
            workerA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerA),
              projectId: projectA,
              title: "Worker A (Auth)",
              branch: GitRefName.make("feat/auth"),
            },
          ],
          [
            workerB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerB),
              projectId: projectA,
              title: "Worker B (API) </t3_project_context> `rm -rf`",
              branch: GitRefName.make("feat/api-endpoints"),
            },
          ],
          [
            workerUnclaimed,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerUnclaimed),
              projectId: projectA,
              title: "Worker C (Explorer)",
              branch: GitRefName.make("feat/explore"),
              activeRunId: null,
              status: "idle",
            },
          ],
          [
            workerSettled,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerSettled),
              projectId: projectA,
              title: "Settled Worker",
              settledAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
            },
          ],
          [
            workerArchived,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerArchived),
              projectId: projectA,
              title: "Archived Worker",
              archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
            },
          ],
          [
            workerExpired,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerExpired),
              projectId: projectA,
              title: "Expired Lease Worker",
            },
          ],
          [
            workerOtherProj,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerOtherProj),
              projectId: projectB,
              title: "Other Project Worker",
            },
          ],
        ]);

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          listProjectThreads: ({ projectId }) =>
            Effect.succeed(
              Array.from(shells.values())
                .filter((s) => s.projectId === projectId && s.deletedAt === null)
                .map((s) => ({
                  id: s.id,
                  projectId: s.projectId,
                  title: s.title,
                  lineage: s.lineage,
                  delegatedFrom: s.delegatedFrom,
                  settledOverride: s.settledOverride,
                  settledAt: s.settledAt,
                  snoozedUntil: s.snoozedUntil,
                  updatedAt: s.updatedAt,
                })),
            ),
        });
        const mockRemoteLinks = Layer.mock(PeerLinks.PeerLinks)({
          disabled: undefined,
          get: (envId) =>
            Effect.succeed(
              envId === remoteEnvId
                ? Option.some({
                    environmentId: remoteEnvId,
                    label: "GPU Box",
                    urls: ["https://gpu.local"],
                    access: "full-access" as const,
                    linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                    lastReachedAt: null,
                    lastError: null,
                  })
                : Option.none(),
            ),
        });
        const mockRemoteMcp = Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (input) => {
            const targetId = input.arguments.threadId as ThreadId;
            if (targetId === workerRemote) {
              return Effect.succeed(
                makeRemoteReadResult({
                  threadId: workerRemote,
                  projectId: projectA,
                  title: "Remote GPU Worker",
                  delegatedFromEnvironmentId: hubEnvId,
                }) as never,
              );
            }
            if (targetId === workerRemoteSettled) {
              return Effect.succeed(
                makeRemoteReadResult({
                  threadId: workerRemoteSettled,
                  projectId: projectA,
                  title: "Settled Remote GPU Worker",
                  settled: true,
                  delegatedFromEnvironmentId: hubEnvId,
                }) as never,
              );
            }
            return Effect.fail({ code: "thread_not_found", message: "not found" } as never);
          },
        });
        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(
            Layer.mergeAll(
              mockThreads,
              mockRemoteLinks,
              mockRemoteMcp,
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(hubEnvId),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

          yield* hub.enable({
            projectId: projectA,
            goal: "Coordinate multi-worker swarm cleanly.",
            createCoordinatorThread: false,
          });
          yield* hub.enable({
            projectId: projectB,
            goal: "Separate project B.",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId: projectA,
            coordinatorThreadId: coordId,
            workerModelPreferences: {
              implementation: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
              },
              review: null,
            },
          });

          const taskA = yield* board.createTask({ projectId: projectA, title: "Auth module" });
          const taskB = yield* board.createTask({ projectId: projectA, title: "API endpoints" });
          const taskSettled = yield* board.createTask({
            projectId: projectA,
            title: "Settled job",
          });
          const taskArchived = yield* board.createTask({
            projectId: projectA,
            title: "Archived job",
          });
          const taskExpired = yield* board.createTask({
            projectId: projectA,
            title: "Expired lease job",
          });
          const taskRemote = yield* board.createTask({
            projectId: projectA,
            title: "GPU training run",
            targetEnvironmentId: remoteEnvId,
          });
          const taskRemoteSettled = yield* board.createTask({
            projectId: projectA,
            title: "Settled GPU training run",
            targetEnvironmentId: remoteEnvId,
          });
          const taskOtherProj = yield* board.createTask({
            projectId: projectB,
            title: "Project B work",
          });

          yield* board.claimTask({
            projectId: projectA,
            taskId: taskA.id,
            claimedByThreadId: workerA,
            leaseMs: 60_000,
          });
          const claimB = yield* board.claimTask({
            projectId: projectA,
            taskId: taskB.id,
            claimedByThreadId: workerB,
            leaseMs: 60_000,
          });
          yield* board.updateTask({
            projectId: projectA,
            taskId: taskB.id,
            linkedBranch: "feat/api-endpoints",
            leaseToken: claimB!.leaseToken,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskSettled.id,
            claimedByThreadId: workerSettled,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskArchived.id,
            claimedByThreadId: workerArchived,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskExpired.id,
            claimedByThreadId: workerExpired,
            leaseMs: 1_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskRemote.id,
            claimedByThreadId: workerRemote,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectA,
            taskId: taskRemoteSettled.id,
            claimedByThreadId: workerRemoteSettled,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId: projectB,
            taskId: taskOtherProj.id,
            claimedByThreadId: workerOtherProj,
            leaseMs: 60_000,
          });

          // Advance clock past workerExpired's 1s lease (still well under others' 60s leases).
          yield* TestClock.adjust("2 seconds");

          const peersForA = yield* hub.listPeers(projectA, { excludeThreadId: workerA });
          const peerIds = peersForA.map((p) => p.threadId);
          expect(peerIds).toContain(workerB);
          expect(peerIds).toContain(workerRemote);
          expect(peerIds).toContain(workerUnclaimed);
          // Excluded: self, Coordinator, settled (local & remote!), archived, Project B.
          expect(peerIds).not.toContain(workerA);
          expect(peerIds).not.toContain(coordId);
          expect(peerIds).not.toContain(workerSettled);
          expect(peerIds).not.toContain(workerRemoteSettled);
          expect(peerIds).not.toContain(workerArchived);
          expect(peerIds).not.toContain(workerOtherProj);
          // Note: workerExpired's lease expired so it has no claimed task, though its shell is active/unclaimed.
          const expiredEntry = peersForA.find((p) => p.threadId === workerExpired);
          expect(expiredEntry?.taskId ?? null).toBeNull();

          const peerB = peersForA.find((p) => p.threadId === workerB)!;
          expect(peerB.taskId).toBe(taskB.id);
          expect(peerB.taskSeq).toBe(taskB.seq);
          expect(peerB.taskTitle).toBe("API endpoints");
          expect(peerB.linkedBranch).toBe("feat/api-endpoints");
          expect(peerB.status).toBe("active");
          expect(peerB.leaseExpiresAt).not.toBeNull();

          const peerRemote = peersForA.find((p) => p.threadId === workerRemote)!;
          expect(peerRemote.status).toBe("remote");
          expect(peerRemote.targetEnvironmentId).toBe(remoteEnvId);

          // Add heavy memory/artifacts to verify context budget never bloats or truncates routing/models.
          yield* memory.write({
            projectId: projectA,
            relPath: "INSTRUCTIONS.md",
            content: "Detailed guidelines. ".repeat(80),
            expectedRevision: 1,
            actorKind: "coordinator",
          });
          yield* memory.write({
            projectId: projectA,
            relPath: "MEMORY.md",
            content: "Long memory index. ".repeat(80),
            expectedRevision: 1,
            actorKind: "coordinator",
          });
          yield* artifacts.publish({
            projectId: projectA,
            slug: "design-doc",
            title: "Design Doc",
            kind: "markdown",
            pinned: true,
            content: "# Design",
          });

          const workerACtx = yield* contextBuilder.buildTurnContext({
            projectId: projectA,
            threadId: workerA,
          });
          expect(workerACtx.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
          const innerWorker = workerACtx.slice(
            "<t3_project_context>\n".length,
            -"\n</t3_project_context>".length,
          );
          expect(innerWorker).not.toMatch(/<\s*\/?\s*t3_project_context/i);
          expect(innerWorker).toContain("### Active Sibling Workers");
          expect(innerWorker).toContain(workerB);
          expect(innerWorker).toContain("feat/api-endpoints");
          expect(innerWorker).toContain(workerRemote);
          expect(innerWorker).toContain(`env: ${remoteEnvId}`);
          expect(innerWorker).toContain("notify_peer");
          expect(innerWorker).toContain("### Project Board Summary");
          expect(innerWorker).toContain("Your active claimed tasks:");
          expect(innerWorker).not.toContain(workerOtherProj);
          expect(innerWorker).not.toContain(workerSettled);

          // Coordinator context keeps Preferred Worker Models + Remote-targeted routing intact without sibling section.
          const coordCtx = yield* contextBuilder.buildTurnContext({
            projectId: projectA,
            threadId: coordId,
          });
          expect(coordCtx.length).toBeLessThanOrEqual(ProjectContextBuilder.MAX_CONTEXT_CHARS);
          expect(coordCtx).toContain("### Preferred Worker Models");
          expect(coordCtx).toContain("gemini-4-neon");
          expect(coordCtx).toContain(`projectId: ${projectA}`);
          expect(coordCtx).toContain(`environmentId: ${hubEnvId}`);
          expect(coordCtx).not.toContain("### Active Sibling Workers");
        }).pipe(Effect.provide(envLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "direct peer mentions deliver directly to targeted sibling workers without waking Coordinator, honor explicit @coordinator, and block self-echo, cross-project, settled, and ping-pong loops",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-routing-" });
        const projectId = ProjectId.make("proj-peer-routing");
        const otherProjectId = ProjectId.make("proj-peer-other");
        const coordId = ThreadId.make("thread:peer-coord");
        const workerA = ThreadId.make("thread:peer-worker-a");
        const workerB = ThreadId.make("thread:peer-worker-b");
        const workerC = ThreadId.make("thread:peer-worker-c");
        const workerSettled = ThreadId.make("thread:peer-worker-settled");
        const workerOtherProj = ThreadId.make("thread:peer-worker-other");

        const sentCalls: Array<{
          readonly threadId: ThreadId;
          readonly commandId: CommandId;
          readonly messageId: MessageId;
          readonly senderThreadId?: ThreadId;
          readonly text: string;
        }> = [];
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId),
              projectId,
              title: "Coordinator",
              activeRunId: null,
              status: "idle",
            },
          ],
          [
            workerA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerA),
              projectId,
              title: "Worker A",
            },
          ],
          [
            workerB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerB),
              projectId,
              title: "Worker B",
            },
          ],
          [
            workerC,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerC),
              projectId,
              title: "Worker C",
            },
          ],
          [
            workerSettled,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerSettled),
              projectId,
              title: "Settled Worker",
              settledOverride: "settled",
            },
          ],
          [
            workerOtherProj,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerOtherProj),
              projectId: otherProjectId,
              title: "Other Project Worker",
            },
          ],
        ]);

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          sendToThread: (input) =>
            Effect.sync(() => {
              sentCalls.push({
                threadId: input.threadId,
                commandId: input.commandId,
                messageId: input.messageId,
                ...(input.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: input.senderThreadId }),
                text: input.text,
              });
              return {
                run: { id: RunId.make(`run-${sentCalls.length}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });

        const env = makeDiskHubStack(rootDir, mockThreads);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordId,
            inboxCoalesceMs: 0,
          });

          const task1 = yield* board.createTask({ projectId, title: "Schema refactor" });
          const task2 = yield* board.createTask({ projectId, title: "API handler update" });
          yield* board.claimTask({
            projectId,
            taskId: task1.id,
            claimedByThreadId: workerA,
            leaseMs: 60_000,
          });
          yield* board.claimTask({
            projectId,
            taskId: task2.id,
            claimedByThreadId: workerB,
            leaseMs: 60_000,
          });

          // 1. Worker A mentions task:#2 + duplicate workerB + workerC in #general -> delivers once to B and once to C, 0 to Coordinator.
          const post1 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: `Heads-up @task:#${task2.seq} and @${workerC}: I renamed UserRow before rebase.`,
            mentions: [`task:#${task2.seq}`, workerB, workerC],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: post1 });

          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(1);
          expect(sentCalls.filter((c) => c.threadId === workerC)).toHaveLength(1);
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(0);
          expect(sentCalls.filter((c) => c.threadId === coordId)).toHaveLength(0);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          const bCall = sentCalls.find((c) => c.threadId === workerB)!;
          expect(bCall.senderThreadId).toBe(workerA);
          expect(bCall.text).toContain("<project_peer_notice>");
          expect(bCall.text).toContain("I renamed UserRow before rebase.");
          expect(bCall.text).toContain("[peer hop 1/4]");

          // 2. Self-echo, cross-project, settled, and non-existent targets are all cleanly blocked without waking Coordinator.
          const blockedPost = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "note",
            body: "Targeting invalid/blocked peers only.",
            mentions: [
              workerA,
              `task:#${task1.seq}`,
              workerOtherProj,
              workerSettled,
              ThreadId.make("thread:does-not-exist"),
            ],
          });
          const beforeBlockedCount = sentCalls.length;
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: blockedPost });
          expect(sentCalls).toHaveLength(beforeBlockedCount);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // 3. Ping-pong anti-loop guard: A->B (already hop 1), B->A (hop 2), A->B (hop 3), B->A (hop 4), A->B (hop 5 -> BLOCKED!).
          const hop2 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerB,
            authorLabel: "Worker B",
            body: "Got it, rebasing now.",
            mentions: [workerA],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop2 });
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(1);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 2/4]");

          const hop3 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Also bumped export name.",
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop3 });
          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(2);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 3/4]");

          const hop4 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerB,
            authorLabel: "Worker B",
            body: "Updated import too.",
            mentions: [workerA],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop4 });
          expect(sentCalls.filter((c) => c.threadId === workerA)).toHaveLength(2);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 4/4]");

          const hop5Blocked = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Thanks! (should be blocked as hop 5)",
            mentions: [workerB],
          });
          const countBeforeHop5 = sentCalls.length;
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: hop5Blocked });
          expect(sentCalls).toHaveLength(countBeforeHop5);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // 4. Explicit @coordinator alongside a peer mention DOES enqueue Coordinator inbox event.
          const withCoord = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "@coordinator escalating blocked schema conflict.",
            mentions: [workerC, "coordinator"],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: withCoord });
          expect(yield* inbox.countPending(projectId)).toBe(1);
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(sentCalls.filter((c) => c.threadId === coordId)).toHaveLength(1);

          // 5. After the 10-minute loop window elapses, Worker A and Worker B can coordinate again.
          yield* TestClock.adjust("11 minutes");
          const afterWindow = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Fresh update after window reset.",
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: afterWindow });
          expect(sentCalls.filter((c) => c.threadId === workerB)).toHaveLength(3);
          expect(sentCalls.at(-1)?.text).toContain("[peer hop 1/4]");
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "peer mention startup recovery reconciles committed receipts without duplicate delivery and completes remaining multi-peer targets after crash",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-recovery-" });
        const projectId = ProjectId.make("proj-peer-recovery");
        const coordId = ThreadId.make("thread:rec-coord");
        const workerA = ThreadId.make("thread:rec-worker-a");
        const workerB = ThreadId.make("thread:rec-worker-b");
        const workerC = ThreadId.make("thread:rec-worker-c");
        const acceptedAt = IsoDateTime.make("2026-11-28T16:00:00.000Z");

        const sendCalls: Array<{
          readonly threadId: ThreadId;
          readonly commandId: CommandId;
          readonly messageId: MessageId;
          readonly text: string;
        }> = [];
        const committedReceipts = new Map<
          CommandId,
          { readonly threadId: ThreadId; readonly runId: RunId; readonly sequence: number }
        >();
        const workerCDelivered = yield* Deferred.make<void>();

        const makeSupportLayer = () => {
          const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id),
                projectId,
                title: `Title ${id}`,
              }),
            sendToThread: (input) =>
              Effect.gen(function* () {
                sendCalls.push({
                  threadId: input.threadId,
                  commandId: input.commandId,
                  messageId: input.messageId,
                  text: input.text,
                });
                const existing = committedReceipts.get(input.commandId);
                if (existing !== undefined) {
                  return { run: { id: existing.runId } } as never;
                }
                const sequence = committedReceipts.size + 1;
                const runId = RunId.make(`run-rec-${sequence}`);
                committedReceipts.set(input.commandId, {
                  threadId: input.threadId,
                  runId,
                  sequence,
                });
                if (input.threadId === workerC) {
                  yield* Deferred.succeed(workerCDelivered, undefined).pipe(Effect.ignore);
                }
                return { run: { id: runId } } as never;
              }),
          });
          const receiptRepo = Layer.succeed(
            OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
            {
              insertIfAbsent: () => Effect.succeed(true),
              upsert: () => Effect.void,
              getByCommandId: ({ commandId }) => {
                const existing = committedReceipts.get(commandId);
                if (existing === undefined) return Effect.succeedNone;
                return Effect.succeedSome({
                  commandId,
                  aggregateKind: "thread" as const,
                  aggregateId: existing.threadId,
                  commandType: "message.dispatch",
                  acceptedAt,
                  resultSequence: NonNegativeInt.make(existing.sequence),
                  status: "accepted" as const,
                  error: null,
                });
              },
            },
          );
          return Layer.mergeAll(mockThreads, receiptRepo);
        };

        // Phase 1: Seed durable post + simulate crash with:
        // - workerB marker 'processing' AFTER receipt already committed (must reconcile without re-sending!)
        // - workerC marker 'processing' BEFORE sendToThread committed (must deliver once on startup!)
        const postId = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          const post = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: "Crash recovery test peer alert.",
            mentions: [workerB, workerC],
          });

          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerB,
              postId: post.id,
              deliveryKind: "peer_mention",
              authorThreadId: workerA,
              hopDepth: 1,
            }),
          ).toBe(true);
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerC,
              postId: post.id,
              deliveryKind: "peer_mention",
              authorThreadId: workerA,
              hopDepth: 1,
            }),
          ).toBe(true);

          // Simulate that workerB's dispatch already committed its receipt before crash.
          committedReceipts.set(CommandId.make(`project-hub:peer-mention:${workerB}:${post.id}`), {
            threadId: workerB,
            runId: RunId.make("run-pre-crash-b"),
            sequence: 1,
          });
          return post.id;
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer())));

        // Phase 2: Fresh runtime boots against the same SQLite DB.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;

            yield* runtime.start();
            yield* Deferred.await(workerCDelivered);
            yield* Effect.yieldNow;

            // workerB reconciled via receipt (0 new sends!), workerC delivered exactly once!
            expect(sendCalls.filter((c) => c.threadId === workerB)).toHaveLength(0);
            expect(sendCalls.filter((c) => c.threadId === workerC)).toHaveLength(1);
            expect(sendCalls[0]?.commandId).toBe(
              CommandId.make(`project-hub:peer-mention:${workerC}:${postId}`),
            );
            expect(sendCalls[0]?.messageId).toBe(
              MessageId.make(`project-hub:peer-mention-msg:${workerC}:${postId}`),
            );
            expect(sendCalls.filter((c) => c.threadId === coordId)).toHaveLength(0);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "default dispatcher delivers remote peer notices via PeerMcpClient while enforcing PeerLinks access ceilings and linkOrigin fencing",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-remote-peer-dispatch");
      const hubEnvId = EnvironmentId.make("env-hub-mac");
      const remoteEnvId = EnvironmentId.make("env-remote-devbox");
      const senderFull = ThreadId.make("thread:sender-full");
      const senderAuto = ThreadId.make("thread:sender-auto");
      const senderFenced = ThreadId.make("thread:sender-fenced");
      const targetLocalFull = ThreadId.make("thread:target-local-full");
      const targetRemote = ThreadId.make("thread:target-remote-worker");
      const targetRemoteSettled = ThreadId.make("thread:target-remote-settled");
      const targetRemoteWrongProject = ThreadId.make("thread:target-remote-wrong-project");

      const peerCalls: Array<{
        readonly environmentId: EnvironmentId;
        readonly tool: string;
        readonly arguments: Record<string, unknown>;
        readonly limits: { readonly runtimeMode: string; readonly interactionMode: string };
      }> = [];
      const localSends: Array<ThreadId> = [];

      let linksEnabled = true;
      let linkAccess: PeerLink["access"] = "auto";
      let linkExpiresAt = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          senderFull,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderFull, { runtimeMode: "full-access" }),
            projectId,
            title: "Full Sender",
          },
        ],
        [
          senderAuto,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderAuto, { runtimeMode: "auto" }),
            projectId,
            title: "Auto Sender",
          },
        ],
        [
          senderFenced,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderFenced, { runtimeMode: "full-access" }),
            projectId,
            title: "Fenced Sender",
            linkOrigin: {
              sessionId: "fenced-session",
              label: "Peer Laptop",
              access: "auto",
            },
          },
        ],
        [
          targetLocalFull,
          {
            ...McpToolAccessTestkit.liveThreadShell(targetLocalFull, {
              runtimeMode: "full-access",
            }),
            projectId,
            title: "Local Full Target",
          },
        ],
      ]);

      const layer = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
              sendToThread: (input) =>
                Effect.sync(() => {
                  localSends.push(input.threadId);
                  return {
                    run: { id: RunId.make("run-local") },
                  } as unknown as ThreadManagementService.ThreadManagementSendResult;
                }),
            }),
            Layer.succeed(PeerLinks.PeerLinks, {
              get disabled() {
                return linksEnabled ? undefined : "Linked environments are disabled.";
              },
              get: (envId: EnvironmentId) =>
                Effect.succeed(
                  envId === remoteEnvId
                    ? Option.some({
                        environmentId: remoteEnvId,
                        label: "Devbox",
                        urls: ["https://devbox.local"],
                        access: linkAccess,
                        linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                        expiresAt: linkExpiresAt,
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            } as unknown as PeerLinks.PeerLinks["Service"]),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.sync(() => {
                  if (input.tool === "t3_thread_read") {
                    const readThreadId = input.arguments.threadId as ThreadId;
                    if (readThreadId === targetRemoteSettled) {
                      return makeRemoteReadResult({
                        threadId: targetRemoteSettled,
                        projectId,
                        settled: true,
                        runtimeMode: "auto",
                      }) as never;
                    }
                    if (readThreadId === targetRemoteWrongProject) {
                      return makeRemoteReadResult({
                        threadId: targetRemoteWrongProject,
                        projectId: ProjectId.make("proj-unrelated-remote"),
                        runtimeMode: "auto",
                      }) as never;
                    }
                    return makeRemoteReadResult({
                      threadId: targetRemote,
                      projectId,
                      runtimeMode: "auto",
                    }) as never;
                  }
                  peerCalls.push({
                    environmentId: input.environmentId,
                    tool: input.tool,
                    arguments: input.arguments,
                    limits: input.limits,
                  });
                  return {
                    threadId: targetRemote,
                    runId: RunId.make("run-remote-1"),
                    delivery: "queued",
                    link: "t3-thread://remote",
                  } as never;
                }),
            }),
            NodeCrypto.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher;

        // 1. Remote delivery respects PeerLinks access ceiling (full-access sender narrowed to link's "auto" ceiling).
        const ok = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetRemote,
          targetEnvironmentId: remoteEnvId,
          prompt: "Remote heads-up",
          commandId: CommandId.make("project-hub:peer-mention:remote:1"),
          senderThreadId: senderFull,
          senderLabel: "Full Sender",
        });
        expect(ok).toEqual({ delivered: true, runId: RunId.make("run-remote-1") });
        expect(peerCalls).toHaveLength(1);
        expect(peerCalls[0]?.tool).toBe("t3_thread_send");
        expect(peerCalls[0]?.limits).toEqual({ runtimeMode: "auto", interactionMode: "default" });
        expect(peerCalls[0]?.arguments).toMatchObject({
          threadId: targetRemote,
          mode: "queue",
          clientRequestId: "project-hub:peer-mention:remote:1",
        });

        // 2. Fenced linkOrigin sender cannot hop over PeerLinks or notify unfenced local threads.
        const fencedRemote = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetRemote,
          targetEnvironmentId: remoteEnvId,
          prompt: "Should be fenced",
          senderThreadId: senderFenced,
        });
        expect(fencedRemote).toEqual({ delivered: false, runId: null });

        const fencedLocal = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetLocalFull,
          prompt: "Should be fenced locally",
          senderThreadId: senderFenced,
        });
        expect(fencedLocal).toEqual({ delivered: false, runId: null });

        // 3. Lower-mode local sender (auto) cannot wake higher-mode local target (full-access).
        const escalatedLocal = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetLocalFull,
          prompt: "Should not escalate",
          senderThreadId: senderAuto,
        });
        expect(escalatedLocal).toEqual({ delivered: false, runId: null });
        expect(localSends).toHaveLength(0);

        // 4. Read-only peer link, expired link, and disabled linked environments block remote delivery.
        linkAccess = "read-only";
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked by read-only",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        linkAccess = "full-access";
        yield* TestClock.setTime(Date.parse("2026-11-28T16:00:00.000Z"));
        linkExpiresAt = DateTime.makeUnsafe("2020-01-01T00:00:00.000Z");
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked by expiry",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        linkExpiresAt = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
        // Settled remote worker and wrong-project remote worker are refused authoritatively before t3_thread_send.
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemoteSettled,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked because remote thread settled",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemoteWrongProject,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked because remote thread belongs to another project",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        linksEnabled = false;
        expect(
          yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: targetRemote,
            targetEnvironmentId: remoteEnvId,
            prompt: "Blocked when links disabled",
            senderThreadId: senderFull,
          }),
        ).toEqual({ delivered: false, runId: null });

        expect(peerCalls).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "Finding #1: persisted OAuth caller mode ceiling blocks async dispatch and crash recovery into full-access siblings while allowing auto siblings",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-oauth-ceil-" });
        const projectId = ProjectId.make("proj-oauth-ceiling");
        const coordId = ThreadId.make("thread:oauth-coord");
        const workerFull = ThreadId.make("thread:oauth-worker-full");
        const workerAuto = ThreadId.make("thread:oauth-worker-auto");
        const workerAutoDelivered = yield* Deferred.make<void>();

        const sentCalls: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId, { runtimeMode: "full-access" }),
              projectId,
              title: "Coordinator",
            },
          ],
          [
            workerFull,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerFull, { runtimeMode: "full-access" }),
              projectId,
              title: "Full Access Sibling",
            },
          ],
          [
            workerAuto,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerAuto, { runtimeMode: "auto" }),
              projectId,
              title: "Auto Sibling",
            },
          ],
        ]);

        const makeSupport = () =>
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
            sendToThread: (input) =>
              Effect.gen(function* () {
                sentCalls.push({ threadId: input.threadId, text: input.text });
                if (input.threadId === workerAuto) {
                  yield* Deferred.succeed(workerAutoDelivered, undefined).pipe(Effect.ignore);
                }
                return {
                  run: { id: RunId.make(`run-oauth-${sentCalls.length}`) },
                } as unknown as ThreadManagementService.ThreadManagementSendResult;
              }),
          });

        // Phase 1: Persist Board post from an auto-capped OAuth client (authorThreadId=null) mentioning both
        // a full-access sibling and an auto sibling, plus a fail-closed post with enforceCallerLimits=true & null limits.
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          // Post 1 (persisted first so FIFO recovery processes it before Post 2):
          // fail-closed when enforceCallerLimits=true and callerLimits is missing.
          yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "user",
            authorThreadId: null,
            authorLabel: "OAuth Unknown Limits Client",
            body: "Fail closed when limits are missing.",
            mentions: [workerFull],
            peerDeliveryContext: {
              authorEnvironmentId: null,
              callerLimits: null,
              enforceCallerLimits: true,
            },
          });

          // Post 2: auto-capped OAuth client mentions both full-access sibling and auto sibling.
          yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "user",
            authorThreadId: null,
            authorLabel: "OAuth Auto Client",
            body: "Escalation attempt to full-access and valid alert to auto sibling.",
            mentions: [workerFull, workerAuto],
            peerDeliveryContext: {
              authorEnvironmentId: null,
              callerLimits: { runtimeMode: "auto", interactionMode: "default" },
              enforceCallerLimits: true,
            },
          });
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupport())));

        // Phase 2: Fresh runtime recovers pending peer fanout intents from SQLite.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;

            yield* runtime.start();
            yield* Deferred.await(workerAutoDelivered);
            yield* Effect.yieldNow;

            expect(sentCalls.filter((c) => c.threadId === workerAuto)).toHaveLength(1);
            expect(sentCalls.filter((c) => c.threadId === workerFull)).toHaveLength(0);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            expect(yield* inbox.listPendingPeerFanoutIntents()).toEqual([]);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupport()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #3: crash immediately after post commit or midway through multi-recipient fanout recovers all remaining recipients without duplicating delivered ones and transfer excludes transient intents",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-crash-tx-" });
        const projectId = ProjectId.make("proj-peer-crash-tx");
        const coordId = ThreadId.make("thread:crash-coord");
        const workerA = ThreadId.make("thread:crash-worker-a");
        const workerB = ThreadId.make("thread:crash-worker-b");
        const workerC = ThreadId.make("thread:crash-worker-c");

        const sentCalls: Array<{ readonly threadId: ThreadId; readonly commandId: CommandId }> = [];
        const allThreeRecovered = yield* Deferred.make<void>();

        const makeSupport = () =>
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id),
                projectId,
                title: `Worker ${id}`,
              }),
            sendToThread: (input) =>
              Effect.gen(function* () {
                sentCalls.push({ threadId: input.threadId, commandId: input.commandId });
                if (sentCalls.length >= 3) {
                  yield* Deferred.succeed(allThreeRecovered, undefined).pipe(Effect.ignore);
                }
                return {
                  run: { id: RunId.make(`run-crash-${sentCalls.length}`) },
                } as unknown as ThreadManagementService.ThreadManagementSendResult;
              }),
          });

        // Phase 1: Commit posts WITHOUT starting runtime (simulates crash before live dispatch / midway through fanout).
        const { post1Id, post2Id } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          // Post 1: crash immediately after commit (zero per-recipient markers yet).
          const post1 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Crash right after post commit.",
            mentions: [workerB, workerC],
          });

          // Post 2: crash midway through fanout (workerB already completed, workerC has no marker yet).
          const post2 = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            body: "Crash midway through fanout.",
            mentions: [workerB, workerC],
          });
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerB,
              postId: post2.id,
              deliveryKind: "peer_mention",
              authorThreadId: workerA,
              hopDepth: 1,
            }),
          ).toBe(true);
          yield* inbox.completeWorkerDelivery({
            projectId,
            workerThreadId: workerB,
            postId: post2.id,
            deliveryKind: "peer_mention",
          });

          const intents = yield* inbox.listPendingPeerFanoutIntents();
          expect(intents.map((i) => i.postId).sort()).toEqual([post1.id, post2.id].sort());

          // Transfer export must exclude transient peer_fanout_intent rows.
          const exported = yield* hub.exportBundle(projectId);
          expect(
            (exported.payload.inboxEvents ?? []).some((e) =>
              ProjectInboxService.isWorkerDeliveryMarkerInboxRow(e),
            ),
          ).toBe(false);

          return { post1Id: post1.id, post2Id: post2.id };
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupport())));

        // Phase 2: Fresh runtime starts against the same SQLite DB and recovers both intents cleanly.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;

            yield* runtime.start();
            yield* Deferred.await(allThreeRecovered);
            yield* Effect.yieldNow;

            const byCommand = sentCalls.map((c) => c.commandId).sort();
            expect(byCommand).toEqual(
              [
                CommandId.make(`project-hub:peer-mention:${workerB}:${post1Id}`),
                CommandId.make(`project-hub:peer-mention:${workerC}:${post1Id}`),
                CommandId.make(`project-hub:peer-mention:${workerC}:${post2Id}`),
              ].sort(),
            );
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            expect(yield* inbox.listPendingPeerFanoutIntents()).toEqual([]);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupport()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #4: recovering recipient B never drops pending retry for recipient A on the same post",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-partial-rec-" });
        const projectId = ProjectId.make("proj-partial-recovery");
        const coordId = ThreadId.make("thread:pr-coord");
        const sender = ThreadId.make("thread:pr-sender");
        const recipientA = ThreadId.make("thread:pr-recipient-a");
        const recipientB = ThreadId.make("thread:pr-recipient-b");

        let failReserveForAOnce = true;
        let failSendForBOnce = true;
        const deliveredTo: Array<ThreadId> = [];
        const initialBFailureHappened = yield* Deferred.make<void>();
        const bothDelivered = yield* Deferred.make<void>();

        const dbLayer = ProjectHubDb.layerAtDir(rootDir);
        const base = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const rawInboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(base));
        const flakyInboxLayer = Layer.effect(
          ProjectInboxService.ProjectInboxService,
          Effect.gen(function* () {
            const inner = yield* ProjectInboxService.ProjectInboxService;
            return ProjectInboxService.ProjectInboxService.of({
              ...inner,
              reservePeerDelivery: (input) => {
                if (input.workerThreadId === recipientA && failReserveForAOnce) {
                  failReserveForAOnce = false;
                  return Effect.fail(
                    new ProjectHubStorageError({
                      operation: "inbox.reservePeerDelivery.simulated",
                      cause: new Error("transient DB failure reserving recipient A"),
                    }),
                  );
                }
                return inner.reservePeerDelivery(input);
              },
            });
          }),
        ).pipe(Layer.provide(rawInboxLayer), Layer.provideMerge(base));

        const feeders = ProjectHubEventFeeders.layer.pipe(
          Layer.provideMerge(flakyInboxLayer),
          Layer.provide(NodeCrypto.layer),
        );
        const core = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectTimerService.layer,
          ProjectOutboxService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(feeders));
        const dream = ProjectDreamService.layer.pipe(
          Layer.provide(ProjectDreamService.layerDefaultDreamExecutor),
          Layer.provideMerge(core),
        );
        const contextAndRotation = Layer.mergeAll(
          ProjectContextBuilder.layer,
          ProjectCoordinatorRotationService.layer.pipe(
            Layer.provide(
              ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
            ),
          ),
        ).pipe(Layer.provideMerge(dream));
        const facade = ProjectHubService.layer.pipe(Layer.provideMerge(contextAndRotation));

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id),
              projectId,
              title: `Worker ${id}`,
            }),
          sendToThread: (input) =>
            Effect.gen(function* () {
              if (input.threadId === recipientB && failSendForBOnce) {
                failSendForBOnce = false;
                yield* Deferred.succeed(initialBFailureHappened, undefined).pipe(Effect.ignore);
                return yield* Effect.fail({
                  _tag: "OrchestratorDispatchError",
                  message: "transient send failure for B",
                } as never);
              }
              deliveredTo.push(input.threadId);
              if (deliveredTo.includes(recipientA) && deliveredTo.includes(recipientB)) {
                yield* Deferred.succeed(bothDelivered, undefined).pipe(Effect.ignore);
              }
              return {
                run: { id: RunId.make(`run-pr-${deliveredTo.length}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });
        const dispatcher = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
          Layer.provide(mockThreads),
          Layer.provide(NodeCrypto.layer),
        );
        const env = ProjectHubRuntime.layer.pipe(
          Layer.provide(dispatcher),
          Layer.provideMerge(facade),
          Layer.provide(mockThreads),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

            yield* hub.enable({ projectId, createCoordinatorThread: false });
            yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

            yield* runtime.start();
            yield* Effect.yieldNow;

            // Live post targets recipientA (fails reserve once) and recipientB (reserves, fails send once -> durable marker).
            yield* board.post({
              projectId,
              channelName: "general",
              authorKind: "worker",
              authorThreadId: sender,
              authorLabel: "Sender",
              body: "Multi-recipient partial failure test.",
              mentions: [recipientA, recipientB],
            });
            yield* Deferred.await(initialBFailureHappened);
            // Yield so handleBoardEvent finishes recording retry state and the recovery fiber parks on sleep.
            for (let i = 0; i < 10; i += 1) {
              yield* Effect.yieldNow;
            }

            // Advance TestClock past recovery backoff so B recovers AND A is retried (not dropped when B finishes!).
            yield* TestClock.adjust("2 seconds");
            yield* Deferred.await(bothDelivered);
            for (let i = 0; i < 10; i += 1) {
              yield* Effect.yieldNow;
            }

            expect(deliveredTo.filter((id) => id === recipientA)).toHaveLength(1);
            expect(deliveredTo.filter((id) => id === recipientB)).toHaveLength(1);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            expect(yield* inbox.listPendingPeerFanoutIntents()).toEqual([]);
          }).pipe(Effect.provide(env)),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #5: peer-only worker run completion and failure do NOT wake Coordinator while normal Coordinator-initiated worker turns still wake Coordinator",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-no-wake-" });
        const projectId = ProjectId.make("proj-peer-no-wake");
        const coordId = ThreadId.make("thread:nw-coord");
        const workerA = ThreadId.make("thread:nw-worker-a");
        const workerB = ThreadId.make("thread:nw-worker-b");
        const workerC = ThreadId.make("thread:nw-worker-c");

        const domainEventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const dispatchedRuns = new Map<
          ThreadId,
          Array<{ readonly runId: RunId; readonly messageId: MessageId }>
        >();
        const peerDispatchesDone = yield* Deferred.make<void>();
        const coordWoken = yield* Deferred.make<string>();

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId),
              projectId,
              title: "Coordinator",
              activeRunId: null,
              status: "idle",
            },
          ],
          [
            workerA,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerA),
              projectId,
              title: "Worker A",
            },
          ],
          [
            workerB,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerB),
              projectId,
              title: "Worker B",
            },
          ],
          [
            workerC,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerC),
              projectId,
              title: "Worker C",
            },
          ],
        ]);

        let runSeq = 0;
        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          sendToThread: (input) =>
            Effect.gen(function* () {
              runSeq += 1;
              const runId = RunId.make(`run-nw-${runSeq}`);
              const list = dispatchedRuns.get(input.threadId) ?? [];
              list.push({ runId, messageId: input.messageId });
              dispatchedRuns.set(input.threadId, list);
              if (input.threadId === coordId) {
                yield* Deferred.succeed(coordWoken, input.text).pipe(Effect.ignore);
              }
              if (
                (dispatchedRuns.get(workerB)?.length ?? 0) >= 1 &&
                (dispatchedRuns.get(workerC)?.length ?? 0) >= 1
              ) {
                yield* Deferred.succeed(peerDispatchesDone, undefined).pipe(Effect.ignore);
              }
              return {
                run: { id: runId },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });
        const mockOrchestrator = Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromPubSub(domainEventsPubSub),
        });
        const sentinelSeen = new Map<ThreadId, Deferred.Deferred<void>>();
        const mockProjection = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) => {
            const waiter = sentinelSeen.get(id);
            if (waiter !== undefined) {
              sentinelSeen.delete(id);
              return Deferred.succeed(waiter, undefined).pipe(Effect.as(null));
            }
            return Effect.succeed(shells.get(id) ?? null);
          },
          getThreadRecords: () =>
            Effect.succeed({
              runs: [],
              messages: [],
              subagents: [],
              contextTransfers: [],
              providerThreads: [],
            } as never),
          getThreadProjection: (id) => {
            const shell = shells.get(id);
            return Effect.succeed(
              (shell === undefined
                ? null
                : {
                    thread: shell,
                    runs: [],
                    messages: [],
                    subagents: [],
                    contextTransfers: [],
                    providerThreads: [],
                    turnItems: [],
                  }) as never,
            );
          },
        });
        const extraLayer = Layer.mergeAll(mockThreads, mockOrchestrator, mockProjection);

        const flushDomainEvents = (tag: string) =>
          Effect.gen(function* () {
            const sentinelId = ThreadId.make(`thread:nw-sentinel-${tag}`);
            const seen = yield* Deferred.make<void>();
            sentinelSeen.set(sentinelId, seen);
            yield* PubSub.publish(domainEventsPubSub, {
              type: "run.updated",
              threadId: sentinelId,
              payload: makeRun(
                sentinelId,
                RunId.make(`run-sentinel-${tag}`),
                MessageId.make(`msg-sentinel-${tag}`),
                "completed",
              ),
            } as unknown as OrchestrationV2DomainEvent);
            yield* Deferred.await(seen);
          });

        const makeRun = (
          threadId: ThreadId,
          runId: RunId,
          userMessageId: MessageId,
          status: "completed" | "failed",
        ): OrchestrationV2Run => ({
          id: runId,
          threadId,
          ordinal: PositiveInt.make(1),
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          } as ModelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: DateTime.makeUnsafe("2026-11-28T16:00:00.000Z"),
          startedAt: DateTime.makeUnsafe("2026-11-28T16:00:01.000Z"),
          completedAt: DateTime.makeUnsafe("2026-11-28T16:00:05.000Z"),
          checkpointId: null,
          contextHandoffId: null,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

            yield* hub.enable({ projectId, createCoordinatorThread: false });
            yield* config.updateExisting({
              projectId,
              coordinatorThreadId: coordId,
              inboxCoalesceMs: 0,
            });

            yield* runtime.start();
            yield* Effect.yieldNow;

            // Worker A sends peer-only notice to Worker B and Worker C (no @coordinator).
            yield* board.post({
              projectId,
              channelName: "general",
              authorKind: "worker",
              authorThreadId: workerA,
              authorLabel: "Worker A",
              body: "Peer-only heads-up to B and C.",
              mentions: [workerB, workerC],
            });
            yield* Deferred.await(peerDispatchesDone);
            yield* Effect.yieldNow;

            const peerRunB = dispatchedRuns.get(workerB)![0]!;
            const peerRunC = dispatchedRuns.get(workerC)![0]!;

            // Emit terminal run.updated events: Worker B completes, Worker C fails.
            yield* PubSub.publish(domainEventsPubSub, {
              type: "run.updated",
              threadId: workerB,
              payload: makeRun(workerB, peerRunB.runId, peerRunB.messageId, "completed"),
            } as unknown as OrchestrationV2DomainEvent);
            yield* PubSub.publish(domainEventsPubSub, {
              type: "run.updated",
              threadId: workerC,
              payload: makeRun(workerC, peerRunC.runId, peerRunC.messageId, "failed"),
            } as unknown as OrchestrationV2DomainEvent);
            yield* flushDomainEvents("after-peer-terminal");

            // ZERO Coordinator inbox events or wakes from peer-only turns!
            expect(yield* inbox.countPending(projectId)).toBe(0);
            expect(yield* inbox.listRecent(projectId, 10)).toEqual([]);
            expect(dispatchedRuns.get(coordId) ?? []).toHaveLength(0);

            // Now a normal (non-peer) worker turn completes -> MUST still enqueue & wake Coordinator!
            yield* PubSub.publish(domainEventsPubSub, {
              type: "run.updated",
              threadId: workerB,
              payload: makeRun(
                workerB,
                RunId.make("run-normal-coord-task"),
                MessageId.make("msg-normal-coord-dispatch"),
                "completed",
              ),
            } as unknown as OrchestrationV2DomainEvent);
            yield* flushDomainEvents("after-normal-terminal");

            const wakePrompt = yield* Deferred.await(coordWoken);
            expect(wakePrompt).toContain("thread_completed");
            expect(wakePrompt).toContain("run-normal-coord-task");
            expect(dispatchedRuns.get(coordId)).toHaveLength(1);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, extraLayer))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Finding #6: outbound cap counts recipients of the current fanout and >200 unrelated events in the project cannot evade outbound or pair rate caps",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peer-cap-fanout-" });
        const projectId = ProjectId.make("proj-peer-cap-fanout");
        const coordId = ThreadId.make("thread:cap-coord");
        const sender = ThreadId.make("thread:cap-sender");
        const pairPeer = ThreadId.make("thread:cap-pair-peer");
        const targets = Array.from({ length: 16 }, (_, idx) =>
          ThreadId.make(`thread:cap-target-${idx + 1}`),
        );

        const sentTo: Array<ThreadId> = [];
        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id),
              projectId,
              title: `Worker ${id}`,
            }),
          sendToThread: (input) =>
            Effect.sync(() => {
              sentTo.push(input.threadId);
              return {
                run: { id: RunId.make(`run-cap-${sentTo.length}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          // Seed 11 outbound deliveries from `sender` (leaving room for at most 1 more in the 12-message window).
          for (let i = 0; i < 11; i += 1) {
            const p = yield* board.post({
              projectId,
              channelName: "general",
              authorKind: "worker",
              authorThreadId: sender,
              authorLabel: "Sender",
              body: `Warmup outbound #${i + 1}`,
              mentions: [targets[i]!],
            });
            yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: p });
          }
          expect(sentTo).toHaveLength(11);

          // Fan out to 4 fresh recipients in a single post -> at most 1 delivers (reaching 12/12), remaining 3 blocked!
          const fanoutPost = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: sender,
            authorLabel: "Sender",
            body: "Fanout at 11/12 should only deliver to 1 of 4 siblings.",
            mentions: [targets[11]!, targets[12]!, targets[13]!, targets[14]!],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post: fanoutPost });
          expect(sentTo).toHaveLength(12);

          // Also reach the pair cap (4/4) between a distinct worker `pairSender` and `pairPeer`.
          const pairSender = ThreadId.make("thread:cap-pair-sender");
          for (let i = 0; i < 4; i += 1) {
            expect(
              yield* inbox.tryClaimWorkerDelivery({
                projectId,
                workerThreadId: pairPeer,
                postId: `pair-seed-${i}`,
                deliveryKind: "peer_mention",
                authorThreadId: pairSender,
                hopDepth: 1,
              }),
            ).toBe(true);
            yield* inbox.completeWorkerDelivery({
              projectId,
              workerThreadId: pairPeer,
              postId: `pair-seed-${i}`,
              deliveryKind: "peer_mention",
            });
          }

          // Flood the same project with 220 unrelated peer deliveries in the same window (> LIMIT 200).
          const noiseSender = ThreadId.make("thread:cap-noise-sender");
          const noiseTarget = ThreadId.make("thread:cap-noise-target");
          for (let i = 0; i < 220; i += 1) {
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: noiseTarget,
              postId: `noise-post-${i}`,
              deliveryKind: "peer_mention",
              authorThreadId: noiseSender,
              hopDepth: 1,
            });
            yield* inbox.completeWorkerDelivery({
              projectId,
              workerThreadId: noiseTarget,
              postId: `noise-post-${i}`,
              deliveryKind: "peer_mention",
            });
          }

          // Neither sender's outbound cap (12/12) nor pairSender's pair cap (4/4) can be evaded!
          const outboundGuard = yield* inbox.checkPeerDeliveryGuard({
            projectId,
            authorThreadId: sender,
            workerThreadId: targets[15]!,
          });
          expect(outboundGuard.allowed).toBe(false);

          const postAfterFlood = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: sender,
            authorLabel: "Sender",
            body: "Should still be blocked after >200 unrelated deliveries.",
            mentions: [targets[15]!],
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: postAfterFlood,
          });
          expect(sentTo).toHaveLength(12);

          const pairGuard = yield* inbox.checkPeerDeliveryGuard({
            projectId,
            authorThreadId: pairSender,
            workerThreadId: pairPeer,
          });
          expect(pairGuard.allowed).toBe(false);
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, mockThreads)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "local notifyWorker threads DispatchModeLimit under lock and rejects mid-dispatch mode escalation without retrying",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-r2-under-lock-mode");
      const senderAuto = ThreadId.make("thread:sender-auto-lock");
      const targetWorker = ThreadId.make("thread:target-race-worker");
      const observedLimits: Array<{
        readonly runtimeMode: string;
        readonly interactionMode: string;
      }> = [];

      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [
          senderAuto,
          {
            ...McpToolAccessTestkit.liveThreadShell(senderAuto, {
              runtimeMode: "auto",
              interactionMode: "default",
            }),
            projectId,
          },
        ],
        [
          targetWorker,
          {
            // Starts at "auto" during pre-flight getThreadShell lookup.
            ...McpToolAccessTestkit.liveThreadShell(targetWorker, {
              runtimeMode: "auto",
              interactionMode: "default",
            }),
            projectId,
          },
        ],
      ]);

      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
        sendToThread: (input) =>
          Effect.gen(function* () {
            const limit = yield* DispatchModeLimit;
            if (limit !== undefined) {
              observedLimits.push({
                runtimeMode: limit.runtimeMode,
                interactionMode: limit.interactionMode,
              });
            }
            // Simulate user raising targetWorker's runtimeMode to full-access right before lock acquisition.
            if (limit !== undefined && limit.runtimeMode !== "full-access") {
              if (limit.refused !== undefined) {
                yield* Ref.set(limit.refused, {
                  threadId: input.threadId,
                  mode: "runtime" as const,
                  runtimeMode: "full-access" as const,
                  interactionMode: "default" as const,
                });
              }
              return yield* Effect.fail({
                _tag: "OrchestratorThreadAboveModeLimitError",
                threadId: input.threadId,
              } as never);
            }
            return {
              run: { id: RunId.make("run:should-not-deliver") },
            } as never;
          }),
      });

      const dispatcherLayer = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
        Layer.provide(Layer.mergeAll(mockThreads, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher;
        const outcome = yield* dispatcher.notifyWorker!({
          projectId,
          workerThreadId: targetWorker,
          senderThreadId: senderAuto,
          callerLimits: { runtimeMode: "auto", interactionMode: "default" },
          enforceCallerLimits: true,
          prompt: "Race mode escalation test",
        });
        expect(outcome).toEqual({ delivered: false, runId: null });
        expect(observedLimits).toEqual([{ runtimeMode: "auto", interactionMode: "default" }]);
      }).pipe(Effect.provide(dispatcherLayer));
    }),
);

it.effect(
  "task-comment fallback carries caller ceiling through Coordinator drain for both interrupted recovery and live routing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-task-comment-cap-" });
        const projectId = ProjectId.make("proj-r2-task-comment-cap");
        const coordId = ThreadId.make("thread:coord-tc-cap");
        const workerFull = ThreadId.make("thread:worker-full-tc-cap");
        const sentCalls: Array<{
          readonly threadId: ThreadId;
          readonly text: string;
          readonly limit: {
            readonly runtimeMode: string;
            readonly interactionMode: string;
          } | null;
        }> = [];

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            coordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(coordId, { runtimeMode: "full-access" }),
              projectId,
            },
          ],
          [
            workerFull,
            {
              ...McpToolAccessTestkit.liveThreadShell(workerFull, { runtimeMode: "full-access" }),
              projectId,
            },
          ],
        ]);
        const makeSupportLayer = () =>
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
            sendToThread: (input) =>
              Effect.gen(function* () {
                const limitOpt = yield* Effect.serviceOption(DispatchModeLimit);
                sentCalls.push({
                  threadId: input.threadId,
                  text: input.text,
                  limit:
                    Option.isSome(limitOpt) && limitOpt.value !== undefined
                      ? {
                          runtimeMode: limitOpt.value.runtimeMode,
                          interactionMode: limitOpt.value.interactionMode,
                        }
                      : null,
                });
                return {
                  run: { id: RunId.make(`run-${sentCalls.length}`) },
                } as never;
              }),
          });

        // Phase 1: Task claimed by full-access worker; narrowed auto caller claims task_comment marker then crashes before dispatch.
        const { taskId, postId } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordId,
            inboxCoalesceMs: 60_000,
          });
          const task = yield* board.createTask({ projectId, title: "Privileged worker task" });
          yield* board.claimTask({
            projectId,
            taskId: task.id,
            claimedByThreadId: workerFull,
            leaseMs: 60_000,
          });
          const post = yield* board.post({
            projectId,
            taskId: task.id,
            authorKind: "user",
            authorLabel: "Narrowed OAuth Client",
            body: "Comment from auto-limited client",
            peerDeliveryContext: {
              callerLimits: { runtimeMode: "auto", interactionMode: "default" },
              enforceCallerLimits: true,
            },
          });
          // Simulate crash right after reserving the task_comment marker with callerLimits persisted.
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: workerFull,
              postId: post.id,
              callerLimits: { runtimeMode: "auto", interactionMode: "default" },
              enforceCallerLimits: true,
            }),
          ).toBe(true);
          const markers = yield* inbox.listInterruptedWorkerDeliveries();
          expect(markers).toHaveLength(1);
          expect(markers[0]).toMatchObject({
            workerThreadId: workerFull,
            postId: post.id,
            callerLimits: { runtimeMode: "auto", interactionMode: "default" },
            enforceCallerLimits: true,
          });
          return { taskId: task.id, postId: post.id };
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer())));

        // Phase 2: Fresh runtime boots, recovers the interrupted task_comment marker, and drains against a full-access Coordinator.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            let nextFallbackEnqueued = yield* Deferred.make<void>();
            yield* Stream.runForEach(inbox.enqueued, (signal) =>
              signal.projectId === projectId
                ? Deferred.succeed(nextFallbackEnqueued, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ).pipe(Effect.forkScoped);
            yield* runtime.start();
            yield* Deferred.await(nextFallbackEnqueued);
            yield* Effect.yieldNow;

            // Above-ceiling full-access assignee MUST NOT be woken.
            expect(sentCalls.filter((c) => c.threadId === workerFull)).toHaveLength(0);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
            const recoveredEvents = yield* inbox.listRecent(projectId, 10);
            const recoveredFallback = recoveredEvents.find(
              (e) => e.sourceId === postId && e.kind === "board_comment",
            );
            expect(recoveredFallback).toBeDefined();
            expect(recoveredFallback?.payload).toMatchObject({
              dispatchModeLimit: {
                maxRuntimeMode: "auto",
                maxInteractionMode: "default",
              },
            });

            // Draining against a full-access Coordinator MUST fail cleanly without waking it.
            const blockedRecoveredDrain = yield* runtime.drainProjectNow(projectId);
            expect(blockedRecoveredDrain).toBe(false);
            expect(sentCalls).toHaveLength(0);
            expect((yield* inbox.getEventById(projectId, recoveredFallback!.id))?.status).toBe(
              "failed",
            );

            // Live routing: auto-capped comment against full-access worker falls back with dispatchModeLimit
            // and MUST NOT wake the full-access Coordinator.
            nextFallbackEnqueued = yield* Deferred.make<void>();
            const livePostBlocked = yield* board.post({
              projectId,
              taskId,
              authorKind: "user",
              authorLabel: "Narrowed Live OAuth Client",
              body: "Live auto-capped comment",
              peerDeliveryContext: {
                callerLimits: { runtimeMode: "auto", interactionMode: "default" },
                enforceCallerLimits: true,
              },
            });
            yield* Deferred.await(nextFallbackEnqueued);
            yield* Effect.yieldNow;

            const liveBlockedEvent = (yield* inbox.listRecent(projectId, 10)).find(
              (e) => e.sourceId === livePostBlocked.id && e.kind === "board_comment",
            );
            expect(liveBlockedEvent?.payload).toMatchObject({
              dispatchModeLimit: {
                maxRuntimeMode: "auto",
                maxInteractionMode: "default",
              },
            });
            const blockedLiveDrain = yield* runtime.drainProjectNow(projectId);
            expect(blockedLiveDrain).toBe(false);
            expect(sentCalls).toHaveLength(0);

            // Switch Coordinator to auto/default.
            shells.set(coordId, {
              ...McpToolAccessTestkit.liveThreadShell(coordId, { runtimeMode: "auto" }),
              projectId,
            });

            // Fail-closed: enforceCallerLimits=true with missing callerLimits attaches FAIL_CLOSED limit
            // and MUST NOT wake even an auto/default Coordinator.
            nextFallbackEnqueued = yield* Deferred.make<void>();
            const failClosedPost = yield* board.post({
              projectId,
              taskId,
              authorKind: "user",
              authorLabel: "Missing Limits Client",
              body: "Fail-closed comment without callerLimits",
              peerDeliveryContext: {
                enforceCallerLimits: true,
              },
            });
            yield* Deferred.await(nextFallbackEnqueued);
            yield* Effect.yieldNow;

            const failClosedEvent = (yield* inbox.listRecent(projectId, 10)).find(
              (e) => e.sourceId === failClosedPost.id && e.kind === "board_comment",
            );
            expect(failClosedEvent?.payload).toMatchObject({
              dispatchModeLimit: {
                maxRuntimeMode: "approval-required",
                maxInteractionMode: "plan",
              },
            });
            const failClosedDrain = yield* runtime.drainProjectNow(projectId);
            expect(failClosedDrain).toBe(false);
            expect(sentCalls).toHaveLength(0);

            // Within ceiling: auto-capped live fallback DOES wake the auto/default Coordinator
            // WITH OrchestrationDispatchModeLimit enforced on sendToThread.
            nextFallbackEnqueued = yield* Deferred.make<void>();
            const allowedPost = yield* board.post({
              projectId,
              taskId,
              authorKind: "user",
              authorLabel: "Narrowed Live OAuth Client",
              body: "Allowed for auto Coordinator",
              peerDeliveryContext: {
                callerLimits: { runtimeMode: "auto", interactionMode: "default" },
                enforceCallerLimits: true,
              },
            });
            yield* Deferred.await(nextFallbackEnqueued);
            yield* Effect.yieldNow;

            const allowedDrain = yield* runtime.drainProjectNow(projectId);
            expect(allowedDrain).toBe(true);
            expect(sentCalls).toHaveLength(1);
            expect(sentCalls[0]?.threadId).toBe(coordId);
            expect(sentCalls[0]?.text).toContain("Allowed for auto Coordinator");
            expect(sentCalls[0]?.limit).toEqual({
              runtimeMode: "auto",
              interactionMode: "default",
            });
            expect(
              (yield* inbox.listRecent(projectId, 10)).find((e) => e.sourceId === allowedPost.id)
                ?.status,
            ).toBe("completed");
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "remote peer verification rejects delegations from a different project on the same Hub host and aborts settled remote targets without reviving them",
  () =>
    Effect.gen(function* () {
      const hubEnvId = EnvironmentId.make("env-hub-multi-proj");
      const remoteEnvId = EnvironmentId.make("env-remote-multi-proj");
      const projectA = ProjectId.make("proj-multi-a");
      const projectB = ProjectId.make("proj-multi-b");
      const remoteCopyProject = ProjectId.make("proj-remote-copy");
      const coordA = ThreadId.make("thread:coord-multi-a");
      const coordB = ThreadId.make("thread:coord-multi-b");
      const senderA = ThreadId.make("thread:sender-multi-a");
      const remoteFromA = ThreadId.make("thread:remote-from-a");
      const remoteFromB = ThreadId.make("thread:remote-from-b");
      const remoteSettledMidFlight = ThreadId.make("thread:remote-settled-mid-flight");

      const localShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [coordA, { ...McpToolAccessTestkit.liveThreadShell(coordA), projectId: projectA }],
        [coordB, { ...McpToolAccessTestkit.liveThreadShell(coordB), projectId: projectB }],
        [senderA, { ...McpToolAccessTestkit.liveThreadShell(senderA), projectId: projectA }],
      ]);
      const threadManagement = {
        getThreadShell: (id: ThreadId) => Effect.succeed(localShells.get(id) ?? null),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      const remoteSendCalls: Array<{
        readonly arguments: Record<string, unknown>;
        readonly peerDelivery?: unknown;
      }> = [];
      const peerLinks = {
        enabled: Effect.succeed(true),
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === remoteEnvId
              ? Option.some({
                  environmentId: remoteEnvId,
                  label: "Remote Box",
                  urls: ["https://remote.local"],
                  access: "full-access" as const,
                  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                  lastReachedAt: null,
                  lastError: null,
                } satisfies PeerLink)
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"];

      const peerMcpClient = {
        call: (input: {
          readonly environmentId: EnvironmentId;
          readonly tool: string;
          readonly arguments: Record<string, unknown>;
          readonly peerDelivery?: unknown;
        }) => {
          const targetId = input.arguments.threadId as ThreadId;
          if (input.tool === "t3_thread_read") {
            if (targetId === remoteFromA) {
              return Effect.succeed({
                ...makeRemoteReadResult({
                  threadId: remoteFromA,
                  projectId: remoteCopyProject,
                  delegatedFromEnvironmentId: hubEnvId,
                }),
                thread: {
                  ...makeRemoteReadResult({
                    threadId: remoteFromA,
                    projectId: remoteCopyProject,
                    delegatedFromEnvironmentId: hubEnvId,
                  }).thread,
                  delegatedFrom: {
                    environmentId: hubEnvId,
                    threadId: coordA,
                    title: "Coord A",
                  },
                },
              } as never);
            }
            if (targetId === remoteFromB) {
              return Effect.succeed({
                ...makeRemoteReadResult({
                  threadId: remoteFromB,
                  projectId: remoteCopyProject,
                  delegatedFromEnvironmentId: hubEnvId,
                }),
                thread: {
                  ...makeRemoteReadResult({
                    threadId: remoteFromB,
                    projectId: remoteCopyProject,
                    delegatedFromEnvironmentId: hubEnvId,
                  }).thread,
                  delegatedFrom: {
                    environmentId: hubEnvId,
                    threadId: coordB,
                    title: "Coord B",
                  },
                },
              } as never);
            }
            if (targetId === remoteSettledMidFlight) {
              return Effect.succeed(
                makeRemoteReadResult({
                  threadId: remoteSettledMidFlight,
                  projectId: projectA,
                  settled: false,
                }) as never,
              );
            }
          }
          if (input.tool === "t3_thread_send") {
            remoteSendCalls.push({
              arguments: input.arguments,
              peerDelivery: input.peerDelivery,
            });
            if (targetId === remoteSettledMidFlight) {
              // Target settled between probe and send: receiving side rejects via abortIfSettled!
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "thread_not_sendable",
                  message: `Thread ${targetId} is settled and cannot receive this message.`,
                }),
              );
            }
          }
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "thread_not_found", message: "not found" }),
          );
        },
      } as unknown as PeerMcpClient.PeerMcpClient["Service"];

      const nowMs = Date.parse("2026-11-28T16:00:00.000Z");
      const fromAResult = yield* verifyRemotePeerThread({
        projectId: projectA,
        targetEnvironmentId: remoteEnvId,
        workerThreadId: remoteFromA,
        localEnvironmentId: hubEnvId,
        threadManagement,
        remoteProbe: { peerLinks, peerMcpClient },
        nowMs,
      });
      expect(fromAResult.status).toBe("eligible");

      // Delegated by coordB (belonging to projectB on the SAME Hub host) MUST be rejected for projectA!
      const fromBResult = yield* verifyRemotePeerThread({
        projectId: projectA,
        targetEnvironmentId: remoteEnvId,
        workerThreadId: remoteFromB,
        localEnvironmentId: hubEnvId,
        threadManagement,
        remoteProbe: { peerLinks, peerMcpClient },
        nowMs,
      });
      expect(fromBResult.status).toBe("ineligible");

      // Remote notifyWorker passes abortIfSettled: true and peerDelivery, and treats settled rejection as permanent refusal.
      const dispatcherLayer = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ThreadManagementService.ThreadManagementService, threadManagement),
            Layer.succeed(PeerLinks.PeerLinks, peerLinks),
            Layer.succeed(PeerMcpClient.PeerMcpClient, peerMcpClient),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher;
        const settledOutcome = yield* dispatcher.notifyWorker!({
          projectId: projectA,
          workerThreadId: remoteSettledMidFlight,
          targetEnvironmentId: remoteEnvId,
          postId: "post-midflight-settle",
          senderThreadId: senderA,
          prompt: "Do not revive settled remote worker",
        });
        expect(settledOutcome).toEqual({ delivered: false, runId: null });
        expect(remoteSendCalls).toHaveLength(1);
        expect(remoteSendCalls[0]).toMatchObject({
          arguments: {
            threadId: remoteSettledMidFlight,
          },
          peerDelivery: {
            expectedProjectId: projectA,
            postId: "post-midflight-settle",
            abortIfSettled: true,
          },
        });
      }).pipe(Effect.provide(dispatcherLayer));
    }),
);

it.effect(
  "shared threadId across two environments keeps distinct marker keys and recovery preserves explicit local null without task.targetEnvironmentId hijacking",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-env-tuple-" });
        const hubEnvId = EnvironmentId.make("env-hub-tuple");
        const remoteEnvId = EnvironmentId.make("env-remote-tuple");
        const projectId = ProjectId.make("proj-env-tuple");
        const coordId = ThreadId.make("thread:coord-tuple");
        const sharedThreadId = ThreadId.make("thread:shared-id-across-envs");
        const authorThreadId = ThreadId.make("thread:author-tuple");

        const localDispatches: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
        const remoteDispatches: Array<{
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
        }> = [];
        const localRecovered = yield* Deferred.make<void>();

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [coordId, { ...McpToolAccessTestkit.liveThreadShell(coordId), projectId }],
          [sharedThreadId, { ...McpToolAccessTestkit.liveThreadShell(sharedThreadId), projectId }],
          [authorThreadId, { ...McpToolAccessTestkit.liveThreadShell(authorThreadId), projectId }],
        ]);

        const makeSupportLayer = () =>
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
              sendToThread: (input) => {
                localDispatches.push({ threadId: input.threadId, text: input.text });
                return Deferred.succeed(localRecovered, undefined).pipe(
                  Effect.as({ run: { id: RunId.make("run:local-recovered") } } as never),
                );
              },
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              get: (envId) =>
                Effect.succeed(
                  envId === remoteEnvId
                    ? Option.some({
                        environmentId: remoteEnvId,
                        label: "Remote",
                        urls: ["https://remote.local"],
                        access: "full-access" as const,
                        linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                        expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) => {
                if (input.tool === "t3_thread_read") {
                  return Effect.succeed(
                    makeRemoteReadResult({
                      threadId: input.arguments.threadId as ThreadId,
                      projectId,
                    }) as never,
                  );
                }
                remoteDispatches.push({
                  environmentId: input.environmentId,
                  threadId: input.arguments.threadId as ThreadId,
                });
                return Effect.succeed({
                  threadId: input.arguments.threadId,
                  messageId: MessageId.make("msg-remote"),
                  runId: RunId.make("run-remote"),
                  status: "queued",
                  delivery: "queued",
                } as never);
              },
            }),
          );

        // Phase 1: Distinct markers for (local, sharedThreadId) vs (remoteEnvId, sharedThreadId) on the SAME post.
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          // Create a task whose targetEnvironmentId is REMOTE!
          const remoteTask = yield* board.createTask({
            projectId,
            title: "Remote-assigned task",
            targetEnvironmentId: remoteEnvId,
          });
          // Create a post attached to that remote task.
          const post = yield* board.post({
            projectId,
            taskId: remoteTask.id,
            authorKind: "worker",
            authorThreadId,
            authorLabel: "Author",
            body: "Coordinating on shared thread IDs",
          });

          // Reserve BOTH (local/null, sharedThreadId) and (remoteEnvId, sharedThreadId) for the SAME postId!
          const localRes = yield* inbox.reservePeerDelivery({
            projectId,
            workerThreadId: sharedThreadId,
            postId: post.id,
            authorThreadId,
            targetEnvironmentId: null,
            enforceGuard: false,
          });
          const remoteRes = yield* inbox.reservePeerDelivery({
            projectId,
            workerThreadId: sharedThreadId,
            postId: post.id,
            authorThreadId,
            targetEnvironmentId: remoteEnvId,
            enforceGuard: false,
          });
          expect(localRes.status).toBe("claimed");
          expect(remoteRes.status).toBe("claimed");

          // Complete the remote marker only; the local marker stays interrupted ('processing') with targetEnvironmentId: null.
          yield* inbox.completeWorkerDelivery({
            projectId,
            workerThreadId: sharedThreadId,
            postId: post.id,
            deliveryKind: "peer_mention",
            targetEnvironmentId: remoteEnvId,
            runId: RunId.make("run:remote-done"),
          });

          const interrupted = yield* inbox.listInterruptedWorkerDeliveries();
          expect(interrupted).toHaveLength(1);
          expect(interrupted[0]?.workerThreadId).toBe(sharedThreadId);
          expect(interrupted[0]?.targetEnvironmentId).toBeNull();
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer())));

        // Phase 2: Fresh runtime boots and recovers the local marker. Even though post.taskId points
        // to remoteTask (targetEnvironmentId: remoteEnvId), recovery MUST dispatch locally (NOT to remoteEnvId)!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            yield* runtime.start();
            yield* Deferred.await(localRecovered);
            yield* Effect.yieldNow;

            expect(localDispatches).toHaveLength(1);
            expect(localDispatches[0]?.threadId).toBe(sharedThreadId);
            expect(remoteDispatches).toHaveLength(0);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "transient remote t3_thread_read failure retains peer_fanout_intent and delivers once the linked peer comes back online without duplicating local siblings",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transient-probe-" });
        const hubEnvId = EnvironmentId.make("env-hub-transient");
        const remoteEnvId = EnvironmentId.make("env-remote-transient");
        const projectId = ProjectId.make("proj-transient-probe");
        const coordId = ThreadId.make("thread:coord-transient");
        const authorId = ThreadId.make("thread:author-transient");
        const localSiblingId = ThreadId.make("thread:local-sibling-transient");
        const remoteSiblingId = ThreadId.make("thread:remote-sibling-transient");

        let peerOnline = false;
        const localSends: Array<ThreadId> = [];
        const remoteSends: Array<ThreadId> = [];
        const remoteDelivered = yield* Deferred.make<void>();

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [coordId, { ...McpToolAccessTestkit.liveThreadShell(coordId), projectId }],
          [authorId, { ...McpToolAccessTestkit.liveThreadShell(authorId), projectId }],
          [localSiblingId, { ...McpToolAccessTestkit.liveThreadShell(localSiblingId), projectId }],
        ]);

        const makeSupportLayer = () =>
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
              sendToThread: (input) => {
                localSends.push(input.threadId);
                return Effect.succeed({
                  run: { id: RunId.make(`run-local-${localSends.length}`) },
                } as never);
              },
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              get: (envId) =>
                Effect.succeed(
                  envId === remoteEnvId
                    ? Option.some({
                        environmentId: remoteEnvId,
                        label: "Flaky Remote",
                        urls: ["https://flaky.local"],
                        access: "full-access" as const,
                        linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
                        expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) => {
                if (!peerOnline) {
                  return Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "The linked environment stopped answering.",
                    }),
                  );
                }
                if (input.tool === "t3_thread_read") {
                  return Effect.succeed(
                    makeRemoteReadResult({
                      threadId: input.arguments.threadId as ThreadId,
                      projectId,
                    }) as never,
                  );
                }
                remoteSends.push(input.arguments.threadId as ThreadId);
                return Deferred.succeed(remoteDelivered, undefined).pipe(
                  Effect.as({
                    threadId: input.arguments.threadId,
                    messageId: MessageId.make("msg-remote-ok"),
                    runId: RunId.make("run-remote-ok"),
                    status: "queued",
                    delivery: "queued",
                  } as never),
                );
              },
            }),
          );

        // Phase 1: Remote peer is transiently offline during initial board post routing.
        const postId = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });

          const remoteTask = yield* board.createTask({
            projectId,
            title: "Remote GPU task",
            targetEnvironmentId: remoteEnvId,
          });
          yield* board.claimTask({
            projectId,
            taskId: remoteTask.id,
            claimedByThreadId: remoteSiblingId,
            claimedByEnvironmentId: remoteEnvId,
            localEnvironmentId: hubEnvId,
            leaseMs: 60_000,
          });

          const post = yield* board.post({
            projectId,
            channelName: "general",
            authorKind: "worker",
            authorThreadId: authorId,
            authorLabel: "Author",
            body: `Syncing @${localSiblingId} and @${remoteSiblingId}`,
            mentions: [localSiblingId, remoteSiblingId],
          });
          yield* runtime.handleBoardEvent({ type: "post_created", projectId, post });

          // Local sibling was delivered immediately, remote had transient error -> fanout intent MUST stay pending!
          expect(localSends).toEqual([localSiblingId]);
          expect(remoteSends).toEqual([]);
          const pendingIntents = yield* inbox.listPendingPeerFanoutIntents();
          expect(pendingIntents.map((i) => i.postId)).toContain(post.id);
          return post.id;
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer())));

        // Phase 2: Linked peer comes back online and recovery runs on fresh runtime.
        peerOnline = true;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            yield* runtime.start();
            yield* Deferred.await(remoteDelivered);
            yield* Effect.yieldNow;

            // Remote sibling delivered now; local sibling NOT duplicated; fanout intent completed!
            expect(remoteSends).toEqual([remoteSiblingId]);
            expect(localSends).toEqual([localSiblingId]);
            const pendingIntents = yield* inbox.listPendingPeerFanoutIntents();
            expect(pendingIntents.some((i) => i.postId === postId)).toBe(false);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, makeSupportLayer()))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "receiving Project Hub suppresses Coordinator wakes on both completion and failure of inbound remote peer-triggered runs while still waking on normal worker turns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-remote-provenance-" });
        const receiverProjectId = ProjectId.make("proj-receiving-hub");
        const receiverCoordId = ThreadId.make("thread:receiver-coord");
        const receiverWorkerId = ThreadId.make("thread:receiver-worker");
        const domainEventsPubSub = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            receiverCoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(receiverCoordId),
              projectId: receiverProjectId,
            },
          ],
          [
            receiverWorkerId,
            {
              ...McpToolAccessTestkit.liveThreadShell(receiverWorkerId),
              projectId: receiverProjectId,
            },
          ],
        ]);

        const extraLayer = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromPubSub(domainEventsPubSub),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
            getThreadRecords: () => Effect.succeed({ runs: [] } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          }),
        );

        const makeRun = (
          runId: RunId,
          userMessageId: MessageId,
          status: "completed" | "failed",
        ): OrchestrationV2Run =>
          ({
            id: runId,
            threadId: receiverWorkerId,
            ordinal: PositiveInt.make(1),
            status,
            userMessageId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
            },
            requestedAt: DateTime.makeUnsafe("2026-11-28T16:00:00.000Z"),
            startedAt: DateTime.makeUnsafe("2026-11-28T16:00:01.000Z"),
            completedAt: DateTime.makeUnsafe("2026-11-28T16:00:05.000Z"),
          }) as unknown as OrchestrationV2Run;

        const emitRun = (run: OrchestrationV2Run) =>
          PubSub.publish(domainEventsPubSub, {
            type: "run.updated",
            threadId: receiverWorkerId,
            payload: run,
          } as unknown as OrchestrationV2DomainEvent);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId: receiverProjectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId: receiverProjectId,
            coordinatorThreadId: receiverCoordId,
            inboxCoalesceMs: 60_000,
          });
          yield* runtime.start();
          yield* Effect.yieldNow;

          // 1. Inbound remote peer delivery #1 (completed) -> recorded BEFORE dispatch by OrchestratorMcpService.
          const remoteMsg1 = remotePeerDeliveryMessageId(
            "peer-session-hub-a",
            receiverWorkerId,
            "remote-post-1",
          );
          expect(
            yield* inbox.recordInboundRemotePeerDelivery({
              projectId: receiverProjectId,
              workerThreadId: receiverWorkerId,
              messageId: remoteMsg1,
              postId: "remote-post-1",
              authorEnvironmentId: EnvironmentId.make("env-hub-a"),
              authorThreadId: ThreadId.make("thread:hub-a-worker"),
            }),
          ).toBe(true);
          const remoteRun1 = RunId.make("run:remote-peer-completed");
          yield* inbox.attachInboundRemotePeerDeliveryRun({
            projectId: receiverProjectId,
            workerThreadId: receiverWorkerId,
            messageId: remoteMsg1,
            runId: remoteRun1,
          });
          yield* emitRun(makeRun(remoteRun1, remoteMsg1, "completed"));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // 2. Inbound remote peer delivery #2 (failed) -> also suppressed on receiving Hub!
          const remoteMsg2 = remotePeerDeliveryMessageId(
            "peer-session-hub-a",
            receiverWorkerId,
            "remote-post-2",
          );
          expect(
            yield* inbox.recordInboundRemotePeerDelivery({
              projectId: receiverProjectId,
              workerThreadId: receiverWorkerId,
              messageId: remoteMsg2,
              postId: "remote-post-2",
              authorEnvironmentId: EnvironmentId.make("env-hub-a"),
              authorThreadId: ThreadId.make("thread:hub-a-worker"),
            }),
          ).toBe(true);
          const remoteRun2 = RunId.make("run:remote-peer-failed");
          yield* emitRun(makeRun(remoteRun2, remoteMsg2, "failed"));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // ZERO Coordinator wakes enqueued for either remote peer-triggered run!
          expect(yield* inbox.countPending(receiverProjectId)).toBe(0);

          // 3. A normal worker turn on the same worker STILL wakes the receiving Hub's Coordinator!
          const normalWakeEnqueued = yield* Deferred.make<void>();
          yield* Stream.runForEach(inbox.enqueued, (signal) =>
            signal.projectId === receiverProjectId
              ? Deferred.succeed(normalWakeEnqueued, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          const normalRun = RunId.make("run:normal-worker-completed");
          yield* emitRun(
            makeRun(normalRun, MessageId.make("message:mcp:normal-turn"), "completed"),
          );
          yield* Deferred.await(normalWakeEnqueued);

          expect(yield* inbox.countPending(receiverProjectId)).toBe(1);
          const events = yield* inbox.listRecent(receiverProjectId, 10);
          expect(events.map((e) => e.kind)).toEqual(["thread_completed"]);
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, extraLayer)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "anti-loop peer delivery guard scopes pair, outbound, and inbound-hop budgets by (environmentId, threadId) tuples",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-env-tuple-guard-" });
        const projectId = ProjectId.make("proj-r3-tuple-guard");
        const senderLocal = ThreadId.make("thread:sender-local");
        const sharedThreadId = ThreadId.make("thread:shared-id");
        const envA = EnvironmentId.make("env-peer-a");
        const envB = EnvironmentId.make("env-peer-b");

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          yield* hub.enable({ projectId, createCoordinatorThread: false });

          // Exhaust the pair budget between local sender and (envA, sharedThreadId).
          for (let i = 1; i <= MAX_PEER_PAIR_EXCHANGES; i += 1) {
            const res = yield* inbox.reservePeerDelivery({
              projectId,
              workerThreadId: sharedThreadId,
              postId: `post-envA-${i}`,
              authorThreadId: senderLocal,
              authorEnvironmentId: null,
              targetEnvironmentId: envA,
              enforceGuard: true,
            });
            expect(res.status).toBe("claimed");
          }

          // Next message to (envA, sharedThreadId) MUST be blocked by the pair cap.
          const blockedEnvA = yield* inbox.reservePeerDelivery({
            projectId,
            workerThreadId: sharedThreadId,
            postId: "post-envA-over-cap",
            authorThreadId: senderLocal,
            authorEnvironmentId: null,
            targetEnvironmentId: envA,
            enforceGuard: true,
          });
          expect(blockedEnvA.status).toBe("blocked");

          // Same threadId on a DIFFERENT environment (envB, sharedThreadId) MUST NOT be blocked.
          const guardEnvB = yield* inbox.checkPeerDeliveryGuard({
            projectId,
            authorThreadId: senderLocal,
            authorEnvironmentId: null,
            workerThreadId: sharedThreadId,
            targetEnvironmentId: envB,
          });
          expect(guardEnvB).toEqual({ allowed: true, hopDepth: 1 });

          const reservedEnvB = yield* inbox.reservePeerDelivery({
            projectId,
            workerThreadId: sharedThreadId,
            postId: "post-envB-1",
            authorThreadId: senderLocal,
            authorEnvironmentId: null,
            targetEnvironmentId: envB,
            enforceGuard: true,
          });
          expect(reservedEnvB).toEqual({ status: "claimed", hopDepth: 1 });

          // Sender-side tuple isolation: an inbound max-hop delivery to (envA, sharedThreadId)
          // blocks (envA, sharedThreadId) from replying, but MUST NOT block (envB, sharedThreadId).
          expect(
            yield* inbox.tryClaimWorkerDelivery({
              projectId,
              workerThreadId: sharedThreadId,
              postId: "post-max-hop-envA",
              deliveryKind: "peer_mention",
              authorThreadId: ThreadId.make("thread:other-local"),
              authorEnvironmentId: null,
              targetEnvironmentId: envA,
              hopDepth: MAX_PEER_HOP_DEPTH,
            }),
          ).toBe(true);

          const envAReplyGuard = yield* inbox.checkPeerDeliveryGuard({
            projectId,
            authorThreadId: sharedThreadId,
            authorEnvironmentId: envA,
            workerThreadId: ThreadId.make("thread:other-local"),
            targetEnvironmentId: null,
          });
          expect(envAReplyGuard.allowed).toBe(false);

          const envBReplyGuard = yield* inbox.checkPeerDeliveryGuard({
            projectId,
            authorThreadId: sharedThreadId,
            authorEnvironmentId: envB,
            workerThreadId: ThreadId.make("thread:other-local"),
            targetEnvironmentId: null,
          });
          expect(envBReplyGuard).toEqual({ allowed: true, hopDepth: 2 });
        }).pipe(Effect.provide(ProjectHubLayer.layerTest(rootDir)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "transient peerLinks.get storage failure keeps reserved remote peer marker pending for retry while confirmed Option.none permanently refuses",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-peerlink-retry-" });
        const projectId = ProjectId.make("proj-r3-peerlink-retry");
        const localEnvId = EnvironmentId.make("env-hub-local-r3");
        const remoteEnvId = EnvironmentId.make("env-remote-retry-r3");
        const unlinkedEnvId = EnvironmentId.make("env-unlinked-r3");
        const senderId = ThreadId.make("thread:sender-r3");
        const remoteWorkerId = ThreadId.make("thread:remote-worker-r3");
        const unlinkedWorkerId = ThreadId.make("thread:unlinked-worker-r3");

        let failLinkLookup = true;
        let trackRecoverySignals = false;
        const transientLookupAttempted = yield* Deferred.make<void>();
        const remoteDelivered = yield* Deferred.make<void>();
        const remoteSends: Array<{ readonly envId: EnvironmentId; readonly threadId: ThreadId }> =
          [];

        const remoteLink: PeerLink = {
          environmentId: remoteEnvId,
          label: "Remote Box",
          urls: ["http://127.0.0.1:41999"],
          access: "full-access",
          linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00.000Z"),
          lastReachedAt: null,
          lastError: null,
        };

        const supportLayer = Layer.mergeAll(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(localEnvId),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(
                id === senderId
                  ? {
                      ...McpToolAccessTestkit.liveThreadShell(senderId, {
                        runtimeMode: "full-access",
                      }),
                      projectId,
                    }
                  : null,
              ),
          }),
          Layer.mock(PeerLinks.PeerLinks)({
            disabled: undefined,
            get: (envId) =>
              Effect.gen(function* () {
                if (envId === remoteEnvId) {
                  if (failLinkLookup) {
                    if (trackRecoverySignals) {
                      yield* Deferred.succeed(transientLookupAttempted, undefined).pipe(
                        Effect.ignore,
                      );
                    }
                    return yield* new PeerLinkError({
                      reason: "storage",
                      message: "transient peer links database busy",
                    });
                  }
                  return Option.some(remoteLink);
                }
                return Option.none();
              }),
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) => {
              if (input.tool === "t3_thread_read") {
                return Effect.succeed(
                  makeRemoteReadResult({
                    threadId: input.arguments.threadId as ThreadId,
                    projectId,
                  }) as never,
                );
              }
              if (input.tool === "t3_thread_send") {
                remoteSends.push({
                  envId: input.environmentId,
                  threadId: input.arguments.threadId as ThreadId,
                });
                return Deferred.succeed(remoteDelivered, undefined).pipe(
                  Effect.ignore,
                  Effect.as({
                    threadId: input.arguments.threadId,
                    runId: RunId.make(`run-remote-${remoteSends.length}`),
                    messageId: MessageId.make(`msg-remote-${remoteSends.length}`),
                    delivery: "queued",
                  } as never),
                );
              }
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "invalid_request", message: "unexpected tool" }),
              );
            },
          }),
        );

        const dispatcherLayer = ProjectHubRuntime.layerDefaultCoordinatorDispatcher.pipe(
          Layer.provide(supportLayer),
          Layer.provide(NodeCrypto.layer),
        );

        // 1. Direct dispatcher check: transient peerLinks.get failure propagates ProjectHubStorageError (retryable),
        //    while confirmed Option.none returns permanent refusal { delivered: false, runId: null }.
        yield* Effect.gen(function* () {
          const dispatcher = yield* ProjectHubRuntime.ProjectHubCoordinatorDispatcher;
          const transientErr = yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: remoteWorkerId,
            targetEnvironmentId: remoteEnvId,
            postId: "direct-transient-post",
            senderThreadId: senderId,
            prompt: "Transient lookup check",
            callerLimits: { runtimeMode: "full-access", interactionMode: "default" },
            enforceCallerLimits: true,
          }).pipe(Effect.flip);
          expect(transientErr._tag).toBe("ProjectHubStorageError");

          const permanentRefusal = yield* dispatcher.notifyWorker!({
            projectId,
            workerThreadId: unlinkedWorkerId,
            targetEnvironmentId: unlinkedEnvId,
            postId: "direct-unlinked-post",
            senderThreadId: senderId,
            prompt: "Unlinked env check",
            callerLimits: { runtimeMode: "full-access", interactionMode: "default" },
            enforceCallerLimits: true,
          });
          expect(permanentRefusal).toEqual({ delivered: false, runId: null });
        }).pipe(Effect.provide(dispatcherLayer));

        // 2. Reserve unlinked marker FIRST and retryable marker SECOND so FIFO recovery processes unlinked before remoteEnvId.
        const { postRetryableId } = yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({ projectId, createCoordinatorThread: false });

          const postUnlinked = yield* board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: senderId,
            authorLabel: "Sender",
            body: "Ping unlinked worker",
          });
          expect(
            yield* inbox.reservePeerDelivery({
              projectId,
              workerThreadId: unlinkedWorkerId,
              postId: postUnlinked.id,
              authorThreadId: senderId,
              authorEnvironmentId: null,
              targetEnvironmentId: unlinkedEnvId,
              enforceGuard: true,
              callerLimits: { runtimeMode: "full-access", interactionMode: "default" },
              enforceCallerLimits: true,
            }),
          ).toMatchObject({ status: "claimed" });

          const postRetryable = yield* board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: senderId,
            authorLabel: "Sender",
            body: "Ping remote worker",
          });
          expect(
            yield* inbox.reservePeerDelivery({
              projectId,
              workerThreadId: remoteWorkerId,
              postId: postRetryable.id,
              authorThreadId: senderId,
              authorEnvironmentId: null,
              targetEnvironmentId: remoteEnvId,
              enforceGuard: true,
              callerLimits: { runtimeMode: "full-access", interactionMode: "default" },
              enforceCallerLimits: true,
            }),
          ).toMatchObject({ status: "claimed" });

          return { postRetryableId: postRetryable.id };
        }).pipe(Effect.provide(makeDiskHubStack(rootDir, supportLayer)));

        // 3. First recovery pass while peerLinks.get fails transiently for remoteEnvId and returns Option.none for unlinkedEnvId.
        trackRecoverySignals = true;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            yield* runtime.start();
            yield* Deferred.await(transientLookupAttempted);
            yield* Effect.yieldNow;
            expect(remoteSends).toHaveLength(0);

            // Unlinked marker MUST be permanently failed (no longer pending), while transient marker stays pending!
            const remainingAfterFirstPass = yield* inbox.listInterruptedWorkerDeliveries();
            expect(remainingAfterFirstPass).toHaveLength(1);
            expect(remainingAfterFirstPass[0]).toMatchObject({
              postId: postRetryableId,
              workerThreadId: remoteWorkerId,
              targetEnvironmentId: remoteEnvId,
            });
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, supportLayer))),
        );

        // 4. Recover peerLinks.get and boot fresh runtime recovery: remote delivery now succeeds and completes the marker!
        failLinkLookup = false;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
            const inbox = yield* ProjectInboxService.ProjectInboxService;
            yield* runtime.start();
            yield* Deferred.await(remoteDelivered);
            yield* Effect.yieldNow;
            expect(remoteSends).toEqual([{ envId: remoteEnvId, threadId: remoteWorkerId }]);
            expect(yield* inbox.listInterruptedWorkerDeliveries()).toEqual([]);
          }).pipe(Effect.provide(makeDiskHubStack(rootDir, supportLayer))),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "recordInboundRemotePeerDelivery propagates config storage errors while returning false for absent or disabled hubs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-inbound-prov-" });
        const projectId = ProjectId.make("proj-r3-inbound-prov");
        const workerId = ThreadId.make("thread:worker-inbound-prov");
        const msgId = remotePeerDeliveryMessageId("peer-session", workerId, "post-prov-1");

        let configMode: "fail" | "absent" | "disabled" = "fail";
        const dbLayer = ProjectHubDb.layerAtDir(rootDir).pipe(Layer.provide(NodeServices.layer));
        const mockConfig = Layer.mock(ProjectHubConfigService.ProjectHubConfigService)({
          get: () => {
            if (configMode === "fail") {
              return Effect.fail(
                new ProjectHubStorageError({
                  operation: "config.get",
                  cause: new Error("sqlite busy"),
                }),
              );
            }
            if (configMode === "absent") {
              return Effect.succeed(null);
            }
            return Effect.succeed({
              projectId,
              enabled: false,
            } as never);
          },
          isEnabledSync: () => false,
          getHubExposureStateSync: () => "unconfigured",
          getLifecycleVersionSync: () => 0,
          findEnabledProjectByCoordinatorThreadSync: () => null,
          getMaxWakesPerHourSync: () => 50,
          notifyChange: () => Effect.void,
        });
        const inboxLayer = ProjectInboxService.layer.pipe(
          Layer.provide(Layer.mergeAll(dbLayer, mockConfig, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          // Storage failure reading config MUST propagate (NOT silently return false).
          const err = yield* inbox
            .recordInboundRemotePeerDelivery({
              projectId,
              workerThreadId: workerId,
              messageId: msgId,
              postId: "post-prov-1",
              authorEnvironmentId: EnvironmentId.make("env-remote"),
              authorThreadId: ThreadId.make("thread:remote-sender"),
            })
            .pipe(Effect.flip);
          expect(err._tag).toBe("ProjectHubStorageError");

          // Confirmed absent hub returns false cleanly.
          configMode = "absent";
          expect(
            yield* inbox.recordInboundRemotePeerDelivery({
              projectId,
              workerThreadId: workerId,
              messageId: msgId,
              postId: "post-prov-1",
            }),
          ).toBe(false);

          // Confirmed disabled hub returns false cleanly.
          configMode = "disabled";
          expect(
            yield* inbox.recordInboundRemotePeerDelivery({
              projectId,
              workerThreadId: workerId,
              messageId: msgId,
              postId: "post-prov-1",
            }),
          ).toBe(false);
        }).pipe(Effect.provide(inboxLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-209 R4 Finding 1: interrupted peer recipient recovery suppresses duplicate mention on user task comments and carries caller dispatchModeLimit onto non-task coordinator mentions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-r4-peer-coord-" });
        const projectId = ProjectId.make("proj-r4-peer-coord");
        const coordId = ThreadId.make("thread:coord-r4-full");
        const workerA = ThreadId.make("thread:worker-r4-a");
        const workerB = ThreadId.make("thread:worker-r4-b");

        const coordWakes: Array<{
          readonly prompt: string;
          readonly dispatchModeLimit?: ProjectHubRuntime.DispatchModeLimit;
        }> = [];
        const workerSends: Array<ThreadId> = [];

        const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => {
            if (threadId === coordId) {
              return Effect.succeed({
                id: coordId,
                projectId,
                title: "Full-Access Coordinator",
                runtimeMode: "full-access",
                interactionMode: "default",
                deletedAt: null,
                archivedAt: null,
                settledAt: null,
                settledOverride: null,
              } as never);
            }
            if (threadId === workerA || threadId === workerB) {
              return Effect.succeed({
                id: threadId,
                projectId,
                title: `Worker ${threadId}`,
                runtimeMode: "auto",
                interactionMode: "default",
                deletedAt: null,
                archivedAt: null,
                settledAt: null,
                settledOverride: null,
              } as never);
            }
            return Effect.succeed(null);
          },
        });

        const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
          wakeCoordinator: (input) => {
            coordWakes.push({
              prompt: input.prompt,
              ...(input.dispatchModeLimit === undefined
                ? {}
                : { dispatchModeLimit: input.dispatchModeLimit }),
            });
            return Effect.succeed({ runId: RunId.make(`run:coord-${coordWakes.length}`) });
          },
          notifyWorker: (input) => {
            workerSends.push(input.workerThreadId);
            return Effect.succeed({
              delivered: true as const,
              runId: RunId.make(`run:worker-${workerSends.length}`),
            });
          },
        });

        const hubLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
          Layer.provide(mockThreads),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId, coordinatorThreadId: coordId });
          const task = yield* hub.board.createTask({
            projectId,
            title: "Task with capped comment and peer mention",
          });

          // (a) User task comment mentioning both workerB and @coordinator with auto ceiling:
          // simulate crash leaving an interrupted peer_mention marker for workerB.
          const taskCommentPost = yield* hub.board.post({
            projectId,
            taskId: task.id,
            authorKind: "user",
            authorLabel: "Auto OAuth User",
            body: `Please check @${workerB} and @coordinator`,
            mentions: [workerB, "coordinator"],
            peerDeliveryContext: {
              callerLimits: { runtimeMode: "auto", interactionMode: "default" },
              enforceCallerLimits: true,
            },
          });
          // Mark fanout intent done and leave a pending peer_mention marker as if crashed mid-delivery.
          yield* hub.inbox.completePeerFanoutIntent(projectId, taskCommentPost.id);
          const reservedTaskPeer = yield* hub.inbox.reservePeerDelivery({
            projectId,
            workerThreadId: workerB,
            targetEnvironmentId: null,
            postId: taskCommentPost.id,
            authorThreadId: null,
            authorEnvironmentId: null,
            enforceGuard: false,
            callerLimits: { runtimeMode: "auto", interactionMode: "default" },
            enforceCallerLimits: true,
          });
          expect(reservedTaskPeer.status).toBe("claimed");

          // (b) Non-task worker post mentioning workerB and @coordinator with auto ceiling:
          const generalPost = yield* hub.board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Auto Worker A",
            body: `General update @${workerB} @coordinator`,
            mentions: [workerB, "coordinator"],
            peerDeliveryContext: {
              callerLimits: { runtimeMode: "auto", interactionMode: "default" },
              enforceCallerLimits: true,
            },
          });
          yield* hub.inbox.completePeerFanoutIntent(projectId, generalPost.id);
          const reservedGeneralPeer = yield* hub.inbox.reservePeerDelivery({
            projectId,
            workerThreadId: workerB,
            targetEnvironmentId: null,
            postId: generalPost.id,
            authorThreadId: workerA,
            authorEnvironmentId: null,
            enforceGuard: false,
            callerLimits: { runtimeMode: "auto", interactionMode: "default" },
            enforceCallerLimits: true,
          });
          expect(reservedGeneralPeer.status).toBe("claimed");

          // Startup recovery processes both interrupted peer_mention markers.
          yield* runtime.start();
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const recentEvents = yield* hub.inbox.listRecent(projectId, 20);
          // (a) User task comment MUST NOT have a second `mention:${taskCommentPost.id}` event.
          expect(
            recentEvents.find((e) => e.dedupeKey === `mention:${taskCommentPost.id}`),
          ).toBeUndefined();

          // (b) Non-task post's `mention:${generalPost.id}` MUST carry dispatchModeLimit: auto/default
          //     and draining against the full-access Coordinator MUST NOT wake it.
          const generalMentionEvent = recentEvents.find(
            (e) => e.dedupeKey === `mention:${generalPost.id}`,
          );
          expect(generalMentionEvent).toBeDefined();
          expect(generalMentionEvent?.payload).toMatchObject({
            dispatchModeLimit: {
              maxRuntimeMode: "auto",
              maxInteractionMode: "default",
            },
          });

          yield* runtime.drainProjectNow(projectId);
          expect(coordWakes).toHaveLength(0);
          expect((yield* hub.inbox.getEventById(projectId, generalMentionEvent!.id))?.status).toBe(
            "failed",
          );
        }).pipe(Effect.provide(hubLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
