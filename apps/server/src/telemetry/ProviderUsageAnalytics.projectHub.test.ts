import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import {
  DelegateRoleStore,
  ProviderTurnAnalytics,
  classifyHubRole,
  layer,
  providerTurnProperties,
  type DelegateRole,
  type HubRole,
  type ProviderTurnAnalyticsContext,
  type ProviderTurnSegment,
} from "./ProviderUsageAnalytics.ts";

const providers = [
  { driver: "codex", models: [{ slug: "gpt-6-sol" }] },
  { driver: "pi", models: [{ slug: "/Users/jane/models/llama.gguf", aliases: ["pi-local"] }] },
  { driver: "claudeAgent", models: [{ slug: "claude-opus-5-5" }, { slug: "claude-haiku-4-5" }] },
  // Antigravity ships models before the bundled manifest lists them.
  {
    driver: "antigravity",
    models: [
      { slug: "gemini-4-neon", aliases: ["antigravity-default"] },
      { slug: "gemini-4-hydrogen" },
    ],
  },
].map(
  ({ driver, models }) =>
    ({
      instanceId: ProviderInstanceId.make(driver),
      driver,
      auth: { status: "authenticated" },
      models: models.map((model) => ({ ...model, isCustom: false })),
    }) as unknown as ServerProvider,
);
const label = (driver: string, model: string) => modelLabel(providers, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (input: number, output: number, extra: Partial<TurnTokenUsage> = {}) =>
  ({
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: input,
    outputTokens: output,
    ...extra,
  }) as TurnTokenUsage;

const turn = (
  id: string,
  usage: TurnTokenUsage | undefined,
  status: OrchestrationV2ProviderTurn["status"] = "completed",
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status,
  startedAt: at(1_000),
  completedAt: at(4_000),
  ...(usage === undefined ? {} : { turnTokenUsage: usage }),
});

const context = (
  runId: string,
  segment: ProviderTurnSegment,
  model = "gpt-6-sol",
): ProviderTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model,
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string, childrenRunning = false) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning,
});

