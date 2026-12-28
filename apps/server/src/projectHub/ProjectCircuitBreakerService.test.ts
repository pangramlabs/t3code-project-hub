import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ProjectCircuitBreakerService from "./ProjectCircuitBreakerService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import { isoFromEpochMs, nowEpochMs } from "./projectHubUtils.ts";

it("declares operate scope for projectHub.resetCircuitBreaker RPC", () => {
  expect(requiredScopeForRpcMethod(WS_METHODS.projectHubResetCircuitBreaker)).toBe(
    AuthOrchestrationOperateScope,
  );
});

it.effect(
  "exposes live circuit breaker state in ProjectHubSnapshot and resetCircuitBreaker immediately resumes a paused runtime drain",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-reset-1");
      const projectId = ProjectId.make("proj-breaker-reset");
      const coordinatorThreadId = ThreadId.make("thread-coord-breaker-reset");

      const dispatchedPrompts: Array<string> = [];
      const resumedWakeDeferred = yield* Deferred.make<string>();

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            dispatchedPrompts.push(prompt);
            if (prompt.includes("DEFERRED_UNTIL_RESET")) {
              yield* Deferred.succeed(resumedWakeDeferred, prompt).pipe(Effect.ignore);
            }
            return { runId: RunId.make(`run-breaker-reset-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          // Missing config fails with ProjectHubNotFoundError.
          const missingExit = yield* Effect.exit(
            hub.resetCircuitBreaker({ projectId: ProjectId.make("proj-missing") }),
          );
          expect(Exit.isFailure(missingExit)).toBe(true);

          yield* hub.enable({
            projectId,
            goal: "Test circuit breaker UI inspection & reset",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          const initialSnapshot = yield* hub.getSnapshot(projectId);
          expect(initialSnapshot.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 50,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });

          // Configure a lower per-project maxWakesPerHour (10) to verify custom budget enforcement.
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 10 });
          const customBudgetSnapshot = yield* hub.getSnapshot(projectId);
          expect(customBudgetSnapshot.config?.maxWakesPerHour).toBe(10);
          expect(customBudgetSnapshot.circuitBreaker.maxWakesPerHour).toBe(10);

          yield* runtime.start();

          // Exhaust all 10 configured hourly wakes via the real runtime drain loop.
          for (let i = 0; i < 10; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `seed-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("1 seconds");
          }

          expect(dispatchedPrompts).toHaveLength(10);
          expect(yield* inbox.countPending(projectId)).toBe(0);

          // Enqueue 11th event -> circuit breaker trips and parks drain loop in breaker wait.
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "paused-11",
            priority: 40,
            payload: { marker: "DEFERRED_UNTIL_RESET" },
          });
          yield* TestClock.adjust("1 seconds");
          expect(dispatchedPrompts).toHaveLength(10);
          expect(yield* inbox.countPending(projectId)).toBe(1);

          const trippedSnapshot = yield* hub.getSnapshot(projectId);
          expect(trippedSnapshot.circuitBreaker.tripped).toBe(true);
          expect(trippedSnapshot.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(trippedSnapshot.circuitBreaker.wakesInWindow).toBe(10);
          expect(trippedSnapshot.circuitBreaker.maxWakesPerHour).toBe(10);
          expect(trippedSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          // Non-urgent attention outbox alert includes exact auto-resume ETA and Reset & Resume wording.
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const alerts = yield* outbox.list(projectId);
          expect(alerts.filter((m) => m.level === "urgent")).toHaveLength(0);
          const breakerAlert = alerts.find((m) => m.level === "attention");
          expect(breakerAlert).toBeDefined();
          expect(breakerAlert!.dedupeKey).toBe(`circuit-breaker:${projectId}:hourly_budget`);
          expect(breakerAlert!.title).toBe("Coordinator paused (loop protection)");
          expect(breakerAlert!.body).toContain("10 automatic wakeups in the last hour");
          expect(breakerAlert!.body).toContain("prevent a runaway loop from burning usage");
          expect(breakerAlert!.body).toContain("auto-resumes in");
          expect(breakerAlert!.body).toContain(trippedSnapshot.circuitBreaker.cooldownUntil!);
          expect(breakerAlert!.body).toContain("Reset & Resume Now");

          // Reset circuit breaker WITHOUT advancing the 1-hour cooldown -> wakes sleeping drain loop immediately!
          const resetResult = yield* hub.resetCircuitBreaker({ projectId });
          expect(resetResult.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 10,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });
          expect(resetResult.resumedDrain).toBe(true);

          const resumedPrompt = yield* Deferred.await(resumedWakeDeferred);
          expect(resumedPrompt).toContain("DEFERRED_UNTIL_RESET");

          const postResetSnapshot = yield* hub.watchSnapshot(projectId).pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.circuitBreaker.wakesInWindow === 1 &&
                !snapshot.recentInbox.some((event) => event.status === "pending"),
            ),
            Stream.runHead,
            Effect.map((opt) => (opt._tag === "Some" ? opt.value : null)),
          );
          expect(postResetSnapshot).not.toBeNull();
          expect(dispatchedPrompts).toHaveLength(11);
          expect(yield* inbox.countPending(projectId)).toBe(0);
          expect(postResetSnapshot!.circuitBreaker.tripped).toBe(false);
          expect(postResetSnapshot!.circuitBreaker.wakesInWindow).toBe(1);
          expect(postResetSnapshot!.circuitBreaker.cooldownUntil).toBeNull();

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves a newer server lastDreamAt watermark when dreamConfig is saved with stale or null lastDreamAt",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-dream-watermark-1");
      const projectId = ProjectId.make("proj-dream-watermark");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          yield* hub.enable({
            projectId,
            goal: "Preserve dream watermark on concurrent saves",
            createCoordinatorThread: false,
          });

          const olderWatermark = "2026-11-28T14:00:00.000Z";
          const newerWatermark = "2026-11-28T15:30:00.000Z";
          yield* config.setDreamLastRunAt(projectId, newerWatermark);

          // Clients can't send the watermark; a stale internal write still must not rewind it.
          const afterStaleSave = yield* config.updateExisting({
            projectId,
            dreamConfig: {
              enabled: true,
              modelSelection: null,
              idleMinutes: 45,
              minEvents: 8,
              lastDreamAt: olderWatermark,
            },
          });
          expect(afterStaleSave.dreamConfig.enabled).toBe(true);
          expect(afterStaleSave.dreamConfig.idleMinutes).toBe(45);
          expect(afterStaleSave.dreamConfig.minEvents).toBe(8);
          expect(afterStaleSave.dreamConfig.lastDreamAt).toBe(newerWatermark);

          // A pre-dream null watermark also must not clear lastDreamAt.
          const afterNullSave = yield* config.updateExisting({
            projectId,
            dreamConfig: {
              enabled: false,
              modelSelection: null,
              idleMinutes: 20,
              minEvents: 3,
              lastDreamAt: null,
            },
          });
          expect(afterNullSave.dreamConfig.enabled).toBe(false);
          expect(afterNullSave.dreamConfig.idleMinutes).toBe(20);
          expect(afterNullSave.dreamConfig.minEvents).toBe(3);
          expect(afterNullSave.dreamConfig.lastDreamAt).toBe(newerWatermark);

          const persisted = yield* hub.getConfig(projectId);
          expect(persisted?.dreamConfig.lastDreamAt).toBe(newerWatermark);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes a healthy circuit breaker snapshot automatically when the rolling 1h cooldown naturally expires",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-expiry-1");
      const projectId = ProjectId.make("proj-breaker-expiry");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const breaker = yield* ProjectCircuitBreakerService.ProjectCircuitBreakerService;

          yield* hub.enable({
            projectId,
            goal: "Verify natural cooldown expiry publishes snapshot updates",
            createCoordinatorThread: false,
          });

          // Trip the breaker across 20 wakes at t = 0..19s.
          for (let i = 0; i < ProjectCircuitBreakerService.MAX_WAKES_PER_HOUR; i += 1) {
            const nowMs = yield* nowEpochMs;
            yield* breaker.recordWake(projectId, nowMs);
            if (i + 1 < ProjectCircuitBreakerService.MAX_WAKES_PER_HOUR) {
              yield* TestClock.adjust("1 seconds");
            }
          }

          const tripped = yield* hub.getSnapshot(projectId);
          expect(tripped.circuitBreaker.tripped).toBe(true);
          expect(tripped.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(tripped.circuitBreaker.wakesInWindow).toBe(50);
          expect(tripped.circuitBreaker.cooldownUntil).not.toBeNull();

          // Subscribe to live snapshots, then advance clock past the rolling 1h window without any new events.
          const recoveredFiber = yield* hub.watchSnapshot(projectId).pipe(
            Stream.filter((snapshot) => !snapshot.circuitBreaker.tripped),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // Advance 60 minutes -> oldest wake ages out immediately at t=60m, emitting a healthy snapshot,
          // and all remaining wakes in the 0..49s burst expire by t=60m49s.
          yield* TestClock.adjust("60 minutes");
          const recoveredOpt = yield* Fiber.join(recoveredFiber);
          expect(recoveredOpt._tag).toBe("Some");
          if (recoveredOpt._tag === "Some") {
            expect(recoveredOpt.value.circuitBreaker.tripped).toBe(false);
            expect(recoveredOpt.value.circuitBreaker.cooldownUntil).toBeNull();
            expect(recoveredOpt.value.circuitBreaker.wakesInWindow).toBeLessThan(50);
          }

          yield* TestClock.adjust("1 minutes");
          const fullyExpired = yield* hub.getSnapshot(projectId);
          expect(fullyExpired.circuitBreaker).toEqual({
            wakesInWindow: 0,
            maxWakesPerHour: 50,
            tripped: false,
            cooldownUntil: null,
            tripReason: null,
            consecutiveFailures: 0,
            rapidWakesInWindow: 0,
          });

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "exposes true per-status inboxCounts and keeps older pending backlog visible ahead of 40+ newer completed audit events",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-inbox-backlog-1");
      const projectId = ProjectId.make("proj-inbox-backlog");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;

          yield* hub.enable({
            projectId,
            goal: "Ensure pending inbox events are never hidden by newer completed audit events",
            createCoordinatorThread: false,
          });

          const pendingIds: Array<string> = [];
          for (let i = 0; i < 3; i += 1) {
            const event = yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `older-pending-${i}`,
              priority: 20,
              payload: { index: i },
            });
            pendingIds.push(event.id);
            yield* TestClock.adjust("1 seconds");
          }

          // Record 45 newer completed audit events (> 40 snapshot cap).
          for (let i = 0; i < 45; i += 1) {
            yield* inbox.recordAuditEvent({
              projectId,
              kind: "dream_completed",
              sourceType: "system",
              sourceId: `audit-${i}`,
              payload: { auditIndex: i },
            });
            yield* TestClock.adjust("1 seconds");
          }

          const snapshot = yield* hub.getSnapshot(projectId);
          expect(snapshot.inboxCounts).toEqual({
            pending: 3,
            processing: 0,
            completed: 45,
            failed: 0,
            superseded: 0,
          });
          expect(snapshot.recentInbox).toHaveLength(40);
          const snapshotPendingIds = snapshot.recentInbox
            .filter((ev) => ev.status === "pending")
            .map((ev) => ev.id);
          expect(snapshotPendingIds).toHaveLength(3);
          for (const id of pendingIds) {
            expect(snapshotPendingIds).toContain(id);
          }

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "distinguishes healthy bursty swarm completions from runaway tight loops and consecutive wake failures, with exact auto-resume ETA and live limit raise",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-smart-breaker-1");
      const projectId = ProjectId.make("proj-smart-breaker");
      const coordinatorThreadId = ThreadId.make("thread-coord-smart-breaker");

      let shouldFailWake = false;
      const dispatchedPrompts: Array<string> = [];

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            if (shouldFailWake) {
              return yield* new ProjectHubStorageError({
                operation: "coordinator.wake",
                cause: new Error("simulated provider error"),
              });
            }
            dispatchedPrompts.push(prompt);
            return { runId: RunId.make(`run-smart-breaker-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify smart circuit breaker tight-loop and failure guards",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          // 1. Healthy bursty swarm: 8 distinct task_completed events in 80s must NOT trip tight-loop guard.
          for (let i = 0; i < 8; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `task-swarm-${i}`,
              priority: 20,
              payload: { taskSeq: i + 1 },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("10 seconds");
          }
          const afterSwarmBurst = yield* hub.getSnapshot(projectId);
          expect(afterSwarmBurst.circuitBreaker.tripped).toBe(false);
          expect(afterSwarmBurst.circuitBreaker.tripReason).toBeNull();
          expect(afterSwarmBurst.circuitBreaker.wakesInWindow).toBe(8);
          expect(afterSwarmBurst.circuitBreaker.rapidWakesInWindow).toBe(0);

          // 2. Runaway tight loop: 5 rapid repeated wakes from the same broken timer within 3m trips tight_loop.
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "timer_fired",
              sourceType: "timer",
              sourceId: "timer-flapping",
              priority: 40,
              payload: { attempt: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("15 seconds");
          }

          // Next event is paused by tight-loop guard and emits an urgent outbox alert with exact ETA.
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: "timer-flapping",
            priority: 40,
            payload: { attempt: 5 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const tightLoopSnapshot = yield* hub.getSnapshot(projectId);
          expect(tightLoopSnapshot.circuitBreaker.tripped).toBe(true);
          expect(tightLoopSnapshot.circuitBreaker.tripReason).toBe("tight_loop");
          expect(tightLoopSnapshot.circuitBreaker.rapidWakesInWindow).toBe(5);
          expect(tightLoopSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          const alertsAfterTightLoop = yield* outbox.list(projectId);
          const tightLoopAlert = alertsAfterTightLoop.find((msg) =>
            msg.title.includes("loop protection"),
          );
          expect(tightLoopAlert).toBeDefined();
          expect(tightLoopAlert!.level).toBe("urgent");
          expect(tightLoopAlert!.dedupeKey).toBe(`circuit-breaker:${projectId}:tight_loop`);
          expect(tightLoopAlert!.body).toContain("5 rapid repeated wakeups in 3 minutes");
          expect(tightLoopAlert!.body).not.toContain("message the Coordinator directly");
          expect(tightLoopAlert!.body).toContain("prevent a runaway loop from burning usage");
          expect(tightLoopAlert!.body).toContain("auto-resumes in");
          expect(tightLoopAlert!.body).toContain(tightLoopSnapshot.circuitBreaker.cooldownUntil!);

          // Auto-resumes cleanly once the 5-minute tight-loop cooldown elapses.
          yield* TestClock.adjust("5 minutes");
          const afterTightLoopCooldown = yield* hub.getSnapshot(projectId);
          expect(afterTightLoopCooldown.circuitBreaker.tripped).toBe(false);
          expect(afterTightLoopCooldown.circuitBreaker.tripReason).toBeNull();
          expect(afterTightLoopCooldown.circuitBreaker.rapidWakesInWindow).toBe(0);
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          // 3. Consecutive wake failures: 5 failed coordinator wakes trip consecutive_failures guard.
          shouldFailWake = true;
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `fail-wake-${i}`,
              priority: 20,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
            yield* TestClock.adjust("5 seconds");
          }

          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "fail-wake-paused",
            priority: 20,
            payload: { index: 5 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const failureSnapshot = yield* hub.getSnapshot(projectId);
          expect(failureSnapshot.circuitBreaker.tripped).toBe(true);
          expect(failureSnapshot.circuitBreaker.tripReason).toBe("consecutive_failures");
          expect(failureSnapshot.circuitBreaker.consecutiveFailures).toBe(5);
          expect(failureSnapshot.circuitBreaker.cooldownUntil).not.toBeNull();

          const failureAlert = (yield* outbox.list(projectId)).find((msg) =>
            msg.title.includes("repeated wakeup failures"),
          );
          expect(failureAlert).toBeDefined();
          expect(failureAlert!.level).toBe("urgent");
          expect(failureAlert!.dedupeKey).toBe(`circuit-breaker:${projectId}:consecutive_failures`);
          expect(failureAlert!.body).toContain("5 consecutive wakeup failures");
          expect(failureAlert!.body).toContain("burning usage");
          expect(failureAlert!.body).toContain("Check the Coordinator thread's last error");
          expect(failureAlert!.body).not.toContain("If this burst looks normal");
          expect(failureAlert!.body).not.toContain("message the Coordinator directly");
          expect(failureAlert!.body).toContain(failureSnapshot.circuitBreaker.cooldownUntil!);

          // Reset clears consecutive failures immediately; raising maxWakesPerHour unblocks hourly trips.
          shouldFailWake = false;
          yield* hub.resetCircuitBreaker({ projectId });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          yield* hub.updateConfig({ projectId, maxWakesPerHour: 5 });
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `budget-cap-${i}`,
              priority: 20,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          }
          expect((yield* hub.getSnapshot(projectId)).circuitBreaker.tripped).toBe(true);

          // Raising maxWakesPerHour from 5 to 60 immediately clears hourly_budget trip.
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 60 });
          const raisedSnapshot = yield* hub.getSnapshot(projectId);
          expect(raisedSnapshot.circuitBreaker.maxWakesPerHour).toBe(60);
          expect(raisedSnapshot.circuitBreaker.tripped).toBe(false);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "computes exact (N - L + 1)-th oldest wake cooldownUntil when maxWakesPerHour is lowered below current wakes",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-lowered-limit-1");
      const projectId = ProjectId.make("proj-breaker-lowered-limit");
      const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const breaker = yield* ProjectCircuitBreakerService.ProjectCircuitBreakerService;

          yield* hub.enable({
            projectId,
            goal: "Verify exact resume ETA when hourly budget is lowered below current wakes",
            createCoordinatorThread: false,
          });

          // Record 8 wakes spaced 5 minutes apart: t = 0m, 5m, 10m, 15m, 20m, 25m, 30m, 35m.
          const recordedAt: Array<number> = [];
          for (let i = 0; i < 8; i += 1) {
            const nowMs = yield* nowEpochMs;
            recordedAt.push(nowMs);
            yield* breaker.recordWake(projectId, nowMs);
            if (i < 7) {
              yield* TestClock.adjust("5 minutes");
            }
          }

          // Lower maxWakesPerHour from 50 to 5: admission resumes only once 4 wakes expire
          // (index 8 - 5 = 3 -> recordedAt[3] + 60m), NOT when recordedAt[0] + 60m expires.
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 5 });
          const expectedCooldownMs = recordedAt[3]! + ProjectCircuitBreakerService.WAKE_WINDOW_MS;
          const expectedCooldownIso = isoFromEpochMs(expectedCooldownMs);

          const snapshot = yield* hub.getSnapshot(projectId);
          expect(snapshot.circuitBreaker.tripped).toBe(true);
          expect(snapshot.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(snapshot.circuitBreaker.wakesInWindow).toBe(8);
          expect(snapshot.circuitBreaker.maxWakesPerHour).toBe(5);
          expect(snapshot.circuitBreaker.cooldownUntil).toBe(expectedCooldownIso);

          // Pure helper agrees with out-of-order input too.
          expect(
            ProjectCircuitBreakerService.computeHourlyCooldownUntilMs(
              [...recordedAt].toReversed(),
              5,
              recordedAt[7]!,
            ),
          ).toBe(expectedCooldownMs);

          // After oldest wake ages out (t = 60m), 7 wakes remain -> STILL tripped with same ETA.
          yield* TestClock.adjust("25 minutes");
          const afterOldestExpired = yield* hub.getSnapshot(projectId);
          expect(afterOldestExpired.circuitBreaker.tripped).toBe(true);
          expect(afterOldestExpired.circuitBreaker.wakesInWindow).toBe(7);
          expect(afterOldestExpired.circuitBreaker.cooldownUntil).toBe(expectedCooldownIso);

          // At t = 75m (recordedAt[3] + 60m), 4 wakes remain (< 5) -> untripped!
          yield* TestClock.adjust("15 minutes");
          const resumed = yield* hub.getSnapshot(projectId);
          expect(resumed.circuitBreaker.tripped).toBe(false);
          expect(resumed.circuitBreaker.wakesInWindow).toBe(4);
          expect(resumed.circuitBreaker.cooldownUntil).toBeNull();

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "raising maxWakesPerHour during a simultaneous tight-loop and hourly trip reschedules the parked drain to the shorter guard cooldown",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-shorten-drain-1");
      const projectId = ProjectId.make("proj-breaker-shorten-drain");
      const coordinatorThreadId = ThreadId.make("thread-coord-shorten-drain");

      const dispatchedPrompts: Array<string> = [];
      const resumedDeferred = yield* Deferred.make<string>();

      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            dispatchedPrompts.push(prompt);
            if (prompt.includes("QUEUED_DURING_DUAL_TRIP")) {
              yield* Deferred.succeed(resumedDeferred, prompt).pipe(Effect.ignore);
            }
            return { runId: RunId.make(`run-shorten-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify raising maxWakesPerHour shortens a parked breaker wait to the guard cooldown",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 5 });

          yield* runtime.start();

          // Trip BOTH hourly_budget (~60m) and tight_loop (5m) simultaneously via 5 flapping timer wakes.
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "timer_fired",
              sourceType: "timer",
              sourceId: "timer-dual-trip",
              priority: 40,
              payload: { attempt: i },
            });
            yield* TestClock.adjust("2 seconds");
          }
          expect(dispatchedPrompts).toHaveLength(5);

          // Enqueue work -> drain loop parks on the ~60m hourly deadline (max of hourly and 5m guard).
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "queued-after-dual",
            priority: 40,
            payload: { marker: "QUEUED_DURING_DUAL_TRIP" },
          });
          yield* TestClock.adjust("2 seconds");
          expect(dispatchedPrompts).toHaveLength(5);

          const dualTripped = yield* hub.getSnapshot(projectId);
          expect(dualTripped.circuitBreaker.tripped).toBe(true);
          expect(dualTripped.circuitBreaker.tripReason).toBe("tight_loop");
          const nowAfterTrip = yield* nowEpochMs;
          // Still bound by the ~60m hourly budget before raising limit.
          expect(
            Date.parse(dualTripped.circuitBreaker.cooldownUntil!) - nowAfterTrip,
          ).toBeGreaterThan(50 * 60_000);

          // Raise maxWakesPerHour to 50 -> tight_loop guard remains tripped for ~5m, drain wait MUST shorten!
          yield* hub.updateConfig({ projectId, maxWakesPerHour: 50 });
          const shortened = yield* hub.getSnapshot(projectId);
          expect(shortened.circuitBreaker.tripped).toBe(true);
          expect(shortened.circuitBreaker.tripReason).toBe("tight_loop");
          expect(
            Date.parse(shortened.circuitBreaker.cooldownUntil!) - nowAfterTrip,
          ).toBeLessThanOrEqual(5 * 60_000);

          // Advance only 6 minutes (far short of the old 60m hourly deadline) -> queued work MUST drain!
          yield* TestClock.adjust("6 minutes");
          const prompt = yield* Deferred.await(resumedDeferred);
          expect(prompt).toContain("QUEUED_DURING_DUAL_TRIP");
          expect(dispatchedPrompts).toHaveLength(6);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "tracks per-key tight-loop counts across interleaved unrelated wakes, classifies only included batch events, and preserves rapidWakesInWindow through the full 5m cooldown",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-interleaved-1");
      const projectId = ProjectId.make("proj-breaker-interleaved");
      const coordinatorThreadId = ThreadId.make("thread-coord-interleaved");

      const dispatchedPrompts: Array<string> = [];
      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.sync(() => {
            dispatchedPrompts.push(prompt);
            return { runId: RunId.make(`run-interleaved-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify per-key tight-loop tracking, included-only classification, and preserved rapid count",
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          // 1. Interleave unrelated worker completions and human messages between flapping timer wakes.
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "timer_fired",
              sourceType: "timer",
              sourceId: "timer-interleaved",
              priority: 40,
              payload: { attempt: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("10 seconds");

            yield* inbox.enqueue({
              projectId,
              kind: i % 2 === 0 ? "task_completed" : "user_message",
              sourceType: i % 2 === 0 ? "board" : "user",
              sourceId: `unrelated-${i}`,
              priority: 20,
              payload: { ok: true },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("10 seconds");
          }

          // 5th wake from the same looping timer within 3m MUST still trip tight_loop.
          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: "timer-interleaved",
            priority: 40,
            payload: { attempt: 4 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          const trippedAtStart = yield* hub.getSnapshot(projectId);
          expect(trippedAtStart.circuitBreaker.tripped).toBe(true);
          expect(trippedAtStart.circuitBreaker.tripReason).toBe("tight_loop");
          expect(trippedAtStart.circuitBreaker.rapidWakesInWindow).toBe(5);

          // 2. Advance 4 minutes (past the 3m tight-loop window, still inside the 5m cooldown):
          //    rapidWakesInWindow MUST remain 5 (never 0) and alerts must not report "0 rapid repeated wakes".
          yield* TestClock.adjust("4 minutes");
          const duringMinuteFour = yield* hub.getSnapshot(projectId);
          expect(duringMinuteFour.circuitBreaker.tripped).toBe(true);
          expect(duringMinuteFour.circuitBreaker.tripReason).toBe("tight_loop");
          expect(duringMinuteFour.circuitBreaker.rapidWakesInWindow).toBe(5);

          yield* inbox.enqueue({
            projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: "timer-interleaved",
            priority: 40,
            payload: { attempt: 5 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
          const alerts = yield* outbox.list(projectId);
          const loopAlert = alerts.find((m) => m.title.includes("loop protection"));
          expect(loopAlert).toBeDefined();
          expect(loopAlert!.body).toContain("5 rapid repeated wakeups in 3 minutes");
          expect(loopAlert!.body).not.toContain("0 rapid repeated wakeups");

          // Clear trip and reset for included-only batch classification test.
          yield* hub.resetCircuitBreaker({ projectId });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          // 3. Deferred tail events in a backed-up batch must NOT dilute a homogeneous churn wake.
          //    Each wake packs 20 large high-priority task_failed rows (> 24k prompt limit) plus
          //    one lower-priority task_completed tail row that gets omitted back to pending.
          const largePayload = "x".repeat(1_400);
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "deferred-tail-success",
            priority: 90,
            payload: { note: "deferred tail event" },
          });
          for (let wakeIdx = 0; wakeIdx < 5; wakeIdx += 1) {
            for (let j = 0; j < 20; j += 1) {
              yield* inbox.enqueue({
                projectId,
                kind: "task_failed",
                sourceType: "board",
                sourceId: `churn-task-${wakeIdx}-${j}`,
                priority: 10,
                payload: { detail: largePayload },
              });
            }
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("5 seconds");
          }

          const churnTripped = yield* hub.getSnapshot(projectId);
          expect(churnTripped.circuitBreaker.tripped).toBe(true);
          expect(churnTripped.circuitBreaker.tripReason).toBe("tight_loop");
          expect(churnTripped.circuitBreaker.rapidWakesInWindow).toBe(5);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "raising maxWakesPerHour through projectHub.enable wakes a parked hourly-tripped drain loop",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-enable-resume-1");
      const projectId = ProjectId.make("proj-breaker-enable-resume");
      const coordinatorThreadId = ThreadId.make("thread-coord-enable-resume");

      const dispatchedPrompts: Array<string> = [];
      const resumedDeferred = yield* Deferred.make<string>();
      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            dispatchedPrompts.push(prompt);
            if (prompt.includes("QUEUED_FOR_ENABLE_RESUME")) {
              yield* Deferred.succeed(resumedDeferred, prompt).pipe(Effect.ignore);
            }
            return { runId: RunId.make(`run-enable-resume-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify projectHub.enable invokes circuitBreaker.onConfigUpdated",
            createCoordinatorThread: false,
            maxWakesPerHour: 5,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          yield* runtime.start();

          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `distinct-task-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("2 seconds");
          }
          expect(dispatchedPrompts).toHaveLength(5);

          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "queued-sixth-event",
            priority: 40,
            payload: { marker: "QUEUED_FOR_ENABLE_RESUME" },
          });
          yield* TestClock.adjust("2 seconds");
          expect(dispatchedPrompts).toHaveLength(5);

          const tripped = yield* hub.getSnapshot(projectId);
          expect(tripped.circuitBreaker.tripped).toBe(true);
          expect(tripped.circuitBreaker.tripReason).toBe("hourly_budget");

          // Raise cap through projectHub.enable -> must clear trip AND wake parked drain immediately!
          yield* hub.enable({
            projectId,
            maxWakesPerHour: 50,
            createCoordinatorThread: false,
          });
          const healthy = yield* hub.getSnapshot(projectId);
          expect(healthy.circuitBreaker.tripped).toBe(false);

          yield* TestClock.adjust("2 seconds");
          const prompt = yield* Deferred.await(resumedDeferred);
          expect(prompt).toContain("QUEUED_FOR_ENABLE_RESUME");
          expect(dispatchedPrompts).toHaveLength(6);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "enforces minimum hourly cooldown hysteresis instead of micro-thrashing single aged-out slots, while reset and raising maxWakesPerHour still clear promptly",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-hysteresis-1");
      const projectId = ProjectId.make("proj-breaker-hysteresis");
      const coordinatorThreadId = ThreadId.make("thread-coord-hysteresis");

      const dispatchedPrompts: Array<string> = [];
      const autoResumedDeferred = yield* Deferred.make<string>();
      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.gen(function* () {
            dispatchedPrompts.push(prompt);
            if (prompt.includes("QUEUED_DURING_HYSTERESIS")) {
              yield* Deferred.succeed(autoResumedDeferred, prompt).pipe(Effect.ignore);
            }
            return { runId: RunId.make(`run-hysteresis-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify hourly cooldown hysteresis prevents micro-thrashing",
            createCoordinatorThread: false,
            maxWakesPerHour: 5,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });
          yield* runtime.start();

          // 4 wakes near t=0..15s, then 5th wake at t=59m55s (only 5s before oldest slot ages out).
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `early-wake-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("5 seconds");
          }
          expect(dispatchedPrompts).toHaveLength(4);

          yield* TestClock.adjust("59 minutes");
          yield* TestClock.adjust("35 seconds");

          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "fifth-wake-near-expiry",
            priority: 40,
            payload: { index: 4 },
          });
          yield* TestClock.adjust("1 seconds");
          expect(dispatchedPrompts).toHaveLength(5);

          const tripNowMs = yield* nowEpochMs;
          const tripped = yield* hub.getSnapshot(projectId);
          expect(tripped.circuitBreaker.tripped).toBe(true);
          expect(tripped.circuitBreaker.tripReason).toBe("hourly_budget");
          expect(
            Date.parse(tripped.circuitBreaker.cooldownUntil!) - tripNowMs,
          ).toBeGreaterThanOrEqual(ProjectCircuitBreakerService.HOURLY_COOLDOWN_MIN_MS - 1_000);

          // Enqueue 6th event and advance 30s past the 1h mark: old wakes age out (wakesInWindow drops to 1),
          // yet hysteresis holds the cooldown instead of micro-thrashing 5 seconds later.
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "queued-during-hysteresis",
            priority: 40,
            payload: { marker: "QUEUED_DURING_HYSTERESIS" },
          });
          yield* TestClock.adjust("30 seconds");
          expect(dispatchedPrompts).toHaveLength(5);
          expect(yield* inbox.countPending(projectId)).toBe(1);

          // Unrelated config save must NOT clear the latched hysteresis cooldown.
          yield* hub.updateConfig({ projectId, goal: "Updated goal during cooldown" });
          const stillHeld = yield* hub.getSnapshot(projectId);
          expect(stillHeld.circuitBreaker.tripped).toBe(true);
          expect(stillHeld.circuitBreaker.wakesInWindow).toBe(1);

          // Once the full HOURLY_COOLDOWN_MIN_MS elapses, the expiry watcher auto-resumes cleanly.
          yield* TestClock.adjust("5 minutes");
          const resumedPrompt = yield* Deferred.await(autoResumedDeferred);
          expect(resumedPrompt).toContain("QUEUED_DURING_HYSTERESIS");
          expect(dispatchedPrompts).toHaveLength(6);

          // Raising maxWakesPerHour during a subsequent hysteresis latch clears it immediately.
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `second-burst-${i}`,
              priority: 40,
              payload: { index: i },
            });
            yield* TestClock.adjust("5 seconds");
          }
          expect((yield* hub.getSnapshot(projectId)).circuitBreaker.tripped).toBe(true);

          yield* hub.updateConfig({ projectId, maxWakesPerHour: 10 });
          expect((yield* hub.getSnapshot(projectId)).circuitBreaker.tripped).toBe(false);

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "coalesces repeated hourly-budget trips into a single non-urgent Outbox card updated in place with the latest cooldownUntil",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-breaker-outbox-dedupe-1");
      const projectId = ProjectId.make("proj-breaker-outbox-dedupe");
      const coordinatorThreadId = ThreadId.make("thread-coord-outbox-dedupe");

      const dispatchedPrompts: Array<string> = [];
      const dispatcherLayer = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: ({ prompt }) =>
          Effect.sync(() => {
            dispatchedPrompts.push(prompt);
            return { runId: RunId.make(`run-dedupe-${dispatchedPrompts.length}`) };
          }),
      });

      const envLayer = ProjectHubLayer.layerTest(rootDir, dispatcherLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const fs = yield* FileSystem.FileSystem;
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({
            projectId,
            goal: "Verify repeated hourly trips update one non-urgent Outbox card",
            createCoordinatorThread: false,
            maxWakesPerHour: 5,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId,
            inboxCoalesceMs: 1_000,
          });

          // Trip #1: 4 wakes early, 5th wake near 1h so cooldown is 5m.
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `storm-a-${i}`,
              priority: 40,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("5 seconds");
          }
          yield* TestClock.adjust("59 minutes");
          yield* TestClock.adjust("35 seconds");

          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "storm-a-4",
            priority: 40,
            payload: { index: 4 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);

          // Blocked drain #1 publishes one attention card.
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "storm-blocked-1",
            priority: 40,
            payload: { blocked: 1 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const firstCooldownUntil = (yield* hub.getSnapshot(projectId)).circuitBreaker
            .cooldownUntil!;
          const afterTrip1 = yield* outbox.list(projectId);
          expect(afterTrip1).toHaveLength(1);
          const firstCard = afterTrip1[0]!;
          expect(firstCard.level).toBe("attention");
          expect(firstCard.dedupeKey).toBe(`circuit-breaker:${projectId}:hourly_budget`);
          expect(firstCard.body).toContain(firstCooldownUntil);
          expect((yield* outbox.counts(projectId)).urgentUnread).toBe(0);

          // Advance past the 5m cooldown, burn budget again, and hit Trip #2 with a NEW cooldownUntil.
          yield* TestClock.adjust("6 minutes");
          for (let i = 0; i < 4; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `storm-b-${i}`,
              priority: 40,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("5 seconds");
          }
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "storm-blocked-2",
            priority: 40,
            payload: { blocked: 2 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const secondCooldownUntil = (yield* hub.getSnapshot(projectId)).circuitBreaker
            .cooldownUntil!;
          expect(secondCooldownUntil).not.toBe(firstCooldownUntil);

          // Still ONE single unread attention card (same ID), refreshed in place with the new ETA!
          const afterTrip2 = yield* outbox.list(projectId);
          expect(afterTrip2).toHaveLength(1);
          expect(afterTrip2[0]!.id).toBe(firstCard.id);
          expect(afterTrip2[0]!.level).toBe("attention");
          expect(afterTrip2[0]!.body).toContain(secondCooldownUntil);
          expect((yield* outbox.counts(projectId)).urgentUnread).toBe(0);

          // Once the user marks it read and the 60m dedupe window elapses, a new incident creates a fresh card.
          yield* outbox.markRead(projectId, firstCard.id);
          yield* TestClock.adjust("65 minutes");
          yield* hub.resetCircuitBreaker({ projectId });
          for (let i = 0; i < 5; i += 1) {
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: `storm-c-${i}`,
              priority: 40,
              payload: { index: i },
            });
            expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
            yield* TestClock.adjust("5 seconds");
          }
          yield* inbox.enqueue({
            projectId,
            kind: "task_completed",
            sourceType: "board",
            sourceId: "storm-blocked-3",
            priority: 40,
            payload: { blocked: 3 },
          });
          expect(yield* runtime.drainProjectNow(projectId)).toBe(false);

          const afterTrip3 = yield* outbox.list(projectId);
          const deliveredCards = afterTrip3.filter((m) => m.status === "delivered");
          expect(deliveredCards).toHaveLength(1);
          expect(deliveredCards[0]!.id).not.toBe(firstCard.id);
          expect(deliveredCards[0]!.level).toBe("attention");

          yield* fs.remove(db.rootDir, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
