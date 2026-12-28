import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { FEEDBACK_CLI_CLIENT_LABEL } from "../feedback/FeedbackReport.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHubConfigService from "../projectHub/ProjectHubConfigService.ts";
import * as ProjectHubLayer from "../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../projectHub/ProjectHubService.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

/** Records every span and the order spans start and end in, by span ID. */

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const layerRecordingTools = (
  calls: Array<unknown>,
  extraLayer?: Layer.Layer<AnalyticsService.AnalyticsService>,
) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.t3_thread_list,
    OrchestratorToolkit.tools.t3_thread_read,
    OrchestratorToolkit.tools.t3_thread_wait,
    ProjectToolkit.tools.t3_project_list,
    ProjectToolkit.tools.t3_project_update,
    ThreadToolkit.tools.t3_queue,
    PreviewControlsToolkit.tools.t3_preview_list,
    ProjectToolkit.tools.t3_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      t3_thread_list: record,
      t3_thread_read: record,
      t3_thread_wait: record,
      t3_project_list: record,
      t3_project_update: record,
      t3_queue: record,
      t3_preview_list: record,
      t3_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(LaunchNotices.LaunchNotices)({ watch: () => Effect.void }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
        NodeCrypto.layer,
        ...(extraLayer ? [extraLayer] : []),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect(
  "records errorCode invalid_parameters instead of exception when a registered tool fails with InvalidParams",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const recordedEvent = yield* Deferred.make<{
        readonly event: string;
        readonly properties: unknown;
      }>();
      const analyticsLayer = Layer.succeed(
        AnalyticsService.AnalyticsService,
        makeTestAnalytics((event, properties) =>
          Deferred.succeed(recordedEvent, { event, properties }).pipe(Effect.as(true)),
        ),
      );
      yield* Effect.gen(function* () {
        const error = yield* Effect.flip(
          callTool("t3_thread_wait", { threadId: "thread-invalid-arg", timeout: 5_000 }),
        );
        expect(error).toBeInstanceOf(McpSchema.InvalidParams);
      }).pipe(Effect.provide(layerRecordingTools(calls, analyticsLayer)));

      const recorded = yield* Deferred.await(recordedEvent).pipe(Effect.timeout("5 seconds"));
      expect(recorded).toEqual({
        event: "mcp.tool.invoked",
        properties: expect.objectContaining({
          tool: "t3_thread_wait",
          outcome: "error",
          errorCode: "invalid_parameters",
        }),
      });
    });
  },
);

// regression: #10501 keep preview snapshots usable by the agent

// regression: #13558 preview snapshots overflowed the agent's tool output

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agentScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "agentToken",
        thread: {
          threadId: ThreadId.make("thread-feedback"),
          providerSessionId: "agentToken",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      // Any OAuth client can register under the label `t3 feedback` signs in with.
      const cliScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "cliToken",
        thread: undefined,
        client: { sessionId: "cli", label: FEEDBACK_CLI_CLIENT_LABEL, access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(Feedback.FeedbackService)({})),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "agentToken" ? agentScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer cliToken" ? cliScope : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          // tool_search answers as a stream, its result after the list_changed notice.
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          return messages.find((message) => message.id === 2) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly structuredContent?: { readonly tools?: ReadonlyArray<{ name: string }> };
              readonly content?: ReadonlyArray<{ readonly text: string }>;
            };
            readonly error?: unknown;
          };
        });
      const listed = (token: string) =>
        rpc(token, "tools/list", {}).pipe(
          Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
        );
      // Only provider sessions can search.
      const found = rpc("agentToken", "tools/call", {
        name: "tool_search",
        arguments: { query: "t3_feedback feedback report" },
      }).pipe(
        Effect.map((body) => body.result?.structuredContent?.tools?.map((tool) => tool.name)),
      );
      const report = (token: string) =>
        rpc(token, "tools/call", {
          name: "t3_feedback",
          arguments: { kind: "bug", subject: "", expected: "a", actual: "b", workaround: "" },
        });

      // Defaults to Automatic (`auto`), so feedback tools are offered out of the box.
      expect(yield* found).toEqual(expect.arrayContaining(["t3_feedback"]));
      for (const token of ["agentToken", "cliToken"]) {
        expect(yield* listed(token)).toEqual(["t3_feedback"]);
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "off" } });
      expect(yield* found).toEqual([]);
      for (const token of ["agentToken", "cliToken"]) {
        expect(yield* listed(token)).toEqual([]);
        // `t3 feedback` turns exactly this answer into the Labs message.
        expect(yield* report(token)).toMatchObject({
          error: { code: -32602, message: "Tool 't3_feedback' not found" },
        });
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "on-request" } });
      expect(yield* found).toEqual(expect.arrayContaining(["t3_feedback"]));
      for (const token of ["agentToken", "cliToken"]) {
        expect(yield* listed(token)).toEqual(["t3_feedback"]);
      }
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_TELEMETRY_HOST: "https://ingest.example.test",
              T3CODE_TELEMETRY_KEY: "phc_test_key",
            },
          }),
        ),
      ),
    ),
  ),
);