describe("provider usage reporting", () => {
  it("classifies coordinator, dream, direct/nested Hub worker, and regular threads into closed hubRole values", () => {
    const coordinatorId = ThreadId.make("thread:project:mcp%3Aproj-1:coord-1");
    const ordinaryProjectThreadId = ThreadId.make("thread:project:mcp%3Aproj-1:ordinary-1");
    const dreamId = ThreadId.make("thread:dream:run-1");
    const regularId = ThreadId.make("thread:regular-1");
    const workerId = ThreadId.make("thread:delegated-task:worker-1");
    const nestedWorkerId = ThreadId.make("thread:delegated-task:worker-2");
    const regularSubagentId = ThreadId.make("thread:delegated-task:regular-child");
    const ordinaryProjectSubagentId = ThreadId.make("thread:delegated-task:ordinary-project-child");
    const isCoordinator = (threadId: ThreadId) => threadId === coordinatorId;

    expect(
      classifyHubRole(
        {
          id: coordinatorId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: coordinatorId,
          },
        },
        isCoordinator,
      ),
    ).toBe("coordinator");
    // An ordinary project thread with the exact same `thread:project:` prefix is NOT a Coordinator.
    expect(
      classifyHubRole(
        {
          id: ordinaryProjectThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ordinaryProjectThreadId,
          },
        },
        isCoordinator,
      ),
    ).toBe("regular");
    // Without a Hub coordinator matcher, even a `thread:project:` ID stays "regular".
    expect(
      classifyHubRole({
        id: coordinatorId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: coordinatorId },
      }),
    ).toBe("regular");
    expect(
      classifyHubRole(
        {
          id: dreamId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: dreamId },
        },
        isCoordinator,
      ),
    ).toBe("dream");
    expect(
      classifyHubRole(
        {
          id: workerId,
          lineage: {
            parentThreadId: coordinatorId,
            relationshipToParent: "subagent",
            rootThreadId: coordinatorId,
          },
        },
        isCoordinator,
      ),
    ).toBe("worker");
    expect(
      classifyHubRole(
        {
          id: nestedWorkerId,
          lineage: {
            parentThreadId: workerId,
            relationshipToParent: "subagent",
            rootThreadId: coordinatorId,
          },
        },
        isCoordinator,
      ),
    ).toBe("worker");
    // A subagent of an ordinary `thread:project:` thread is NOT a Hub worker.
    expect(
      classifyHubRole(
        {
          id: ordinaryProjectSubagentId,
          lineage: {
            parentThreadId: ordinaryProjectThreadId,
            relationshipToParent: "subagent",
            rootThreadId: ordinaryProjectThreadId,
          },
        },
        isCoordinator,
      ),
    ).toBe("regular");
    expect(
      classifyHubRole(
        {
          id: regularId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: regularId },
        },
        isCoordinator,
      ),
    ).toBe("regular");
    expect(
      classifyHubRole(
        {
          id: regularSubagentId,
          lineage: {
            parentThreadId: regularId,
            relationshipToParent: "subagent",
            rootThreadId: regularId,
          },
        },
        isCoordinator,
      ),
    ).toBe("regular");
    // A fork of a coordinator is not a delegated subagent worker.
    expect(
      classifyHubRole(
        {
          id: ThreadId.make("thread:forked-coord"),
          lineage: {
            parentThreadId: coordinatorId,
            relationshipToParent: "fork",
            rootThreadId: coordinatorId,
          },
        },
        isCoordinator,
      ),
    ).toBe("regular");
  });

  it.effect(
    "emits closed-enum hubRole and delegateRole on turn and request events, omitting delegateRole on non-subagents",
    () => {
      const recorded: Array<readonly [string, Record<string, unknown>]> = [];
      const layerTest = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              AnalyticsService.AnalyticsService,
              makeTestAnalytics((event, properties) =>
                Effect.sync(() => {
                  recorded.push([event, properties as Record<string, unknown>]);
                  return true;
                }),
              ),
            ),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const analytics = yield* ProviderTurnAnalytics;

        // Delegated Hub worker with explicit delegateRole + native child turn.
        const workerContext: ProviderTurnAnalyticsContext = {
          ...context("run-worker", "initial"),
          origin: { createdBy: "agent", creationSource: "mcp", scheduled: false, subagent: true },
          hubRole: "worker",
          delegateRole: "implementation",
        };
        yield* analytics.runStarted({
          runId: RunId.make("run-worker"),
          driver: "codex",
          context: workerContext,
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: workerContext,
          providerTurn: turn("worker-root", complete(100, 20)),
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: {
            ...workerContext,
            origin: {
              createdBy: "agent",
              creationSource: "provider",
              scheduled: false,
              subagent: true,
            },
            segment: "native_child",
          },
          providerTurn: turn("worker-native-child", complete(15, 5)),
        });
        yield* analytics.runSettled(settled("run-worker"));

        // Non-delegated coordinator: hubRole emitted, delegateRole omitted.
        const coordContext: ProviderTurnAnalyticsContext = {
          ...context("run-coord", "initial"),
          origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
          hubRole: "coordinator",
        };
        yield* analytics.runStarted({
          runId: RunId.make("run-coord"),
          driver: "codex",
          context: coordContext,
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: coordContext,
          providerTurn: turn("coord-root", complete(40, 10)),
        });
        yield* analytics.runSettled(settled("run-coord"));

        // Linked-environment delegate has top-level lineage (subagent: false) yet reports delegateRole.
        const linkedDelegateContext: ProviderTurnAnalyticsContext = {
          ...context("run-linked-delegate", "initial"),
          origin: { createdBy: "agent", creationSource: "mcp", scheduled: false, subagent: false },
          hubRole: "regular",
          delegateRole: "review",
        };
        yield* analytics.runStarted({
          runId: RunId.make("run-linked-delegate"),
          driver: "codex",
          context: linkedDelegateContext,
        });
        yield* analytics.turnCompleted({
          driver: "codex",
          context: linkedDelegateContext,
          providerTurn: turn("linked-delegate-root", complete(30, 12)),
        });
        yield* analytics.runSettled(settled("run-linked-delegate"));

        // Closed-enum guard strips unexpected runtime values.
        const forged = providerTurnProperties(
          {
            driver: "codex",
            context: {
              ...workerContext,
              hubRole: "secret-project-name" as HubRole,
              delegateRole: "custom-freeform-role" as DelegateRole,
            },
            providerTurn: turn("forged", complete(1, 1)),
          },
          label,
        );
        expect(forged).not.toHaveProperty("hubRole");
        expect(forged).not.toHaveProperty("delegateRole");

        const turnEvents = recorded
          .filter(([event]) => event === "provider.turn.completed")
          .map(([, props]) => props);
        const requestEvents = recorded
          .filter(([event]) => event === "provider.request.completed")
          .map(([, props]) => props);

        expect(turnEvents[0]).toMatchObject({
          reportVersion: 2,
          hubRole: "worker",
          delegateRole: "implementation",
        });
        expect(turnEvents[1]).toMatchObject({
          reportVersion: 2,
          segment: "native_child",
          hubRole: "worker",
          delegateRole: "implementation",
        });
        expect(requestEvents[0]).toMatchObject({
          reportVersion: 2,
          hubRole: "worker",
          delegateRole: "implementation",
        });

        expect(turnEvents[2]).toMatchObject({
          reportVersion: 2,
          hubRole: "coordinator",
        });
        expect(turnEvents[2]).not.toHaveProperty("delegateRole");
        expect(requestEvents[1]).toMatchObject({
          reportVersion: 2,
          hubRole: "coordinator",
        });
        expect(requestEvents[1]).not.toHaveProperty("delegateRole");

        expect(turnEvents[3]).toMatchObject({
          reportVersion: 2,
          subagent: false,
          hubRole: "regular",
          delegateRole: "review",
        });
        expect(requestEvents[2]).toMatchObject({
          reportVersion: 2,
          subagent: false,
          hubRole: "regular",
          delegateRole: "review",
        });

        // Layer exposes recordDelegateRole / getDelegateRole including "general".
        const workerThreadId = ThreadId.make("thread:delegated-task:general-1");
        yield* analytics.recordDelegateRole(workerThreadId, "general");
        expect(yield* analytics.getDelegateRole(workerThreadId)).toBe("general");
        expect(yield* analytics.getDelegateRole(ThreadId.make("thread:unknown"))).toBeUndefined();
      }).pipe(Effect.provide(layerTest));
    },
  );

  it("bounds DelegateRoleStore size with LRU eviction and rejects non-enum roles", () => {
    const store = new DelegateRoleStore(2);
    const t1 = ThreadId.make("thread:1");
    const t2 = ThreadId.make("thread:2");
    const t3 = ThreadId.make("thread:3");

    store.record(t1, "implementation");
    store.record(t2, "review");
    // Touch t1 so t2 becomes least-recently used.
    expect(store.get(t1)).toBe("implementation");
    store.record(t3, "general");

    expect(store.size).toBe(2);
    expect(store.get(t1)).toBe("implementation");
    expect(store.get(t2)).toBeUndefined();
    expect(store.get(t3)).toBe("general");

    // Non-enum values are ignored and do not evict valid entries.
    store.record(ThreadId.make("thread:bad"), "not-a-role" as DelegateRole);
    expect(store.size).toBe(2);
    expect(store.get(ThreadId.make("thread:bad"))).toBeUndefined();
  });
});
