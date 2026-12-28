import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as HomeWidgetService from "../homeWidgets.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { IssueService } from "../issue/IssueService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { PreviewAutomationBroker } from "./PreviewAutomationBroker.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";

// Registration only stores tool definitions, so handler services are never invoked.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(HandoffImport.HandoffImport)({}),
  Layer.mock(HomeWidgetService.HomeWidgetService)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),

  Layer.mock(AnalyticsService)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  ThreadViewers.layer,
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  ProjectHubService.layerDisabled,
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-tool-exposure-" }),
  Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerShippedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

const shippedSearchableTools = (
  mcp: McpServer.McpServer["Service"],
  options: { readonly hubEnabled: boolean; readonly bootstrapOnly?: boolean },
): ReadonlyArray<McpToolExposure.SearchableTool> =>
  mcp.tools
    .filter(({ annotations }) => {
      const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
      return (
        enabledWhen !== McpInvocationContext.hiddenFromThreads &&
        enabledWhen !== McpInvocationContext.linkedCallersOnly
      );
    })
    .map(({ tool, annotations }) => {
      const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
      const isEnabled =
        enabledWhen === McpInvocationContext.hiddenUnlessProjectHub
          ? () => options.hubEnabled
          : enabledWhen === McpInvocationContext.hiddenUnlessProjectHubOrBootstrap
            ? () => options.hubEnabled || options.bootstrapOnly === true
            : undefined;
      return {
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        ...(isEnabled === undefined ? {} : { isEnabled }),
      };
    });

it("tool_search description advertises Project Hub tools", () => {
  const description = ToolSearchToolkit.tools.tool_search.description ?? "";
  expect(description).toContain("project_hub");
  expect(description).toContain("project_board");
  expect(description).toContain("project_memory");
  expect(description).toContain("project_artifact");
});

it.effect(
  "surfaces shipped Project Hub tools and schemas for Hub/task queries and preserves non-Hub thread worktree ranking",
  () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const exposure = McpToolExposure.make(
        () => shippedSearchableTools(mcp, { hubEnabled: true }),
        () => Effect.void,
      );

      for (const mode of ["deferred", "deferred-proxy"] as const) {
        const { tools: incidentResults } = yield* exposure.search(
          `session-${mode}`,
          "task issue linear delegate thread",
          { mode },
        );
        const incidentBoard = incidentResults.find((tool) => tool.name === "project_board");
        expect(incidentBoard).toBeDefined();
        if (mode === "deferred-proxy") {
          expect(incidentBoard?.inputSchema).toBeDefined();
          expect(
            Buffer.byteLength(JSON.stringify({ tools: incidentResults }), "utf8"),
          ).toBeLessThanOrEqual(8_000);
        }

        const { tools: taskResults } = yield* exposure.search(`session-${mode}`, "task", { mode });
        const taskBoard = taskResults.find((tool) => tool.name === "project_board");
        expect(taskBoard).toBeDefined();
        if (mode === "deferred-proxy") {
          expect(
            Buffer.byteLength(JSON.stringify({ tools: taskResults }), "utf8"),
          ).toBeLessThanOrEqual(8_000);
        }

        const { tools: scheduledTaskResults } = yield* exposure.search(
          `session-${mode}`,
          "scheduled task",
          {
            mode,
          },
        );
        expect(scheduledTaskResults[0]?.name).not.toBe("project_board");
        const scheduleTask = scheduledTaskResults.find((tool) => tool.name === "schedule_task");
        expect(scheduleTask).toBeDefined();
        if (mode === "deferred-proxy") {
          expect(scheduleTask?.inputSchema).toBeDefined();
        }

        const { tools: linearIssueResults } = yield* exposure.search(
          `session-${mode}`,
          "linear issue",
          {
            mode,
          },
        );
        expect(linearIssueResults[0]?.name).not.toBe("project_board");

        const { tools: tasksResults } = yield* exposure.search(`session-${mode}`, "tasks", {
          mode,
        });
        const tasksBoard = tasksResults.find((tool) => tool.name === "project_board");
        expect(tasksBoard).toBeDefined();
        if (mode === "deferred-proxy") {
          expect(tasksBoard?.inputSchema).toBeDefined();
        }

        const { tools: boardResults } = yield* exposure.search(`session-${mode}`, "board", {
          mode,
        });
        expect(boardResults[0]?.name).toBe("project_board");
        if (mode === "deferred-proxy") {
          expect(boardResults[0]?.inputSchema).toBeDefined();
        }

        const { tools: hubResults } = yield* exposure.search(`session-${mode}`, "hub", { mode });
        expect(hubResults[0]?.name).toBe("project_hub");
        expect(hubResults.map((tool) => tool.name)).toEqual(
          expect.arrayContaining([
            "project_hub",
            "project_board",
            "project_memory",
            "project_artifact",
          ]),
        );
        if (mode === "deferred-proxy") {
          expect(hubResults[0]?.inputSchema).toBeDefined();
          expect(
            Buffer.byteLength(JSON.stringify({ tools: hubResults }), "utf8"),
          ).toBeLessThanOrEqual(8_000);
        }

        const { tools: memoryResults } = yield* exposure.search(`session-${mode}`, "memory", {
          mode,
        });
        expect(memoryResults[0]?.name).toBe("project_memory");
        if (mode === "deferred-proxy") {
          expect(memoryResults[0]?.inputSchema).toBeDefined();
        }

        const { tools: artifactResults } = yield* exposure.search(`session-${mode}`, "artifact", {
          mode,
        });
        expect(artifactResults[0]?.name).toBe("project_artifact");
        if (mode === "deferred-proxy") {
          expect(artifactResults[0]?.inputSchema).toBeDefined();
        }

        const { tools: artifactsResults } = yield* exposure.search(`session-${mode}`, "artifacts", {
          mode,
        });
        expect(artifactsResults[0]?.name).toBe("project_artifact");

        const { tools: timerResults } = yield* exposure.search(`session-${mode}`, "timer", {
          mode,
        });
        expect(timerResults[0]?.name).toBe("project_hub");

        // Regression check: non-Hub search ranking must keep create_threads discoverable.
        const { tools: threadWorktreeResults } = yield* exposure.search(
          `session-${mode}`,
          "thread worktree",
          {
            mode,
          },
        );
        expect(threadWorktreeResults.map((tool) => tool.name)).toContain("create_threads");
        if (mode === "deferred-proxy") {
          expect(
            Buffer.byteLength(JSON.stringify({ tools: threadWorktreeResults }), "utf8"),
          ).toBeLessThanOrEqual(8_000);
        }
      }
    }).pipe(Effect.provide(layerShippedTools)),
);