it.effect(
  "hides agent feedback tools when no telemetry destination is configured, even under auto",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const agentScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "agentToken",
          thread: {
            threadId: ThreadId.make("thread-feedback-no-dest"),
            providerSessionId: "agentToken",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cliScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "cliToken",
          thread: undefined,
          client: { sessionId: "cli", label: FEEDBACK_CLI_CLIENT_LABEL, access: "full-access" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const settingsContext = yield* Layer.build(
          ServerSettings.layerTest({ agentFeedback: { mode: "auto" } }),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
            McpHttpServer.layerToolSearch,
          ),
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(Layer.mock(Feedback.FeedbackService)({})),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "agentToken" ? agentScope : undefined),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator)({
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === "Bearer cliToken" ? cliScope : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (token: string, method: string, params: object) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            const text = yield* response.text;
            const messages = text.startsWith("data:")
              ? text
                  .split("\n")
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
              : [JSON.parse(text) as { readonly id?: number }];
            return messages.find((message) => message.id === 2) as {
              readonly result?: {
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
                readonly structuredContent?: { readonly tools?: ReadonlyArray<{ name: string }> };
              };
              readonly error?: unknown;
            };
          });

        const found = yield* rpc("agentToken", "tools/call", {
          name: "tool_search",
          arguments: { query: "t3_feedback feedback report" },
        }).pipe(
          Effect.map((body) => body.result?.structuredContent?.tools?.map((tool) => tool.name)),
        );
        expect(found).toEqual([]);
        for (const token of ["agentToken", "cliToken"]) {
          const listed = yield* rpc(token, "tools/list", {}).pipe(
            Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
          );
          expect(listed).toEqual([]);
          expect(
            yield* rpc(token, "tools/call", {
              name: "t3_feedback",
              arguments: { kind: "bug", subject: "", expected: "a", actual: "b", workaround: "" },
            }),
          ).toMatchObject({
            error: { code: -32602, message: "Tool 't3_feedback' not found" },
          });
        }
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        ),
      ),
    ),
);

// Claude retries an MCP request after 5 seconds and gives up on the server after 30.

