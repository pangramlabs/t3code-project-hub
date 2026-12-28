import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerSettings from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const environmentId = EnvironmentId.make("environment-mcp-orchestrator-hub");
const projectId = ProjectId.make("project-mcp-orchestrator-hub");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-hub-parent");
const activeRunId = RunId.make("run-mcp-hub-active");
const parentInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-hub",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-hub",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

it.effect(
  "readThread uses B3 Project Hub copy and normalizes legacy feedback_request titles",
  () => {
    const feedbackItemId = TurnItemId.make("item-feedback-request");
    const thread = {
      id: parentThreadId,
      projectId,
      title: "Parent",
      createdBy: "user" as const,
      creationSource: "mcp" as const,
      modelSelection: {
        instanceId: parentInstanceId,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: parentThreadId,
      },
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const projection = {
      thread,
      runs: [
        {
          id: activeRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          providerInstanceId: parentInstanceId,
          modelSelection: { instanceId: parentInstanceId, model: "gpt-5.4" },
          rootNodeId: NodeId.make("node-mcp-hub-root"),
          startedAt: now,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      visibleTurnItems: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;
    const rows = [
      {
        position: 0,
        visibility: "activity",
        sourceThreadId: parentThreadId,
        sourceItemId: feedbackItemId,
        item: {
          id: feedbackItemId,
          type: "feedback_request",
          runId: activeRunId,
          status: "waiting",
          title: "Feedback for the T3 team",
          requestId: "fb-req-1",
          feedbackStatus: "pending",
          preview: {
            kind: "bug",
            subject: "t3_thread_read",
            expected: "Works",
            actual: "Fails",
            workaround: "",
          },
          updatedAt: now,
        },
      },
    ];
    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            ThreadLaunchService.ThreadLaunchService,
            {} as ThreadLaunchService.ThreadLaunchService["Service"],
          ),
          Layer.succeed(GitVcsDriver.GitVcsDriver, {} as GitVcsDriver.GitVcsDriver["Service"]),
          Layer.succeed(ThreadManagementService.ThreadManagementService, {
            getTimelinePage: () =>
              Effect.succeed({
                items: rows as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
                totalItems: rows.length,
                hasMore: false,
                hasEarlier: false,
              }),
            getThreadRecords: () => Effect.succeed(projection),
            getProjectThreadRecords: () => Effect.succeed(projection),
            getRunCount: () => Effect.succeed(projection.runs.length),
            getThreadShell: () =>
              Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
          } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
          ServerSettings.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-orch-mcp-hub-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeSqliteClient.layer({ filename: ":memory:" }),
          ProviderRegistry.layerEmpty,
          Layer.succeed(
            ProjectService.ProjectService,
            {} as ProjectService.ProjectService["Service"],
          ),
          Layer.succeed(
            SecretRequests.SecretRequests,
            {} as SecretRequests.SecretRequests["Service"],
          ),
          Layer.succeed(
            RemoteDelegation.RemoteDelegation,
            {} as RemoteDelegation.RemoteDelegation["Service"],
          ),
          Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
            list: () => Effect.succeed({ tasks: [] }),
          } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
          Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
            list: () => Effect.succeed([]),
          } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
          NodeCrypto.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.readThread(makeScope(), {
        threadId: parentThreadId,
        view: "activity",
        itemId: feedbackItemId,
      });
      expect(result.items[0]?.title).toBe("Feedback for B3 Project Hub");
      expect(result.items[0]?.text).toBe(
        "Asked the user to approve a bug report about t3_thread_read for B3 Project Hub: pending.",
      );
    }).pipe(Effect.provide(layer));
  },
);
