import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubDb from "../../../projectHub/ProjectHubDb.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import { pageMemoryContent } from "../../../projectHub/ProjectMemoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const testServerConfig = ServerConfig.layerTest(NodeOS.tmpdir(), {
  prefix: "t3-hub-t329-config-",
});
const projectHubHandlersLayer = McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
  Layer.provide(testServerConfig),
);

const makeTestLayer = (
  projectId: ProjectId,
  shellsByThread: Readonly<Record<string, OrchestrationV2ThreadShell>>,
  suffix: string,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: `t3-hub-t329-${suffix}-`,
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- MCP ProjectHub handler tests require ThreadManagementService.getThreadShell to resolve caller projectId without booting the full orchestration engine.
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => {
          const found = shellsByThread[id];
          if (found !== undefined) return Effect.succeed(found);
          return Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id),
            projectId,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            title: "Worker Thread",
          });
        },
      });
      const base = Layer.mergeAll(
        ProjectHubLayer.layerTest(rootDir),
        mockThreads,
        NodeCrypto.layer,
      );
      return projectHubHandlersLayer.pipe(Layer.provideMerge(base));
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const makeScope = (environmentId: EnvironmentId, threadId: ThreadId) =>
  ({
    environmentId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1_700_000_000_000,
    requestNamespace: "test",
    projectHubEnabled: true,
    thread: {
      threadId,
      providerSessionId: `sess-${threadId}`,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
    },
    client: undefined,
  }) satisfies McpInvocationContext.McpInvocationScope;

const callTool = <
  Name extends "project_board" | "project_artifact" | "project_memory" | "project_hub",
>(
  toolkit: Effect.Success<typeof ProjectHubToolkit>,
  scope: McpInvocationContext.McpInvocationScope,
  name: Name,
  params: Parameters<typeof toolkit.handle<Name>>[1],
) =>
  toolkit.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map(([first]) => first!),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

it.effect(
  "project_board read_channel and list_tasks honor channelName (with or without #) and report available channels on miss",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-channels");
      const projectId = ProjectId.make("mcp:proj-t329-channels");
      const workerId = ThreadId.make("thread-t329-worker");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const created = yield* callTool(toolkit, scope, "project_board", {
          action: "create_channel",
          name: "triage",
        });
        expect(created.isFailure).toBe(false);

        const postGeneral = yield* callTool(toolkit, scope, "project_board", {
          action: "post",
          channelName: "#general",
          body: "Message in general",
        });
        expect(postGeneral.isFailure).toBe(false);

        const postTriage = yield* callTool(toolkit, scope, "project_board", {
          action: "post",
          channelName: "#triage",
          body: "Message in triage",
        });
        expect(postTriage.isFailure).toBe(false);

        // read_channel with channelName filters strictly to that channel.
        const readTriage = yield* callTool(toolkit, scope, "project_board", {
          action: "read_channel",
          channelName: "#triage",
        });
        expect(readTriage.isFailure).toBe(false);
        const posts = (
          readTriage.result as { readonly posts: ReadonlyArray<{ readonly body: string }> }
        ).posts;
        expect(posts.map((p) => p.body)).toEqual(["Message in triage"]);

        // list_tasks with channelName filters strictly to tasks in that channel.
        const taskTriage = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          channelName: "#triage",
          title: "Triage task",
        });
        expect(taskTriage.isFailure).toBe(false);
        const taskDefault = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Default tasks channel item",
        });
        expect(taskDefault.isFailure).toBe(false);

        const listTriage = yield* callTool(toolkit, scope, "project_board", {
          action: "list_tasks",
          channelName: "triage",
        });
        expect(listTriage.isFailure).toBe(false);
        expect(
          (
            listTriage.result as {
              readonly tasks: ReadonlyArray<{ readonly title: string }>;
            }
          ).tasks.map((t) => t.title),
        ).toEqual(["Triage task"]);

        // Missing channelName returns available channel list and creation hint.
        const missingPost = yield* callTool(toolkit, scope, "project_board", {
          action: "post",
          channelName: "handoffs",
          body: "Orphan post",
        });
        expect(missingPost.isFailure).toBe(true);
        const missingPostMsg = (missingPost.result as { readonly message: string }).message;
        expect(missingPostMsg).toContain("Available channels:");
        expect(missingPostMsg).toContain("general");
        expect(missingPostMsg).toContain("triage");
        expect(missingPostMsg).toContain("create_channel");

        const missingRead = yield* callTool(toolkit, scope, "project_board", {
          action: "read_channel",
          channelName: "does-not-exist",
        });
        expect(missingRead.isFailure).toBe(true);
        expect((missingRead.result as { readonly message: string }).message).toContain(
          "Available channels:",
        );
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "channels")));
    }),
);

