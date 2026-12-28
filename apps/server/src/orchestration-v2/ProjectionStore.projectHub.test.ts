import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { encodeThreadHistoryCursor } from "./threadHistoryPaging.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

/** The shell index flags every live shell and matches its shells on the fields subscriber trims read. */

// One thread holds every way a run can still matter to a command. A run is requested at
// its ordinal in minutes and ends 30 seconds later, unless the table says otherwise.

// SQLite's plan wording changes between versions, so only the index search, the keys it seeks
// and the absence of a temporary B-tree are pinned.

// Each message's first item orders it, not the stored message order (the assistant reply is stored
// first); the message-ordinal statement reads those ordinals through migration 94's index.

// regression: #25806 pending request cards outlive the history window that drops their turn

// regression: #25621 SQLite rejects statements binding more than 32,766 variables

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  // regression: #21969 keep corrupt plan JSON in the typed read error

  // regression: #25157 streamed payloads are not re-parsed to read their indexed timestamps

  // regression: #17141 shell snapshot decoding blocked other database reads

  it.effect(
    "getThreadMcpAuthInfo reads narrow auth/routing fields in a single query without a transaction",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:mcp-auth-info");
        const threadId = ThreadId.make("thread:mcp-auth-info");
        const createdAt = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");

        assert.isNull(yield* store.getThreadMcpAuthInfo(threadId));

        yield* store.apply({
          id: EventId.make("event:mcp-auth-info:create"),
          type: "thread.created",
          threadId,
          occurredAt: createdAt,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Auth info thread",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            delegatedFrom: {
              environmentId: EnvironmentId.make("env-remote-origin"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
            linkOrigin: {
              sessionId: "peer-session-1",
              label: "Remote devbox",
            },
          },
        });

        const { statements, queryTransactions, tracer } = traceSqlStatements();
        const info = yield* store.getThreadMcpAuthInfo(threadId).pipe(Effect.withTracer(tracer));
        assert.deepEqual(info, {
          projectId,
          runtimeMode: "full-access",
          interactionMode: "default",
          archivedAt: null,
          deletedAt: null,
          hasLinkOrigin: true,
          hasDelegatedFrom: true,
        });
        assert.lengthOf(statements, 1);
        assert.deepEqual(queryTransactions, [null]);
      }),
  );

  it.effect(
    "preserves project_hub notify_user tool calls across 151+ work-item history deferral while still deferring unrelated project_hub actions",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:notify-user-defer");
        const threadId = ThreadId.make("thread:notify-user-defer");
        const runId = RunId.make("run:notify-user-defer:1");
        const providerThreadId = ProviderThreadId.make("provider-thread:notify-user-defer:1");
        const now = DateTime.makeUnsafe("2026-12-04T12:00:00.000Z");

        yield* store.apply({
          id: EventId.make("event:notify-user-defer:create"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "system",
            creationSource: "server",
            id: threadId,
            projectId,
            title: "Coordinator",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreadId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("event:notify-user-defer:run"),
          type: "run.created",
          threadId,
          runId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("msg:notify-user-defer:user"),
            rootNodeId: NodeId.make("node:notify-user-defer:root"),
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        const baseItem = (ordinal: number) => ({
          id: TurnItemId.make(`turn-item:notify-user-defer:${ordinal}`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        });

        yield* store.apply({
          id: EventId.make("event:notify-user-defer:human-user"),
          type: "turn-item.updated",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            ...baseItem(0),
            runId: null,
            type: "user_message",
            messageId: MessageId.make("msg:notify-user-defer:human"),
            inputIntent: "turn_start",
            text: "Watch the release",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });

        yield* store.apply({
          id: EventId.make("event:notify-user-defer:user"),
          type: "turn-item.updated",
          threadId,
          runId,
          driver,
          occurredAt: now,
          payload: {
            ...baseItem(1),
            type: "user_message",
            messageId: MessageId.make("msg:notify-user-defer:user"),
            inputIntent: "turn_start",
            text: "<project_inbox_batch>\nYou have 1 coalesced project event.\n</project_inbox_batch>",
            attachments: [],
            createdBy: "system",
            creationSource: "server",
          },
        });

        const directNotifyOrdinal = 40;
        const deferredNotifyOrdinal = 80;
        const codeModeNotifyOrdinal = 100;
        const statusActionOrdinal = 120;
        const listTimersActionOrdinal = 121;

        for (let ordinal = 2; ordinal <= 160; ordinal += 1) {
          let payload: OrchestrationV2TurnItem;
          if (ordinal === directNotifyOrdinal) {
            payload = {
              ...baseItem(ordinal),
              type: "dynamic_tool",
              toolName: "mcp__t3-code__project_hub",
              input: { action: "notify_user", title: "Decision needed", body: "Choose A or B" },
              output: { outboxMessage: { id: "outbox-1" } },
            };
          } else if (ordinal === deferredNotifyOrdinal) {
            payload = {
              ...baseItem(ordinal),
              type: "dynamic_tool",
              toolName: "mcp__t3-code__tool_call",
              input: {
                name: "project_hub",
                arguments: { action: "notify_user", title: "Deploy ready", body: "Approve" },
              },
            };
          } else if (ordinal === codeModeNotifyOrdinal) {
            payload = {
              ...baseItem(ordinal),
              type: "dynamic_tool",
              toolName: "execute",
              input: { code: "project_hub({ action: 'notify_user' })" },
              output: JSON.stringify({ outboxMessage: { id: "outbox-2" } }),
            };
          } else if (ordinal === statusActionOrdinal) {
            payload = {
              ...baseItem(ordinal),
              type: "dynamic_tool",
              toolName: "mcp__t3-code__project_hub",
              input: { action: "status" },
              output: { tasks: [] },
            };
          } else if (ordinal === listTimersActionOrdinal) {
            payload = {
              ...baseItem(ordinal),
              type: "dynamic_tool",
              toolName: "mcp__t3-code__tool_call",
              input: { name: "project_hub", arguments: { action: "list_timers" } },
              output: { timers: [] },
            };
          } else {
            payload = {
              ...baseItem(ordinal),
              type: "command_execution",
              input: `echo step-${ordinal}`,
              output: "ok",
              exitCode: 0,
            };
          }
          yield* store.apply({
            id: EventId.make(`event:notify-user-defer:item:${ordinal}`),
            type: "turn-item.updated",
            threadId,
            runId,
            driver,
            occurredAt: now,
            payload,
          });
        }

        yield* store.apply({
          id: EventId.make("event:notify-user-defer:assistant"),
          type: "turn-item.updated",
          threadId,
          runId,
          driver,
          occurredAt: now,
          payload: {
            ...baseItem(161),
            type: "assistant_message",
            messageId: MessageId.make("msg:notify-user-defer:assistant"),
            text: "Notified you in Outbox.",
            streaming: false,
          },
        });

        const window = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: 50,
          userTurnLimit: 5,
          deferWork: true,
        });
        const visibleOrdinals = new Set(
          window.projection.visibleTurnItems.map((row) => row.item.ordinal),
        );
        // The 156 deferrable work items collapse behind ordinal 2's deferredWork anchor.
        assert.isDefined(
          window.projection.visibleTurnItems.find((row) => row.item.ordinal === 2)?.item
            .deferredWork,
        );
        // All three notify_user forms stay inline and un-deferred.
        for (const preservedOrdinal of [
          directNotifyOrdinal,
          deferredNotifyOrdinal,
          codeModeNotifyOrdinal,
        ]) {
          assert.isTrue(visibleOrdinals.has(preservedOrdinal));
          assert.isUndefined(
            window.projection.visibleTurnItems.find((row) => row.item.ordinal === preservedOrdinal)
              ?.item.deferredWork,
          );
        }
        // Unrelated project_hub actions (`status`, `list_timers`) defer normally with other work.
        assert.isFalse(visibleOrdinals.has(statusActionOrdinal));
        assert.isFalse(visibleOrdinals.has(listTimersActionOrdinal));

        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:notify-user-defer:161",
          position: 161,
        });
        const page = yield* store.getThreadHistoryPage(
          threadId,
          cursor,
          undefined,
          false,
          "deferred",
        );
        const pageOrdinals = new Set(page.items.map((row) => row.item.ordinal));
        assert.isTrue(pageOrdinals.has(directNotifyOrdinal));
        assert.isTrue(pageOrdinals.has(deferredNotifyOrdinal));
        assert.isTrue(pageOrdinals.has(codeModeNotifyOrdinal));
        assert.isFalse(pageOrdinals.has(statusActionOrdinal));
        assert.isFalse(pageOrdinals.has(listTimersActionOrdinal));
      }),
  );
});
