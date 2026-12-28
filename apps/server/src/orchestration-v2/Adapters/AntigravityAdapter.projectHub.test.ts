import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeAntigravityAdapter } from "./AntigravityAdapter.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
).pipe(Layer.provideMerge(NodeCrypto.layer));

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */

describe("AntigravityAdapter update_steps checklist", () => {
  it.live(
    "runs dream project_memory read, edit, and finish unattended in approval-required mode while still prompting on repo file edits",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-dream-approval-test");
        const threadId = ThreadId.make("thread:dream:antigravity-unattended");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-antigravity-dream"),
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-dream"),
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer antigravity-dream-token",
          browserToolsAvailable: false,
          capabilities: new Set(),
          allowedTools: new Set(["project_memory"]),
        });

        const permissionOutcomes: Array<{
          readonly toolCallId: string;
          readonly outcome: EffectAcpSchema.RequestPermissionResponse["outcome"];
        }> = [];
        const promptStarted = yield* Deferred.make<void>();
        const finishPrompt = yield* Deferred.make<void>();

        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* Deferred.succeed(promptStarted, undefined);
                    yield* Deferred.await(finishPrompt);
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-dream-run"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const pendingRequests: Array<OrchestrationV2RuntimeRequest> = [];
        const drainEventsFiber = yield* session.events.pipe(
          Stream.tap((event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? Effect.gen(function* () {
                  pendingRequests.push(event.runtimeRequest);
                  // Synthetic requestPermission calls have no transport frame to flush, so fork
                  // respondToRuntimeRequest and ignore its transport-queue acknowledgement wait.
                  yield* session
                    .respondToRuntimeRequest({
                      requestId: event.runtimeRequest.id,
                      decision: "decline",
                    })
                    .pipe(Effect.ignore, Effect.forkChild);
                })
              : Effect.void,
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const now = yield* DateTime.now;
        yield* session.startTurn({
          appThread: {
            createdBy: "agent",
            creationSource: "server",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-dream"),
            title: "Dream",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-dream"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-dream"),
          rootNodeId: NodeId.make("node-antigravity-dream"),
          providerThread,
          message: {
            createdBy: "agent",
            creationSource: "server",
            messageId: MessageId.make("message-antigravity-dream"),
            text: "Consolidate memory",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        yield* Deferred.await(promptStarted);

        const ask = (
          toolCallId: string,
          title: string,
          kind: EffectAcpSchema.ToolKind,
          rawInput: Record<string, unknown>,
        ) =>
          requestPermission === undefined
            ? Effect.die("the adapter must handle permission requests")
            : requestPermission(
                {
                  sessionId: "mock-session-1",
                  toolCall: { toolCallId, title, kind, rawInput },
                  options: [
                    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                  ],
                },
                { requestId: `req-${toolCallId}`, method: "session/request_permission" },
              );

        for (const [toolCallId, args] of [
          ["dream-read", { action: "read", relPath: "MEMORY.md" }],
          [
            "dream-edit",
            {
              action: "edit",
              relPath: "MEMORY.md",
              oldStr: "old",
              newStr: "new",
              expectedRevision: 1,
            },
          ],
          ["dream-finish", { action: "dream_finish", summary: "Consolidated." }],
        ] as const) {
          const response = yield* ask(toolCallId, "MCP Tool project_memory", "other", {
            ServerName: "t3-code",
            ToolName: "project_memory",
            Arguments: args,
          });
          permissionOutcomes.push({ toolCallId, outcome: response.outcome });
        }

        // Unstructured title-only match must NOT auto-approve in approval-required mode.
        const unstructured = yield* ask(
          "unstructured-title",
          "Run mcp_t3-code_project_memory?",
          "other",
          { action: "read", relPath: "MEMORY.md" },
        );
        permissionOutcomes.push({
          toolCallId: "unstructured-title",
          outcome: unstructured.outcome,
        });

        // A repo file edit must still require human approval.
        const repoEdit = yield* ask("repo-edit", "Edit README.md", "edit", {
          path: "/workspace/README.md",
        });
        permissionOutcomes.push({ toolCallId: "repo-edit", outcome: repoEdit.outcome });

        yield* Deferred.succeed(finishPrompt, undefined);
        yield* Fiber.join(drainEventsFiber);

        assert.deepEqual(
          permissionOutcomes.map((entry) => [entry.toolCallId, entry.outcome]),
          [
            ["dream-read", { outcome: "selected", optionId: "allow_once" }],
            ["dream-edit", { outcome: "selected", optionId: "allow_once" }],
            ["dream-finish", { outcome: "selected", optionId: "allow_once" }],
            ["unstructured-title", { outcome: "selected", optionId: "reject_once" }],
            ["repo-edit", { outcome: "selected", optionId: "reject_once" }],
          ],
        );
        // Both the unstructured title-only request and the repo edit surfaced pending approvals.
        assert.equal(pendingRequests.length, 2);
        assert.equal(pendingRequests[1]?.kind, "file-change");
      }).pipe(Effect.provide(layerSession)),
  );
});
