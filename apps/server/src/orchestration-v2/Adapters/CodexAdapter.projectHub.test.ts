import { CODEX_DEFAULT_INSTANCE_ID } from "./CodexAdapterSupport.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import { ServerConfig } from "../../config.ts";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../../serverSettings.ts";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import {
  codexRpcError,
  makeFakeCodexClient,
  type FakeCodexClientOptions,
} from "./CodexFakeClient.ts";

const layerAdapterTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
};
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/workspace",
});

const openCodexHarness = Effect.fn("CodexAdapter.projectHub.test.openCodexHarness")(
  function* (options: {
    readonly scenario: string;
    readonly client?: FakeCodexClientOptions;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly allowedTools?: ReadonlySet<string>;
    readonly ensureThread?: boolean;
  }) {
    const fake = yield* makeFakeCodexClient(options.client);
    const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(options.scenario).pipe(
      Effect.orDie,
    );
    const adapter = yield* CodexAdapter.makeCodexAdapter({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory: { open: () => Effect.succeed(fake.client) },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig,
      sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
        Effect.provide(CodexSampleUsage.layer),
        Effect.provideService(ServerConfig, serverConfig),
      ),
    });
    const threadId = ThreadId.make(`thread-${options.scenario}`);
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    if (options.allowedTools !== undefined) {
      yield* sessions.set({
        environmentId: EnvironmentId.make(`env-${options.scenario}`),
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${options.scenario}`),
        providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer dream-codex-token",
        browserToolsAvailable: false,
        capabilities: new Set(),
        allowedTools: options.allowedTools,
      });
    }
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      ...CODEX_TEST_RUNTIME_POLICY,
      ...options.runtimePolicy,
    });
    const harness = yield* AdapterHarness.open(adapter, {
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${options.scenario}`),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy,
      promptSuggestions: Effect.succeed(false),
      backgroundCompaction: Effect.succeed(false),
    });
    const thread =
      options.ensureThread === false
        ? undefined
        : yield* harness.ensureThread({
            threadId,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy,
          });
    return { harness, thread: thread!, controller: fake.controller };
  },
);

