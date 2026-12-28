import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { MAX_RELAY_SUMMARY_TEXT_LENGTH } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadNotificationSummaryService from "./ThreadNotificationSummaryService.ts";

const THREAD_A = ThreadId.make("thread-notify-a");
const THREAD_B = ThreadId.make("thread-notify-b");
const THREAD_C = ThreadId.make("thread-notify-c");
const RUN_1 = RunId.make("run-1");
const RUN_2 = RunId.make("run-2");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "t3-code", version: "0.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t3-code", version: "0.0.0" },
  },
  getClient: Effect.die("unused"),
});

const parseToolJson = (result: McpSchema.CallToolResult): unknown => {
  const first = result.content[0];
  return first?.type === "text" ? JSON.parse(first.text) : undefined;
};

const makeThreadToolkitLayer = (shell: OrchestrationV2ThreadShell) => {
  const summariesLayer = ThreadNotificationSummaryService.layer;
  const toolkitLayer = McpHttpServer.layerThreadToolkit.pipe(
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(summariesLayer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(id === shell.id ? shell : null),
      }),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return Layer.merge(toolkitLayer, summariesLayer);
};

describe("ThreadNotificationSummaryService", () => {
  it.effect("scopes summaries to (threadId, runId) and prevents cross-run bleed", () =>
    Effect.gen(function* () {
      const service = yield* ThreadNotificationSummaryService.make();
      const saved = yield* service.setSummary({
        threadId: THREAD_A,
        runId: RUN_1,
        summary: "  Auth middleware refactored;\n\t14/14 tests pass  ",
      });
      assert.equal(saved, "Auth middleware refactored; 14/14 tests pass");
      assert.equal(
        yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }),
        "Auth middleware refactored; 14/14 tests pass",
      );
      assert.isNull(yield* service.getSummary({ threadId: THREAD_A, runId: RUN_2 }));
      assert.isNull(yield* service.getSummary({ threadId: THREAD_A, runId: null }));

      yield* service.clearThread(THREAD_A);
      assert.isNull(yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }));
    }),
  );

  it.effect("enforces LRU eviction, whitespace rejection, and 120-char normalization", () =>
    Effect.gen(function* () {
      const service = yield* ThreadNotificationSummaryService.make({ maxEntries: 2 });
      assert.isNull(
        yield* service.setSummary({ threadId: THREAD_A, runId: RUN_1, summary: "  \n\t  " }),
      );
      yield* service.setSummary({ threadId: THREAD_A, runId: RUN_1, summary: "First" });
      yield* service.setSummary({ threadId: THREAD_B, runId: RUN_1, summary: "Second" });
      // Refresh THREAD_A so THREAD_B becomes the oldest entry.
      yield* service.setSummary({ threadId: THREAD_A, runId: RUN_1, summary: "First updated" });
      yield* service.setSummary({ threadId: THREAD_C, runId: RUN_1, summary: "Third" });

      assert.equal(
        yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }),
        "First updated",
      );
      assert.isNull(yield* service.getSummary({ threadId: THREAD_B, runId: RUN_1 }));
      assert.equal(yield* service.getSummary({ threadId: THREAD_C, runId: RUN_1 }), "Third");

      const longSummary = yield* service.setSummary({
        threadId: THREAD_A,
        runId: RUN_1,
        summary: "A".repeat(200),
      });
      assert.isNotNull(longSummary);
      assert.equal(longSummary!.length, MAX_RELAY_SUMMARY_TEXT_LENGTH);
      assert.isTrue(longSummary!.endsWith("…"));
    }),
  );

  it.effect("touches LRU recency on getSummary hit so read entries survive eviction", () =>
    Effect.gen(function* () {
      const service = yield* ThreadNotificationSummaryService.make({ maxEntries: 2 });
      yield* service.setSummary({ threadId: THREAD_A, runId: RUN_1, summary: "First" });
      yield* service.setSummary({ threadId: THREAD_B, runId: RUN_1, summary: "Second" });
      // Read THREAD_A so THREAD_B becomes the least recently used entry.
      assert.equal(yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }), "First");
      yield* service.setSummary({ threadId: THREAD_C, runId: RUN_1, summary: "Third" });

      assert.equal(yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }), "First");
      assert.isNull(yield* service.getSummary({ threadId: THREAD_B, runId: RUN_1 }));
      assert.equal(yield* service.getSummary({ threadId: THREAD_C, runId: RUN_1 }), "Third");
    }),
  );

  it.effect("scrubs secrets in setSummary and rejects secret-only summaries", () =>
    Effect.gen(function* () {
      const service = yield* ThreadNotificationSummaryService.make();
      const saved = yield* service.setSummary({
        threadId: THREAD_A,
        runId: RUN_1,
        summary: "Rotated Bearer secret12345678 and ghp_abcdefghijklmnopqrstuvwxyz123456",
      });
      assert.equal(saved, "Rotated Bearer [redacted] and [redacted]");
      assert.equal(
        yield* service.getSummary({ threadId: THREAD_A, runId: RUN_1 }),
        "Rotated Bearer [redacted] and [redacted]",
      );
      assert.isNull(
        yield* service.setSummary({
          threadId: THREAD_B,
          runId: RUN_1,
          summary: "ghp_abcdefghijklmnopqrstuvwxyz123456",
        }),
      );
      assert.isNull(yield* service.getSummary({ threadId: THREAD_B, runId: RUN_1 }));

      const quotedAndBacktick = yield* service.setSummary({
        threadId: THREAD_A,
        runId: RUN_1,
        summary: 'Updated password="my-secret-value" and Bearer `secret12345678`',
      });
      assert.equal(quotedAndBacktick, "Updated password=[redacted] and Bearer [redacted]");
    }),
  );

  it.effect("emits threadId on changes stream when a summary is updated", () =>
    Effect.gen(function* () {
      const service = yield* ThreadNotificationSummaryService.make();
      const subscriber = yield* service.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* service.setSummary({ threadId: THREAD_A, runId: RUN_1, summary: "Step 2/4" });
      const emitted = yield* Fiber.join(subscriber);
      assert.deepEqual(emitted, [THREAD_A]);
    }),
  );

  it("extracts clean plain-text summaries from Markdown while stripping fences and scrubbing secrets", () => {
    const markdown = [
      "## Summary",
      "",
      "```ts",
      "const secret = 'should-not-appear';",
      "```",
      "",
      "- Fixed **relay** payload in [agentActivityPayloads.ts](file:///repo/agentActivityPayloads.ts); `14/14` tests pass.",
      "- Kept `snake_case_name` intact.",
    ].join("\n");
    assert.equal(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(markdown),
      "Fixed relay payload in agentActivityPayloads.ts; 14/14 tests pass. Kept snake_case_name intact.",
    );

    assert.isNull(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "```bash\necho hello\n```",
      ),
    );

    const withSecrets =
      "Rotated key sk-proj-1234567890abcdef1234567890 and ghp_abcdefghijklmnopqrstuvwxyz123456 with Bearer abcdef1234567890";
    const scrubbed =
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(withSecrets);
    assert.equal(scrubbed, "Rotated key [redacted] and [redacted] with Bearer [redacted]");

    assert.equal(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "Open https://app.example/pair#token=abcdef123456 and pass Bearer `secret12345678` header.",
      ),
      "Open https://app.example/pair#token=[redacted] and pass Bearer [redacted] header.",
    );

    assert.equal(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "Visit `/pair#token=abcdef123456` to finish pairing.",
      ),
      "Visit /pair#token=[redacted] to finish pairing.",
    );

    assert.equal(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "Bearer `secret12345678`\n\nDeployed staging build.",
      ),
      "Deployed staging build.",
    );

    assert.equal(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "Configured password=\"my-secret-value\" and token='abc123456789' successfully.",
      ),
      "Configured password=[redacted] and token=[redacted] successfully.",
    );

    assert.isNull(
      ThreadNotificationSummaryService.extractNotificationSummaryFromText(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      ),
    );
  });

  it.effect("t3_thread_notify binds to caller activeRunId and works in read-only plan mode", () => {
    const shell = McpToolAccessTestkit.liveThreadShell(THREAD_A, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
      activeRunId: RUN_1,
    });
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-1"),
      requestNamespace: "session-1",
      thread: {
        threadId: THREAD_A,
        providerSessionId: "session-1",
        providerInstanceId: shell.providerInstanceId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const summaries = yield* ThreadNotificationSummaryService.ThreadNotificationSummaryService;
      const response = yield* server
        .callTool({
          name: "t3_thread_notify",
          arguments: { summary: "Plan ready:\n3 files to update" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      assert.isFalse(response.isError === true);
      assert.deepEqual(parseToolJson(response), {
        ok: true,
        summary: "Plan ready: 3 files to update",
      });
      assert.equal(
        yield* summaries.getSummary({ threadId: THREAD_A, runId: RUN_1 }),
        "Plan ready: 3 files to update",
      );

      const scrubbed = yield* server
        .callTool({
          name: "t3_thread_notify",
          arguments: {
            summary: "Rotated Bearer secret12345678 and ghp_abcdefghijklmnopqrstuvwxyz123456",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      assert.isFalse(scrubbed.isError === true);
      assert.deepEqual(parseToolJson(scrubbed), {
        ok: true,
        summary: "Rotated Bearer [redacted] and [redacted]",
      });
      assert.equal(
        yield* summaries.getSummary({ threadId: THREAD_A, runId: RUN_1 }),
        "Rotated Bearer [redacted] and [redacted]",
      );

      const secretOnly = yield* server
        .callTool({
          name: "t3_thread_notify",
          arguments: { summary: "ghp_abcdefghijklmnopqrstuvwxyz123456" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      assert.isTrue(secretOnly.isError === true);
      assert.include(JSON.stringify(parseToolJson(secretOnly)), "invalid_request");

      const blank = yield* server
        .callTool({
          name: "t3_thread_notify",
          arguments: { summary: "   \n  " },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      assert.isTrue(blank.isError === true);
      assert.include(JSON.stringify(parseToolJson(blank)), "invalid_request");
    }).pipe(Effect.provide(makeThreadToolkitLayer(shell)));
  });

  it.effect(
    "t3_thread_notify rejects calls when activeRunId is null even with pending background subagents and latestRunId",
    () => {
      const baseShell = McpToolAccessTestkit.liveThreadShell(THREAD_A, {
        activeRunId: null,
      });
      const shell: OrchestrationV2ThreadShell = {
        ...baseShell,
        status: "completed",
        latestRunId: RUN_1,
        pendingBackgroundTasks: [
          {
            taskId: "subagent-1",
            kind: "subagent",
            providerInstanceId: baseShell.providerInstanceId,
            description: "Worker",
          },
        ],
      };
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        requestNamespace: "session-1",
        thread: {
          threadId: THREAD_A,
          providerSessionId: "session-1",
          providerInstanceId: shell.providerInstanceId,
        },
        client: undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration"]),
      };

      return Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const summaries = yield* ThreadNotificationSummaryService.ThreadNotificationSummaryService;
        const response = yield* server
          .callTool({
            name: "t3_thread_notify",
            arguments: { summary: "Should not attach to completed run" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isTrue(response.isError === true);
        assert.include(JSON.stringify(parseToolJson(response)), "parent_not_active");
        assert.isNull(yield* summaries.getSummary({ threadId: THREAD_A, runId: RUN_1 }));
      }).pipe(Effect.provide(makeThreadToolkitLayer(shell)));
    },
  );

  it.effect("t3_thread_notify rejects outside MCP clients without a thread scope", () => {
    const shell = McpToolAccessTestkit.liveThreadShell(THREAD_A, { activeRunId: RUN_1 });
    const outsideScope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env-1"),
      requestNamespace: "outside-client",
      thread: undefined,
      client: {
        sessionId: "client-1",
        label: "External",
        access: "full-access",
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const exit = yield* server
        .callTool({
          name: "t3_thread_notify",
          arguments: { summary: "Should fail" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, outsideScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.exit,
        );
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(makeThreadToolkitLayer(shell)));
  });
});