it.effect(
  "project_board resolves active lease for the same authenticated claiming thread when leaseToken is omitted, while failing closed on wrong token, different thread, or expired lease",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-lease");
      const projectId = ProjectId.make("mcp:proj-t329-lease");
      const workerA = ThreadId.make("thread-t329-worker-a");
      const workerB = ThreadId.make("thread-t329-worker-b");
      const scopeA = makeScope(environmentId, workerA);
      const scopeB = makeScope(environmentId, workerB);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const created = yield* callTool(toolkit, scopeA, "project_board", {
          action: "create_task",
          title: "Lease ownership task",
        });
        expect(created.isFailure).toBe(false);
        const taskId = (created.result as { readonly task: { readonly id: string } }).task.id;

        const claimed = yield* callTool(toolkit, scopeA, "project_board", {
          action: "claim_task",
          taskId,
        });
        expect(claimed.isFailure).toBe(false);
        const originalToken = (
          claimed.result as { readonly claim: { readonly leaseToken: string } }
        ).claim.leaseToken;

        // Different thread omitting leaseToken MUST fail closed.
        const otherUpdate = yield* callTool(toolkit, scopeB, "project_board", {
          action: "update_task",
          taskId,
          priority: 1,
        });
        expect(otherUpdate.isFailure).toBe(true);
        expect((otherUpdate.result as { readonly message: string }).message).toContain(
          "leaseToken",
        );

        const otherComplete = yield* callTool(toolkit, scopeB, "project_board", {
          action: "complete_task",
          taskId,
          resultSummary: "Stolen completion",
        });
        expect(otherComplete.isFailure).toBe(true);
        expect((otherComplete.result as { readonly message: string }).message).toContain(
          "leaseToken",
        );

        // Same thread passing an explicit WRONG leaseToken MUST still fail closed.
        const wrongToken = yield* callTool(toolkit, scopeA, "project_board", {
          action: "complete_task",
          taskId,
          leaseToken: "stale-wrong-token",
          resultSummary: "Wrong token",
        });
        expect(wrongToken.isFailure).toBe(true);
        expect((wrongToken.result as { readonly message: string }).message).toContain(
          "lease token does not match",
        );

        // Same thread omitting leaseToken can renew, update, release, reclaim, and complete.
        const renewed = yield* callTool(toolkit, scopeA, "project_board", {
          action: "renew_lease",
          taskId,
        });
        expect(renewed.isFailure).toBe(false);
        expect(
          (renewed.result as { readonly claim: { readonly leaseToken: string } }).claim.leaseToken,
        ).toBe(originalToken);

        const updated = yield* callTool(toolkit, scopeA, "project_board", {
          action: "update_task",
          taskId,
          priority: 5,
        });
        expect(updated.isFailure).toBe(false);
        expect(
          (updated.result as { readonly task: { readonly priority: number } }).task.priority,
        ).toBe(5);

        const released = yield* callTool(toolkit, scopeA, "project_board", {
          action: "release_lease",
          taskId,
        });
        expect(released.isFailure).toBe(false);
        expect(
          (released.result as { readonly task: { readonly status: string } }).task.status,
        ).toBe("ready");

        // Reclaim and finish with complete_task omitting leaseToken.
        const reclaimed = yield* callTool(toolkit, scopeA, "project_board", {
          action: "claim_task",
          taskId,
        });
        expect(reclaimed.isFailure).toBe(false);

        const completed = yield* callTool(toolkit, scopeA, "project_board", {
          action: "complete_task",
          taskId,
          resultSummary: "Completed by same authenticated worker without cached leaseToken",
        });
        expect(completed.isFailure).toBe(false);
        expect(
          (completed.result as { readonly task: { readonly status: string } }).task.status,
        ).toBe("completed");

        // Same thread omitting leaseToken on a task whose lease expired MUST fail closed.
        const db = yield* ProjectHubDb.ProjectHubDb;
        const task2 = yield* callTool(toolkit, scopeA, "project_board", {
          action: "create_task",
          title: "Expired lease task",
        });
        const task2Id = (task2.result as { readonly task: { readonly id: string } }).task.id;
        yield* hub.board.claimTask({
          projectId,
          taskId: task2Id,
          claimedByThreadId: workerA,
          claimedByEnvironmentId: environmentId,
          localEnvironmentId: environmentId,
          leaseMs: 60_000,
        });
        yield* db.sql`
          UPDATE hub_tasks
          SET lease_expires_at = '1969-12-31T23:59:59.000Z'
          WHERE project_id = ${projectId} AND id = ${task2Id}
        `;
        const expiredComplete = yield* callTool(toolkit, scopeA, "project_board", {
          action: "complete_task",
          taskId: task2Id,
          resultSummary: "Should fail expired",
        });
        expect(expiredComplete.isFailure).toBe(true);
        expect((expiredComplete.result as { readonly message: string }).message).toContain(
          "expired",
        );
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "lease")));
    }),
);

