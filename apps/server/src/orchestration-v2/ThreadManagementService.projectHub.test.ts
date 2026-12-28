import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

// The agent reads a message steered in after it asked to settle and ends on a question.

it.effect(
  "serializes settleThread and sendToThread({ abortIfSettled: true }) so settlement and guarded dispatch cannot interleave",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-race");
      const threadIdA = ThreadId.make("thread:thread-management:settle-first");
      const threadIdB = ThreadId.make("thread:thread-management:send-first");

      // Case 1: settleThread enters dispatch first; concurrent sendToThread({ abortIfSettled: true })
      // (whose initial getThreadRecords saw unsettled) waits for settlement and aborts with SettledError.
      {
        let settled = false;
        const dispatchOrder: Array<string> = [];
        const settleDispatchEntered = yield* Deferred.make<void>();
        const releaseSettleDispatch = yield* Deferred.make<void>();
        const initialRecordsRead = yield* Deferred.make<void>();
        const releaseInitialRecords = yield* Deferred.make<void>();

        const layerTest = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: (id) =>
                Effect.sync(
                  () =>
                    ({
                      id,
                      projectId,
                      deletedAt: null,
                      archivedAt: null,
                      settledOverride: settled ? "settled" : null,
                      settledAt: settled ? DateTime.makeUnsafe(1_000) : null,
                      activeRunId: null,
                    }) as never,
                ),
              getThreadRecords: (id) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(initialRecordsRead, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseInitialRecords);
                  return {
                    thread: {
                      id,
                      projectId,
                      deletedAt: null,
                      archivedAt: null,
                      settledOverride: null,
                      settledAt: null,
                      modelSelection: {
                        instanceId: ProviderInstanceId.make("codex"),
                        model: "test",
                      },
                    },
                    runs: [],
                    providerTurns: [],
                    messages: [],
                    turnItems: [],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  dispatchOrder.push(command.type);
                  if (command.type === "thread.settle") {
                    yield* Deferred.succeed(settleDispatchEntered, undefined).pipe(Effect.ignore);
                    yield* Deferred.await(releaseSettleDispatch);
                    settled = true;
                  }
                  return { sequence: dispatchOrder.length, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        );

        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;

          const sendFiber = yield* threads
            .sendToThread({
              projectId,
              threadId: threadIdA,
              commandId: CommandId.make("command:settle-race:send-a"),
              messageId: MessageId.make("message:settle-race:send-a"),
              text: "Worker comment notice",
              attachments: [],
              mode: "queue",
              abortIfSettled: true,
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

          // Wait until sendToThread has started its initial read (seeing unsettled).
          yield* Deferred.await(initialRecordsRead);

          // Start closeThread so it acquires the per-thread lock and pauses inside orchestrator.dispatch.
          const settleFiber = yield* threads
            .closeThread({
              action: "settle",
              threadId: threadIdA,
              commandId: CommandId.make("command:settle-race:settle-a"),
              byOwnAgent: false,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(settleDispatchEntered);

          // Let sendToThread advance to its guarded getThreadShell + dispatch section; it must block on the lock.
          yield* Deferred.succeed(releaseInitialRecords, undefined);
          yield* Effect.yieldNow;
          expect(dispatchOrder).toEqual(["thread.settle"]);

          // Finish settlement; sendToThread now acquires the lock, sees settled shell, and aborts.
          yield* Deferred.succeed(releaseSettleDispatch, undefined);
          yield* Fiber.join(settleFiber);
          const sendError = yield* Fiber.join(sendFiber);
          expect(sendError).toBeInstanceOf(
            ThreadManagementService.ThreadManagementThreadSettledError,
          );
          expect(dispatchOrder).toEqual(["thread.settle"]);
        }).pipe(Effect.provide(layerTest));
      }

      // Case 2: sendToThread({ abortIfSettled: true }) acquires the per-thread lock first and reads
      // an unsettled shell; concurrent settleThread MUST wait until message.dispatch finishes.
      {
        let settled = false;
        const dispatchOrder: Array<string> = [];
        const shellCheckEntered = yield* Deferred.make<void>();
        const releaseShellCheck = yield* Deferred.make<void>();
        const messageIdB = MessageId.make("message:settle-race:send-b");
        const runIdB = RunId.make("run:settle-race:send-b");

        const layerTest = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: (id) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(shellCheckEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseShellCheck);
                  return {
                    id,
                    projectId,
                    deletedAt: null,
                    archivedAt: null,
                    settledOverride: settled ? "settled" : null,
                    settledAt: settled ? DateTime.makeUnsafe(1_000) : null,
                    activeRunId: null,
                  } as never;
                }),
              getThreadRecords: (id) =>
                Effect.sync(
                  () =>
                    ({
                      thread: {
                        id,
                        projectId,
                        deletedAt: null,
                        archivedAt: null,
                        settledOverride: null,
                        settledAt: null,
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("codex"),
                          model: "test",
                        },
                      },
                      runs: dispatchOrder.includes("message.dispatch")
                        ? [{ id: runIdB, ordinal: 1, status: "queued" }]
                        : [],
                      providerTurns: [],
                      messages: dispatchOrder.includes("message.dispatch")
                        ? [{ id: messageIdB, runId: runIdB, role: "user" }]
                        : [],
                      turnItems: [],
                    }) as unknown as OrchestrationV2ThreadProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchOrder.push(command.type);
                  if (command.type === "thread.settle") {
                    settled = true;
                  }
                  return { sequence: dispatchOrder.length, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        );

        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;

          const sendFiber = yield* threads
            .sendToThread({
              projectId,
              threadId: threadIdB,
              commandId: CommandId.make("command:settle-race:send-b"),
              messageId: messageIdB,
              text: "Worker comment notice B",
              attachments: [],
              mode: "queue",
              abortIfSettled: true,
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.forkChild({ startImmediately: true }));

          // Wait until sendToThread holds the per-thread lock inside getThreadShell.
          yield* Deferred.await(shellCheckEntered);

          // Start closeThread concurrently; it must block behind sendToThread's lock instead of interleaving.
          const settleFiber = yield* threads
            .closeThread({
              action: "settle",
              threadId: threadIdB,
              commandId: CommandId.make("command:settle-race:settle-b"),
              byOwnAgent: false,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          expect(dispatchOrder).toEqual([]);

          yield* Deferred.succeed(releaseShellCheck, undefined);
          const sent = yield* Fiber.join(sendFiber);
          yield* Fiber.join(settleFiber);

          expect(sent.run.id).toBe(runIdB);
          expect(dispatchOrder).toEqual(["message.dispatch", "thread.settle"]);
        }).pipe(Effect.provide(layerTest));
      }
    }),
);