it.effect("never surfaces Project Hub tools when Project Hub is disabled in the session", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const exposure = McpToolExposure.make(
      () => shippedSearchableTools(mcp, { hubEnabled: false }),
      () => Effect.void,
    );

    const hubToolNames = new Set([
      "project_hub",
      "project_board",
      "project_memory",
      "project_artifact",
    ]);
    for (const query of [
      "task issue linear delegate thread",
      "task",
      "tasks",
      "board",
      "hub",
      "memory",
      "artifact",
      "project_board",
      "project_hub",
    ]) {
      for (const mode of ["deferred", "deferred-proxy"] as const) {
        const { tools: results } = yield* exposure.search(`disabled-${mode}`, query, { mode });
        for (const tool of results) {
          expect(hubToolNames.has(tool.name), `unexpected ${tool.name} for "${query}"`).toBe(false);
        }
      }
    }

    for (const mode of ["deferred", "deferred-proxy"] as const) {
      const { tools: threadWorktreeResults } = yield* exposure.search(
        `disabled-${mode}`,
        "thread worktree",
        {
          mode,
        },
      );
      expect(threadWorktreeResults.map((tool) => tool.name)).toContain("create_threads");
    }
  }).pipe(Effect.provide(layerShippedTools)),
);

it.effect("surfaces only project_hub when session is bootstrap-only", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const exposure = McpToolExposure.make(
      () => shippedSearchableTools(mcp, { hubEnabled: false, bootstrapOnly: true }),
      () => Effect.void,
    );

    const { tools: hubResults } = yield* exposure.search("bootstrap-session", "hub bootstrap", {
      mode: "deferred-proxy",
    });
    expect(hubResults[0]?.name).toBe("project_hub");
    expect(hubResults[0]?.inputSchema).toBeDefined();
    expect(hubResults.map((tool) => tool.name)).not.toContain("project_board");
    expect(hubResults.map((tool) => tool.name)).not.toContain("project_memory");
    expect(hubResults.map((tool) => tool.name)).not.toContain("project_artifact");
  }).pipe(Effect.provide(layerShippedTools)),
);