it.effect(
  "project_board rejects silently-ignored update_task fields and gives actionable claim_task / get_post errors",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-board-errs");
      const projectId = ProjectId.make("mcp:proj-t329-board-errs");
      const workerId = ThreadId.make("thread-t329-worker-errs");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const parent = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Parent task",
        });
        const parentId = (parent.result as { readonly task: { readonly id: string } }).task.id;

        const child = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          title: "Waiting child task",
          dependsOn: [parentId],
        });
        const childId = (child.result as { readonly task: { readonly id: string } }).task.id;

        const claimWaiting = yield* callTool(toolkit, scope, "project_board", {
          action: "claim_task",
          taskId: childId,
        });
        expect(claimWaiting.isFailure).toBe(true);
        const claimMsg = (claimWaiting.result as { readonly message: string }).message;
        expect(claimMsg).toContain("unfinished dependencies");
        expect(claimMsg).toContain("complete its dependsOn tasks first");
        expect(claimMsg).not.toContain("update_task");

        const unscheduledWaiting = yield* hub.board.createTask({
          projectId,
          title: "Proposed waiting task",
          initialStatus: "waiting",
        });
        const claimUnscheduled = yield* callTool(toolkit, scope, "project_board", {
          action: "claim_task",
          taskId: unscheduledWaiting.id,
        });
        expect(claimUnscheduled.isFailure).toBe(true);
        const unscheduledMsg = (claimUnscheduled.result as { readonly message: string }).message;
        expect(unscheduledMsg).toContain("only 'ready' tasks can be claimed");
        expect(unscheduledMsg).toContain("Coordinator");
        expect(unscheduledMsg).toContain("update_task");

        const dropSummary = yield* callTool(toolkit, scope, "project_board", {
          action: "update_task",
          taskId: parentId,
          resultSummary: "Should not be silently dropped",
        });
        expect(dropSummary.isFailure).toBe(true);
        expect((dropSummary.result as { readonly message: string }).message).toContain(
          "complete_task",
        );

        const dropDeps = yield* callTool(toolkit, scope, "project_board", {
          action: "update_task",
          taskId: parentId,
          dependsOn: [childId],
        });
        expect(dropDeps.isFailure).toBe(true);
        expect((dropDeps.result as { readonly message: string }).message).toContain("dependsOn");

        const badPost = yield* callTool(toolkit, scope, "project_board", {
          action: "get_post",
          postId: "5e11125a",
        });
        expect(badPost.isFailure).toBe(true);
        expect((badPost.result as { readonly message: string }).message).toContain(
          "full post UUID",
        );
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "board-errs")));
    }),
);

