import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProjectId,
  type ProjectInboxEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const stubAdapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for awaiting-input runtime tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeRuntimeRequest = (input: {
  readonly id: RuntimeRequestId;
  readonly nodeId: NodeId;
  readonly kind: OrchestrationV2RuntimeRequest["kind"];
  readonly status?: OrchestrationV2RuntimeRequest["status"];
  readonly now: DateTime.Utc;
}): OrchestrationV2RuntimeRequest => ({
  id: input.id,
  nodeId: input.nodeId,
  providerTurnId: null,
  nativeRequestRef: null,
  kind: input.kind,
  status: input.status ?? "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("session-1"),
  },
  createdAt: input.now,
  resolvedAt: null,
});

it.effect(
  "enqueues deduplicated thread_awaiting_input for regular and delegated workers while skipping coordinator, dream, and natively-delivered delegated questions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-awaiting-input-" });
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("proj-awaiting-input");
        const coordinatorThreadId = ThreadId.make("thread-coord");
        const regularWorkerThreadId = ThreadId.make("thread-worker-regular");
        const fallbackWorkerThreadId = ThreadId.make("thread-worker-fallback");
        const dreamThreadId = ThreadId.make("thread-dream-worker");

        const wakePrompts: Array<string> = [];
        const waiters = new Map<string, Deferred.Deferred<string>>();
        const awaitPromptContaining = (needle: string) =>
          Effect.gen(function* () {
            const existing = wakePrompts.find((prompt) => prompt.includes(needle));
            if (existing !== undefined) return existing;
            const deferred = yield* Deferred.make<string>();
            waiters.set(needle, deferred);
            return yield* Deferred.await(deferred);
          });

        const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
          wakeCoordinator: ({ prompt }) =>
            Effect.gen(function* () {
              wakePrompts.push(prompt);
              for (const [needle, deferred] of waiters.entries()) {
                if (prompt.includes(needle)) {
                  waiters.delete(needle);
                  yield* Deferred.succeed(deferred, prompt);
                }
              }
              return { runId: RunId.make(`coord-run-${wakePrompts.length}`) };
            }),
        });

        const databaseLayer = SqlitePersistence.layerMemory;
        const orchestrationLayer = Layer.mergeAll(
          databaseLayer,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(databaseLayer),
          ),
          EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "awaiting-input" },
            ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
            { databaseLayer, runEffectWorker: false },
          ),
        );
        const env = ProjectHubLayer.layerTest(rootDir, dispatcher).pipe(
          Layer.provideMerge(orchestrationLayer),
        );

        yield* Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          // Create real Coordinator, regular project worker, and dream threads in OrchestrationV2.
          const createThread = (threadId: ThreadId, title: string) =>
            orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-create-${threadId}`),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });

          yield* createThread(coordinatorThreadId, "Coordinator");
          yield* createThread(regularWorkerThreadId, "Thread #4: Auth cleanup");
          yield* createThread(fallbackWorkerThreadId, "Thread #5: Permission check");
          yield* createThread(dreamThreadId, "Memory dream");

          // Start a Coordinator run so we can delegate a real child thread, then settle the Coordinator run.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-start-coord"),
            threadId: coordinatorThreadId,
            messageId: MessageId.make("msg-start-coord"),
            text: "Delegate deployment",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const coordRun = (yield* projections.getThreadRecords(coordinatorThreadId, ["runs"]))
            .runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("cmd-delegate-child"),
            parentThreadId: coordinatorThreadId,
            parentRunId: coordRun.id,
            parentNodeId: coordRun.rootNodeId!,
            task: "Deploy hotfix",
            title: "Delegated deploy worker",
            completionWake: "always",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const delegatedSubagent = (yield* projections.getThreadRecords(coordinatorThreadId, [
            "subagents",
          ])).subagents[0]!;
          const delegatedChildThreadId = delegatedSubagent.childThreadId!;
          const delegatedRun = (yield* projections.getThreadRecords(delegatedChildThreadId, [
            "runs",
          ])).runs[0]!;

          // Settle Coordinator's initial run so it is idle before starting Hub runtime.
          yield* eventSink.writeWithEffects({
            events: [
              {
                id: EventId.make("ev-coord-run-done"),
                type: "run.updated",
                threadId: coordinatorThreadId,
                runId: coordRun.id,
                occurredAt: now,
                payload: { ...coordRun, status: "completed", startedAt: now, completedAt: now },
              },
            ],
            effects: [],
          });

          // Start runs on regular worker and dream thread, plus delegate a nested sub-worker from regular worker.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-start-regular"),
            threadId: regularWorkerThreadId,
            messageId: MessageId.make("msg-start-regular"),
            text: "Clean up auth",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const regularRun = (yield* projections.getThreadRecords(regularWorkerThreadId, ["runs"]))
            .runs[0]!;

          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("cmd-delegate-grandchild"),
            parentThreadId: regularWorkerThreadId,
            parentRunId: regularRun.id,
            parentNodeId: regularRun.rootNodeId!,
            task: "Check schema migration",
            title: "Nested sub-worker",
            completionWake: "always",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const grandchildThreadId = (yield* projections.getThreadRecords(regularWorkerThreadId, [
            "subagents",
          ])).subagents[0]!.childThreadId!;
          const grandchildRun = (yield* projections.getThreadRecords(grandchildThreadId, ["runs"]))
            .runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-start-dream"),
            threadId: dreamThreadId,
            messageId: MessageId.make("msg-start-dream"),
            text: "Dream cycle",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "system",
            creationSource: "server",
          });
          const dreamRunRecord = (yield* projections.getThreadRecords(dreamThreadId, ["runs"]))
            .runs[0]!;

          // Seed a pending permission request BEFORE runtime.start() so its opening event is missed,
          // verifying the run.updated(waiting) safety net still notifies the Coordinator once.
          const reqRunWaitingFallback = RuntimeRequestId.make("req-waiting-fallback-1");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-start-fallback"),
            threadId: fallbackWorkerThreadId,
            messageId: MessageId.make("msg-start-fallback"),
            text: "Check permissions",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const fallbackRun = (yield* projections.getThreadRecords(fallbackWorkerThreadId, [
            "runs",
          ])).runs[0]!;
          yield* eventSink.writeWithEffects({
            events: [
              {
                id: EventId.make("ev-seed-fallback-req"),
                type: "runtime-request.updated",
                threadId: fallbackWorkerThreadId,
                runId: fallbackRun.id,
                nodeId: fallbackRun.rootNodeId!,
                occurredAt: now,
                payload: makeRuntimeRequest({
                  id: reqRunWaitingFallback,
                  nodeId: fallbackRun.rootNodeId!,
                  kind: "permission",
                  now,
                }),
              },
            ],
            effects: [],
          });

          // Enable Project Hub, claim a Board task on regular worker, and register dreamThreadId as a dream run.
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 0,
          });
          const createdTask = yield* board.createTask({
            projectId,
            title: "Auth cleanup",
          });
          yield* board.claimTask({
            projectId,
            taskId: createdTask.id,
            claimedByThreadId: regularWorkerThreadId,
          });
          yield* db.sql`
            INSERT INTO hub_dream_runs (
              id,
              project_id,
              trigger,
              status,
              thread_id,
              started_at
            ) VALUES (
              'dream-run-1',
              ${projectId},
              'manual',
              'completed',
              ${dreamThreadId},
              ${DateTime.formatIso(now)}
            )
          `;

          yield* runtime.start();
          // Let the forked `streamDomainEvents` fiber resolve `eventSink.latestSequence()` and subscribe.
          for (let i = 0; i < 16; i += 1) {
            yield* Effect.yieldNow;
          }

          const writeEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
            eventSink.writeWithEffects({ events, effects: [] });

          const reqQuestion1 = RuntimeRequestId.make("req-question-1");
          const reqQuestion2 = RuntimeRequestId.make("req-question-2");
          const reqApproval1 = RuntimeRequestId.make("req-approval-1");
          const reqDelegatedQuestion = RuntimeRequestId.make("req-delegated-q-1");
          const reqDelegatedManualQuestion = RuntimeRequestId.make("req-delegated-manual-q-2");
          const reqGrandchildQuestion = RuntimeRequestId.make("req-grandchild-q-1");
          const reqCoordQuestion = RuntimeRequestId.make("req-coord-q-1");
          const reqDreamApproval = RuntimeRequestId.make("req-dream-approval-1");
          const reqInternalTool = RuntimeRequestId.make("req-dynamic-tool-1");
          const secretTurnItemId = TurnItemId.make("item-secret-1");

          const questionItem1: OrchestrationV2TurnItem = {
            id: TurnItemId.make("item-q-1"),
            threadId: regularWorkerThreadId,
            runId: regularRun.id,
            nodeId: regularRun.rootNodeId!,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 10,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId: reqQuestion1,
            questions: [
              {
                id: "q1",
                header: "Migration strategy",
                question: "Should we drop the legacy column now or keep it nullable?",
                options: [],
              },
            ],
          };

          // 1. Regular project thread opens a pending question (turn-item + runtime-request) -> wakes Coordinator once with linkedTaskSeq + summary.
          yield* writeEvents([
            {
              id: EventId.make("ev-q1-item"),
              type: "turn-item.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: questionItem1,
            },
            {
              id: EventId.make("ev-q1-runtime"),
              type: "runtime-request.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqQuestion1,
                nodeId: regularRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
          ]);

          const firstPrompt = yield* awaitPromptContaining(reqQuestion1);
          expect(firstPrompt).toContain("thread_awaiting_input");
          expect(firstPrompt).toContain("Thread #4: Auth cleanup");
          expect(firstPrompt).toContain(
            "Migration strategy: Should we drop the legacy column now or keep it nullable?",
          );
          expect(firstPrompt).toContain(`"linkedTaskSeq":${createdTask.seq}`);
          expect(firstPrompt).toContain('`level: "attention"`');

          // Re-emitting the same requestId must deduplicate cleanly.
          yield* writeEvents([
            {
              id: EventId.make("ev-q1-runtime-dup"),
              type: "runtime-request.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqQuestion1,
                nodeId: regularRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
          ]);

          // 2. Second distinct pending request on the SAME worker thread must wake Coordinator again.
          yield* writeEvents([
            {
              id: EventId.make("ev-q2-item"),
              type: "turn-item.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item-q-2"),
                threadId: regularWorkerThreadId,
                runId: regularRun.id,
                nodeId: regularRun.rootNodeId!,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 11,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request",
                requestId: reqQuestion2,
                questions: [
                  {
                    id: "q2",
                    header: "Question",
                    question: "Run the backfill script against staging?",
                    options: [],
                  },
                ],
              },
            },
            {
              id: EventId.make("ev-q2-runtime"),
              type: "runtime-request.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqQuestion2,
                nodeId: regularRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
          ]);
          const secondPrompt = yield* awaitPromptContaining(reqQuestion2);
          expect(secondPrompt).toContain("Run the backfill script against staging?");

          // 3. Delegated child thread opens an approval request -> MUST wake Coordinator!
          yield* writeEvents([
            {
              id: EventId.make("ev-delegated-approval-item"),
              type: "turn-item.updated",
              threadId: delegatedChildThreadId,
              runId: delegatedRun.id,
              nodeId: delegatedRun.rootNodeId!,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item-approval-1"),
                threadId: delegatedChildThreadId,
                runId: delegatedRun.id,
                nodeId: delegatedRun.rootNodeId!,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "approval_request",
                requestId: reqApproval1,
                requestKind: "command",
                prompt: "git push fork release-branch",
                reason: "Push hotfix branch to fork",
              },
            },
            {
              id: EventId.make("ev-delegated-approval"),
              type: "runtime-request.updated",
              threadId: delegatedChildThreadId,
              runId: delegatedRun.id,
              nodeId: delegatedRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqApproval1,
                nodeId: delegatedRun.rootNodeId!,
                kind: "command",
                now,
              }),
            },
          ]);
          const approvalPrompt = yield* awaitPromptContaining(reqApproval1);
          expect(approvalPrompt).toContain("Delegated deploy worker");
          expect(approvalPrompt).toContain('"requestKind":"command"');
          expect(approvalPrompt).toContain(
            "git push fork release-branch (Push hotfix branch to fork)",
          );

          // 4. Delegated child thread opens a secret_request via Orchestrator -> MUST wake Coordinator with scrubbed summary (never url/placeholder).
          yield* orchestrator.dispatch({
            type: "secret_request.record",
            commandId: CommandId.make("cmd-secret-req"),
            threadId: delegatedChildThreadId,
            runId: delegatedRun.id,
            nodeId: delegatedRun.rootNodeId!,
            turnItemId: secretTurnItemId,
            label: "Production NPM token",
            reason: "Needed to publish the release package",
            url: "https://user:super-secret-url-token@registry.example.com",
            placeholder: "npm_secret_placeholder_12345",
            secretStatus: "pending",
          });
          const secretPrompt = yield* awaitPromptContaining(secretTurnItemId);
          expect(secretPrompt).toContain('"requestKind":"secret_request"');
          expect(secretPrompt).toContain(
            "Production NPM token: Needed to publish the release package",
          );
          expect(secretPrompt).not.toContain("super-secret-url-token");
          expect(secretPrompt).not.toContain("npm_secret_placeholder_12345");

          // 5. Direct delegated child user_input while active app_owned task is open -> suppressed (natively delivered by DelegatedTaskQuestionReactor).
          // 6. Coordinator's own requests, Dream thread requests, and internal non-human requests -> MUST be ignored.
          yield* writeEvents([
            {
              id: EventId.make("ev-delegated-native-q"),
              type: "runtime-request.updated",
              threadId: delegatedChildThreadId,
              runId: delegatedRun.id,
              nodeId: delegatedRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqDelegatedQuestion,
                nodeId: delegatedRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
            {
              id: EventId.make("ev-coord-q"),
              type: "runtime-request.updated",
              threadId: coordinatorThreadId,
              runId: coordRun.id,
              nodeId: coordRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqCoordQuestion,
                nodeId: coordRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
            {
              id: EventId.make("ev-dream-approval"),
              type: "runtime-request.updated",
              threadId: dreamThreadId,
              runId: dreamRunRecord.id,
              nodeId: dreamRunRecord.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqDreamApproval,
                nodeId: dreamRunRecord.rootNodeId!,
                kind: "command",
                now,
              }),
            },
            {
              id: EventId.make("ev-internal-tool"),
              type: "runtime-request.updated",
              threadId: regularWorkerThreadId,
              runId: regularRun.id,
              nodeId: regularRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqInternalTool,
                nodeId: regularRun.rootNodeId!,
                kind: "dynamic_tool_call",
                now,
              }),
            },
          ]);

          // 7. Nested sub-worker (not direct child of Coordinator) opening a user_input question -> MUST wake Coordinator.
          yield* writeEvents([
            {
              id: EventId.make("ev-grandchild-q"),
              type: "runtime-request.updated",
              threadId: grandchildThreadId,
              runId: grandchildRun.id,
              nodeId: grandchildRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqGrandchildQuestion,
                nodeId: grandchildRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
          ]);
          const grandchildPrompt = yield* awaitPromptContaining(reqGrandchildQuestion);
          expect(grandchildPrompt).toContain("Nested sub-worker");

          // 8. After Coordinator rotates to a new thread, a question on an older delegated child -> MUST wake the active Coordinator.
          const rotatedCoordinatorThreadId = ThreadId.make("thread-coord-rotated");
          yield* createThread(rotatedCoordinatorThreadId, "Coordinator (rotated)");
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: rotatedCoordinatorThreadId,
          });
          yield* writeEvents([
            {
              id: EventId.make("ev-delegated-post-rotation-q"),
              type: "runtime-request.updated",
              threadId: delegatedChildThreadId,
              runId: delegatedRun.id,
              nodeId: delegatedRun.rootNodeId!,
              occurredAt: now,
              payload: makeRuntimeRequest({
                id: reqDelegatedManualQuestion,
                nodeId: delegatedRun.rootNodeId!,
                kind: "user_input",
                now,
              }),
            },
          ]);
          yield* awaitPromptContaining(reqDelegatedManualQuestion);

          // 9. Safety net: run.updated with status "waiting" when shell.pendingRuntimeRequest was already open -> wakes Coordinator once.
          yield* writeEvents([
            {
              id: EventId.make("ev-run-waiting-fallback"),
              type: "run.updated",
              threadId: fallbackWorkerThreadId,
              runId: fallbackRun.id,
              occurredAt: now,
              payload: { ...fallbackRun, status: "waiting", startedAt: now },
            },
          ]);
          const fallbackPrompt = yield* awaitPromptContaining(reqRunWaitingFallback);
          expect(fallbackPrompt).toContain('"requestKind":"permission"');

          const awaitingEvents = (yield* inbox.listRecent(projectId, 50)).filter(
            (event) => event.kind === "thread_awaiting_input",
          );
          const recordedRequestIds = awaitingEvents.map(
            (event) => (event.payload as { readonly requestId?: string }).requestId,
          );
          expect(recordedRequestIds).toHaveLength(7);
          expect(new Set(recordedRequestIds)).toEqual(
            new Set([
              reqQuestion1,
              reqQuestion2,
              reqApproval1,
              secretTurnItemId,
              reqGrandchildQuestion,
              reqDelegatedManualQuestion,
              reqRunWaitingFallback,
            ]),
          );
          expect(recordedRequestIds).not.toContain(reqDelegatedQuestion);
          expect(recordedRequestIds).not.toContain(reqCoordQuestion);
          expect(recordedRequestIds).not.toContain(reqDreamApproval);
          expect(recordedRequestIds).not.toContain(reqInternalTool);
          expect(awaitingEvents.every((event) => event.priority === 15)).toBe(true);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(env));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("formats thread_awaiting_input batches with notify_user attention guidance and preserves core fields", () => {
  const event: ProjectInboxEvent = {
    id: "evt-awaiting-1",
    projectId: ProjectId.make("proj-format"),
    kind: "thread_awaiting_input",
    sourceType: "thread",
    sourceId: "thread-4",
    dedupeKey: "thread-input:thread-4:req-1",
    priority: 15,
    status: "pending",
    payload: {
      threadId: "thread-4",
      threadTitle: "Thread #4: Fix deploy pipeline",
      runId: "run-9",
      requestId: "req-1",
      requestKind: "command",
      summary: "Approve running terraform apply on staging",
      linkedTaskSeq: 42,
    },
    createdAt: "2026-12-22T21:00:00.000Z",
    processedAt: null,
    coalescedIntoBatchId: null,
    coordinatorRunId: null,
  };

  const formatted = ProjectHubRuntime.formatInboxBatchPrompt([event]).prompt;
  expect(formatted).toContain("- [thread_awaiting_input] (source=thread:thread-4,");
  expect(formatted).toContain('"threadId":"thread-4"');
  expect(formatted).toContain('"requestKind":"command"');
  expect(formatted).toContain('"linkedTaskSeq":42');
  expect(formatted).toContain(
    'For `thread_awaiting_input` events: a worker thread is paused waiting on human input, approval, or a secret. Surface it to the user via `project_hub` `notify_user` (`level: "attention"`)',
  );
});
