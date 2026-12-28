import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

describe("ClaudeAdapter Project Hub dream scoping", () => {
  it("scopes claudeMcpQueryOverrides pre-approvals strictly to session.allowedTools and isolates native/user MCP servers", () => {
    const threadId = ThreadId.make("thread:dream:claude-scoped");
    const mcpSession: McpProviderSession.McpProviderSessionConfig = {
      environmentId: EnvironmentId.make(`environment-${threadId}`),
      threadId,
      providerSessionId: `mcp-session-${threadId}`,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-claude-dream-token",
      browserToolsAvailable: false,
      capabilities: new Set(),
      allowedTools: new Set(["project_memory"]),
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
    };
    for (const readOnlySandbox of [false, true]) {
      const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
        mcpSession,
        readOnlySandbox,
      });
      assert.deepEqual(overrides.allowedTools, ["mcp__t3-code__project_memory"]);
      assert.equal(overrides.strictMcpConfig, true);
      assert.deepEqual(Object.keys(overrides.mcpServers ?? {}), ["t3-code"]);
      if (readOnlySandbox) {
        assert.deepEqual(
          overrides.disallowedTools,
          ClaudeAdapter.CLAUDE_READ_ONLY_DISALLOWED_TOOLS,
        );
      } else {
        assert.isUndefined(overrides.disallowedTools);
      }

      const dreamQueryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
        ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        }),
      );
      assert.equal(dreamQueryPolicy.permissionMode, "dontAsk");
      assert.deepEqual(dreamQueryPolicy.tools, ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS);
      assert.isUndefined(dreamQueryPolicy.allowDangerouslySkipPermissions);

      const queryOptions = ClaudeAdapter.makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        nativeThreadId: "dream-native-thread",
        resume: false,
        cwd: "/workspace",
        settings: {
          ...DEFAULT_CLAUDE_SETTINGS,
          launchArgs: "--mcp-config /tmp/user-mcp.json",
        },
        tools: dreamQueryPolicy.tools ?? ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        permissionMode: dreamQueryPolicy.permissionMode,
        ...(overrides.allowedTools === undefined ? {} : { allowedTools: overrides.allowedTools }),
        ...(overrides.disallowedTools === undefined
          ? {}
          : { disallowedTools: overrides.disallowedTools }),
        ...(overrides.mcpServers === undefined ? {} : { mcpServers: overrides.mcpServers }),
        ...(overrides.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
      });
      assert.equal(queryOptions.strictMcpConfig, true);
      assert.deepEqual(Object.keys(queryOptions.mcpServers ?? {}), ["t3-code"]);
      assert.notProperty(queryOptions.extraArgs ?? {}, "mcp-config");
      if (readOnlySandbox) {
        assert.deepEqual(queryOptions.disallowedTools, [
          ...ClaudeAdapter.CLAUDE_READ_ONLY_DISALLOWED_TOOLS,
        ]);
      }
    }
  });

  it.effect(
    "allows dream project_memory read, edit, and finish unattended via canUseTool in approval-required mode while still prompting on Edit, Bash, and other T3 MCP tools",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-hub-",
        });
        const fake = yield* makeFakeClaudeQueryRunner({
          sessionId: "claude-dream-session",
          manual: true,
        });
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path,
          random,
          idAllocator,
          queryRunner: fake.runner,
          resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
        });

        const threadId = ThreadId.make("thread:dream:claude-can-use-tool");
        const modelSelection = {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-sonnet-4-6",
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace",
        });
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make(`environment-${threadId}`),
          threadId,
          providerSessionId: `mcp-session-${threadId}`,
          providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-claude-dream-token",
          browserToolsAvailable: false,
          capabilities: new Set(),
          allowedTools: new Set(["project_memory"]),
        });

        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-dream"),
          modelSelection,
          runtimePolicy,
          promptSuggestions: Effect.succeed(false),
          backgroundCompaction: Effect.succeed(false),
        });
        const thread = yield* harness.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turn = yield* thread.startTurn("Consolidate memory.", {
          runtimePolicy,
        });

        const openedOptions = fake.controller.latestOptions();
        assert.deepEqual(openedOptions?.allowedTools, ["mcp__t3-code__project_memory"]);
        assert.equal(openedOptions?.strictMcpConfig, true);
        assert.deepEqual(Object.keys(openedOptions?.mcpServers ?? {}), ["t3-code"]);

        for (const [toolUseID, toolInput] of [
          ["dream-read", { action: "read", relPath: "MEMORY.md" }],
          [
            "dream-edit",
            { action: "edit", relPath: "MEMORY.md", oldStr: "a", newStr: "b", expectedRevision: 1 },
          ],
          ["dream-finish", { action: "dream_finish", summary: "Consolidated." }],
        ] as const) {
          const decision = yield* fake.controller.requestToolPermission({
            toolName: "mcp__t3-code__project_memory",
            toolInput,
            toolUseID,
            requestId: `req-${toolUseID}`,
          });
          assert.equal(decision?.behavior, "allow");
        }
        assert.equal(harness.requests().length, 0);

        const seenRequestIds = new Set<string>();
        for (const [toolUseID, toolName, toolInput] of [
          [
            "blocked-edit",
            "Edit",
            { file_path: "/workspace/README.md", old_string: "a", new_string: "b" },
          ],
          ["blocked-bash", "Bash", { command: "rm -rf /workspace" }],
          ["blocked-mcp", "mcp__t3-code__delegate_task", { task: "nope" }],
        ] as const) {
          const pending = yield* fake.controller
            .requestToolPermission({
              toolName,
              toolInput,
              toolUseID,
              requestId: `req-${toolUseID}`,
            })
            .pipe(Effect.forkScoped);
          const requestEvent = yield* harness.awaitEventOf(
            "runtime_request.updated",
            (event) =>
              event.runtimeRequest.status === "pending" &&
              !seenRequestIds.has(event.runtimeRequest.id),
          );
          seenRequestIds.add(requestEvent.runtimeRequest.id);
          yield* turn.respond({ requestId: requestEvent.runtimeRequest.id, decision: "decline" });
          const decision = yield* Fiber.join(pending);
          assert.equal(decision?.behavior, "deny");
        }
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});