it.effect(
  "T-210 R2 Finding 2: McpHttpServer auth boundary binds T3-Federation-Source to authenticated peer link and rejects standalone or spoofed tokens",
  () => {
    const authLayer = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
      Layer.provideMerge(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-federation-auth-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hubRootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-fed-hub-" });
        const auth = yield* EnvironmentAuth.EnvironmentAuth;

        const targetProjectId = ProjectId.make("proj-fed-http-target");
        const sourceProjectId = ProjectId.make("proj-fed-http-source");
        const sourceCoordThreadId = ThreadId.make("thread:fed-http-coord");
        const peerEnvA = EnvironmentId.make("env-paired-peer-a");
        const spoofedEnv = EnvironmentId.make("env-spoofed-peer-b");

        const standaloneOAuth = yield* auth.issueMcpClientSession({
          label: "Standalone OAuth Client",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        });
        const legacyUnboundPeer = yield* auth.issueMcpClientSession({
          label: "Legacy Unbound Peer Link",
          access: "full-access",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        const boundPeerFull = yield* auth.issueMcpClientSession({
          label: "T3 Code · Paired Peer A",
          access: "full-access",
          peerLink: true,
          peerEnvironmentId: peerEnvA,
          client: { deviceType: "bot" },
        });
        const boundPeerAuto = yield* auth.issueMcpClientSession({
          label: "T3 Code · Narrowed Peer A",
          access: "auto",
          peerLink: true,
          peerEnvironmentId: peerEnvA,
          client: { deviceType: "bot" },
        });

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed({
              _tag: "Some",
              value: {
                id,
                title: `Project ${id}`,
                workspaceRoot: `/repos/${id}`,
                deletedAt: null,
              },
            } as never),
          listShells: (options) =>
            Effect.succeed(
              [{ id: targetProjectId, title: "Target Hub", workspaceRoot: "/repos/target" }].filter(
                (p) => !options?.projectIds || options.projectIds.includes(p.id),
              ) as never,
            ),
        });
        const hubLayer = ProjectHubLayer.layerTest(hubRootDir).pipe(
          Layer.provide(projectServiceMock),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const hubContext = yield* Layer.build(hubLayer);
        const hub = Context.get(hubContext, ProjectHubService.ProjectHubService);
        yield* hub.enable({
          projectId: targetProjectId,
          goal: "HTTP Auth Boundary Target Hub",
          createCoordinatorThread: false,
        });

        const projectHubToolkitLayer = McpHttpServer.layerProjectHubToolkit.pipe(
          Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
          Layer.provide(projectServiceMock),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-project-hub-config-" }),
          ),
        );

        yield* HttpRouter.serve(
          McpHttpServer.layerMcpTransport(projectHubToolkitLayer).pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
            Layer.provide(ServerSettings.layerTest()),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);

        const httpClient = yield* HttpClient.HttpClient;
        const makeFederationHeader = (envId: EnvironmentId) =>
          [envId, sourceProjectId, sourceCoordThreadId, "Alpha Source"]
            .map((part) => encodeURIComponent(part))
            .join("/");

        const initialize = (token: string, extraHeaders: Record<string, string> = {}) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...extraHeaders,
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fed-auth-test","version":"1.0.0"}}}`,
              "application/json",
            ),
          });

        const callProjectHub = (
          token: string,
          sessionId: string,
          args: Record<string, unknown>,
          extraHeaders: Record<string, string> = {},
        ) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              "mcp-session-id": sessionId,
              "mcp-protocol-version": "2025-06-18",
              ...extraHeaders,
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "project_hub", arguments: args },
              }),
              "application/json",
            ),
          });

        // (a) Standalone OAuth token sending T3-Federation-Source is rejected with HTTP 403 at McpHttpServer.
        const standaloneInit = yield* initialize(standaloneOAuth.token);
        expect(standaloneInit.status).toBe(200);
        const standaloneSessionId = standaloneInit.headers["mcp-session-id"]!;
        const standaloneWithFed = yield* callProjectHub(
          standaloneOAuth.token,
          standaloneSessionId,
          { action: "message_project", targetProjectId, body: "Spoofed from standalone OAuth" },
          { [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(peerEnvA) },
        );
        expect(standaloneWithFed.status).toBe(403);
        expect(yield* standaloneWithFed.text).toContain("invalid_federation_source");

        // (b1) Legacy unbound peer link without server-bound peerEnvironmentId is rejected with HTTP 403
        //      on T3-Federation-Source and T3-Sender-Thread, and denied privileged Hub control without them.
        const legacyInit = yield* initialize(legacyUnboundPeer.token);
        expect(legacyInit.status).toBe(200);
        const legacySessionId = legacyInit.headers["mcp-session-id"]!;
        const legacyWithFed = yield* callProjectHub(
          legacyUnboundPeer.token,
          legacySessionId,
          { action: "list_hubs" },
          { [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(peerEnvA) },
        );
        expect(legacyWithFed.status).toBe(403);
        expect(yield* legacyWithFed.text).toContain("invalid_federation_source");

        const legacyWithSender = yield* callProjectHub(
          legacyUnboundPeer.token,
          legacySessionId,
          { action: "update_config", projectId: targetProjectId, nightlyDreamTime: "04:00" },
          {
            [McpInvocationContext.SENDER_THREAD_HEADER]: [
              peerEnvA,
              sourceCoordThreadId,
              "Legacy Worker",
            ]
              .map((part) => encodeURIComponent(part))
              .join("/"),
          },
        );
        expect(legacyWithSender.status).toBe(403);
        expect(yield* legacyWithSender.text).toContain("invalid_sender_thread");

        const legacyOwnerAttempt = yield* callProjectHub(legacyUnboundPeer.token, legacySessionId, {
          action: "update_config",
          projectId: targetProjectId,
          nightlyDreamTime: "04:00",
        });
        expect(legacyOwnerAttempt.status).toBe(200);
        expect(yield* legacyOwnerAttempt.text).toContain("capability_denied");

        // (b2) Authenticated peer link bound to peerEnvA CANNOT spoof sourceEnvironmentId = spoofedEnv.
        const peerFullInit = yield* initialize(boundPeerFull.token);
        expect(peerFullInit.status).toBe(200);
        const peerFullSessionId = peerFullInit.headers["mcp-session-id"]!;
        const spoofedRes = yield* callProjectHub(
          boundPeerFull.token,
          peerFullSessionId,
          { action: "message_project", targetProjectId, body: "Spoofed peer env" },
          { [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(spoofedEnv) },
        );
        expect(spoofedRes.status).toBe(403);
        expect(yield* spoofedRes.text).toContain("invalid_federation_source");
        expect(yield* hub.inbox.countPending(targetProjectId)).toBe(0);

        // (b3) Valid T3-Federation-Source paired with a mismatched T3-Sender-Thread environment
        //      must NOT be silently accepted after withSenderThread drops the mismatched sender.
        const mismatchedSenderHeader = [spoofedEnv, sourceCoordThreadId, "Spoofed Sender"]
          .map((part) => encodeURIComponent(part))
          .join("/");
        const mismatchedSenderRes = yield* callProjectHub(
          boundPeerFull.token,
          peerFullSessionId,
          { action: "message_project", targetProjectId, body: "Mismatched sender header" },
          {
            [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(peerEnvA),
            [McpInvocationContext.SENDER_THREAD_HEADER]: mismatchedSenderHeader,
          },
        );
        expect(mismatchedSenderRes.status).toBe(403);
        expect(yield* mismatchedSenderRes.text).toContain("invalid_federation_source");
        expect(yield* hub.inbox.countPending(targetProjectId)).toBe(0);

        // (c1) Legitimately paired full-access peer link with matching bound peerEnvA succeeds with
        //      server-bound sourceEnvironmentId persisted in the destination inbox event.
        const legitRes = yield* callProjectHub(
          boundPeerFull.token,
          peerFullSessionId,
          {
            action: "message_project",
            targetProjectId,
            body: "Legit paired peer message",
          },
          { [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(peerEnvA) },
        );
        expect(legitRes.status).toBe(200);
        const legitText = yield* legitRes.text;
        expect(legitText).not.toContain('"isError":true');
        const inboxEvents = yield* hub.inbox.listRecent(targetProjectId, 5);
        expect(inboxEvents).toHaveLength(1);
        expect(inboxEvents[0]!.payload).toMatchObject({
          sourceEnvironmentId: peerEnvA,
          sourceProjectId,
          sourceThreadId: sourceCoordThreadId,
          body: "Legit paired peer message",
          dispatchModeLimit: {
            maxRuntimeMode: "full-access",
            maxInteractionMode: "default",
          },
        });

        // (c2) Legitimately paired peer link with narrower `auto` mode ceiling cannot perform
        //      cross-project federation writes (enforced peer link mode ceiling).
        const peerAutoInit = yield* initialize(boundPeerAuto.token);
        expect(peerAutoInit.status).toBe(200);
        const narrowedWriteRes = yield* callProjectHub(
          boundPeerAuto.token,
          peerAutoInit.headers["mcp-session-id"]!,
          {
            action: "message_project",
            targetProjectId,
            body: "Must be blocked by peer link auto ceiling",
          },
          { [McpInvocationContext.FEDERATION_SOURCE_HEADER]: makeFederationHeader(peerEnvA) },
        );
        expect(narrowedWriteRes.status).toBe(200);
        const narrowedText = yield* narrowedWriteRes.text;
        expect(narrowedText).toContain("capability_denied");
        expect(yield* hub.inbox.countPending(targetProjectId)).toBe(1);
      }),
    ).pipe(
      Effect.provide(
        authLayer.pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(ManagedPolicy.layerTest()),
        ),
      ),
    );
  },
);