it.effect(
  "project_artifact supports list limit, slug on history/pin, and actionable not-found hints",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-artifacts");
      const projectId = ProjectId.make("mcp:proj-t329-artifacts");
      const workerId = ThreadId.make("thread-t329-art-worker");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        for (const slug of ["doc-one", "doc-two", "doc-three"]) {
          const pub = yield* callTool(toolkit, scope, "project_artifact", {
            action: "publish",
            slug,
            title: `Title ${slug}`,
            kind: "markdown",
            content: `# ${slug}`,
          });
          expect(pub.isFailure).toBe(false);
        }

        const limited = yield* callTool(toolkit, scope, "project_artifact", {
          action: "list",
          limit: 2,
        });
        expect(limited.isFailure).toBe(false);
        expect(
          (limited.result as { readonly artifacts: ReadonlyArray<unknown> }).artifacts,
        ).toHaveLength(2);

        const hist = yield* callTool(toolkit, scope, "project_artifact", {
          action: "history",
          slug: "doc-one",
        });
        expect(hist.isFailure).toBe(false);
        expect(
          (hist.result as { readonly versions: ReadonlyArray<unknown> }).versions,
        ).toHaveLength(1);

        const pinned = yield* callTool(toolkit, scope, "project_artifact", {
          action: "pin",
          slug: "doc-one",
          pinned: true,
        });
        expect(pinned.isFailure).toBe(false);
        expect(
          (pinned.result as { readonly artifact: { readonly pinned: boolean } }).artifact.pinned,
        ).toBe(true);

        const missing = yield* callTool(toolkit, scope, "project_artifact", {
          action: "read",
          artifactIdOrSlug: "ad491dd0",
        });
        expect(missing.isFailure).toBe(true);
        expect((missing.result as { readonly message: string }).message).toContain(
          "project_artifact list",
        );
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "artifacts")));
    }),
);

it("pageMemoryContent lists available headings when section is missing", () => {
  const withHeadings = "# Overview\nIntro\n## Current State\nGood\n## Open Questions\nNone\n";
  const missing = pageMemoryContent(withHeadings, { section: "PostHog" });
  expect(missing.ok).toBe(false);
  if (!missing.ok) {
    expect(missing.reason).toContain("Available headings:");
    expect(missing.reason).toContain("Overview");
    expect(missing.reason).toContain("Current State");
    expect(missing.reason).toContain("Open Questions");
  }

  const noHeadings = pageMemoryContent("Plain text without headings.\n", { section: "Intro" });
  expect(noHeadings.ok).toBe(false);
  if (!noHeadings.ok) {
    expect(noHeadings.reason).toContain("no markdown headings");
    expect(noHeadings.reason).toContain("offset");
  }
});

it.effect(
  "project_hub notify_user replyToInboxEventId and message_project not-found errors include recovery hints, and tool descriptions document key constraints",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-hub-errs");
      const projectId = ProjectId.make("mcp:proj-t329-hub-errs");
      const coordId = ThreadId.make("thread-t329-coord");
      const scope = makeScope(environmentId, coordId);
      const coordShell: OrchestrationV2ThreadShell = {
        ...McpToolAccessTestkit.liveThreadShell(coordId),
        projectId,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        title: "Coordinator",
      };

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });
        yield* configService.updateExisting({ projectId, coordinatorThreadId: coordId });

        const badReply = yield* callTool(toolkit, scope, "project_hub", {
          action: "notify_user",
          title: "Update",
          body: "Body",
          replyToInboxEventId: "nonexistent-inbox-event",
        });
        expect(badReply.isFailure).toBe(true);
        expect((badReply.result as { readonly message: string }).message).toContain(
          "project_hub status",
        );

        const badProject = yield* callTool(toolkit, scope, "project_hub", {
          action: "message_project",
          targetProjectId: ProjectId.make("missing-project-uuid"),
          body: "Hello",
        });
        expect(badProject.isFailure).toBe(true);
        expect((badProject.result as { readonly message: string }).message).toContain("list_hubs");
      }).pipe(Effect.provide(makeTestLayer(projectId, { [coordId]: coordShell }, "hub-errs")));

      expect(ProjectHubToolkit.tools.project_hub.description).toContain('type:"once"');
      expect(ProjectHubToolkit.tools.project_artifact.description).toContain("never sourcePath");
      expect(ProjectHubToolkit.tools.project_memory.description).toContain("close_request");
      expect(ProjectHubToolkit.tools.project_board.description).toContain("ready only");
      expect(ProjectHubToolkit.tools.project_board.description).toContain(
        "deliverer/Coordinator only",
      );
    }),
);

