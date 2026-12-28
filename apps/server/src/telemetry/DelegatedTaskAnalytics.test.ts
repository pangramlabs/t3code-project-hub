import { EventId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "./DelegatedTaskAnalytics.ts";
import * as ProviderUsageAnalytics from "./ProviderUsageAnalytics.ts";

const providers = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: "codex",
    auth: { status: "authenticated" },
    models: [{ slug: "gpt-6-sol", isCustom: false }],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const parentThreadId = ThreadId.make("thread:project:hub:coord");

const makeSubagentEvent = (input: {
  readonly id: string;
  readonly childThreadId: ThreadId | null;
  readonly prompt: string;
}): OrchestrationV2DomainEvent => {
  const now = DateTime.makeUnsafe(10_000);
  const payload: OrchestrationV2Subagent = {
    id: NodeId.make(input.id),
    threadId: parentThreadId,
    runId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: null,
    prompt: input.prompt,
    title: "Delegated task",
    model: "gpt-6-sol",
    status: "completed",
    result: "done",
    startedAt: DateTime.makeUnsafe(1_000),
    completedAt: now,
    updatedAt: now,
  };
  return {
    id: EventId.make(`event:${input.id}`),
    type: "subagent.updated",
    threadId: parentThreadId,
    occurredAt: now,
    payload,
  };
};

describe("DelegatedTaskAnalytics", () => {
  it.effect(
    "emits delegateRole from ProviderTurnAnalytics lookup, taskPrompt fallback, and general default",
    () =>
      Effect.gen(function* () {
        const recordedThreadId = ThreadId.make("thread:delegated-task:recorded");
        const fallbackThreadId = ThreadId.make("thread:delegated-task:restarted");
        const recordedEvents: Array<Record<string, unknown>> = [];
        const allRecorded = yield* Deferred.make<void>();
        const events = [
          // Recorded in ProviderTurnAnalytics (e.g., explicit "general" or "implementation").
          makeSubagentEvent({
            id: "subagent:recorded",
            childThreadId: recordedThreadId,
            prompt: "Follow-up task without role prefix",
          }),
          // Restart fallback: not in lookup, parsed from taskPrompt prefix.
          makeSubagentEvent({
            id: "subagent:fallback",
            childThreadId: fallbackThreadId,
            prompt: taskPrompt({ task: "Review diff", role: "review" }),
          }),
          // Remote task (childThreadId === null) with no role prefix -> defaults to "general".
          makeSubagentEvent({
            id: "subagent:remote-general",
            childThreadId: null,
            prompt: "Run checks remotely",
          }),
        ];

        const providerTurnLayer = ProviderUsageAnalytics.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(AnalyticsService.AnalyticsService)({
                record: () => Effect.succeed(true),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        );

        const analyticsLayer = Layer.mock(AnalyticsService.AnalyticsService)({
          record: (event, properties) =>
            Effect.gen(function* () {
              if (event === "mcp.delegated_task.finished") {
                recordedEvents.push(properties as Record<string, unknown>);
                if (recordedEvents.length === events.length) {
                  yield* Deferred.succeed(allRecorded, undefined).pipe(Effect.ignore);
                }
              }
              return true;
            }),
        });

        const deps = Layer.mergeAll(
          providerTurnLayer,
          analyticsLayer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.succeed({
                id: parentThreadId,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-6-sol",
                },
              } as unknown as OrchestrationV2ThreadShell),
            streamDomainEvents: Stream.fromIterable(events),
          }),
          Layer.succeed(ServerActivation, Effect.void),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
            yield* turnAnalytics.recordDelegateRole(recordedThreadId, "implementation");
            yield* Layer.build(DelegatedTaskAnalytics.layer);
            yield* Deferred.await(allRecorded);
          }).pipe(Effect.provide(deps)),
        );

        expect(recordedEvents).toHaveLength(3);
        expect(recordedEvents[0]).toMatchObject({
          status: "completed",
          delegateRole: "implementation",
        });
        expect(recordedEvents[1]).toMatchObject({
          status: "completed",
          delegateRole: "review",
        });
        expect(recordedEvents[2]).toMatchObject({
          status: "completed",
          delegateRole: "general",
        });
      }),
  );
});