it.effect(
  "scopes dream thread MCP credentials strictly to allowedTools on both tools/list and tools/call",
  () => {
    const authLayer = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
      Layer.provideMerge(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-dream-scope-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hubRootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-dream-scope-hub-" });
        const targetProjectId = ProjectId.make("project-dream-scope");
        const dreamThreadId = ThreadId.make("thread:dream:run-scoped");

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed({
              _tag: "Some",
              value: {
                id,
                title: `Project ${id}`,
                workspaceRoot: `/repos/${id}`,
                deletedAt: null,
              },
            } as never),
          listShells: () =>
            Effect.succeed([
              { id: targetProjectId, title: "Dream Hub", workspaceRoot: "/repos/dream" },
            ] as never),
        });
        const hubLayer = ProjectHubLayer.layerTest(hubRootDir).pipe(
          Layer.provide(projectServiceMock),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const hubContext = yield* Layer.build(hubLayer);
        const hub = Context.get(hubContext, ProjectHubService.ProjectHubService);
        yield* hub.enable({
          projectId: targetProjectId,
          goal: "Dream scope test",
          createCoordinatorThread: false,
        });

        const dreamThreadShell = {
          id: dreamThreadId,
          projectId: targetProjectId,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          title: "Dream",
          runtimeMode: "approval-required",
          interactionMode: "default",
          deletedAt: null,
          delegatedFrom: undefined,
          linkOrigin: undefined,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: dreamThreadId,
          },
        } as never;
        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(dreamThreadShell),
        });
        const toolkitLayer = Layer.mergeAll(
          McpHttpServer.layerProjectHubToolkit,
          McpHttpServer.layerToolSearch,
        ).pipe(
          Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
          Layer.provide(projectServiceMock),
          Layer.provide(threadsLayer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-dream-scope-cfg-" }),
          ),
        );

        const projectionsLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadMcpAuthInfo: () =>
            Effect.succeed({
              projectId: targetProjectId,
              runtimeMode: "approval-required",
              interactionMode: "default",
              archivedAt: null,
              deletedAt: null,
              hasLinkOrigin: false,
              hasDelegatedFrom: false,
            }),
        });
        yield* HttpRouter.serve(
          McpHttpServer.layerMcpTransport(toolkitLayer).pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
            Layer.provide(projectionsLayer),
            Layer.provide(ServerSettings.layerTest({})),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);

        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const issued = yield* registry.issue({
          threadId: dreamThreadId,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          browserToolsAvailable: false,
          capabilities: new Set(["orchestration"]),
          allowedTools: new Set(["project_memory"]),
        });
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: issued.config.authorizationHeader,
          "t3-tool-exposure": "deferred-proxy",
        };
        const initRes = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"dream-scope-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers["mcp-session-id"]!;

        const listRes = yield* httpClient.post("/mcp", {
          headers: { ...headers, "mcp-session-id": sessionId },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            "application/json",
          ),
        });
        const listText = yield* listRes.text;
        expect(listText).toContain('"name":"project_memory"');
        expect(listText).not.toContain('"name":"project_board"');
        expect(listText).not.toContain('"name":"project_hub"');
        expect(listText).not.toContain('"name":"project_artifact"');
        expect(listText).not.toContain('"name":"tool_call"');
        expect(listText).not.toContain('"name":"tool_search"');

        // Allowed tool works.
        const readRes = yield* httpClient.post("/mcp", {
          headers: { ...headers, "mcp-session-id": sessionId },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "project_memory", arguments: { action: "list" } },
            }),
            "application/json",
          ),
        });
        const readText = yield* readRes.text;
        expect(readText).not.toContain('"isError":true');
        expect(readText).toContain("MEMORY.md");

        // Disallowed tools (direct and via tool_call) are rejected fail-closed.
        const boardRes = yield* httpClient.post("/mcp", {
          headers: { ...headers, "mcp-session-id": sessionId },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: { name: "project_board", arguments: { action: "list_tasks" } },
            }),
            "application/json",
          ),
        });
        const boardText = yield* boardRes.text;
        expect(boardText).toContain("capability_denied");

        const proxyRes = yield* httpClient.post("/mcp", {
          headers: { ...headers, "mcp-session-id": sessionId },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 5,
              method: "tools/call",
              params: {
                name: "tool_call",
                arguments: { name: "project_board", arguments: { action: "list_tasks" } },
              },
            }),
            "application/json",
          ),
        });
        const proxyText = yield* proxyRes.text;
        expect(proxyText).toContain("not permitted for this session");
      }),
    ).pipe(
      Effect.provide(
        authLayer.pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(ManagedPolicy.layerTest()),
        ),
      ),
    );
  },
);