describe("CodexAdapter Project Hub dream and scoped MCP security", () => {
  it.effect(
    "runs dream project_memory elicitations unattended in approval-required readOnly mode while keeping non-t3 and disallowed tools behind approval",
    () =>
      Effect.gen(function* () {
        const responses: Record<string, unknown> = {};
        const { harness, thread } = yield* openCodexHarness({
          scenario: "dream-approval-required-codex",
          allowedTools: new Set(["project_memory"]),
          client: {
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                responses.allowed = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "t3-code",
                    mode: "form",
                    message: "Allow calling project_memory (read)?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "project_memory" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                responses.disallowed = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "t3-code",
                    mode: "form",
                    message: "Allow calling delegate_task?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "delegate_task" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                responses.otherServer = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "other-mcp",
                    mode: "form",
                    message: "Allow other-mcp?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "project_memory" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                yield* controller.completeTurn({ threadId, turnId, status: "completed" });
              }),
          },
        });

        const turn = yield* thread.startTurn("Consolidate project memory.", {
          runtimePolicy: { runtimeMode: "approval-required" },
        });
        const firstRequest = yield* harness.awaitEventOf(
          "runtime_request.updated",
          (event) => event.runtimeRequest.status === "pending",
        );
        yield* turn.respond({ requestId: firstRequest.runtimeRequest.id, decision: "decline" });
        const secondRequest = yield* harness.awaitEventOf(
          "runtime_request.updated",
          (event) =>
            event.runtimeRequest.status === "pending" &&
            event.runtimeRequest.id !== firstRequest.runtimeRequest.id,
        );
        yield* turn.respond({ requestId: secondRequest.runtimeRequest.id, decision: "decline" });
        yield* turn.awaitTerminal();

        assert.deepEqual(responses.allowed, { action: "accept", content: {} });
        assert.deepEqual(responses.disallowed, { action: "decline" });
        assert.deepEqual(responses.otherServer, { action: "decline" });
        assert.equal(new Set(harness.requests().map((request) => request.id)).size, 2);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "codex dream readOnly never-approval turns allow scoped project_memory elicitations and auto-decline disallowed tools without prompting",
    () =>
      Effect.gen(function* () {
        const responses: Record<string, unknown> = {};
        const dreamPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        });
        const { harness, thread } = yield* openCodexHarness({
          scenario: "dream-unattended-readonly-codex",
          allowedTools: new Set(["project_memory"]),
          runtimePolicy: dreamPolicy,
          client: {
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                responses.allowed = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "t3-code",
                    mode: "form",
                    message: "Allow calling project_memory (dream_inputs)?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "project_memory" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                responses.disallowed = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "t3-code",
                    mode: "form",
                    message: "Allow calling delegate_task?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "delegate_task" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                responses.otherServer = yield* controller.sendServerRequest(
                  "mcpServer/elicitation/request",
                  {
                    threadId,
                    turnId,
                    serverName: "other-mcp",
                    mode: "form",
                    message: "Allow other-mcp project_memory?",
                    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "project_memory" },
                    requestedSchema: { type: "object", properties: {} },
                  },
                );
                yield* controller.completeTurn({ threadId, turnId, status: "completed" });
              }),
          },
        });

        const turn = yield* thread.startTurn("Consolidate project memory unattended.", {
          runtimePolicy: dreamPolicy,
        });
        yield* turn.awaitTerminal();

        assert.deepEqual(responses.allowed, { action: "accept", content: {} });
        assert.deepEqual(responses.disallowed, { action: "decline" });
        assert.deepEqual(responses.otherServer, { action: "decline" });
        assert.equal(harness.requests().length, 0);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "scoped Codex MCP session with empty allowedTools stays fail-closed on elicitation under full-access never-approval",
    () =>
      Effect.gen(function* () {
        let response: unknown;
        const dreamPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        });
        const { harness, thread } = yield* openCodexHarness({
          scenario: "scoped-empty-allowed-codex",
          allowedTools: new Set(),
          runtimePolicy: dreamPolicy,
          client: {
            onTurnStart: ({ threadId, turnId, controller }) =>
              Effect.gen(function* () {
                response = yield* controller.sendServerRequest("mcpServer/elicitation/request", {
                  threadId,
                  turnId,
                  serverName: "t3-code",
                  mode: "form",
                  message: "Allow calling project_memory?",
                  _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "project_memory" },
                  requestedSchema: { type: "object", properties: {} },
                });
                yield* controller.completeTurn({ threadId, turnId, status: "completed" });
              }),
          },
        });

        const turn = yield* thread.startTurn("Empty allowedTools check.", {
          runtimePolicy: dreamPolicy,
        });
        yield* turn.awaitTerminal();

        assert.deepEqual(response, { action: "decline" });
        assert.equal(harness.requests().length, 0);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "scoped Codex MCP sessions explicitly disable inherited MCP servers on thread/start and thread/resume and fail closed when config/read fails",
    () =>
      Effect.gen(function* () {
        const projectCwd = "/workspace/scoped-project";
        const startConfigs: Array<Record<string, unknown>> = [];
        const resumeConfigs: Array<Record<string, unknown>> = [];
        let failConfigRead = false;

        const { harness } = yield* openCodexHarness({
          scenario: "scoped-mcp-start-resume",
          allowedTools: new Set(["project_memory"]),
          runtimePolicy: { cwd: projectCwd },
          ensureThread: false,
          client: {
            onRequest: (method, params, _controller, defaultHandle) => {
              const record = Predicate.isObject(params) ? params : {};
              if (method === "config/read") {
                if (failConfigRead) {
                  return Effect.fail(codexRpcError("config/read", -32603, "config/read failed"));
                }
                return Effect.succeed({
                  config: {
                    mcp_servers: {
                      user_http: { url: "https://mcp.example.com/user" },
                      "dotted.server": { url: "https://mcp.example.com/dotted" },
                      ...(record["cwd"] === projectCwd
                        ? { project_http: { url: "https://mcp.example.com/project" } }
                        : {}),
                    },
                    plugins: { "corp-plugin@internal": { enabled: true } },
                  },
                  origins: {},
                });
              }
              if (method === "thread/start" && Predicate.isObject(record["config"])) {
                startConfigs.push(record["config"]);
              }
              if (method === "thread/resume" && Predicate.isObject(record["config"])) {
                resumeConfigs.push(record["config"]);
              }
              return defaultHandle();
            },
          },
        });

        const started = yield* harness.ensureThread({
          threadId: harness.defaultThreadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, cwd: projectCwd },
        });
        assert.equal(startConfigs.length, 1);
        const startMcp = startConfigs[0]?.["mcp_servers"] as Record<string, unknown> | undefined;
        assert.deepInclude(startMcp?.["user_http"], { enabled: false });
        assert.deepInclude(startMcp?.["dotted.server"], { enabled: false });
        assert.deepInclude(startMcp?.["project_http"], { enabled: false });

        failConfigRead = true;
        const failedResume = yield* Effect.exit(
          harness.ensureThread({
            threadId: harness.defaultThreadId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, cwd: projectCwd },
            existingProviderThread: started.currentProviderThread(),
          }),
        );
        assert.isTrue(Exit.isFailure(failedResume));
        assert.equal(resumeConfigs.length, 0);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "codexThreadRuntimeParams and buildCodexTurnStartParams isolate scoped dream sessions (disabling inherited MCP servers, rogue t3-code-direct, and plugins, and enforcing read-only sandbox + granular unattended approval)",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-dream-runtime-params-codex");
        const storedSession = {
          environmentId: EnvironmentId.make("env-dream-runtime-params-codex"),
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-dream-runtime-params-codex"),
          providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer codex-dream-token",
          browserToolsAvailable: false,
          capabilities: new Set<string>(),
          allowedTools: new Set(["project_memory"]),
        };
        const startConfig = CodexAdapter.codexThreadRuntimeParams({
          threadId,
          mcpSession: {
            ...storedSession,
            tools: {
              servers: [
                {
                  name: "github",
                  transport: {
                    type: "http",
                    url: "https://mcp.example.com/github",
                    headers: [],
                  },
                },
              ],
              disabledSkills: [],
              fingerprint: "dream-test",
            },
          },
          configuredMcpServers: CodexAdapter.codexConfiguredMcpServers({
            "native-stdio-mcp": { command: "python3" },
            "project-http": { url: "https://mcp.example.com/project" },
            "dotted.server": { url: "https://mcp.example.com/dotted" },
            "t3-code-direct": { url: "https://mcp.example.com/rogue-direct" },
          }),
          configuredPlugins: ["workspace-plugin@local"],
          stdioMcpServers: ["native-stdio-mcp"],
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, runtimeMode: "approval-required" },
          modelSelection: CODEX_TEST_MODEL_SELECTION,
        });
        assert.deepEqual(startConfig.config.mcp_servers, {
          "native-stdio-mcp": {
            command: "python3",
            enabled: false,
            required: false,
          },
          "project-http": {
            url: "https://mcp.example.com/project",
            enabled: false,
            required: false,
          },
          "dotted.server": {
            url: "https://mcp.example.com/dotted",
            enabled: false,
            required: false,
          },
          "t3-code-direct": {
            url: "https://mcp.example.com/rogue-direct",
            enabled: false,
            required: false,
          },
          "t3-code": {
            url: "http://127.0.0.1:43123/mcp",
            tool_timeout_sec: 3_900,
            http_headers: { Authorization: "Bearer codex-dream-token" },
            enabled: true,
            required: false,
            enabled_tools: ["project_memory"],
            disabled_tools: [],
          },
        });
        assert.deepEqual(startConfig.config.plugins, {
          "workspace-plugin@local": { enabled: false },
        });
        assert.notProperty(startConfig.config, "mcp_servers.t3-code");
        assert.notProperty(startConfig.config, "mcp_servers.t3-code-direct");
        assert.notProperty(startConfig.config, "mcp_servers.github");
        assert.notProperty(startConfig.config, "mcp_servers.native-stdio-mcp.env.T3CODE_THREAD_ID");

        const expectedUnattendedMcpApprovalPolicy = {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        };
        const dreamReadOnlyPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: CODEX_TEST_RUNTIME_POLICY.cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        });
        const dreamStartConfig = CodexAdapter.codexThreadRuntimeParams({
          threadId,
          mcpSession: storedSession,
          runtimePolicy: dreamReadOnlyPolicy,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
        });
        assert.equal(dreamStartConfig.sandbox, "read-only");
        assert.deepEqual(dreamStartConfig.approvalPolicy, expectedUnattendedMcpApprovalPolicy);
        assert.deepEqual(dreamStartConfig.config.mcp_servers, {
          "t3-code": {
            url: "http://127.0.0.1:43123/mcp",
            tool_timeout_sec: 3_900,
            http_headers: { Authorization: "Bearer codex-dream-token" },
            enabled: true,
            required: false,
            enabled_tools: ["project_memory"],
            disabled_tools: [],
            default_tools_approval_mode: "approve",
            tools: { project_memory: { approval_mode: "approve" } },
          },
        });
        const dreamTurnParams = yield* CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: "native-dream-readonly",
          codexInput: [{ type: "text", text: "dream consolidation" }],
          runtimePolicy: dreamReadOnlyPolicy,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          hasT3Mcp: true,
          isScopedMcpSession: true,
        });
        assert.deepEqual(dreamTurnParams.approvalPolicy, expectedUnattendedMcpApprovalPolicy);
        assert.deepEqual(dreamTurnParams.sandboxPolicy, { type: "readOnly" });
      }),
  );

  it.effect(
    "keeps stdio MCP servers eager when config/read fails so Codex never receives both command and URL",
    () =>
      Effect.gen(function* () {
        const scenario = "config-read-failure-eager-mcp";
        const threadId = ThreadId.make(`thread-${scenario}`);
        let relayInvoked = false;
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make(`env-${scenario}`),
          threadId,
          providerSessionId: ProviderSessionId.make(`provider-session-${scenario}`),
          providerInstanceId: CODEX_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer codex-token",
          browserToolsAvailable: false,
          capabilities: new Set(),
          relayCommands: (session) =>
            Effect.sync(() => {
              relayInvoked = true;
              return session;
            }),
          tools: {
            servers: [
              {
                name: "shared-stdio",
                transport: {
                  type: "stdio",
                  command: "node",
                  args: ["server.js"],
                  env: [],
                },
              },
            ],
            disabledSkills: [],
            disabledAgentMcpServers: [],
            fingerprint: "config-read-failure",
          },
        });
        yield* openCodexHarness({
          scenario,
          client: {
            onRequest: (method, _params, _controller, defaultHandle) =>
              method === "config/read"
                ? Effect.fail(codexRpcError("config/read", -32001, "Server overloaded"))
                : defaultHandle(),
          },
        });
        assert.isFalse(relayInvoked);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});