it("project_memory dream_finish schema accepts verbose proposedInstructionCleanups drafts without invalid_parameters", () => {
  const decode = Schema.decodeUnknownSync(ProjectHubToolkit.tools.project_memory.parametersSchema);
  const decoded = decode({
    action: "dream_finish",
    summary: "Consolidated memory and audited stale rules.",
    proposedInstructionCleanups: [
      {
        ruleExcerpt: "x".repeat(320),
        reason: "y".repeat(380),
        action: "update",
        suggestedReplacement: "z".repeat(520),
      },
    ],
  });
  expect(decoded.action).toBe("dream_finish");
  expect(decoded.proposedInstructionCleanups).toHaveLength(1);
});

it.effect(
  "project_board create_task honors channelId and returns available channels on invalid channelId",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-create-ch");
      const projectId = ProjectId.make("mcp:proj-t329-create-ch");
      const workerId = ThreadId.make("thread-t329-create-ch");
      const scope = makeScope(environmentId, workerId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const createdCh = yield* callTool(toolkit, scope, "project_board", {
          action: "create_channel",
          name: "triage",
        });
        expect(createdCh.isFailure).toBe(false);
        const triageChannelId = (createdCh.result as { readonly channel: { readonly id: string } })
          .channel.id;

        const createdTask = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          channelId: triageChannelId,
          title: "Task created via channelId",
        });
        expect(createdTask.isFailure).toBe(false);
        expect(
          (createdTask.result as { readonly task: { readonly channelId: string } }).task.channelId,
        ).toBe(triageChannelId);

        const badChannelId = yield* callTool(toolkit, scope, "project_board", {
          action: "create_task",
          channelId: "missing-channel-uuid",
          title: "Task in invalid channel",
        });
        expect(badChannelId.isFailure).toBe(true);
        const badMsg = (badChannelId.result as { readonly message: string }).message;
        expect(badMsg).toContain("Available channels:");
        expect(badMsg).toContain("triage");
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "create-ch")));
    }),
);

it.effect(
  "project_board claim_task on an in-review task explains deliverer and Coordinator authority",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-t329-in-review");
      const projectId = ProjectId.make("mcp:proj-t329-in-review");
      const authorId = ThreadId.make("thread-t329-author");
      const siblingId = ThreadId.make("thread-t329-sibling");
      const authorScope = makeScope(environmentId, authorId);
      const siblingScope = makeScope(environmentId, siblingId);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const created = yield* callTool(toolkit, authorScope, "project_board", {
          action: "create_task",
          title: "In-review delivery task",
        });
        const taskId = (created.result as { readonly task: { readonly id: string } }).task.id;

        const claimed = yield* callTool(toolkit, authorScope, "project_board", {
          action: "claim_task",
          taskId,
        });
        expect(claimed.isFailure).toBe(false);

        const delivered = yield* callTool(toolkit, authorScope, "project_board", {
          action: "complete_task",
          taskId,
          linkedBranch: "feat/demo-review",
          headSha: "1234567",
          resultSummary: "Ready for review",
        });
        expect(delivered.isFailure).toBe(false);

        const siblingClaim = yield* callTool(toolkit, siblingScope, "project_board", {
          action: "claim_task",
          taskId,
        });
        expect(siblingClaim.isFailure).toBe(true);
        const msg = (siblingClaim.result as { readonly message: string }).message;
        expect(msg).toContain("in review");
        expect(msg).toContain("only the original deliverer or Coordinator");
        expect(msg).toContain("Coordinator can reopen it");
        expect(msg).toContain("work unclaimed");
      }).pipe(Effect.provide(makeTestLayer(projectId, {}, "in-review")));
    }),
);