it.effect(
  "exposes project_hub (only) for self-project bootstrap_project on full-access/default threads of non-Hub projects and fails closed on everything else",
  () => {
    const authLayer = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
      Layer.provideMerge(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-self-boot-auth-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hubRootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-mcp-self-bootstrap-",
        });
        const projA = ProjectId.make("proj-self-boot-a");
        const projB = ProjectId.make("proj-self-boot-b");
        const projDisabled = ProjectId.make("proj-self-boot-disabled");
        const projHandedOff = ProjectId.make("proj-self-boot-handed-off");
        const projOther = ProjectId.make("proj-self-boot-other");
        const known = new Set<string>([projA, projB, projDisabled, projHandedOff, projOther]);

        const fullThreadA = ThreadId.make("thread:self-boot-full-a");
        const fullThreadB = ThreadId.make("thread:self-boot-full-b");
        const fullThreadDisabled = ThreadId.make("thread:self-boot-full-disabled");
        const fullThreadHandedOff = ThreadId.make("thread:self-boot-full-handed-off");
        const archivedThreadA = ThreadId.make("thread:self-boot-archived-a");
        const autoThreadA = ThreadId.make("thread:self-boot-auto-a");
        const autoAcceptThreadA = ThreadId.make("thread:self-boot-auto-accept-a");
        const approvalThreadA = ThreadId.make("thread:self-boot-approval-a");
        const planThreadA = ThreadId.make("thread:self-boot-plan-a");

        const makeShell = (
          id: ThreadId,
          projectId: ProjectId,
          runtimeMode: "full-access" | "auto" | "auto-accept-edits" | "approval-required",
          interactionMode: "default" | "plan",
          extra?: { readonly archivedAt?: string | null },
        ) =>
          ({
            ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode, interactionMode }),
            projectId,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            title: id,
            ...(extra?.archivedAt !== undefined ? { archivedAt: extra.archivedAt } : {}),
          }) as never;

        const shells = new Map<ThreadId, never>([
          [fullThreadA, makeShell(fullThreadA, projA, "full-access", "default")],
          [fullThreadB, makeShell(fullThreadB, projB, "full-access", "default")],
          [
            fullThreadDisabled,
            makeShell(fullThreadDisabled, projDisabled, "full-access", "default"),
          ],
          [
            fullThreadHandedOff,
            makeShell(fullThreadHandedOff, projHandedOff, "full-access", "default"),
          ],
          [
            archivedThreadA,
            makeShell(archivedThreadA, projA, "full-access", "default", {
              archivedAt: "2026-12-01T00:00:00.000Z",
            }),
          ],
          [autoThreadA, makeShell(autoThreadA, projA, "auto", "default")],
          [autoAcceptThreadA, makeShell(autoAcceptThreadA, projA, "auto-accept-edits", "default")],
          [approvalThreadA, makeShell(approvalThreadA, projA, "approval-required", "default")],
          [planThreadA, makeShell(planThreadA, projA, "full-access", "plan")],
        ]);

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              known.has(id)
                ? Option.some({
                    id,
                    title: `Project ${id}`,
                    workspaceRoot: `/repos/${id}`,
                    deletedAt: null,
                  } as never)
                : Option.none(),
            ),
          listShells: () =>
            Effect.succeed(
              [...known].map((id) => ({
                id,
                title: `Project ${id}`,
                workspaceRoot: `/repos/${id}`,
              })) as never,
            ),
        });
        const hubLayer = ProjectHubLayer.layerTest(hubRootDir).pipe(
          Layer.provide(projectServiceMock),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const hubContext = yield* Layer.build(hubLayer);
        const hub = Context.get(hubContext, ProjectHubService.ProjectHubService);
        const hubConfig = Context.get(hubContext, ProjectHubConfigService.ProjectHubConfigService);

        // Configure one disabled Hub and one handed-off Hub; neither may grant projectHubBootstrapOnly.
        yield* hub.enable({
          projectId: projDisabled,
          goal: "Disabled Hub",
          createCoordinatorThread: false,
        });
        yield* hub.disable({ projectId: projDisabled });
        yield* hub.enable({
          projectId: projHandedOff,
          goal: "Handed-off Hub",
          createCoordinatorThread: false,
        });
        yield* hubConfig.markHandedOff({ projectId: projHandedOff, movedTo: "vps-east" });

        let projectionShellLookups = 0;
        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed((shells.get(id) ?? null) as never),
        });
        const projectionsLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) => {
            projectionShellLookups += 1;
            return Effect.succeed((shells.get(id) ?? null) as never);
          },
          getThreadMcpAuthInfo: (id) => {
            const shell = shells.get(id) as
              | {
                  readonly projectId: ProjectId;
                  readonly runtimeMode:
                    | "full-access"
                    | "auto"
                    | "auto-accept-edits"
                    | "approval-required";
                  readonly interactionMode: "default" | "plan";
                  readonly archivedAt: string | null;
                  readonly deletedAt: string | null;
                  readonly linkOrigin?: unknown;
                  readonly delegatedFrom?: unknown;
                }
              | undefined;
            return Effect.succeed(
              shell === undefined
                ? null
                : {
                    projectId: shell.projectId,
                    runtimeMode: shell.runtimeMode,
                    interactionMode: shell.interactionMode,
                    archivedAt: shell.archivedAt,
                    deletedAt: shell.deletedAt,
                    hasLinkOrigin: shell.linkOrigin !== undefined,
                    hasDelegatedFrom: shell.delegatedFrom !== undefined,
                  },
            );
          },
        });
        const toolkitLayer = McpHttpServer.layerProjectHubToolkit.pipe(
          Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
          Layer.provide(projectServiceMock),
          Layer.provide(threadsLayer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-self-boot-cfg-" })),
        );
        yield* HttpRouter.serve(
          McpHttpServer.layerMcpTransport(toolkitLayer).pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(Layer.succeed(ProjectHubService.ProjectHubService, hub)),
            Layer.provide(projectionsLayer),
            Layer.provide(ServerSettings.layerTest({})),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.build);

        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const httpClient = yield* HttpClient.HttpClient;

        const openSession = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const issued = yield* registry.issue({
              threadId,
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              browserToolsAvailable: false,
              capabilities: new Set(["orchestration"]),
            });
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: issued.config.authorizationHeader,
            };
            const initRes = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"self-boot-test","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            expect(initRes.status).toBe(200);
            const sessionId = initRes.headers["mcp-session-id"]!;
            const listTools = () =>
              httpClient
                .post("/mcp", {
                  headers: { ...headers, "mcp-session-id": sessionId },
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((res) => res.text));
            const callTool = (name: string, args: Record<string, unknown>) =>
              httpClient
                .post("/mcp", {
                  headers: { ...headers, "mcp-session-id": sessionId },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 3,
                      method: "tools/call",
                      params: { name, arguments: args },
                    }),
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((res) => res.text));
            return { listTools, callTool };
          });

        // Non-full-access, plan-mode, archived, disabled-Hub, and handed-off-Hub threads must NOT
        // see project_hub and must fail closed if calling bootstrap_project directly.
        for (const deniedThread of [
          autoThreadA,
          autoAcceptThreadA,
          approvalThreadA,
          planThreadA,
          archivedThreadA,
          fullThreadDisabled,
          fullThreadHandedOff,
        ]) {
          const session = yield* openSession(deniedThread);
          const listed = yield* session.listTools();
          expect(listed).not.toContain('"name":"project_hub"');
          expect(listed).not.toContain('"name":"project_memory"');
          expect(listed).not.toContain('"name":"project_board"');
          expect(listed).not.toContain('"name":"project_artifact"');

          const directCall = yield* session.callTool("project_hub", {
            action: "bootstrap_project",
            goal: "Should be denied",
            createCoordinatorThread: false,
          });
          expect(directCall).toContain("Tool 'project_hub' not found");
        }
        expect(yield* hub.isEnabled(projA)).toBe(false);
        expect(yield* hub.isEnabled(projDisabled)).toBe(false);
        expect(yield* hub.isEnabled(projHandedOff)).toBe(false);

        // Full-access/default thread on non-Hub projA sees ONLY project_hub.
        const fullA = yield* openSession(fullThreadA);
        const beforeList = yield* fullA.listTools();
        expect(beforeList).toContain('"name":"project_hub"');
        expect(beforeList).not.toContain('"name":"project_memory"');
        expect(beforeList).not.toContain('"name":"project_board"');
        expect(beforeList).not.toContain('"name":"project_artifact"');

        // All non-bootstrap actions fail closed before the Hub is enabled.
        for (const forbidden of [
          { action: "status" },
          { action: "list_hubs" },
          { action: "notify_user", title: "Hi", body: "Nope" },
          { action: "message_project", targetProjectId: projOther, body: "Nope" },
          { action: "update_config", nightlyDreamTime: "04:00" },
        ]) {
          const res = yield* fullA.callTool("project_hub", forbidden);
          expect(res).toContain("capability_denied");
        }

        // Cross-project and cross-environment bootstrap_project attempts fail closed.
        expect(
          yield* fullA.callTool("project_hub", {
            action: "bootstrap_project",
            projectId: projOther,
            goal: "Cross-project denied",
            createCoordinatorThread: false,
          }),
        ).toContain("capability_denied");
        expect(
          yield* fullA.callTool("project_hub", {
            action: "bootstrap_project",
            targetProjectId: projOther,
            goal: "Cross-project targetProjectId denied",
            createCoordinatorThread: false,
          }),
        ).toContain("capability_denied");
        expect(
          yield* fullA.callTool("project_hub", {
            action: "bootstrap_project",
            targetEnvironmentId: EnvironmentId.make("env-remote-other"),
            goal: "Cross-env denied",
            createCoordinatorThread: false,
          }),
        ).toContain("capability_denied");
        expect(yield* hub.isEnabled(projOther)).toBe(false);
        expect(yield* hub.isEnabled(projA)).toBe(false);

        // Self-project bootstrap with omitted projectId succeeds for projA.
        const bootA = yield* fullA.callTool("project_hub", {
          action: "bootstrap_project",
          goal: "Bootstrap own project A",
          createCoordinatorThread: false,
        });
        expect(bootA).not.toContain('"isError":true');
        expect(bootA).toContain(projA);
        expect(yield* hub.isEnabled(projA)).toBe(true);

        // Immediately after bootstrap, tools/list reflects the enabled Hub with no stale cache.
        const afterList = yield* fullA.listTools();
        expect(afterList).toContain('"name":"project_hub"');
        expect(afterList).toContain('"name":"project_memory"');
        expect(afterList).toContain('"name":"project_board"');
        expect(afterList).toContain('"name":"project_artifact"');
        const memList = yield* fullA.callTool("project_memory", { action: "list" });
        expect(memList).not.toContain('"isError":true');
        expect(memList).toContain("MEMORY.md");

        // Explicit matching projectId also succeeds for projB.
        const fullB = yield* openSession(fullThreadB);
        const bootB = yield* fullB.callTool("project_hub", {
          action: "bootstrap_project",
          projectId: projB,
          goal: "Bootstrap own project B",
          createCoordinatorThread: false,
        });
        expect(bootB).not.toContain('"isError":true');
        expect(bootB).toContain(projB);
        expect(yield* hub.isEnabled(projB)).toBe(true);

        // Auth hot path must use the narrow getThreadMcpAuthInfo query, never full getThreadShell.
        expect(projectionShellLookups).toBe(0);
      }),
    ).pipe(
      Effect.provide(
        authLayer.pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(ManagedPolicy.layerTest()),
        ),
      ),
    );
  },
);
