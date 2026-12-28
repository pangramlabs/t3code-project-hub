import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
  type ProjectHubConfig,
} from "@t3tools/contracts/projectHub";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryRequests from "./ProjectMemoryRequests.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

interface MockRotationHarness {
  stats: ProjectCoordinatorRotationService.CoordinatorSessionStats;
  readonly completedAttempts?: Map<string, RunId>;
  readonly resets: Array<{
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly handoffPrompt: string;
    readonly attemptId: string;
    readonly modelSelection?: ModelSelection | null;
  }>;
  failedRuns?: Array<ProjectCoordinatorRotationService.CoordinatorFailedRun>;
  /** How many newer runs a failed run has; a scan of the newest N runs misses it at N or more. */
  newerRunCounts?: Map<string, number>;
  /** Undefined resolves the built-in default; null means no fallback is enabled. */
  fallbackModelSelection?: ModelSelection | null;
  /** Inherited project default returned when exiting fallback to null. */
  defaultModelSelection?: ModelSelection | null;
  runUserMessages?: Map<
    MessageId,
    Pick<
      OrchestrationV2ConversationMessage,
      | "id"
      | "createdBy"
      | "text"
      | "context"
      | "delegatedCompletion"
      | "notification"
      | "scheduledTaskId"
      | "senderThreadId"
      | "linkedSender"
      | "idleCompaction"
      | "workflowScript"
    >
  >;
  readonly wakes: Array<{
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly prompt: string;
  }>;
  readonly timeline: Array<string>;
  onInspect?: (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly pendingAttemptId?: string | null;
  }) => Effect.Effect<void, ProjectHubStorageError>;
  onReset?: (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly handoffPrompt: string;
    readonly attemptId: string;
    readonly modelSelection: ModelSelection | null;
  }) => Effect.Effect<void, ProjectHubStorageError>;
  onWake?: (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
    readonly prompt: string;
  }) => Effect.Effect<void>;
}

const makeTestEnv = (suffix: string, harness: MockRotationHarness) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-rotation-${suffix}`);
      const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: (input) =>
          Effect.gen(function* () {
            harness.timeline.push("wakeCoordinator");
            harness.wakes.push(input);
            if (harness.onWake !== undefined) {
              yield* harness.onWake(input);
            }
            return { runId: RunId.make(`wake-run-${harness.wakes.length}`) };
          }),
      });
      const rotationPort = Layer.succeed(
        ProjectCoordinatorRotationService.CoordinatorSessionRotationPort,
        {
          inspectSession: (input) =>
            Effect.gen(function* () {
              if (harness.onInspect !== undefined) {
                yield* harness.onInspect(input);
              }
              return {
                ...harness.stats,
                completedAttemptRunId:
                  input.pendingAttemptId != null
                    ? (harness.completedAttempts?.get(input.pendingAttemptId) ?? null)
                    : null,
                completedAttemptModelSelection:
                  input.pendingAttemptId != null
                    ? (harness.resets.find((reset) => reset.attemptId === input.pendingAttemptId)
                        ?.modelSelection ?? null)
                    : null,
              };
            }),
          listFailedRuns: (input) =>
            Effect.sync(() =>
              (harness.failedRuns ?? []).filter((run) =>
                input.runIds !== undefined
                  ? input.runIds.includes(run.runId)
                  : (harness.newerRunCounts?.get(run.runId) ?? 0) < (input.latestRunLimit ?? 8),
              ),
            ),
          resolveFallbackModelSelection: () =>
            Effect.sync(() =>
              harness.fallbackModelSelection === undefined
                ? DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL
                : harness.fallbackModelSelection,
            ),
          resolveDefaultModelSelection: () =>
            Effect.sync(() => harness.defaultModelSelection ?? null),
          getRunUserMessage: (input) =>
            Effect.sync(() => harness.runUserMessages?.get(input.userMessageId) ?? null),
          resetSession: (input) =>
            Effect.gen(function* () {
              harness.timeline.push("resetSession");
              harness.resets.push(input);
              if (harness.onReset !== undefined) {
                yield* harness.onReset(input);
              }
              const existingRunId = harness.completedAttempts?.get(input.attemptId);
              const runId = existingRunId ?? RunId.make(`rot-run-${harness.resets.length}`);
              harness.completedAttempts?.set(input.attemptId, runId);
              // After a fresh-context reset, the new session starts at 0 turns.
              harness.stats = {
                ...harness.stats,
                turnsSinceBoundary: 0,
                hasActiveRun: false,
              };
              return { runId };
            }),
        },
      );
      return ProjectHubLayer.layerTest(rootDir, dispatcher, rotationPort);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "migration v5 coexists with v2, defaults legacy rows, and sanitizes malformed lastRotatedAt",
  () =>
    Effect.gen(function* () {
      const harness: MockRotationHarness = {
        stats: { turnsSinceBoundary: 0, hasActiveRun: false, sessionStartedAt: null },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("migration-v5", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const hub = yield* ProjectHubService.ProjectHubService;

        const migrations = yield* db.sql<{ readonly version: number; readonly name: string }>`
        SELECT version, name FROM hub_schema_migrations ORDER BY version ASC
      `;
        expect(migrations.map((m) => Number(m.version))).toEqual([
          1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
        ]);

        const columns = yield* db.sql<{ readonly name: string }>`
        PRAGMA table_info(hub_projects)
      `;
        expect(columns.some((c) => c.name === "worker_model_preferences_json")).toBe(true);
        expect(columns.some((c) => c.name === "rotation_config_json")).toBe(true);

        // Simulate a pre-v5 row with NULL rotation_config_json.
        const legacyId = ProjectId.make("proj-legacy-v5");
        yield* db.sql`
        INSERT INTO hub_projects (
          project_id,
          enabled,
          goal,
          coordinator_thread_id,
          coordinator_model_json,
          attention_policy_json,
          dream_config_json,
          rotation_config_json,
          inbox_coalesce_ms,
          created_at,
          updated_at
        ) VALUES (
          ${legacyId},
          1,
          'Legacy row',
          'thread-legacy',
          NULL,
          '{"mode":"balanced","digestIntervalMinutes":60}',
          '{"enabled":false,"modelSelection":null,"idleMinutes":30,"minEvents":5,"lastDreamAt":null}',
          NULL,
          5000,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z'
        )
      `;

        const legacyConfig = yield* configService.get(legacyId);
        expect(legacyConfig?.rotationConfig).toEqual({
          enabled: true,
          maxTurnsBeforeRotate: 40,
          maxHoursBeforeRotate: 24,
          lastRotatedAt: null,
          rotationCount: 0,
        });

        // Malformed or impossible calendar lastRotatedAt timestamps must decode as null.
        for (const badTimestamp of ["not-a-timestamp", "2026-02-31T00:00:00.000Z", "12345", ""]) {
          yield* db.sql`
          UPDATE hub_projects
          SET rotation_config_json = ${JSON.stringify({
            enabled: true,
            maxTurnsBeforeRotate: 30,
            maxHoursBeforeRotate: 12,
            lastRotatedAt: badTimestamp,
            rotationCount: 2,
          })}
          WHERE project_id = ${legacyId}
        `;
          const decoded = yield* configService.get(legacyId);
          expect(decoded?.rotationConfig).toEqual({
            enabled: true,
            maxTurnsBeforeRotate: 30,
            maxHoursBeforeRotate: 12,
            lastRotatedAt: null,
            rotationCount: 2,
          });
        }

        const updated = yield* hub.updateConfig({
          projectId: legacyId,
          rotationConfig: {
            enabled: true,
            maxTurnsBeforeRotate: 25,
            maxHoursBeforeRotate: 12,
            lastRotatedAt: "2026-01-02T00:00:00.000Z",
            rotationCount: 3,
          },
        });
        expect(updated.rotationConfig).toEqual({
          enabled: true,
          maxTurnsBeforeRotate: 25,
          maxHoursBeforeRotate: 12,
          lastRotatedAt: "2026-01-02T00:00:00.000Z",
          rotationCount: 3,
        });

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "evaluateRotationThreshold handles turn-count, age, newer /clear boundary, malformed timestamps, idle, disabled, and deferred cases",
  () =>
    Effect.sync(() => {
      const baseConfig: ProjectHubConfig = {
        projectId: ProjectId.make("proj-eval"),
        enabled: true,
        goal: "Test thresholds",
        coordinatorThreadId: ThreadId.make("thread-eval"),
        coordinatorModelSelection: null,
        workerModelPreferences: { implementation: null, review: null },
        attentionPolicy: { mode: "balanced", digestIntervalMinutes: 60 },
        dreamConfig: {
          enabled: false,
          modelSelection: null,
          idleMinutes: 30,
          minEvents: 5,
          lastDreamAt: null,
        },
        rotationConfig: {
          enabled: true,
          maxTurnsBeforeRotate: 40,
          maxHoursBeforeRotate: 24,
          lastRotatedAt: "2026-05-01T00:00:00.000Z",
          rotationCount: 1,
        },
        reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
        allowCrossProjectMessages: true,
        maxWakesPerHour: 50,
        inboxCoalesceMs: 5000,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
      };

      // Within thresholds.
      const within = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig,
        stats: {
          turnsSinceBoundary: 12,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-01T12:00:00.000Z",
      });
      expect(within.shouldRotate).toBe(false);

      // Turn count threshold reached.
      const byTurns = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig,
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-01T02:00:00.000Z",
      });
      expect(byTurns.shouldRotate).toBe(true);
      expect(byTurns.trigger).toBe("max_turns");

      // Age threshold reached when session has had turns.
      const byAge = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig,
        stats: {
          turnsSinceBoundary: 3,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-02T01:00:00.000Z",
      });
      expect(byAge.shouldRotate).toBe(true);
      expect(byAge.trigger).toBe("max_age");

      // Manual /clear created a newer Orchestrator boundary -> age clock resets; turn 1 must NOT immediately rotate!
      const afterManualClear = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig, // lastRotatedAt is 3 days ago (2026-05-01)
        stats: {
          turnsSinceBoundary: 1,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-04T11:00:00.000Z",
        },
        nowIso: "2026-05-04T11:10:00.000Z",
      });
      expect(afterManualClear.shouldRotate).toBe(false);

      // Once the /clear boundary itself ages past 24h, age rotation triggers.
      const agedAfterManualClear = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig,
        stats: {
          turnsSinceBoundary: 1,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-04T11:00:00.000Z",
        },
        nowIso: "2026-05-05T12:00:00.000Z",
      });
      expect(agedAfterManualClear.shouldRotate).toBe(true);
      expect(agedAfterManualClear.trigger).toBe("max_age");

      // Malformed lastRotatedAt falls back cleanly to valid sessionStartedAt instead of breaking age checks.
      const malformedLastRotated: ProjectHubConfig = {
        ...baseConfig,
        rotationConfig: {
          ...baseConfig.rotationConfig,
          lastRotatedAt: "not-a-valid-date",
        },
      };
      const fallbackFresh = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: malformedLastRotated,
        stats: {
          turnsSinceBoundary: 2,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-04T10:00:00.000Z",
        },
        nowIso: "2026-05-04T12:00:00.000Z",
      });
      expect(fallbackFresh.shouldRotate).toBe(false);

      const fallbackExpired = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: malformedLastRotated,
        stats: {
          turnsSinceBoundary: 2,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-04T10:00:00.000Z",
        },
        nowIso: "2026-05-05T11:00:00.000Z",
      });
      expect(fallbackExpired.shouldRotate).toBe(true);
      expect(fallbackExpired.trigger).toBe("max_age");

      // Idle session (0 turns since boundary) does NOT rotate on age alone.
      const idleAge = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: baseConfig,
        stats: {
          turnsSinceBoundary: 0,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-05T00:00:00.000Z",
      });
      expect(idleAge.shouldRotate).toBe(false);

      // Auto-rotation disabled blocks automatic triggers, but deferred manual rotation still fires.
      const disabledConfig: ProjectHubConfig = {
        ...baseConfig,
        rotationConfig: { ...baseConfig.rotationConfig, enabled: false },
      };
      const disabledAuto = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: disabledConfig,
        stats: {
          turnsSinceBoundary: 99,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-05T00:00:00.000Z",
      });
      expect(disabledAuto.shouldRotate).toBe(false);

      const deferredManual = ProjectCoordinatorRotationService.evaluateRotationThreshold({
        config: disabledConfig,
        stats: {
          turnsSinceBoundary: 0,
          hasActiveRun: false,
          sessionStartedAt: "2026-05-01T00:00:00.000Z",
        },
        nowIso: "2026-05-01T01:00:00.000Z",
        deferredReason: "Operator requested manual rotation",
      });
      expect(deferredManual.shouldRotate).toBe(true);
      expect(deferredManual.trigger).toBe("manual");
    }),
);

it.effect(
  "writes budgeted outgoing conversation decisions/follow-ups and board context to episodic checkpoint before reset",
  () =>
    Effect.gen(function* () {
      let checkpointContentDuringReset = "";
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 42,
          hasActiveRun: false,
          sessionStartedAt: "2026-06-10T08:00:00.000Z",
          recentMessages: [
            {
              role: "user",
              text: "Switch auth to OAuth2 PKCE and preserve legacy bearer token support.",
              createdAt: "2026-06-10T14:00:00.000Z",
            },
            {
              role: "assistant",
              text: [
                "Decision: Migrated web login to OAuth2 PKCE while keeping legacy bearer verification.",
                "Next steps: add token refresh rotation tests and verify mobile deep-link callback.",
              ].join("\n"),
              createdAt: "2026-06-10T14:05:00.000Z",
            },
            {
              role: "user",
              text: `Long context directive: ${"detail ".repeat(120)}`,
              createdAt: "2026-06-10T15:00:00.000Z",
            },
            {
              role: "assistant",
              text: `Conclusion: Completed metrics schema update.\n- [ ] Follow up with QA on staging rollout (${"note ".repeat(120)})`,
              createdAt: "2026-06-10T15:10:00.000Z",
            },
          ],
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("episodic-checkpoint", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-ckpt");
        const coordinatorThreadId = ThreadId.make("thread-coord-ckpt");
        yield* hub.enable({
          projectId,
          goal: "Maintain clean context",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        const readyTask = yield* board.createTask({
          projectId,
          title: "Implement metrics endpoint",
          priority: 10,
        });
        const claimable = yield* board.createTask({
          projectId,
          title: "Refactor auth middleware",
          priority: 20,
        });
        yield* board.claimTask({
          projectId,
          taskId: claimable.id,
          claimedByThreadId: ThreadId.make("worker-auth"),
        });
        const blockedTask = yield* board.createTask({
          projectId,
          title: "Waiting on API key",
          priority: 30,
        });
        yield* board.updateTask({ projectId, taskId: blockedTask.id, status: "blocked" });

        yield* inbox.enqueue({
          projectId,
          kind: "task_completed",
          sourceType: "board",
          sourceId: readyTask.id,
          payload: { title: readyTask.title },
        });

        const rotationTime = "2026-06-10T15:30:00.000Z";
        const expectedPath = "episodic/2026-06-10.md";
        harness.onReset = () =>
          Effect.gen(function* () {
            // Verify episodic checkpoint is already durably written BEFORE resetSession executes.
            const file = yield* memory.read(projectId, expectedPath).pipe(Effect.orDie);
            checkpointContentDuringReset = file.content;
          });

        const result = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Manual checkpoint verification",
          nowIso: rotationTime,
        });

        expect(result.rotated).toBe(true);
        expect(result.deferred).toBe(false);
        expect(result.checkpointRelPath).toBe(expectedPath);
        expect(result.rotationCount).toBe(1);
        expect(result.lastRotatedAt).toBe(rotationTime);
        expect(result.pendingInboxCount).toBe(1);

        // Board + inbox context preserved before reset.
        expect(checkpointContentDuringReset).toContain("Implement metrics endpoint");
        expect(checkpointContentDuringReset).toContain("Refactor auth middleware");
        expect(checkpointContentDuringReset).toContain("Waiting on API key");
        expect(checkpointContentDuringReset).toContain("task_completed");

        // Outgoing conversation directives, decisions, and open follow-ups preserved and budgeted.
        expect(checkpointContentDuringReset).toContain("### Outgoing Session Context");
        expect(checkpointContentDuringReset).toContain("#### Recent User Directives");
        expect(checkpointContentDuringReset).toContain(
          "Switch auth to OAuth2 PKCE and preserve legacy bearer token support.",
        );
        expect(checkpointContentDuringReset).toContain("#### Assistant Decisions & Conclusions");
        expect(checkpointContentDuringReset).toContain(
          "Decision: Migrated web login to OAuth2 PKCE while keeping legacy bearer verification.",
        );
        expect(checkpointContentDuringReset).toContain(
          "Conclusion: Completed metrics schema update.",
        );
        expect(checkpointContentDuringReset).toContain("#### Open Follow-Ups");
        expect(checkpointContentDuringReset).toContain(
          "Next steps: add token refresh rotation tests and verify mobile deep-link callback.",
        );
        expect(checkpointContentDuringReset).toContain("Follow up with QA on staging rollout");
        // Verify strict budgeting keeps the conversation summary compact even with long messages.
        const contextSectionStart = checkpointContentDuringReset.indexOf(
          "### Outgoing Session Context",
        );
        const inboxSectionStart = checkpointContentDuringReset.indexOf("### Recent Inbox Events");
        expect(contextSectionStart).toBeGreaterThan(-1);
        expect(inboxSectionStart).toBeGreaterThan(contextSectionStart);
        expect(inboxSectionStart - contextSectionStart).toBeLessThanOrEqual(2_450);

        expect(harness.resets).toHaveLength(1);
        expect(harness.resets[0]?.attemptId.length).toBeGreaterThan(0);
        expect(harness.resets[0]?.handoffPrompt).toContain(
          "<project_coordinator_session_rotation>",
        );
        expect(harness.resets[0]?.handoffPrompt).toContain(expectedPath);
        expect(harness.resets[0]?.handoffPrompt).toContain("1 pending inbox event");

        // Pending inbox event must remain untouched in hub_inbox_events.
        expect(yield* inbox.countPending(projectId)).toBe(1);

        const savedConfig = yield* hub.getConfig(projectId);
        expect(savedConfig?.rotationConfig.rotationCount).toBe(1);
        expect(savedConfig?.rotationConfig.lastRotatedAt).toBe(rotationTime);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "holds pending inbox rows untouched during deferred rotation and delivers them only after rotation settles",
  () =>
    Effect.gen(function* () {
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 45,
          hasActiveRun: true,
          sessionStartedAt: "2026-07-01T00:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("safe-serialization", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-safe-drain");
        const coordinatorThreadId = ThreadId.make("thread-coord-safe");
        yield* hub.enable({
          projectId,
          goal: "Zero dropped inbox events",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        // Queue two inbox events while Coordinator is mid-turn and past threshold.
        yield* inbox.enqueue({
          projectId,
          kind: "thread_completed",
          sourceType: "thread",
          sourceId: "worker-a",
          payload: { task: "A" },
        });
        yield* inbox.enqueue({
          projectId,
          kind: "task_completed",
          sourceType: "board",
          sourceId: "task-b",
          payload: { task: "B" },
        });

        // Pre-dispatch rotation defers while active run is in progress -> drainProjectNow MUST return false
        // and leave ALL pending inbox rows untouched without waking the old session or caching a manual deferral.
        const deferredDrain = yield* runtime.drainProjectNow(projectId);
        expect(deferredDrain).toBe(false);
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect(harness.resets).toHaveLength(0);
        expect(harness.wakes).toHaveLength(0);
        expect(yield* inbox.countPending(projectId)).toBe(2);

        // Manual rotation during an active turn ALSO defers without interrupting or draining events,
        // and DOES record in deferredRotations so it runs once the active run settles.
        const deferredResult = yield* hub.rotateCoordinator({
          projectId,
          reason: "Refresh before next batch",
        });
        expect(deferredResult.rotated).toBe(false);
        expect(deferredResult.deferred).toBe(true);
        expect(deferredResult.pendingInboxCount).toBe(2);
        expect(rotation.hasDeferredRotation(projectId)).toBe(true);
        expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
        expect(harness.wakes).toHaveLength(0);
        expect(yield* inbox.countPending(projectId)).toBe(2);

        // Active turn settles -> next drainProjectNow rotates first, then drains ALL held events into fresh session!
        harness.stats = {
          ...harness.stats,
          hasActiveRun: false,
        };

        const drained = yield* runtime.drainProjectNow(projectId);
        expect(drained).toBe(true);
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect(harness.timeline).toEqual(["resetSession", "wakeCoordinator"]);
        expect(harness.resets).toHaveLength(1);
        expect(harness.wakes).toHaveLength(1);
        expect(harness.wakes[0]?.prompt).toContain("2 coalesced project events");
        expect(harness.wakes[0]?.prompt).toContain("worker-a");
        expect(harness.wakes[0]?.prompt).toContain("task-b");
        expect(yield* inbox.countPending(projectId)).toBe(0);

        // Verify concurrent manual rotation and drain are serialized by the per-project lock.
        const resetGate = yield* Deferred.make<void>();
        const resetEntered = yield* Deferred.make<void>();
        harness.onReset = () =>
          Deferred.succeed(resetEntered, undefined).pipe(Effect.andThen(Deferred.await(resetGate)));

        yield* inbox.enqueue({
          projectId,
          kind: "manual_wake",
          sourceType: "user",
          payload: { seq: 3 },
        });

        const rotateFiber = yield* Effect.forkChild(
          hub.rotateCoordinator({ projectId, reason: "Concurrent manual rotate" }),
        );
        yield* Deferred.await(resetEntered);

        // Drain starts while rotation holds the lock; it must wait until rotation finishes.
        const drainFiber = yield* Effect.forkChild(runtime.drainProjectNow(projectId));
        yield* Deferred.succeed(resetGate, undefined);

        const rotateOutcome = yield* Fiber.join(rotateFiber);
        const drainOutcome = yield* Fiber.join(drainFiber);
        expect(rotateOutcome.rotated).toBe(true);
        expect(rotateOutcome.rotationCount).toBe(2);
        expect(drainOutcome).toBe(true);
        expect(harness.wakes).toHaveLength(2);
        expect(harness.wakes[1]?.prompt).toContain('"seq":3');
        expect(yield* inbox.countPending(projectId)).toBe(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "preserves concurrent rotationConfig and project settings updates made while rotation is in flight",
  () =>
    Effect.gen(function* () {
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-07-10T00:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("concurrent-settings", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-concurrent-settings");
        const coordinatorThreadId = ThreadId.make("thread-coord-concurrent");
        yield* hub.enable({
          projectId,
          goal: "Initial goal",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({
          projectId,
          coordinatorThreadId,
          rotationConfig: {
            enabled: true,
            maxTurnsBeforeRotate: 40,
            maxHoursBeforeRotate: 24,
            lastRotatedAt: null,
            rotationCount: 0,
          },
        });

        // Simulate user changing rotation settings and goal mid-rotation (after rotation read initial config).
        harness.onReset = () =>
          hub
            .updateConfig({
              projectId,
              goal: "Updated goal during rotation",
              rotationConfig: {
                enabled: false,
                maxTurnsBeforeRotate: 15,
                maxHoursBeforeRotate: 8,
                lastRotatedAt: null,
                rotationCount: 0,
              },
            })
            .pipe(Effect.asVoid, Effect.orDie);

        const rotatedAt = "2026-07-10T12:00:00.000Z";
        const result = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Concurrent settings race test",
          nowIso: rotatedAt,
        });
        expect(result.rotated).toBe(true);
        expect(result.rotationCount).toBe(1);
        expect(result.lastRotatedAt).toBe(rotatedAt);

        // User's concurrent settings changes MUST be preserved alongside the updated runtime metadata!
        const finalConfig = yield* hub.getConfig(projectId);
        expect(finalConfig?.goal).toBe("Updated goal during rotation");
        expect(finalConfig?.rotationConfig).toEqual({
          enabled: false,
          maxTurnsBeforeRotate: 15,
          maxHoursBeforeRotate: 8,
          lastRotatedAt: rotatedAt,
          rotationCount: 1,
        });

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "retrying after metadata persistence failure reconciles idempotently without duplicate checkpoint or duplicate reset",
  () =>
    Effect.gen(function* () {
      const completedAttempts = new Map<string, RunId>();
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 41,
          hasActiveRun: false,
          sessionStartedAt: "2026-07-15T00:00:00.000Z",
        },
        completedAttempts,
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("idempotent-retry", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-idempotent");
        const coordinatorThreadId = ThreadId.make("thread-coord-idempotent");
        yield* hub.enable({
          projectId,
          goal: "Idempotent rotation recovery",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        // Inject a SQLite failure specifically when final metadata completion clears `pendingAttempt`.
        yield* db.sql`
          CREATE TEMP TRIGGER fail_rotation_finalize_once
          BEFORE UPDATE ON hub_projects
          WHEN NEW.rotation_config_json NOT LIKE '%pendingAttempt%'
          BEGIN
            SELECT RAISE(ABORT, 'simulated metadata finalize failure');
          END
        `;

        const rotationTime = "2026-07-15T10:00:00.000Z";
        const expectedPath = "episodic/2026-07-15.md";

        const firstAttemptExit = yield* Effect.exit(
          rotation.rotateCoordinator({
            projectId,
            reason: "Threshold rotation with transient metadata error",
            nowIso: rotationTime,
          }),
        );
        expect(Exit.isFailure(firstAttemptExit)).toBe(true);
        // Reset already happened once, checkpoint was written once, and pendingAttempt remains durable in SQLite.
        expect(harness.resets).toHaveLength(1);
        const persistedAttempt = yield* configService.getPendingRotationAttempt(projectId);
        expect(persistedAttempt).not.toBeNull();
        expect(persistedAttempt?.attemptId).toBe(harness.resets[0]?.attemptId);
        expect(persistedAttempt?.checkpointWritten).toBe(true);

        // Clear transient DB fault and retry via maybeRotateProject (even though turnsSinceBoundary is now 0!).
        yield* db.sql`DROP TRIGGER fail_rotation_finalize_once`;

        const reconciled = yield* rotation.maybeRotateProject(
          projectId,
          "2026-07-15T10:01:00.000Z",
        );
        expect(reconciled).not.toBeNull();
        expect(reconciled?.rotated).toBe(true);
        expect(reconciled?.rotationCount).toBe(1);
        expect(reconciled?.lastRotatedAt).toBe(rotationTime);
        expect(reconciled?.runId).toBe(RunId.make("rot-run-1"));

        // Must NOT write a second checkpoint or dispatch a second reset!
        expect(harness.resets).toHaveLength(1);
        const checkpointFile = yield* memory.read(projectId, expectedPath);
        const headingMatches = checkpointFile.content.match(/## Coordinator Session Rotation/g);
        expect(headingMatches).toHaveLength(1);
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        const finalConfig = yield* hub.getConfig(projectId);
        expect(finalConfig?.rotationConfig.rotationCount).toBe(1);
        expect(finalConfig?.rotationConfig.lastRotatedAt).toBe(rotationTime);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect("runtime.sweepOnce triggers age-based auto-rotation and validates RPC error paths", () =>
  Effect.gen(function* () {
    const harness: MockRotationHarness = {
      stats: {
        turnsSinceBoundary: 5,
        hasActiveRun: false,
        sessionStartedAt: "2026-08-01T00:00:00.000Z",
      },
      resets: [],
      wakes: [],
      timeline: [],
    };
    const env = makeTestEnv("sweep-age-and-errors", harness);

    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

      // Error path 1: unknown project -> ProjectHubNotFoundError
      const notFoundExit = yield* Effect.exit(
        hub.rotateCoordinator({ projectId: ProjectId.make("proj-missing") }),
      );
      expect(Exit.isFailure(notFoundExit)).toBe(true);

      // Error path 2: no coordinator thread -> ProjectHubValidationError
      const noCoordProject = ProjectId.make("proj-no-coord");
      yield* hub.enable({ projectId: noCoordProject, createCoordinatorThread: false });
      const noCoordExit = yield* Effect.exit(hub.rotateCoordinator({ projectId: noCoordProject }));
      expect(Exit.isFailure(noCoordExit)).toBe(true);

      // Error path 3: disabled project -> ProjectHubNotEnabledError
      yield* hub.updateConfig({
        projectId: noCoordProject,
        coordinatorThreadId: ThreadId.make("thread-disabled"),
        enabled: false,
      });
      const disabledExit = yield* Effect.exit(hub.rotateCoordinator({ projectId: noCoordProject }));
      expect(Exit.isFailure(disabledExit)).toBe(true);

      // Age-based sweep rotation
      const projectId = ProjectId.make("proj-age");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* hub.updateConfig({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-age"),
        rotationConfig: {
          enabled: true,
          maxTurnsBeforeRotate: 40,
          maxHoursBeforeRotate: 12,
          lastRotatedAt: "2026-08-01T00:00:00.000Z",
          rotationCount: 0,
        },
      });

      // Before 12h: no rotation.
      const before = yield* runtime.sweepOnce("2026-08-01T06:00:00.000Z");
      expect(before.rotatedProjects).toBe(0);
      expect(harness.resets).toHaveLength(0);

      // At 13h: auto-rotates!
      const after = yield* runtime.sweepOnce("2026-08-01T13:00:00.000Z");
      expect(after.rotatedProjects).toBe(1);
      expect(harness.resets).toHaveLength(1);
      const updated = yield* hub.getConfig(projectId);
      expect(updated?.rotationConfig.rotationCount).toBe(1);
      expect(updated?.rotationConfig.lastRotatedAt).toBe("2026-08-01T13:00:00.000Z");

      // Immediate second sweep does not re-rotate (turns reset to 0 and lastRotatedAt updated).
      const again = yield* runtime.sweepOnce("2026-08-01T13:05:00.000Z");
      expect(again.rotatedProjects).toBe(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(env));
  }),
);

it.effect(
  "default CoordinatorSessionRotationPort extracts post-boundary messages, detects completed attempts, and sends deterministic freshContext queue reset",
  () =>
    Effect.gen(function* () {
      const sentInputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const threadId = ThreadId.make("thread-default-port");
      const projectId = ProjectId.make("proj-default-port");

      const t0 = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-09-01T01:00:00.000Z");
      const t2 = DateTime.makeUnsafe("2026-09-01T02:00:00.000Z");
      const attemptId = "attempt-fixed-123";

      const fakeRuns = [
        {
          id: RunId.make("run-1"),
          ordinal: 1,
          status: "completed",
          userMessageId: "msg-1",
          requestedAt: t0,
          startedAt: t0,
          completedAt: t0,
        },
        {
          id: RunId.make("run-2"),
          ordinal: 2,
          status: "completed",
          freshContext: true,
          userMessageId: ProjectCoordinatorRotationService.rotationMessageId(attemptId),
          requestedAt: t1,
          startedAt: t1,
          completedAt: t1,
        },
        {
          id: RunId.make("run-3"),
          ordinal: 3,
          status: "completed",
          userMessageId: "msg-3",
          requestedAt: t2,
          startedAt: t2,
          completedAt: t2,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2Run>;

      const fakeProjection = {
        thread: { id: threadId, projectId, createdAt: t0 },
        runs: fakeRuns,
        messages: [
          {
            id: "msg-1",
            runId: RunId.make("run-1"),
            role: "user",
            text: "Old pre-boundary message that must be excluded",
            createdAt: t0,
          },
          {
            id: "msg-3",
            runId: RunId.make("run-3"),
            role: "user",
            createdBy: "user",
            text: "Prioritize fixing flaky CI checks before cutting release.",
            createdAt: t2,
          },
          {
            id: "msg-3-assistant",
            runId: RunId.make("run-3"),
            role: "assistant",
            text: "Decision: Quarantined flaky socket test. Next steps: investigate race in test harness.",
            createdAt: t2,
          },
        ],
        turnItems: [
          {
            type: "user_message",
            runId: RunId.make("run-1"),
            messageId: "msg-1",
            ordinal: 1,
            text: "Old pre-boundary message that must be excluded",
          },
          {
            type: "user_message",
            runId: RunId.make("run-2"),
            messageId: ProjectCoordinatorRotationService.rotationMessageId(attemptId),
            ordinal: 2,
            text: "<project_coordinator_session_rotation>\nRotated.\n</project_coordinator_session_rotation>",
          },
          {
            type: "user_message",
            runId: RunId.make("run-3"),
            messageId: "msg-3",
            ordinal: 3,
            text: "",
            textOmitted: true,
          },
          {
            type: "assistant_message",
            runId: RunId.make("run-3"),
            messageId: "msg-3-assistant",
            ordinal: 4,
            text: "",
            textOmitted: true,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;

      const fakeShell = {
        id: threadId,
        projectId,
        deletedAt: null,
        activeRunId: null,
      } as unknown as OrchestrationV2ThreadShell;

      const mockLayer =
        ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(fakeShell),
                getThreadProjection: () => Effect.succeed(fakeProjection),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: (input) => {
                  sentInputs.push(input);
                  return Effect.succeed({
                    run: { id: RunId.make("run-fresh-4") },
                  } as unknown as ThreadManagementService.ThreadManagementSendResult);
                },
              }),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const port = yield* ProjectCoordinatorRotationService.CoordinatorSessionRotationPort;
        const stats = yield* port.inspectSession({
          projectId,
          coordinatorThreadId: threadId,
          pendingAttemptId: attemptId,
        });
        // run-1 is before the freshContext boundary (ordinal 2), run-2 is the rotation boot prompt, so only run-3 counts!
        expect(stats.turnsSinceBoundary).toBe(1);
        expect(stats.hasActiveRun).toBe(false);
        expect(stats.sessionStartedAt).toBe("2026-09-01T01:00:00.000Z");
        expect(stats.completedAttemptRunId).toBe(RunId.make("run-2"));
        // Outgoing session messages resolve textOmitted from messages and exclude pre-boundary / rotation boot messages.
        expect(stats.recentMessages).toEqual([
          {
            role: "user",
            createdBy: "user",
            text: "Prioritize fixing flaky CI checks before cutting release.",
            createdAt: "2026-09-01T02:00:00.000Z",
          },
          {
            role: "assistant",
            text: "Decision: Quarantined flaky socket test. Next steps: investigate race in test harness.",
            createdAt: "2026-09-01T02:00:00.000Z",
          },
        ]);

        const nextAttemptId = "attempt-deterministic-456";
        const reset = yield* port.resetSession({
          projectId,
          coordinatorThreadId: threadId,
          handoffPrompt:
            "<project_coordinator_session_rotation>\nBoot fresh\n</project_coordinator_session_rotation>",
          attemptId: nextAttemptId,
          modelSelection: null,
        });
        expect(reset.runId).toBe(RunId.make("run-fresh-4"));
        expect(sentInputs).toHaveLength(1);
        expect(sentInputs[0]?.freshContext).toBe(true);
        expect(sentInputs[0]?.mode).toBe("queue");
        expect(sentInputs[0]?.threadId).toBe(threadId);
        expect(sentInputs[0]?.commandId).toBe(
          ProjectCoordinatorRotationService.rotationCommandId(nextAttemptId),
        );
        expect(sentInputs[0]?.messageId).toBe(
          ProjectCoordinatorRotationService.rotationMessageId(nextAttemptId),
        );
      }).pipe(Effect.provide(mockLayer));
    }),
);

it.effect(
  "preserves section-heading bullets (Next steps / Follow-ups / Open questions / Decisions) and captures user steering + assistant messages on the rotation boot run",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-boot-context");
      const projectId = ProjectId.make("proj-boot-context");
      const t0 = DateTime.makeUnsafe("2026-09-10T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-09-10T01:00:00.000Z");
      const attemptId = "attempt-boot-run-1";

      const fakeRuns = [
        {
          id: RunId.make("run-boot"),
          ordinal: 2,
          status: "completed",
          freshContext: true,
          userMessageId: ProjectCoordinatorRotationService.rotationMessageId(attemptId),
          requestedAt: t0,
          startedAt: t0,
          completedAt: t1,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2Run>;

      const fakeProjection = {
        thread: { id: threadId, projectId, createdAt: t0 },
        runs: fakeRuns,
        messages: [
          {
            id: ProjectCoordinatorRotationService.rotationMessageId(attemptId),
            runId: RunId.make("run-boot"),
            role: "user",
            text: "<project_coordinator_session_rotation>\nBoot prompt\n</project_coordinator_session_rotation>",
            createdAt: t0,
          },
          {
            id: "msg-boot-steer",
            runId: RunId.make("run-boot"),
            role: "user",
            createdBy: "user",
            text: "Steer immediately: prioritize shipping X before touching Y.",
            createdAt: t1,
          },
          {
            id: "msg-boot-assistant",
            runId: RunId.make("run-boot"),
            role: "assistant",
            text: [
              "Decisions:",
              "- Keep SQLite WAL mode enabled",
              "",
              "Next steps:",
              "- Ship X",
              "- Verify mobile callback",
              "",
              "Follow-ups:",
              "1. Update release notes",
              "",
              "Open questions:",
              "- Should legacy bearer tokens remain enabled?",
            ].join("\n"),
            createdAt: t1,
          },
        ],
        turnItems: [
          {
            type: "user_message",
            runId: RunId.make("run-boot"),
            messageId: ProjectCoordinatorRotationService.rotationMessageId(attemptId),
            ordinal: 1,
            text: "<project_coordinator_session_rotation>\nBoot prompt\n</project_coordinator_session_rotation>",
          },
          {
            type: "user_message",
            runId: RunId.make("run-boot"),
            messageId: "msg-boot-steer",
            ordinal: 2,
            text: "Steer immediately: prioritize shipping X before touching Y.",
          },
          {
            type: "assistant_message",
            runId: RunId.make("run-boot"),
            messageId: "msg-boot-assistant",
            ordinal: 3,
            text: "",
            textOmitted: true,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;

      const fakeShell = {
        id: threadId,
        projectId,
        deletedAt: null,
        activeRunId: null,
      } as unknown as OrchestrationV2ThreadShell;

      const portLayer =
        ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(fakeShell),
                getThreadProjection: () => Effect.succeed(fakeProjection),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: () =>
                  Effect.succeed({
                    run: { id: RunId.make("run-boot-next") },
                  } as unknown as ThreadManagementService.ThreadManagementSendResult),
              }),
            ),
          ),
        );

      const extractedStats = yield* Effect.gen(function* () {
        const port = yield* ProjectCoordinatorRotationService.CoordinatorSessionRotationPort;
        return yield* port.inspectSession({
          projectId,
          coordinatorThreadId: threadId,
        });
      }).pipe(Effect.provide(portLayer));

      // Boot run does not inflate turnsSinceBoundary, yet its user steering & assistant response ARE captured
      // while the synthetic rotation prompt itself is excluded.
      expect(extractedStats.turnsSinceBoundary).toBe(0);
      expect(extractedStats.recentMessages).toHaveLength(2);
      expect(extractedStats.recentMessages?.[0]?.role).toBe("user");
      expect(extractedStats.recentMessages?.[0]?.text).toBe(
        "Steer immediately: prioritize shipping X before touching Y.",
      );
      expect(extractedStats.recentMessages?.[1]?.role).toBe("assistant");
      expect(extractedStats.recentMessages?.[1]?.text).toContain("Next steps:\n- Ship X");

      // Now run rotateCoordinator using those extracted stats and verify the episodic checkpoint preserves
      // the bullet/content items under section headings (not bare heading strings).
      const harness: MockRotationHarness = {
        stats: extractedStats,
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("heading-bullets-and-boot-run", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        yield* hub.enable({
          projectId,
          goal: "Preserve boot run context",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId: threadId });

        const result = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify boot run & section heading bullets",
          nowIso: "2026-09-10T02:00:00.000Z",
        });
        expect(result.rotated).toBe(true);
        const checkpoint = yield* memory.read(projectId, "episodic/2026-09-10.md");

        expect(checkpoint.content).toContain(
          "- Steer immediately: prioritize shipping X before touching Y.",
        );
        expect(checkpoint.content).toContain("- Keep SQLite WAL mode enabled");
        expect(checkpoint.content).toContain("- Ship X");
        expect(checkpoint.content).toContain("- Verify mobile callback");
        expect(checkpoint.content).toContain("- Update release notes");
        expect(checkpoint.content).toContain("- Should legacy bearer tokens remain enabled?");
        // Bare section headings must NOT be emitted as standalone items.
        expect(checkpoint.content).not.toContain("- Next steps:\n");
        expect(checkpoint.content).not.toContain("- Follow-ups:\n");
        expect(checkpoint.content).not.toContain("- Open questions:\n");
        expect(checkpoint.content).not.toContain("- Decisions:\n");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "periodic sweep drains held pending inbox events after completing rotation and rotation errors never fall through to claim pending rows",
  () =>
    Effect.gen(function* () {
      const wokenAfterSweep = yield* Deferred.make<void>();
      let shouldSignalWake = false;
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 45,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-15T00:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
        onWake: () =>
          shouldSignalWake
            ? Deferred.succeed(wokenAfterSweep, undefined).pipe(Effect.asVoid)
            : Effect.void,
      };
      const env = makeTestEnv("sweep-drain-and-rotation-error", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-sweep-and-error");
        const coordinatorThreadId = ThreadId.make("thread-coord-sweep-err");
        yield* hub.enable({
          projectId,
          goal: "Never strand or prematurely drain pending inbox events",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId, inboxCoalesceMs: 60_000 });

        // Part A: Rotation failure during drainProjectNow must log & return false WITHOUT claiming pending rows!
        yield* inbox.enqueue({
          projectId,
          kind: "task_completed",
          sourceType: "board",
          sourceId: "task-err-1",
          payload: { task: "must-stay-pending" },
        });
        harness.onReset = () =>
          Effect.fail(
            new ProjectHubStorageError({
              operation: "coordinator.resetSession",
              cause: "simulated rotation reset error",
            }),
          );

        const failedDrain = yield* runtime.drainProjectNow(projectId);
        expect(failedDrain).toBe(false);
        expect(harness.wakes).toHaveLength(0);
        expect(yield* inbox.countPending(projectId)).toBe(1);
        const recentAfterErr = yield* inbox.listRecent(projectId, 5);
        expect(recentAfterErr[0]?.status).toBe("pending");

        // Part B: Clear reset fault, hold events during an active run, then complete rotation via sweepOnce
        // with runtime.start() active -> must immediately schedule drain (delay=0, overriding 60s coalesce)
        // so held pending rows are NOT stranded!
        delete harness.onReset;
        harness.stats = {
          ...harness.stats,
          turnsSinceBoundary: 45,
          hasActiveRun: true,
        };

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* runtime.start();
            expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
            expect(harness.wakes).toHaveLength(0);
            expect(yield* inbox.countPending(projectId)).toBe(1);

            // Active turn settles while no new inbox events arrive; sweepOnce completes rotation and schedules drain.
            shouldSignalWake = true;
            harness.stats = {
              ...harness.stats,
              hasActiveRun: false,
            };

            // runtime.start() also runs the periodic sweep, which may complete the rotation first.
            yield* runtime.sweepOnce("2026-09-15T12:00:00.000Z");

            yield* Deferred.await(wokenAfterSweep);
            // Part A's failed reset, then exactly one completed rotation.
            expect(harness.resets).toHaveLength(2);
            expect(harness.wakes).toHaveLength(1);
            expect(harness.wakes[0]?.prompt).toContain("must-stay-pending");
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }),
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "discards stale pending rotation attempt and mints a fresh attemptId when coordinatorThreadId is reassigned before retry",
  () =>
    Effect.gen(function* () {
      const completedAttempts = new Map<string, RunId>();
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 41,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-20T00:00:00.000Z",
        },
        completedAttempts,
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("reassigned-coordinator-retry", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-reassign");
        const oldThreadId = ThreadId.make("thread-coord-old");
        const freshThreadId = ThreadId.make("thread-coord-fresh");
        const thirdThreadId = ThreadId.make("thread-coord-third");

        yield* hub.enable({
          projectId,
          goal: "Handle coordinator reassignment safely",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId: oldThreadId });

        // Fail finalization after oldThreadId has already been reset.
        yield* db.sql`
          CREATE TEMP TRIGGER fail_reassign_finalize
          BEFORE UPDATE ON hub_projects
          WHEN NEW.rotation_config_json NOT LIKE '%pendingAttempt%'
          BEGIN
            SELECT RAISE(ABORT, 'simulated finalize failure before reassignment');
          END
        `;

        const firstExit = yield* Effect.exit(
          rotation.rotateCoordinator({
            projectId,
            reason: "Rotation before reassignment",
            nowIso: "2026-09-20T10:00:00.000Z",
          }),
        );
        expect(Exit.isFailure(firstExit)).toBe(true);
        expect(harness.resets).toHaveLength(1);
        const oldAttemptId = harness.resets[0]!.attemptId;
        const persistedBeforeReassign = yield* configService.getPendingRotationAttempt(projectId);
        expect(persistedBeforeReassign?.attemptId).toBe(oldAttemptId);
        expect(persistedBeforeReassign?.coordinatorThreadId).toBe(oldThreadId);

        // Clear transient DB fault and reassign coordinator to a brand-new 0-turn thread.
        yield* db.sql`DROP TRIGGER fail_reassign_finalize`;
        yield* hub.updateConfig({ projectId, coordinatorThreadId: freshThreadId });

        // Auto-retry on the fresh thread discards the stale attempt without replaying oldAttemptId!
        const afterReassignAuto = yield* rotation.maybeRotateProject(
          projectId,
          "2026-09-20T10:05:00.000Z",
        );
        expect(afterReassignAuto).toBeNull();
        expect(harness.resets).toHaveLength(1);
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        // Now fail finalization on freshThreadId, reassign to thirdThreadId, and retry via rotateCoordinator:
        // must discard freshThreadId's stale attempt and mint a brand-new attemptId for thirdThreadId.
        harness.stats = {
          turnsSinceBoundary: 42,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-20T10:00:00.000Z",
        };
        yield* db.sql`
          CREATE TEMP TRIGGER fail_reassign_finalize_2
          BEFORE UPDATE ON hub_projects
          WHEN NEW.rotation_config_json NOT LIKE '%pendingAttempt%'
          BEGIN
            SELECT RAISE(ABORT, 'simulated finalize failure 2');
          END
        `;
        const secondExit = yield* Effect.exit(
          rotation.rotateCoordinator({
            projectId,
            reason: "Second rotation before reassignment",
            nowIso: "2026-09-20T11:00:00.000Z",
          }),
        );
        expect(Exit.isFailure(secondExit)).toBe(true);
        expect(harness.resets).toHaveLength(2);
        const secondAttemptId = harness.resets[1]!.attemptId;
        expect(secondAttemptId).not.toBe(oldAttemptId);

        yield* db.sql`DROP TRIGGER fail_reassign_finalize_2`;
        yield* hub.updateConfig({ projectId, coordinatorThreadId: thirdThreadId });

        const retriedOnThird = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Rotate newly assigned third coordinator",
          nowIso: "2026-09-20T11:05:00.000Z",
        });
        expect(retriedOnThird.rotated).toBe(true);
        expect(harness.resets).toHaveLength(3);
        expect(harness.resets[2]?.coordinatorThreadId).toBe(thirdThreadId);
        expect(harness.resets[2]?.attemptId).not.toBe(secondAttemptId);
        expect(harness.resets[2]?.attemptId).not.toBe(oldAttemptId);
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "preserves wrapped bullet continuations and blank-line-separated bullets, keeping the newest 5 decisions in order",
  () =>
    Effect.gen(function* () {
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-22T00:00:00.000Z",
          recentMessages: [
            {
              role: "assistant",
              text: ["Decisions:", "- Stale decision one", "- Stale decision two"].join("\n"),
              createdAt: "2026-09-22T01:00:00.000Z",
            },
            {
              role: "assistant",
              text: [
                "Decisions:",
                "- Keep WAL",
                "  only until all clients migrate",
                "",
                "- Pin the retry policy",
                "",
                "Unrelated closing note that must not leak into decisions.",
              ].join("\n"),
              createdAt: "2026-09-22T02:00:00.000Z",
            },
            {
              role: "assistant",
              text: [
                "Decisions:",
                "- Adopt cursor pagination",
                "- Cache schema digests",
                "- Ship rotation retry guard",
              ].join("\n"),
              createdAt: "2026-09-22T03:00:00.000Z",
            },
          ],
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("wrapped-bullets-newest-5", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-wrapped-decisions");
        yield* hub.enable({
          projectId,
          goal: "Preserve full decision bullets and newest items",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-wrapped-decisions"),
        });

        const result = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify wrapped bullets and newest 5 decisions",
          nowIso: "2026-09-22T04:00:00.000Z",
        });
        expect(result.rotated).toBe(true);

        const checkpoint = yield* memory.read(projectId, "episodic/2026-09-22.md");
        const content = checkpoint.content;

        // Wrapped continuation line joined onto its bullet and blank-line-separated sibling bullet preserved.
        expect(content).toContain("- Keep WAL only until all clients migrate");
        expect(content).toContain("- Pin the retry policy");
        expect(content).toContain("- Adopt cursor pagination");
        expect(content).toContain("- Cache schema digests");
        expect(content).toContain("- Ship rotation retry guard");

        // Older decisions crowded out by newer ones; unrelated post-blank paragraph excluded.
        expect(content).not.toContain("Stale decision one");
        expect(content).not.toContain("Stale decision two");
        expect(content).not.toContain("Unrelated closing note");

        // Readable chronological ordering preserved across the newest 5 decisions.
        const idxWal = content.indexOf("- Keep WAL only until all clients migrate");
        const idxPin = content.indexOf("- Pin the retry policy");
        const idxShip = content.indexOf("- Ship rotation retry guard");
        expect(idxWal).toBeGreaterThan(-1);
        expect(idxPin).toBeGreaterThan(idxWal);
        expect(idxShip).toBeGreaterThan(idxPin);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "recovers held inbox rows after transient rotation-check error via backoff retry, sweep, turn settlement, and manual rotation",
  () =>
    Effect.gen(function* () {
      const domainEvents = yield* Queue.unbounded<{
        readonly type: "run.updated";
        readonly threadId: ThreadId;
        readonly payload: { readonly id: RunId; readonly status: "completed" };
      }>();
      let wakeGate: Deferred.Deferred<void> | null = null;

      const projectId = ProjectId.make("proj-drain-recovery");
      const coordinatorThreadId = ThreadId.make("thread-coord-recovery");

      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 2, // Well below threshold (40) so no rotation is due.
          hasActiveRun: false,
          sessionStartedAt: "2026-09-25T00:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
        onWake: () =>
          wakeGate !== null
            ? Deferred.succeed(wakeGate, undefined).pipe(Effect.asVoid)
            : Effect.void,
      };

      const orchestratorLayer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(
            domainEvents,
          ) as unknown as Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"],
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === coordinatorThreadId
                ? ({
                    id: coordinatorThreadId,
                    projectId,
                    title: "Project Coordinator",
                    deletedAt: null,
                    activeRunId: null,
                  } as unknown as OrchestrationV2ThreadShell)
                : null,
            ),
        }),
      );

      const env = makeTestEnv("drain-recovery-all-paths", harness).pipe(
        Layer.provide(orchestratorLayer),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        yield* hub.enable({
          projectId,
          goal: "Never strand held pending inbox rows",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId, inboxCoalesceMs: 60_000 });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* runtime.start();

            // 1. Transient rotation-check error below threshold schedules bounded backoff retry drain.
            let failInspectOnce = true;
            harness.onInspect = () => {
              if (failInspectOnce) {
                failInspectOnce = false;
                return Effect.fail(
                  new ProjectHubStorageError({
                    operation: "coordinator.inspectProjection",
                    cause: "transient read failure",
                  }),
                );
              }
              return Effect.void;
            };

            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-backoff-1",
              payload: { case: "backoff-retry" },
            });

            wakeGate = yield* Deferred.make<void>();
            expect(yield* runtime.drainProjectNow(projectId)).toBe(false);
            expect(harness.wakes).toHaveLength(0);
            expect(yield* inbox.countPending(projectId)).toBe(1);

            // Let the scheduled retry fiber enter its 1s backoff sleep, then advance TestClock by 1s.
            yield* Effect.yieldNow;
            yield* TestClock.adjust(Duration.millis(1_000));
            yield* Deferred.await(wakeGate);
            expect(harness.wakes).toHaveLength(1);
            expect(harness.wakes[0]?.prompt).toContain("backoff-retry");
            expect(harness.resets).toHaveLength(0);
            expect(yield* inbox.countPending(projectId)).toBe(0);
            delete harness.onInspect;

            // 2. sweepOnce drains held pending rows even when no rotation is due.
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-sweep-2",
              payload: { case: "sweep-no-rotation" },
            });
            wakeGate = yield* Deferred.make<void>();
            const swept = yield* runtime.sweepOnce("2026-09-25T00:05:00.000Z");
            expect(swept.rotatedProjects).toBe(0);
            yield* Deferred.await(wakeGate);
            expect(harness.wakes).toHaveLength(2);
            expect(harness.wakes[1]?.prompt).toContain("sweep-no-rotation");
            expect(yield* inbox.countPending(projectId)).toBe(0);

            // 3. Coordinator turn settlement drains held pending rows even when no rotation is due.
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-settle-3",
              payload: { case: "turn-settlement-no-rotation" },
            });
            wakeGate = yield* Deferred.make<void>();
            yield* Queue.offer(domainEvents, {
              type: "run.updated",
              threadId: coordinatorThreadId,
              payload: { id: RunId.make("run-coord-settled-1"), status: "completed" },
            });
            yield* Deferred.await(wakeGate);
            expect(harness.wakes).toHaveLength(3);
            expect(harness.wakes[2]?.prompt).toContain("turn-settlement-no-rotation");
            expect(yield* inbox.countPending(projectId)).toBe(0);

            // 4. Successful manual hub.rotateCoordinator drains held pending rows immediately.
            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-manual-rot-4",
              payload: { case: "manual-rotation-drain" },
            });
            wakeGate = yield* Deferred.make<void>();
            const manualRotated = yield* hub.rotateCoordinator({
              projectId,
              reason: "Manual rotation with held inbox row",
            });
            expect(manualRotated.rotated).toBe(true);
            yield* Deferred.await(wakeGate);
            expect(harness.wakes).toHaveLength(4);
            expect(harness.wakes[3]?.prompt).toContain("manual-rotation-drain");
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }),
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "prevents concurrent coordinator reassignment from letting a stale rotation retry reset the old thread or overwrite new coordinator metadata",
  () =>
    Effect.gen(function* () {
      const completedAttempts = new Map<string, RunId>();
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 42,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-28T00:00:00.000Z",
        },
        completedAttempts,
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("concurrent-reassign-guard", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-concurrent-reassign");
        const coordA = ThreadId.make("thread-coord-A");
        const coordB = ThreadId.make("thread-coord-B");
        const coordC = ThreadId.make("thread-coord-C");

        yield* hub.enable({
          projectId,
          goal: "Guard rotation against concurrent coordinator reassignment",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId: coordA });

        // Part A: Create a durable pending attempt for A by failing resetSession once.
        harness.onReset = () =>
          Effect.fail(
            new ProjectHubStorageError({
              operation: "coordinator.resetSession",
              cause: "transient reset failure for A",
            }),
          );
        const failedFirst = yield* Effect.exit(
          rotation.rotateCoordinator({
            projectId,
            reason: "Initial rotation for A",
            nowIso: "2026-09-28T10:00:00.000Z",
          }),
        );
        expect(Exit.isFailure(failedFirst)).toBe(true);
        expect(harness.resets).toHaveLength(1);
        expect(
          (yield* configService.getPendingRotationAttempt(projectId))?.coordinatorThreadId,
        ).toBe(coordA);

        // Interleave direct reassignment A -> B during inspectSession on A's retry (after retry read config=A).
        delete harness.onReset;
        harness.onInspect = () =>
          configService
            .updateExisting({ projectId, coordinatorThreadId: coordB })
            .pipe(Effect.asVoid, Effect.orDie);

        const abortedRetry = yield* rotation.maybeRotateProject(
          projectId,
          "2026-09-28T10:01:00.000Z",
        );
        // Stale retry must NOT call resetSession again and must NOT write rotation metadata onto B!
        expect(abortedRetry).toBeNull();
        expect(harness.resets).toHaveLength(1);
        const configAfterPartA = yield* configService.get(projectId);
        expect(configAfterPartA?.coordinatorThreadId).toBe(coordB);
        expect(configAfterPartA?.rotationConfig.rotationCount).toBe(0);
        expect(configAfterPartA?.rotationConfig.lastRotatedAt).toBeNull();
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        // Part B: Interleave reassignment B -> C mid-resetSession (right before completeRotationAttempt).
        delete harness.onInspect;
        harness.stats = {
          turnsSinceBoundary: 45,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-28T10:00:00.000Z",
        };
        harness.onReset = () =>
          configService
            .updateExisting({ projectId, coordinatorThreadId: coordC })
            .pipe(Effect.asVoid, Effect.orDie);

        const midResetResult = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Rotation for B interrupted by reassignment to C",
          nowIso: "2026-09-28T11:00:00.000Z",
        });
        expect(midResetResult.rotated).toBe(false);
        expect(midResetResult.deferred).toBe(false);
        // SQL CAS guard (WHERE project_id = ? AND coordinator_thread_id = ?) must keep C's metadata untouched!
        const configAfterPartB = yield* configService.get(projectId);
        expect(configAfterPartB?.coordinatorThreadId).toBe(coordC);
        expect(configAfterPartB?.rotationConfig.rotationCount).toBe(0);
        expect(configAfterPartB?.rotationConfig.lastRotatedAt).toBeNull();
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        // Part C: Reassigning via hub.updateConfig serializes on the project lock and clears pending/deferred state.
        const resetEntered = yield* Deferred.make<void>();
        const resetRelease = yield* Deferred.make<void>();
        harness.stats = {
          turnsSinceBoundary: 45,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-28T11:00:00.000Z",
        };
        harness.onReset = () =>
          Deferred.succeed(resetEntered, undefined).pipe(
            Effect.andThen(Deferred.await(resetRelease)),
          );

        const rotateCFiber = yield* Effect.forkChild(
          rotation.rotateCoordinator({
            projectId,
            reason: "Serialized rotation for C",
            nowIso: "2026-09-28T12:00:00.000Z",
          }),
        );
        yield* Deferred.await(resetEntered);

        const reassignFiber = yield* Effect.forkChild(
          hub.updateConfig({ projectId, coordinatorThreadId: coordA }),
        );
        yield* Deferred.succeed(resetRelease, undefined);

        const rotateCResult = yield* Fiber.join(rotateCFiber);
        const reassignedConfig = yield* Fiber.join(reassignFiber);
        expect(rotateCResult.rotated).toBe(true);
        expect(rotateCResult.rotationCount).toBe(1);
        expect(reassignedConfig.coordinatorThreadId).toBe(coordA);
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);

        // Part D: hub.enable serializes under rotation.withProjectLock and cannot clobber a concurrent reassignment,
        // and clearPendingRotationAttempt requires a matching expectedCoordinatorThreadId.
        const enableGateEntered = yield* Deferred.make<void>();
        const enableGateRelease = yield* Deferred.make<void>();
        const lockHolderFiber = yield* Effect.forkChild(
          rotation.withProjectLock(
            projectId,
            Effect.gen(function* () {
              yield* Deferred.succeed(enableGateEntered, undefined);
              yield* Deferred.await(enableGateRelease);
              yield* configService.updateExisting({ projectId, coordinatorThreadId: coordB });
            }),
          ),
        );
        yield* Deferred.await(enableGateEntered);

        const enableFiber = yield* Effect.forkChild(
          hub.enable({
            projectId,
            goal: "Updated goal while lock held",
            createCoordinatorThread: false,
          }),
        );
        yield* Deferred.succeed(enableGateRelease, undefined);
        yield* Fiber.join(lockHolderFiber);
        const enabledAfterLock = yield* Fiber.join(enableFiber);
        // Because hub.enable acquired the project lock after the reassignment completed, it observed coordB
        // instead of overwriting coordB with the stale coordA.
        expect(enabledAfterLock.coordinatorThreadId).toBe(coordB);
        expect(enabledAfterLock.goal).toBe("Updated goal while lock held");

        const savedAttempt = yield* configService.savePendingRotationAttempt({
          projectId,
          expectedCoordinatorThreadId: coordB,
          attempt: {
            attemptId: "attempt-clear-guard",
            coordinatorThreadId: coordB,
            trigger: "manual",
            reason: "Guard clearPendingRotationAttempt",
            checkpointRelPath: "episodic/2026-09-28.md",
            handoffPrompt: "handoff",
            requestedAt: "2026-09-28T13:00:00.000Z",
            targetRotationCount: 2,
            checkpointWritten: false,
          },
        });
        expect(savedAttempt.applied).toBe(true);
        expect(
          yield* configService.clearPendingRotationAttempt({
            projectId,
            attemptId: "attempt-clear-guard",
            expectedCoordinatorThreadId: coordA,
          }),
        ).toBe(false);
        expect((yield* configService.getPendingRotationAttempt(projectId))?.attemptId).toBe(
          "attempt-clear-guard",
        );
        expect(
          yield* configService.clearPendingRotationAttempt({
            projectId,
            attemptId: "attempt-clear-guard",
            expectedCoordinatorThreadId: coordB,
          }),
        ).toBe(true);
        expect(yield* configService.getPendingRotationAttempt(projectId)).toBeNull();

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "budgets checkpoint sections newest-first so 5 long follow-ups always retain the newest follow-up in chronological order",
  () =>
    Effect.gen(function* () {
      const pad = (label: string, targetLength: number) =>
        `${label} ${"x".repeat(Math.max(0, targetLength - label.length - 1))}`;

      const longDirectives = [1, 2, 3, 4].map((n) => ({
        role: "user" as const,
        text: pad(`Directive ${n}: coordinate milestone ${n}`, 215),
        createdAt: `2026-09-29T00:0${n}:00.000Z`,
      }));
      const longFollowUps = [1, 2, 3, 4, 5].map((n) =>
        pad(`Follow-up #${n}: verify rollout step ${n}`, 210),
      );

      // Scenario A: 4 long directives + 4 long decisions leave budget for ~2 complete follow-ups.
      // Newest-first budgeting must retain follow-ups #4 and #5 in chronological order and drop #1-#3.
      const decisionsPartial = [1, 2, 3, 4].map((n) =>
        pad(`Decision ${n}: lock architecture detail ${n}`, 240),
      );
      const harnessPartial: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-29T00:00:00.000Z",
          recentMessages: [
            ...longDirectives,
            {
              role: "assistant",
              text: [
                "Decisions:",
                ...decisionsPartial.map((d) => `- ${d}`),
                "",
                "Open Follow-Ups:",
                ...longFollowUps.map((f) => `- ${f}`),
              ].join("\n"),
              createdAt: "2026-09-29T01:00:00.000Z",
            },
          ],
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const envPartial = makeTestEnv("newest-first-budget-partial", harnessPartial);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-budget-partial");
        yield* hub.enable({
          projectId,
          goal: "Keep newest follow-ups under tight section budget",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-budget-partial"),
        });

        const rotated = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify newest-first budget with 5 long follow-ups",
          nowIso: "2026-09-29T02:00:00.000Z",
        });
        expect(rotated.rotated).toBe(true);

        const content = (yield* memory.read(projectId, "episodic/2026-09-29.md")).content;
        expect(content).toContain("Follow-up #5: verify rollout step 5");
        expect(content).toContain("Follow-up #4: verify rollout step 4");
        expect(content).not.toContain("Follow-up #1: verify rollout step 1");
        expect(content).not.toContain("Follow-up #2: verify rollout step 2");
        expect(content).not.toContain("Follow-up #3: verify rollout step 3");
        // Kept items render in chronological order (#4 before #5).
        expect(content.indexOf("Follow-up #4: verify rollout step 4")).toBeLessThan(
          content.indexOf("Follow-up #5: verify rollout step 5"),
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(envPartial));

      // Scenario B: Maxed directives (4x220) + maxed decisions (5x260) leave < 100 chars for Open Follow-Ups,
      // so even the single newest follow-up exceeds remaining budget and must still be kept truncated.
      const decisionsFull = [1, 2, 3, 4, 5].map((n) =>
        pad(`Decision ${n}: finalize contract guarantee ${n}`, 260),
      );
      const harnessTight: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-09-29T00:00:00.000Z",
          recentMessages: [
            ...longDirectives,
            {
              role: "assistant",
              text: [
                "Decisions:",
                ...decisionsFull.map((d) => `- ${d}`),
                "",
                "Open Follow-Ups:",
                ...longFollowUps.map((f) => `- ${f}`),
              ].join("\n"),
              createdAt: "2026-09-29T01:00:00.000Z",
            },
          ],
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const envTight = makeTestEnv("newest-first-budget-tight", harnessTight);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        const projectId = ProjectId.make("proj-budget-tight");
        yield* hub.enable({
          projectId,
          goal: "Keep truncated newest follow-up even when directives+decisions fill budget",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-budget-tight"),
        });

        const rotated = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify truncated newest follow-up under extreme budget pressure",
          nowIso: "2026-09-29T03:00:00.000Z",
        });
        expect(rotated.rotated).toBe(true);

        const content = (yield* memory.read(projectId, "episodic/2026-09-29.md")).content;
        expect(content).toContain("#### Open Follow-Ups");
        const followUpLine = content
          .split("\n")
          .find((line) => line.startsWith("- Follow-up #5: verify rollout step 5"));
        expect(followUpLine).toBeDefined();
        expect(followUpLine?.endsWith("…")).toBe(true);
        expect(content).not.toContain("Follow-up #1:");
        expect(content).not.toContain("Follow-up #2:");
        expect(content).not.toContain("Follow-up #3:");
        expect(content).not.toContain("Follow-up #4:");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(envTight));
    }),
);

it.effect(
  "T-303 filters Recent User Directives strictly to genuine human createdBy='user' turns and preserves pinned Open User Requests across rotations",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-human-only-rotation");
      const projectId = ProjectId.make("proj-human-only-rotation");
      const t0 = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");

      // Construct a session with 2 genuine human directives early on followed by 18 automated/background turns
      // (delegated completion callbacks, inbox batches, notifications, scheduled prompts, agent messages, assistant replies).
      const runs: Array<Record<string, unknown>> = [];
      const messages: Array<Record<string, unknown>> = [];
      const turnItems: Array<Record<string, unknown>> = [];
      let ordinal = 1;

      const addTurn = (spec: {
        readonly runId: string;
        readonly runOrdinal: number;
        readonly userMsg: Record<string, unknown>;
        readonly assistantText: string;
      }) => {
        const runId = RunId.make(spec.runId);
        runs.push({
          id: runId,
          ordinal: spec.runOrdinal,
          status: "completed",
          userMessageId: spec.userMsg.id,
          requestedAt: t0,
          startedAt: t0,
          completedAt: t0,
        });
        messages.push({ ...spec.userMsg, runId, role: "user", createdAt: t0 });
        turnItems.push({
          type: "user_message",
          runId,
          messageId: spec.userMsg.id,
          createdBy: spec.userMsg.createdBy,
          ordinal: ordinal++,
          text: "",
          textOmitted: true,
        });
        const assistantId = `${String(spec.userMsg.id)}-assistant`;
        messages.push({
          id: assistantId,
          runId,
          role: "assistant",
          createdBy: "agent",
          text: spec.assistantText,
          createdAt: t0,
        });
        turnItems.push({
          type: "assistant_message",
          runId,
          messageId: assistantId,
          ordinal: ordinal++,
          text: "",
          textOmitted: true,
        });
      };

      addTurn({
        runId: "run-human-1",
        runOrdinal: 1,
        userMsg: {
          id: "msg-human-1",
          createdBy: "user",
          text: "Ship T-303 without editing Migrations.ts.",
        },
        assistantText: "Decision: Locked T-303 scope with zero schema edits.",
      });
      addTurn({
        runId: "run-human-2",
        runOrdinal: 2,
        userMsg: {
          id: "msg-human-2",
          createdBy: "user",
          text: "Add multi-env Project Hub switcher in breadcrumb.",
        },
        assistantText: "Decision: Scoped switcher to multi-environment groups.",
      });
      // Non-human / automated user-role prompts that must NEVER appear in Recent User Directives:
      addTurn({
        runId: "run-delegated-cb",
        runOrdinal: 3,
        userMsg: {
          id: "msg-delegated-cb",
          createdBy: "system",
          delegatedCompletion: {
            parentRunId: RunId.make("run-human-1"),
            generation: 1,
            taskIds: [],
          },
          text: "Delegated task worker-1 finished: tests passed. Next steps: ignore automated callback noise.",
        },
        assistantText: "Decision: Recorded worker-1 result.",
      });
      addTurn({
        runId: "run-inbox-batch",
        runOrdinal: 4,
        userMsg: {
          id: "message:project-hub:inbox:batch-99",
          createdBy: "system",
          text: "<project_inbox_batch>\nYou have 4 coalesced project events.\n</project_inbox_batch>",
        },
        assistantText: "Decision: Processed inbox batch 99.",
      });
      addTurn({
        runId: "run-notif",
        runOrdinal: 5,
        userMsg: {
          id: "msg-notif",
          createdBy: "user",
          notification: { source: { kind: "monitor" }, outcome: "updated" },
          text: "Automated monitor notification must be excluded.",
        },
        assistantText: "Decision: Noted monitor notification.",
      });
      addTurn({
        runId: "run-scheduled",
        runOrdinal: 6,
        userMsg: {
          id: "msg-scheduled",
          createdBy: "user",
          scheduledTaskId: "sched-1",
          text: "Scheduled cron sweep prompt must be excluded.",
        },
        assistantText: "Decision: Ran scheduled check.",
      });
      addTurn({
        runId: "run-peer-agent",
        runOrdinal: 7,
        userMsg: {
          id: "msg-peer-agent",
          createdBy: "agent",
          senderThreadId: ThreadId.make("thread-worker-peer"),
          text: "[T3 Code: agent sent this] Peer handoff noise must be excluded.",
        },
        assistantText: "Decision: Acknowledged peer update.",
      });
      // Add 18 more background turns (> MAX_EXTRACTED_MESSAGES = 16) to prove human directives still survive!
      for (let i = 8; i <= 25; i += 1) {
        addTurn({
          runId: `run-bg-${i}`,
          runOrdinal: i,
          userMsg: {
            id: `msg-bg-${i}`,
            createdBy: "system",
            text: `<project_inbox_batch>\nBackground batch #${i}\n</project_inbox_batch>`,
          },
          assistantText: `Decision: Processed background batch #${i}.`,
        });
      }

      const fakeProjection = {
        thread: { id: threadId, projectId, createdAt: t0 },
        runs,
        messages,
        turnItems,
      } as unknown as OrchestrationV2ThreadProjection;
      const fakeShell = {
        id: threadId,
        projectId,
        deletedAt: null,
        activeRunId: null,
      } as unknown as OrchestrationV2ThreadShell;

      const portLayer =
        ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(fakeShell),
                getThreadProjection: () => Effect.succeed(fakeProjection),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: () =>
                  Effect.succeed({
                    run: { id: RunId.make("run-human-only-reset") },
                  } as unknown as ThreadManagementService.ThreadManagementSendResult),
              }),
            ),
          ),
        );

      const extractedStats = yield* Effect.gen(function* () {
        const port = yield* ProjectCoordinatorRotationService.CoordinatorSessionRotationPort;
        return yield* port.inspectSession({ projectId, coordinatorThreadId: threadId });
      }).pipe(Effect.provide(portLayer));

      const extractedUserTurns = (extractedStats.recentMessages ?? []).filter(
        (turn) => turn.role === "user",
      );
      expect(extractedUserTurns.map((t) => t.text)).toEqual([
        "Ship T-303 without editing Migrations.ts.",
        "Add multi-env Project Hub switcher in breadcrumb.",
      ]);
      expect(extractedUserTurns.every((t) => t.createdBy === "user")).toBe(true);

      // Verify extractOpenUserRequestsSection preserves content verbatim including fenced blocks and subheadings.
      const memoryDoc = [
        "# Project Memory",
        "",
        "## Architecture",
        "- SQLite WAL enabled",
        "",
        "## Open User Requests",
        "- [P0] Ship T-303 without editing Migrations.ts.",
        "- [P1] Verify remote Devbox Project Hub routing",
        "```md",
        "## Not a section boundary inside code fence",
        "```",
        "### Notes",
        "- Keep diffs minimal across all 10 locales.",
        "",
        "## Completed Decisions",
        "- This section must NOT be included in Open User Requests.",
      ].join("\n");

      const extractedOpenRequests =
        ProjectCoordinatorRotationService.extractOpenUserRequestsSection(memoryDoc);
      expect(extractedOpenRequests).toContain("- [P0] Ship T-303 without editing Migrations.ts.");
      expect(extractedOpenRequests).toContain("## Not a section boundary inside code fence");
      expect(extractedOpenRequests).toContain("- Keep diffs minimal across all 10 locales.");
      expect(extractedOpenRequests).not.toContain("Completed Decisions");
      expect(extractedOpenRequests).not.toContain("SQLite WAL enabled");

      // Now run full rotation with MEMORY.md containing ## Open User Requests and verify handoffPrompt & checkpoint.
      const harness: MockRotationHarness = {
        stats: {
          ...extractedStats,
          recentMessages: [
            ...(extractedStats.recentMessages ?? []),
            // Also inject a system-created user-role turn directly to verify formatOutgoingConversationSummary defense-in-depth.
            {
              role: "user",
              createdBy: "system",
              text: "Direct system prompt should never leak into directives.",
            },
          ],
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("human-only-rotation-handoff", harness);

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        yield* hub.enable({
          projectId,
          goal: "Keep human control plane crisp across rotations",
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId: threadId });
        yield* memory.write({
          projectId,
          relPath: "MEMORY.md",
          content: memoryDoc,
          reason: "Seed pinned Open User Requests",
          expectedRevision: 1,
          actorKind: "coordinator",
        });
        // The write gives each request an ID; the handoff carries the open ones.
        yield* memory.closeRequest({
          projectId,
          requestId: "R-2",
          evidence: "Routing verified on Devbox",
          actorKind: "coordinator",
        });
        const storedOpenRequests = ProjectCoordinatorRotationService.extractOpenUserRequestsSection(
          (yield* memory.read(projectId, "MEMORY.md")).content,
        )
          ?.split("\n")
          .filter((line) => !line.startsWith("- [x] R-"))
          .join("\n");
        expect(storedOpenRequests).toContain("] Ship T-303 without editing Migrations.ts.");
        expect(storedOpenRequests).toMatch(/- \[ \] R-1 \(\d{4}-\d{2}-\d{2}\) \[P0\] Ship T-303/);

        const rotated = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify human-only directives and preserved Open User Requests",
          nowIso: "2026-10-01T12:00:00.000Z",
        });
        expect(rotated.rotated).toBe(true);

        const checkpoint = (yield* memory.read(projectId, "episodic/2026-10-01.md")).content;
        expect(checkpoint).toContain("#### Recent User Directives");
        expect(checkpoint).toContain("- Ship T-303 without editing Migrations.ts.");
        expect(checkpoint).toContain("- Add multi-env Project Hub switcher in breadcrumb.");
        expect(checkpoint).not.toContain("Delegated task worker-1 finished");
        expect(checkpoint).not.toContain("Automated monitor notification");
        expect(checkpoint).not.toContain("Scheduled cron sweep");
        expect(checkpoint).not.toContain("Peer handoff noise");
        expect(checkpoint).not.toContain("Background batch #");
        expect(checkpoint).not.toContain("Direct system prompt should never leak");

        const handoffPrompt = harness.resets[0]?.handoffPrompt ?? "";
        expect(handoffPrompt).toContain("## Open User Requests");
        expect(handoffPrompt).toContain(storedOpenRequests!);
        expect(handoffPrompt).toContain(
          'Coordinator charter (overrides generic "Ordinary coding tasks need no T3 tools" guidance):',
        );
        expect(handoffPrompt).toContain("`project_board`");
        expect(handoffPrompt).toContain("`delegate_task`");
        expect(handoffPrompt).toContain("spikes, and investigations");
        expect(handoffPrompt).not.toContain("Routing verified on Devbox");
        // Unsaved second human directive not in MEMORY.md is carried forward; first (already in MEMORY.md) is not duplicated.
        expect(handoffPrompt).toContain("Add multi-env Project Hub switcher in breadcrumb.");
        expect(handoffPrompt).not.toContain("Direct system prompt should never leak");
        expect(handoffPrompt).not.toContain("Completed Decisions");

        // Second rotation when MEMORY.md has NO ## Open User Requests still carries genuine human directives forward.
        yield* memory.write({
          projectId,
          relPath: "MEMORY.md",
          content: "# Project Memory\n\n## Decisions\n- Keep things clean.\n",
          reason: "Remove Open User Requests section",
          // Agents can't drop open requests; the user can.
          actorKind: "user",
        });
        harness.stats = {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-10-01T12:00:00.000Z",
          recentMessages: [
            {
              role: "user",
              createdBy: "system",
              text: "<project_inbox_batch>\nSystem churn\n</project_inbox_batch>",
            },
            {
              role: "user",
              createdBy: "user",
              text: "Please review PR #42 before merging.",
            },
          ],
        };
        const rotatedFallback = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify fallback human directive carry-forward",
          nowIso: "2026-10-01T13:00:00.000Z",
        });
        expect(rotatedFallback.rotated).toBe(true);
        const fallbackHandoff = harness.resets[1]?.handoffPrompt ?? "";
        expect(fallbackHandoff).toContain("## Open User Requests");
        expect(fallbackHandoff).toContain("- Please review PR #42 before merging.");
        expect(fallbackHandoff).not.toContain("System churn");

        // Regression: genuine human directives whose prose mentions delegated tasks must NOT be dropped,
        // and a 3-backtick fence nested inside a 4-backtick fence must NOT terminate ## Open User Requests early.
        const nestedFenceMemory = [
          "# Memory",
          "",
          "## Open User Requests",
          "- Keep first pinned request.",
          "````markdown",
          "```",
          "    ````",
          "## Sample Heading Inside 4-Backtick Fence",
          "```",
          "````",
          "- Keep second pinned request after nested fence.",
          "",
          "## Next Real Section",
          "- Not part of Open User Requests.",
        ].join("\n");
        const nestedExtracted =
          ProjectCoordinatorRotationService.extractOpenUserRequestsSection(nestedFenceMemory);
        expect(nestedExtracted).toContain("- Keep first pinned request.");
        expect(nestedExtracted).toContain("- Keep second pinned request after nested fence.");
        expect(nestedExtracted).not.toContain("Not part of Open User Requests.");

        harness.stats = {
          turnsSinceBoundary: 40,
          hasActiveRun: false,
          sessionStartedAt: "2026-10-01T14:00:00.000Z",
          recentMessages: [
            {
              role: "user",
              createdBy: "user",
              text: "Delegated task #20 failed. Retry it with the original settings.",
            },
          ],
        };
        const rotatedHumanProse = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Verify human prose mentioning delegated task is preserved",
          nowIso: "2026-10-01T15:00:00.000Z",
        });
        expect(rotatedHumanProse.rotated).toBe(true);
        const proseCheckpoint = (yield* memory.read(projectId, "episodic/2026-10-01.md")).content;
        expect(proseCheckpoint).toContain(
          "- Delegated task #20 failed. Retry it with the original settings.",
        );
        expect(harness.resets[2]?.handoffPrompt ?? "").toContain(
          "- Delegated task #20 failed. Retry it with the original settings.",
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

const codexAstra: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-astra",
};
const codexNova: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-nova",
};
const FAILURE_TEST_NOW = "2026-11-29T12:00:00.000Z";
const minutesBefore = (minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(FAILURE_TEST_NOW) - minutes * 60_000));

const makeModelHarness = (overrides: Partial<MockRotationHarness> = {}): MockRotationHarness => ({
  stats: { turnsSinceBoundary: 3, hasActiveRun: false, sessionStartedAt: null },
  resets: [],
  wakes: [],
  timeline: [],
  ...overrides,
});

const failedRun = (
  runId: string,
  modelSelection: ModelSelection,
  completedMinutesAgo: number,
): ProjectCoordinatorRotationService.CoordinatorFailedRun => ({
  runId: RunId.make(runId),
  modelSelection,
  failure: makeProviderFailure({ class: "usage_limit", message: "You've hit your usage limit." }),
  completedAt: minutesBefore(completedMinutesAgo),
});

/** A Hub on `model` (or none) whose Coordinator thread is assigned after enable. */
const enableHubWithCoordinator = (input: {
  readonly projectId: ProjectId;
  readonly coordinatorThreadId: ThreadId;
  readonly model: ModelSelection | null;
}) =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    yield* hub.enable({
      projectId: input.projectId,
      goal: "Coordinator model tests",
      createCoordinatorThread: false,
      ...(input.model === null ? {} : { coordinatorModelSelection: input.model }),
    });
    yield* hub.updateConfig({
      projectId: input.projectId,
      coordinatorThreadId: input.coordinatorThreadId,
    });
  });

const failureAlertId = (projectId: ProjectId, runId: string) =>
  Effect.gen(function* () {
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const alert = (yield* outbox.list(projectId)).find((message) => message.sourceRunId === runId);
    expect(alert).toBeDefined();
    return alert!.id;
  });

const answerFailureAlert = (projectId: ProjectId, runId: string, optionId: string) =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const messageId = yield* failureAlertId(projectId, runId);
    return yield* hub.answerOutbox({ projectId, messageId, optionId });
  });

it.effect(
  "a saved Coordinator model rotates the session onto it from durable state, once, and later rotations keep it",
  () =>
    Effect.gen(function* () {
      const harness = makeModelHarness({
        stats: { turnsSinceBoundary: 3, hasActiveRun: true, sessionStartedAt: null },
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-model-change");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-model-change"),
          model: codexAstra,
        });

        // A running turn defers the change, and nothing about it lives only in memory.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexNova });
        expect(harness.resets).toHaveLength(0);
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect((yield* configService.getCoordinatorSessionState(projectId)).session).toEqual({
          model: codexAstra,
        });

        harness.stats = { ...harness.stats, hasActiveRun: false };
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([codexNova]);
        expect(harness.resets[0]?.handoffPrompt).toContain("trigger: model_change");
        expect((yield* configService.getCoordinatorSessionState(projectId)).session).toEqual({
          model: codexNova,
        });

        // Saving the same model again, or a later check, changes nothing.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexNova });
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets).toHaveLength(1);

        yield* rotation.rotateCoordinator({ projectId, reason: "Manual" });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([codexNova, codexNova]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("model-change", harness)));
    }),
);

it.effect(
  "a boot dispatched on the old model before a model save does not count as the change",
  () =>
    Effect.gen(function* () {
      const harness = makeModelHarness({ completedAttempts: new Map() });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-model-change-dispatched");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-model-change-dispatched"),
          model: codexAstra,
        });

        // The reset reaches the thread but its reply is lost, so the attempt stays pending.
        harness.onReset = (input) =>
          Effect.gen(function* () {
            delete harness.onReset;
            harness.completedAttempts!.set(input.attemptId, RunId.make("boot-on-astra"));
            return yield* new ProjectHubStorageError({ operation: "test.reset", cause: "lost" });
          });
        const failed = yield* Effect.exit(rotation.rotateCoordinator({ projectId }));
        expect(Exit.isFailure(failed)).toBe(true);

        // The save finishes the dispatched attempt, which booted on the old model.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexNova });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([codexAstra]);

        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          codexAstra,
          codexNova,
        ]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("model-change-dispatched", harness)));
    }),
);

it.effect(
  "each recent failed Coordinator run raises one urgent alert, with the fallback choice when one applies",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({
        failedRuns: [
          failedRun("run-quota", codexAstra, 30),
          failedRun("run-on-fallback", DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL, 10),
          failedRun("run-last-week", codexAstra, 7 * 24 * 60),
        ],
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-failure-alerts");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-failure-alerts"),
          model: codexAstra,
        });

        yield* rotation.alertCoordinatorFailures(projectId);
        yield* rotation.alertCoordinatorFailures(projectId);

        const alerts = yield* outbox.list(projectId);
        expect(alerts.map((alert) => [alert.sourceRunId, alert.level]).toSorted()).toEqual([
          ["run-on-fallback", "urgent"],
          ["run-quota", "urgent"],
        ]);
        const quota = alerts.find((alert) => alert.sourceRunId === "run-quota")!;
        expect(quota.options?.map((option) => option.id)).toEqual(["switch_fallback", "wait"]);
        expect(quota.body).toContain(
          "usage_limit on codex/gpt-astra: You've hit your usage limit.",
        );
        expect(quota.body).toContain("claudeAgent/claude-opus-5-5");
        // Failing on the fallback itself offers no switch, so the two models never ping-pong.
        const onFallback = alerts.find((alert) => alert.sourceRunId === "run-on-fallback")!;
        expect(onFallback.options).toBeUndefined();
        expect(harness.resets).toHaveLength(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("failure-alerts", harness)));
    }),
);

it.effect(
  "Switch to fallback model boots the next session on the fallback without waking the Coordinator, and the next ordinary rotation returns to the primary",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({ failedRuns: [failedRun("run-quota", codexAstra, 5)] });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-switch-fallback");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-switch-fallback"),
          model: codexAstra,
        });
        yield* rotation.alertCoordinatorFailures(projectId);

        yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
        expect(yield* inbox.countPending(projectId)).toBe(1);

        yield* runtime.drainProjectNow(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        ]);
        expect(harness.resets[0]?.handoffPrompt).toContain(
          "switched the Coordinator to its fallback model",
        );
        expect(harness.wakes).toHaveLength(0);
        expect(yield* inbox.countPending(projectId)).toBe(0);
        // The switch is the session's, not the Hub's.
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexAstra);
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets).toHaveLength(1);

        yield* rotation.rotateCoordinator({ projectId, reason: "Manual" });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          codexAstra,
        ]);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("switch-fallback", harness)));
    }),
);

it.effect("Wait changes nothing and withdraws a fallback switch that has not booted yet", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
    const harness = makeModelHarness({
      stats: { turnsSinceBoundary: 3, hasActiveRun: true, sessionStartedAt: null },
      failedRuns: [failedRun("run-quota", codexAstra, 5)],
    });
    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
      const projectId = ProjectId.make("proj-wait");
      yield* enableHubWithCoordinator({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-wait"),
        model: codexAstra,
      });
      yield* rotation.alertCoordinatorFailures(projectId);

      yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
      yield* runtime.drainProjectNow(projectId);
      expect(harness.resets).toHaveLength(0);
      expect(
        (yield* configService.getCoordinatorSessionState(projectId)).fallbackRequest?.runId,
      ).toBe("run-quota");

      yield* answerFailureAlert(projectId, "run-quota", "wait");
      yield* runtime.drainProjectNow(projectId);
      expect(
        (yield* configService.getCoordinatorSessionState(projectId)).fallbackRequest,
      ).toBeNull();
      expect(yield* inbox.countPending(projectId)).toBe(0);

      harness.stats = { ...harness.stats, hasActiveRun: false };
      yield* rotation.maybeRotateProject(projectId);
      expect(harness.resets).toHaveLength(0);
      expect(harness.wakes).toHaveLength(0);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("wait", harness)));
  }),
);

it.effect("a Hub without a model returns from its fallback session to the model that failed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
    const harness = makeModelHarness({ failedRuns: [failedRun("run-quota", codexAstra, 5)] });
    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
      const projectId = ProjectId.make("proj-fallback-no-model");
      yield* enableHubWithCoordinator({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-fallback-no-model"),
        model: null,
      });
      expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();
      yield* rotation.alertCoordinatorFailures(projectId);
      yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
      yield* runtime.drainProjectNow(projectId);

      yield* rotation.rotateCoordinator({ projectId, reason: "Manual" });
      expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
        DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        codexAstra,
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("fallback-no-model", harness)));
  }),
);

it.effect("runtime start alerts a Coordinator failure from while the server was down", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
    const harness = makeModelHarness();
    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const projectId = ProjectId.make("proj-failure-startup");
      yield* enableHubWithCoordinator({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-failure-startup"),
        model: codexAstra,
      });
      harness.failedRuns = [failedRun("run-while-down", codexAstra, 60)];

      yield* Effect.scoped(runtime.start());
      expect((yield* outbox.list(projectId)).map((alert) => alert.sourceRunId)).toEqual([
        "run-while-down",
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("failure-startup", harness)));
  }),
);

it.effect(
  "a failure-alert answer waits for the project lock, so no drain or rotation sees half of it",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({ failedRuns: [failedRun("run-quota", codexAstra, 5)] });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-answer-lock");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-answer-lock"),
          model: codexAstra,
        });
        yield* rotation.alertCoordinatorFailures(projectId);
        const messageId = yield* failureAlertId(projectId, "run-quota");

        const answering = yield* rotation.withProjectLock(
          projectId,
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              hub.answerOutbox({ projectId, messageId, optionId: "switch_fallback" }),
            );
            for (let step = 0; step < 20; step++) {
              yield* Effect.yieldNow;
              expect(yield* inbox.countPending(projectId)).toBe(0);
            }
            return fiber;
          }),
        );
        yield* Fiber.join(answering);
        expect(yield* inbox.countPending(projectId)).toBe(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("answer-lock", harness)));
    }),
);

it.effect(
  "a Wait after a deferred Switch stands when the turn settles, so the fallback never boots",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({
        stats: { turnsSinceBoundary: 3, hasActiveRun: true, sessionStartedAt: null },
        failedRuns: [failedRun("run-quota", codexAstra, 5)],
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-wait-settle");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-wait-settle"),
          model: codexAstra,
        });
        yield* rotation.alertCoordinatorFailures(projectId);
        yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        expect(
          (yield* configService.getCoordinatorSessionState(projectId)).fallbackRequest?.runId,
        ).toBe("run-quota");

        // Wait commits while the turn runs; the settle's rotation check runs before any drain.
        yield* answerFailureAlert(projectId, "run-quota", "wait");
        harness.stats = { ...harness.stats, hasActiveRun: false };
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets).toHaveLength(0);
        expect(
          (yield* configService.getCoordinatorSessionState(projectId)).fallbackRequest,
        ).toBeNull();
        expect(yield* inbox.countPending(projectId)).toBe(0);
        expect(harness.wakes).toHaveLength(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("wait-settle", harness)));
    }),
);

it.effect("a Switch held behind a queued turn says so instead of waiting silently", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
    const harness = makeModelHarness({
      stats: {
        turnsSinceBoundary: 3,
        hasActiveRun: true,
        onlyQueuedRunsActive: true,
        sessionStartedAt: null,
      },
      failedRuns: [failedRun("run-quota", codexAstra, 5)],
    });
    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
      const projectId = ProjectId.make("proj-switch-queued");
      yield* enableHubWithCoordinator({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-switch-queued"),
        model: codexAstra,
      });
      yield* rotation.alertCoordinatorFailures(projectId);
      yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
      yield* runtime.drainProjectNow(projectId);
      yield* rotation.maybeRotateProject(projectId);

      expect(harness.resets).toHaveLength(0);
      expect(harness.wakes).toHaveLength(0);
      const notices = (yield* outbox.list(projectId)).filter((message) =>
        message.title.startsWith("Coordinator switch pending"),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]?.body).toContain("clear the Coordinator's queue");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("switch-queued", harness)));
  }),
);

it.effect(
  "the first explicit model save on a Coordinator that inherited its model rotates onto it",
  () =>
    Effect.gen(function* () {
      const harness = makeModelHarness();
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-model-inherited");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-model-inherited"),
          model: null,
        });

        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexNova });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([codexNova]);
        expect(harness.resets[0]?.handoffPrompt).toContain("trigger: model_change");

        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexNova });
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets).toHaveLength(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("model-inherited", harness)));
    }),
);

it.effect(
  "a failed run past the recent-run scan still alerts when named, and its Switch still applies",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({
        failedRuns: [failedRun("run-buried", codexAstra, 30)],
        newerRunCounts: new Map([["run-buried", 8]]),
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-failure-buried");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-failure-buried"),
          model: codexAstra,
        });

        yield* rotation.alertCoordinatorFailures(projectId);
        expect(yield* outbox.list(projectId)).toHaveLength(0);
        yield* rotation.alertCoordinatorFailures(projectId, {
          failedRunId: RunId.make("run-buried"),
        });
        expect((yield* outbox.list(projectId)).map((alert) => alert.sourceRunId)).toEqual([
          "run-buried",
        ]);

        // Eight later successful runs push it out of every scan; the answer names it directly.
        harness.newerRunCounts!.set("run-buried", 80);
        yield* answerFailureAlert(projectId, "run-buried", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        ]);
        expect(harness.wakes).toHaveLength(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("failure-buried", harness)));
    }),
);

it.effect("a Switch for a run the Coordinator no longer owns says why instead of vanishing", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
    const harness = makeModelHarness({ failedRuns: [failedRun("run-old-thread", codexAstra, 5)] });
    yield* Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
      const projectId = ProjectId.make("proj-switch-foreign");
      yield* enableHubWithCoordinator({
        projectId,
        coordinatorThreadId: ThreadId.make("thread-coord-switch-foreign"),
        model: codexAstra,
      });
      yield* rotation.alertCoordinatorFailures(projectId);
      // The port only returns the assigned Coordinator's runs.
      harness.failedRuns = [];

      yield* answerFailureAlert(projectId, "run-old-thread", "switch_fallback");
      yield* runtime.drainProjectNow(projectId);
      expect(harness.resets).toHaveLength(0);
      expect(
        (yield* configService.getCoordinatorSessionState(projectId)).fallbackRequest,
      ).toBeNull();
      const notice = (yield* outbox.list(projectId)).find((message) =>
        message.title.startsWith("Coordinator couldn't switch"),
      );
      expect(notice?.body).toContain("earlier Coordinator thread");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("switch-foreign", harness)));
  }),
);

it.effect(
  "the default port reads each failed run's own root error, boots resets on the given model, and skips a disabled fallback",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-coord-default-port");
      const projectId = ProjectId.make("proj-default-port");
      const occurredAt = DateTime.makeUnsafe("2026-11-29T10:00:00.000Z");
      const failureItem = (
        runId: string,
        nodeId: string,
        failureClass: "usage_limit" | "permission_error",
      ) =>
        makeProviderFailureTurnItem({
          driver: ProviderDriverKind.make("codex"),
          threadId,
          runId: RunId.make(runId),
          nodeId: NodeId.make(nodeId),
          providerThreadId: ProviderThreadId.make("provider-thread-coord"),
          providerTurnId: ProviderTurnId.make(`provider-turn-${runId}`),
          itemOrdinal: 3,
          failure: makeProviderFailure({ class: failureClass, message: `${failureClass} text` }),
          occurredAt,
        });
      const runs = [
        {
          id: RunId.make("run-failed"),
          ordinal: 7,
          status: "failed",
          rootNodeId: NodeId.make("node-root-failed"),
          modelSelection: codexAstra,
          completedAt: occurredAt,
        },
        {
          id: RunId.make("run-later"),
          ordinal: 8,
          status: "completed",
          rootNodeId: NodeId.make("node-root-later"),
          modelSelection: codexAstra,
          completedAt: occurredAt,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2Run>;
      // A later run's error must not be read as the failed run's.
      const turnItems = [
        failureItem("run-failed", "node-root-failed", "usage_limit"),
        failureItem("run-later", "node-root-later", "permission_error"),
      ];
      const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      let claudeEnabled = false;
      const portLayer =
        ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: (_threadId, _fields, filter) =>
                  Effect.succeed({
                    runs: runs.filter(
                      (run) => filter?.runIds === undefined || filter.runIds.includes(run.id),
                    ),
                    turnItems: turnItems.filter(
                      (item) =>
                        filter?.turnItemRunIds === undefined ||
                        filter.turnItemRunIds.includes(item.runId),
                    ),
                  } as never),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: (input) =>
                  Effect.sync(() => {
                    sends.push(input);
                    return {
                      run: { id: RunId.make("run-boot"), modelSelection: input.modelSelection },
                    } as unknown as ThreadManagementService.ThreadManagementSendResult;
                  }),
                isProviderInstanceEnabledForProject: () => Effect.sync(() => claudeEnabled),
              }),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const port = yield* ProjectCoordinatorRotationService.CoordinatorSessionRotationPort;
        const failed = yield* port.listFailedRuns({ coordinatorThreadId: threadId });
        expect(failed.map((run) => [run.runId, run.failure?.class, run.completedAt])).toEqual([
          ["run-failed", "usage_limit", "2026-11-29T10:00:00.000Z"],
        ]);
        const named = yield* port.listFailedRuns({
          coordinatorThreadId: threadId,
          runIds: [RunId.make("run-failed")],
          completedSinceMs: DateTime.toEpochMillis(occurredAt),
        });
        expect(named.map((run) => run.runId)).toEqual(["run-failed"]);
        const tooOld = yield* port.listFailedRuns({
          coordinatorThreadId: threadId,
          completedSinceMs: DateTime.toEpochMillis(occurredAt) + 1,
        });
        expect(tooOld).toEqual([]);

        const reset = yield* port.resetSession({
          projectId,
          coordinatorThreadId: threadId,
          handoffPrompt: "<project_coordinator_session_rotation>",
          attemptId: "attempt-1",
          modelSelection: codexNova,
        });
        expect(reset.modelSelection).toEqual(codexNova);
        expect(sends[0]?.modelSelection).toEqual(codexNova);
        expect(sends[0]?.freshContext).toBe(true);

        expect(yield* port.resolveFallbackModelSelection(projectId)).toBeNull();
        claudeEnabled = true;
        expect(yield* port.resolveFallbackModelSelection(projectId)).toEqual(
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        );
      }).pipe(Effect.provide(portLayer));
    }),
);

it.effect(
  "snapshot surfaces fallback state, and explicitly saving coordinatorModelSelection returns from fallback, cancels pending fallback, or clears to inherit",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const harness = makeModelHarness({ failedRuns: [failedRun("run-quota", codexAstra, 5)] });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-fallback-reverse-state");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-fallback-reverse"),
          model: codexAstra,
        });
        yield* rotation.alertCoordinatorFailures(projectId);

        // Queue fallback while a turn is active -> snapshot exposes fallbackPending.
        harness.stats = { ...harness.stats, hasActiveRun: true };
        yield* answerFailureAlert(projectId, "run-quota", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        const pendingSnapshot = yield* hub.getSnapshot(projectId);
        expect(pendingSnapshot.coordinatorSession).toEqual({
          activeModel: null,
          fallbackFor: null,
          fallbackPending: true,
        });

        // Turn settles -> fallback boots, snapshot exposes activeModel + fallbackFor.
        harness.stats = { ...harness.stats, hasActiveRun: false };
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        ]);
        const fallbackSnapshot = yield* hub.getSnapshot(projectId);
        expect(fallbackSnapshot.coordinatorSession).toEqual({
          activeModel: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          fallbackFor: codexAstra,
        });

        // Re-saving the primary model via updateConfig exits fallback and rotates back immediately.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexAstra });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          codexAstra,
        ]);
        const returnedSnapshot = yield* hub.getSnapshot(projectId);
        expect(returnedSnapshot.coordinatorSession).toEqual({
          activeModel: codexAstra,
          fallbackFor: null,
        });

        // Clearing coordinatorModelSelection sets it to null cleanly without forcing a rotation.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: null });
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();
        expect(harness.resets).toHaveLength(2);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("fallback-reverse-state", harness)));
    }),
);

it.effect(
  "manual composer model switches stay sticky across session rotation while system/fallback runs and ordinary messages on fallback never overwrite coordinatorModelSelection",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const userSwitchMsgId = MessageId.make("msg-human-switch-neon");
      const userSameModelMsgId = MessageId.make("msg-human-on-fallback");
      const systemRotationMsgId = MessageId.make("project-hub-rotation-msg:attempt-1");
      const inboxBatchMsgId = MessageId.make("message:project-hub:inbox:batch-1");
      const geminiNeon: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };
      const harness = makeModelHarness({
        failedRuns: [failedRun("run-quota-sticky", codexAstra, 5)],
        runUserMessages: new Map([
          [
            userSwitchMsgId,
            {
              id: userSwitchMsgId,
              createdBy: "user",
              text: "Switch to Neon and implement task #58.",
            },
          ],
          [
            userSameModelMsgId,
            {
              id: userSameModelMsgId,
              createdBy: "user",
              text: "Check status while on fallback.",
            },
          ],
          [
            systemRotationMsgId,
            {
              id: systemRotationMsgId,
              createdBy: "system",
              text: "<project_coordinator_session_rotation>\nRotated\n</project_coordinator_session_rotation>",
            },
          ],
          [
            inboxBatchMsgId,
            {
              id: inboxBatchMsgId,
              createdBy: "system",
              text: "<project_inbox_batch>\nEvents\n</project_inbox_batch>",
            },
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-composer-sticky");
        const coordinatorThreadId = ThreadId.make("thread-coord-composer-sticky");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId,
          model: codexAstra,
        });

        // 1. Direct composer pick/send updates coordinatorModelSelection without an extra rotation.
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: codexNova,
          }),
        ).toBe(true);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexNova);
        expect(harness.resets).toHaveLength(0);

        // Next rotation stays on codexNova instead of reverting to codexAstra.
        yield* rotation.rotateCoordinator({ projectId, reason: "Ordinary rotation #1" });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([codexNova]);

        // 2. Queued human turn switching to Neon syncs on settle, marks mismatched habits stale
        //    atomically under lock, and stays sticky across next rotation.
        const novaHabit = yield* hub.proposeProvisionalHabit({
          projectId,
          title: "Nova-specific habit",
          ruleText: "Prefer narrow diff chunks for Codex Nova.",
          source: "coordinator",
        });
        expect(novaHabit.status).toBe("active");
        yield* TestClock.adjust("1 second");
        const neonRequestedAt = yield* DateTime.now;
        const switchedOnSettle = yield* rotation.syncCoordinatorModelFromSettledRun({
          projectId,
          coordinatorThreadId,
          run: {
            status: "completed",
            startedAt: neonRequestedAt,
            requestedAt: neonRequestedAt,
            userMessageId: userSwitchMsgId,
            modelSelection: geminiNeon,
          },
        });
        expect(switchedOnSettle).toBe(true);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(geminiNeon);
        const habitsAfterSettledSwitch = yield* hub.listProvisionalHabits(projectId);
        expect(habitsAfterSettledSwitch.find((h) => h.id === novaHabit.id)).toMatchObject({
          status: "stale",
          staleReason: "model_changed",
        });
        yield* rotation.rotateCoordinator({ projectId, reason: "Ordinary rotation #2" });
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          codexNova,
          geminiNeon,
        ]);

        // 3. System rotation / inbox runs NEVER overwrite coordinatorModelSelection.
        for (const systemMsgId of [systemRotationMsgId, inboxBatchMsgId]) {
          expect(
            yield* rotation.syncCoordinatorModelFromSettledRun({
              projectId,
              coordinatorThreadId,
              run: {
                status: "completed",
                startedAt: DateTime.makeUnsafe(FAILURE_TEST_NOW),
                requestedAt: DateTime.makeUnsafe(FAILURE_TEST_NOW),
                userMessageId: systemMsgId,
                modelSelection: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
              },
            }),
          ).toBe(false);
        }
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(geminiNeon);

        // 4. While on a fallback session, an ordinary human chat message on the fallback model
        // does NOT overwrite the primary coordinatorModelSelection.
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: codexAstra });
        yield* rotation.alertCoordinatorFailures(projectId);
        yield* answerFailureAlert(projectId, "run-quota-sticky", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          fallbackFor: codexAstra,
        });
        expect(
          yield* rotation.syncCoordinatorModelFromSettledRun({
            projectId,
            coordinatorThreadId,
            run: {
              status: "completed",
              startedAt: DateTime.makeUnsafe(FAILURE_TEST_NOW),
              requestedAt: DateTime.makeUnsafe(FAILURE_TEST_NOW),
              userMessageId: userSameModelMsgId,
              modelSelection: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
            },
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexAstra);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession?.fallbackFor).toEqual(
          codexAstra,
        );

        // 5. A non-coordinator thread is ignored cleanly in O(1).
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: ThreadId.make("thread-worker-other"),
            modelSelection: geminiNeon,
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexAstra);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("composer-sticky", harness)));
    }),
);

it.effect(
  "older settled turns and out-of-order WS composer sync callbacks never undo newer composer picks or Settings Clear",
  () =>
    Effect.gen(function* () {
      const t0 = Date.parse(FAILURE_TEST_NOW);
      yield* TestClock.setTime(t0);
      const turnAMsgId = MessageId.make("msg-older-turn-a");
      const turnBMsgId = MessageId.make("msg-older-turn-b");
      const geminiNeon: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };
      const harness = makeModelHarness({
        runUserMessages: new Map([
          [
            turnAMsgId,
            {
              id: turnAMsgId,
              createdBy: "user",
              text: "Turn started on Astra before switching composer to Nova.",
            },
          ],
          [
            turnBMsgId,
            {
              id: turnBMsgId,
              createdBy: "user",
              text: "Turn started on Nova before clearing in Settings.",
            },
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-model-ordering");
        const coordinatorThreadId = ThreadId.make("thread-coord-model-ordering");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId,
          model: codexAstra,
        });

        // (a) Turn A (Astra) starts at t0+1s -> user switches composer to B (Nova) at t0+2s -> Turn A settles -> B stays.
        const turnARequestedAt = DateTime.makeUnsafe(t0 + 1_000);
        yield* TestClock.setTime(t0 + 2_000);
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: codexNova,
            eventSequence: 10,
            occurredAtMs: t0 + 2_000,
          }),
        ).toBe(true);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexNova);

        yield* TestClock.setTime(t0 + 3_000);
        expect(
          yield* rotation.syncCoordinatorModelFromSettledRun({
            projectId,
            coordinatorThreadId,
            run: {
              status: "completed",
              startedAt: turnARequestedAt,
              requestedAt: turnARequestedAt,
              userMessageId: turnAMsgId,
              modelSelection: codexAstra,
            },
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexNova);

        // (b) Turn B (Nova) starts at t0+4s while session is Astra -> user hits Settings Clear (null) at t0+5s -> Turn B settles -> null stays.
        yield* rotation.rotateCoordinator({ projectId, reason: "Seed session" });
        const turnBRequestedAt = DateTime.makeUnsafe(t0 + 4_000);
        yield* TestClock.setTime(t0 + 5_000);
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: null });
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();

        yield* TestClock.setTime(t0 + 6_000);
        expect(
          yield* rotation.syncCoordinatorModelFromSettledRun({
            projectId,
            coordinatorThreadId,
            run: {
              status: "completed",
              startedAt: turnBRequestedAt,
              requestedAt: turnBRequestedAt,
              userMessageId: turnBMsgId,
              modelSelection: geminiNeon,
            },
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();

        // Delayed WS callback from before or in the same millisecond as Settings Clear (t0+5s) cannot overwrite Settings Clear.
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: geminiNeon,
            eventSequence: 11,
            occurredAtMs: t0 + 4_500,
          }),
        ).toBe(false);
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: geminiNeon,
            eventSequence: 12,
            occurredAtMs: t0 + 5_000,
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();

        // (c) Out-of-order WS composer sync callbacks: seq=21 (Neon) arrives before seq=20 (Astra) -> Neon stays.
        yield* TestClock.setTime(t0 + 7_000);
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: geminiNeon,
            eventSequence: 21,
            occurredAtMs: t0 + 7_000,
          }),
        ).toBe(true);
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: codexAstra,
            eventSequence: 20,
            occurredAtMs: t0 + 6_900,
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(geminiNeon);

        // Even A -> B -> A out-of-order (seq=23 already-synced Neon arrives before seq=22 Nova) keeps Neon.
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: geminiNeon,
            eventSequence: 23,
            occurredAtMs: t0 + 7_200,
          }),
        ).toBe(false);
        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: codexNova,
            eventSequence: 22,
            occurredAtMs: t0 + 7_100,
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(geminiNeon);

        // (d) A newer settled run (t0+9s, no eventSequence) beats a delayed older WS callback carrying a higher eventSequence (seq=24, t0+8s).
        const newerTurnRequestedAt = DateTime.makeUnsafe(t0 + 9_000);
        yield* TestClock.setTime(t0 + 9_500);
        expect(
          yield* rotation.syncCoordinatorModelFromSettledRun({
            projectId,
            coordinatorThreadId,
            run: {
              status: "completed",
              startedAt: newerTurnRequestedAt,
              requestedAt: newerTurnRequestedAt,
              userMessageId: turnBMsgId,
              modelSelection: codexNova,
            },
          }),
        ).toBe(true);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexNova);

        expect(
          yield* hub.syncCoordinatorModelFromComposer({
            threadId: coordinatorThreadId,
            modelSelection: codexAstra,
            eventSequence: 24,
            occurredAtMs: t0 + 8_000,
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexNova);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("model-ordering", harness)));
    }),
);

it.effect(
  "clearing coordinatorModelSelection to null while on an active fallback exits fallback and rotates onto the inherited project default",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const inheritedDefault: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };
      const harness = makeModelHarness({
        failedRuns: [failedRun("run-quota-clear-fallback", codexAstra, 5)],
        defaultModelSelection: inheritedDefault,
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-clear-active-fallback");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-clear-active-fallback"),
          model: codexAstra,
        });

        // Trigger active fallback session (running on fallback instead of codexAstra).
        yield* rotation.alertCoordinatorFailures(projectId);
        yield* answerFailureAlert(projectId, "run-quota-clear-fallback", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
        ]);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          fallbackFor: codexAstra,
        });

        // Settings Clear (null) while actively on fallback keeps config null and rotates off fallback onto inheritedDefault (NOT codexAstra!).
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: null });
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          inheritedDefault,
        ]);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: inheritedDefault,
          fallbackFor: null,
        });

        // No further redundant rotation once off fallback.
        yield* rotation.maybeRotateProject(projectId);
        expect(harness.resets).toHaveLength(2);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("clear-active-fallback", harness)));
    }),
);

it.effect(
  "Settings Clear issued concurrently with an in-flight fallback rotation serializes cleanly onto the inherited project default",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(FAILURE_TEST_NOW));
      const inheritedDefault: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };
      const fallbackResetStarted = yield* Deferred.make<void>();
      const releaseFallbackReset = yield* Deferred.make<void>();
      let gatedFirst = false;
      const harness = makeModelHarness({
        failedRuns: [failedRun("run-quota-clear-race", codexAstra, 5)],
        defaultModelSelection: inheritedDefault,
        onReset: () =>
          Effect.gen(function* () {
            if (!gatedFirst) {
              gatedFirst = true;
              yield* Deferred.succeed(fallbackResetStarted, undefined);
              yield* Deferred.await(releaseFallbackReset);
            }
          }),
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-clear-inflight-fallback");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId: ThreadId.make("thread-coord-clear-inflight-fallback"),
          model: codexAstra,
        });

        yield* rotation.alertCoordinatorFailures(projectId);
        yield* answerFailureAlert(projectId, "run-quota-clear-race", "switch_fallback");

        // Start the fallback rotation and wait until it is mid-resetSession.
        const fallbackFiber = yield* Effect.forkChild(rotation.maybeRotateProject(projectId));
        yield* Deferred.await(fallbackResetStarted);

        // Issue Settings Clear while the fallback rotation is in flight; it must wait on the project lock.
        const clearFiber = yield* Effect.forkChild(
          hub.updateConfig({ projectId, coordinatorModelSelection: null }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFallbackReset, undefined);

        yield* Fiber.join(fallbackFiber);
        yield* Fiber.join(clearFiber);

        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toBeNull();
        expect(harness.resets.map((reset) => reset.modelSelection)).toEqual([
          DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          inheritedDefault,
        ]);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: inheritedDefault,
          fallbackFor: null,
        });

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("clear-inflight-fallback", harness)));
    }),
);

it.effect(
  "forwarded guest turns on a different model never overwrite coordinatorModelSelection or clear active fallback",
  () =>
    Effect.gen(function* () {
      const t0 = Date.parse(FAILURE_TEST_NOW);
      yield* TestClock.setTime(t0);
      const guestTurnMsgId = MessageId.make("msg-forwarded-guest-turn");
      const geminiNeon: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      };
      const harness = makeModelHarness({
        failedRuns: [failedRun("run-quota-guest", codexAstra, 5)],
        runUserMessages: new Map([
          [
            guestTurnMsgId,
            {
              id: guestTurnMsgId,
              createdBy: "user",
              text: "Sam (guest): Can you check the deployment status?",
              context: {
                version: 1,
                records: [],
                guest: {
                  guestMessageId: GuestMessageId.make("guest-msg-1"),
                  name: "Sam",
                  text: "Can you check the deployment status?",
                },
              },
            },
          ],
        ]),
      });
      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const projectId = ProjectId.make("proj-guest-no-model-sync");
        const coordinatorThreadId = ThreadId.make("thread-coord-guest-no-model-sync");
        yield* enableHubWithCoordinator({
          projectId,
          coordinatorThreadId,
          model: codexAstra,
        });

        // Put Coordinator on an active fallback session first.
        yield* rotation.alertCoordinatorFailures(projectId);
        yield* answerFailureAlert(projectId, "run-quota-guest", "switch_fallback");
        yield* runtime.drainProjectNow(projectId);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          fallbackFor: codexAstra,
        });

        // A newer forwarded guest turn settling on a different model MUST NOT overwrite config or clear fallback.
        const guestRequestedAt = DateTime.makeUnsafe(t0 + 5_000);
        yield* TestClock.setTime(t0 + 6_000);
        expect(
          yield* rotation.syncCoordinatorModelFromSettledRun({
            projectId,
            coordinatorThreadId,
            run: {
              status: "completed",
              startedAt: guestRequestedAt,
              requestedAt: guestRequestedAt,
              userMessageId: guestTurnMsgId,
              modelSelection: geminiNeon,
            },
          }),
        ).toBe(false);
        expect((yield* hub.getConfig(projectId))?.coordinatorModelSelection).toEqual(codexAstra);
        expect((yield* hub.getSnapshot(projectId)).coordinatorSession).toEqual({
          activeModel: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
          fallbackFor: codexAstra,
        });

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("guest-no-model-sync", harness)));
    }),
);

it("rotation and Memory request guards share the Open User Requests (Pinned Across Rotations) heading matcher and emit a truncation pointer", () => {
  const memory = [
    "# Project Memory Index",
    "",
    "## Open User Requests (Completed)",
    "- [x] R-1 (2026-11-01) Archived request that must not shadow the live section",
    "",
    "## Open User Requests (Pinned Across Rotations)",
    "- [ ] R-2 (2026-11-30) Keep the pinned list across rotations.",
    "",
    "## Key Files",
    "- `decisions.md`",
  ].join("\n");

  expect(ProjectCoordinatorRotationService.extractOpenUserRequestsSection(memory)).toBe(
    "- [ ] R-2 (2026-11-30) Keep the pinned list across rotations.",
  );
  expect(
    ProjectMemoryRequests.parseRequests(memory, { sectionOnly: true }).map((entry) => entry.id),
  ).toEqual(["R-2"]);

  const overflowing = [
    "## Open User Requests (Pinned Across Rotations)",
    ...Array.from({ length: 80 }, (_, index) => `- Request ${index} with enough words to add up.`),
  ].join("\n");
  const clipped = ProjectCoordinatorRotationService.extractOpenUserRequestsSection(overflowing);
  expect(clipped?.length).toBeLessThanOrEqual(2_400);
  expect(clipped).toContain("- Request 0 ");
  expect(
    clipped?.endsWith(
      "...[truncated] Read the full `Open User Requests (Pinned Across Rotations)` section in `MEMORY.md` before acting.",
    ),
  ).toBe(true);
});

it.effect(
  "does not double-rotate across a queued fresh-context boot run or mislabel automatic threshold deferral as manual",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-no-double-rotate");
      const coordinatorThreadId = ThreadId.make("thread-coord-no-double-rotate");
      const baseMs = Date.parse("2026-12-03T16:00:00.000Z");
      const t0 = DateTime.makeUnsafe(baseMs);
      const t40 = DateTime.makeUnsafe(baseMs + 40 * 60_000);
      const t41Iso = "2026-12-03T16:41:00.000Z";
      const t41 = DateTime.makeUnsafe(t41Iso);
      const t42 = DateTime.makeUnsafe("2026-12-03T16:42:00.000Z");
      const t43Iso = "2026-12-03T16:43:00.000Z";
      const t43 = DateTime.makeUnsafe(t43Iso);

      type MutableRun = {
        id: RunId;
        ordinal: number;
        status: OrchestrationV2Run["status"];
        freshContext: boolean;
        userMessageId: MessageId;
        modelSelection: ModelSelection;
        requestedAt: DateTime.Utc;
        startedAt: DateTime.Utc | null;
        completedAt: DateTime.Utc | null;
      };

      const runs: Array<MutableRun> = Array.from({ length: 40 }, (_, index) => {
        const ordinal = index + 1;
        const ts = DateTime.makeUnsafe(baseMs + ordinal * 60_000);
        const isLast = ordinal === 40;
        return {
          id: RunId.make(`run-${ordinal}`),
          ordinal,
          status: isLast ? "running" : "completed",
          freshContext: false,
          userMessageId: MessageId.make(`msg-${ordinal}`),
          modelSelection: codexAstra,
          requestedAt: ts,
          startedAt: ts,
          completedAt: isLast ? null : ts,
        };
      });
      const messages: Array<Record<string, unknown>> = [];
      const turnItems: Array<Record<string, unknown>> = [];
      let activeRunId: RunId | null = RunId.make("run-40");
      const sentRotations: Array<{ readonly text: string; readonly messageId: MessageId }> = [];

      const mockProjectionLayer = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === coordinatorThreadId
                ? ({
                    id: coordinatorThreadId,
                    projectId,
                    title: "Project Coordinator",
                    deletedAt: null,
                    activeRunId,
                  } as unknown as OrchestrationV2ThreadShell)
                : null,
            ),
          getThreadProjection: () =>
            Effect.succeed({
              thread: { id: coordinatorThreadId, projectId, createdAt: t0 },
              runs,
              messages,
              turnItems,
            } as unknown as OrchestrationV2ThreadProjection),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) => {
            sentRotations.push({ text: input.text, messageId: input.messageId });
            const nextOrdinal = runs.length + 1;
            const bootRun: MutableRun = {
              id: RunId.make(`run-boot-${nextOrdinal}`),
              ordinal: nextOrdinal,
              status: "queued",
              freshContext: input.freshContext === true,
              userMessageId: input.messageId,
              modelSelection: codexAstra,
              requestedAt: t41,
              startedAt: null,
              completedAt: null,
            };
            runs.push(bootRun);
            return Effect.succeed({
              run: bootRun,
            } as unknown as ThreadManagementService.ThreadManagementSendResult);
          },
        }),
      );

      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-rotation-no-double-rotate");
          return Layer.mergeAll(
            ProjectHubLayer.layerTest(rootDir),
            ProjectCoordinatorRotationService.layerDefaultCoordinatorSessionRotationPort,
          ).pipe(Layer.provide(mockProjectionLayer));
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
        const port = yield* ProjectCoordinatorRotationService.CoordinatorSessionRotationPort;

        yield* hub.enable({
          projectId,
          goal: "Prevent back-to-back rotation race",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        // 1. At 40/40 turns with an active run, maybeRotateProject defers WITHOUT planting deferredRotations.
        const deferred = yield* rotation.maybeRotateProject(projectId, DateTime.formatIso(t40));
        expect(deferred?.rotated).toBe(false);
        expect(deferred?.deferred).toBe(true);
        expect(deferred?.reason).toContain("40/40 turns");
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect(sentRotations).toHaveLength(0);

        // 2. Active run settles -> Rotation #1 launches with trigger: max_turns (not manual)
        //    and enqueues a queued freshContext: true boot run.
        runs[39]!.status = "completed";
        runs[39]!.completedAt = t40;
        activeRunId = null;

        const firstRotation = yield* rotation.maybeRotateProject(projectId, t41Iso);
        expect(firstRotation?.rotated).toBe(true);
        expect(firstRotation?.deferred).toBe(false);
        expect(firstRotation?.rotationCount).toBe(1);
        expect(firstRotation?.runId).toBe(RunId.make("run-boot-41"));
        expect(sentRotations).toHaveLength(1);
        expect(sentRotations[0]?.text).toContain("trigger: max_turns");
        expect(sentRotations[0]?.text).not.toContain("trigger: manual");
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);

        // 3. While the boot run is still queued, inspectSession treats it as an in-flight boundary reset
        //    so a concurrent drain/sweep sees 0 turns and neither defers nor triggers Rotation #2.
        const queuedStats = yield* port.inspectSession({ projectId, coordinatorThreadId });
        expect(queuedStats.turnsSinceBoundary).toBe(0);
        expect(queuedStats.hasActiveRun).toBe(true);
        expect(queuedStats.sessionStartedAt).toBe(t41Iso);
        expect(queuedStats.recentMessages).toEqual([]);

        const duringQueuedWindow = yield* rotation.maybeRotateProject(projectId, t41Iso);
        expect(duringQueuedWindow).toBeNull();
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect(sentRotations).toHaveLength(1);

        // 4. Boot run runs and completes -> maybeRotateProject sees 0 turns and does NOT rotate again.
        const bootRun = runs[40]!;
        bootRun.status = "completed";
        bootRun.startedAt = t42;
        bootRun.completedAt = t43;

        const settledStats = yield* port.inspectSession({ projectId, coordinatorThreadId });
        expect(settledStats.turnsSinceBoundary).toBe(0);
        expect(settledStats.hasActiveRun).toBe(false);

        const afterBootSettled = yield* rotation.maybeRotateProject(projectId, t43Iso);
        expect(afterBootSettled).toBeNull();
        expect(sentRotations).toHaveLength(1);

        // 5. Verify a queued scheduled freshContext run does NOT falsely reset turnsSinceBoundary.
        const scheduledBootRun: MutableRun = {
          id: RunId.make("run-scheduled-42"),
          ordinal: 42,
          status: "queued",
          freshContext: true,
          userMessageId: MessageId.make("msg-scheduled-42"),
          modelSelection: codexAstra,
          requestedAt: t43,
          startedAt: null,
          completedAt: null,
        };
        const normalSessionRun: MutableRun = {
          id: RunId.make("run-session-41b"),
          ordinal: 42,
          status: "completed",
          freshContext: false,
          userMessageId: MessageId.make("msg-session-41b"),
          modelSelection: codexAstra,
          requestedAt: t43,
          startedAt: t43,
          completedAt: t43,
        };
        scheduledBootRun.ordinal = 43;
        runs.push(normalSessionRun, scheduledBootRun);
        // Queued scheduled runs carry scheduledTaskId on the conversation message before any turn item exists.
        messages.push({
          id: scheduledBootRun.userMessageId,
          role: "user",
          text: "Scheduled check-in",
          scheduledTaskId: "sched-1",
          createdAt: t43,
        });

        const withScheduledQueued = yield* port.inspectSession({ projectId, coordinatorThreadId });
        expect(withScheduledQueued.turnsSinceBoundary).toBe(1);
        expect(withScheduledQueued.hasActiveRun).toBe(true);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "manual rotateCoordinator during an active run still defers, runs once with trigger manual after settlement, and does not double-rotate",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-manual-defer-once");
      const coordinatorThreadId = ThreadId.make("thread-coord-manual-defer-once");
      const t0 = DateTime.makeUnsafe("2026-12-03T16:00:00.000Z");
      const t1Iso = "2026-12-03T16:05:00.000Z";
      const t1 = DateTime.makeUnsafe(t1Iso);
      const t2 = DateTime.makeUnsafe("2026-12-03T16:06:00.000Z");

      type MutableRun = {
        id: RunId;
        ordinal: number;
        status: OrchestrationV2Run["status"];
        freshContext: boolean;
        userMessageId: MessageId;
        modelSelection: ModelSelection;
        requestedAt: DateTime.Utc;
        startedAt: DateTime.Utc | null;
        completedAt: DateTime.Utc | null;
      };

      const runs: Array<MutableRun> = [
        {
          id: RunId.make("run-active-1"),
          ordinal: 1,
          status: "running",
          freshContext: false,
          userMessageId: MessageId.make("msg-1"),
          modelSelection: codexAstra,
          requestedAt: t0,
          startedAt: t0,
          completedAt: null,
        },
      ];
      let activeRunId: RunId | null = RunId.make("run-active-1");
      const sentRotations: Array<{ readonly text: string }> = [];

      const mockProjectionLayer = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === coordinatorThreadId
                ? ({
                    id: coordinatorThreadId,
                    projectId,
                    title: "Project Coordinator",
                    deletedAt: null,
                    activeRunId,
                  } as unknown as OrchestrationV2ThreadShell)
                : null,
            ),
          getThreadProjection: () =>
            Effect.succeed({
              thread: { id: coordinatorThreadId, projectId, createdAt: t0 },
              runs,
              messages: [],
              turnItems: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) => {
            sentRotations.push({ text: input.text });
            const bootRun: MutableRun = {
              id: RunId.make(`run-manual-boot-${runs.length + 1}`),
              ordinal: runs.length + 1,
              status: "queued",
              freshContext: input.freshContext === true,
              userMessageId: input.messageId,
              modelSelection: codexAstra,
              requestedAt: t1,
              startedAt: null,
              completedAt: null,
            };
            runs.push(bootRun);
            return Effect.succeed({
              run: bootRun,
            } as unknown as ThreadManagementService.ThreadManagementSendResult);
          },
        }),
      );

      const env = Layer.unwrap(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const rootDir = path.join(NodeOS.tmpdir(), "t3-project-hub-rotation-manual-defer-once");
          return ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(mockProjectionLayer));
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        yield* hub.enable({
          projectId,
          goal: "Preserve manual deferred rotation",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        const deferred = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Operator requested fresh session",
          nowIso: t1Iso,
        });
        expect(deferred.rotated).toBe(false);
        expect(deferred.deferred).toBe(true);
        expect(rotation.hasDeferredRotation(projectId)).toBe(true);

        // Active run settles -> deferred manual rotation executes once with trigger: manual.
        runs[0]!.status = "completed";
        runs[0]!.completedAt = t1;
        activeRunId = null;

        const rotated = yield* rotation.maybeRotateProject(projectId, t1Iso);
        expect(rotated?.rotated).toBe(true);
        expect(rotated?.rotationCount).toBe(1);
        expect(rotation.hasDeferredRotation(projectId)).toBe(false);
        expect(sentRotations).toHaveLength(1);
        expect(sentRotations[0]?.text).toContain("trigger: manual");
        expect(sentRotations[0]?.text).toContain("Operator requested fresh session");

        // Neither during the queued boot window nor after the boot run settles does a second rotation fire.
        expect(yield* rotation.maybeRotateProject(projectId, t1Iso)).toBeNull();
        runs[1]!.status = "completed";
        runs[1]!.startedAt = t1;
        runs[1]!.completedAt = t2;
        expect(yield* rotation.maybeRotateProject(projectId, DateTime.formatIso(t2))).toBeNull();
        expect(sentRotations).toHaveLength(1);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "ProjectHubRuntime skips immediate drain when turn settlement launches a rotation boot run and drains pending inbox after the boot run settles",
  () =>
    Effect.gen(function* () {
      const domainEvents = yield* Queue.unbounded<{
        readonly type: "run.updated";
        readonly threadId: ThreadId;
        readonly payload: { readonly id: RunId; readonly status: "completed" };
      }>();
      const wakeGate = yield* Deferred.make<void>();
      const resetGate = yield* Deferred.make<void>();
      const settlementBarrierGate = yield* Deferred.make<void>();
      const barrierThreadId = ThreadId.make("thread-settlement-barrier");

      const projectId = ProjectId.make("proj-runtime-skip-boot-drain");
      const coordinatorThreadId = ThreadId.make("thread-coord-runtime-skip-boot-drain");
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 40,
          hasActiveRun: true,
          sessionStartedAt: "2026-12-03T15:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
        onReset: () => Deferred.succeed(resetGate, undefined).pipe(Effect.asVoid),
        onWake: () => Deferred.succeed(wakeGate, undefined).pipe(Effect.asVoid),
      };

      const orchestratorLayer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(
            domainEvents,
          ) as unknown as Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"],
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            threadId === barrierThreadId
              ? Deferred.succeed(settlementBarrierGate, undefined).pipe(Effect.as(null))
              : Effect.succeed(
                  threadId === coordinatorThreadId
                    ? ({
                        id: coordinatorThreadId,
                        projectId,
                        title: "Project Coordinator",
                        deletedAt: null,
                        activeRunId: null,
                      } as unknown as OrchestrationV2ThreadShell)
                    : null,
                ),
        }),
      );

      const env = makeTestEnv("runtime-skip-boot-drain", harness).pipe(
        Layer.provide(orchestratorLayer),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        yield* hub.enable({
          projectId,
          goal: "Do not drain during rotation boot",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId, inboxCoalesceMs: 60_000 });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* runtime.start();
            yield* Effect.yieldNow;

            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-wait-for-boot",
              payload: { case: "drain-after-boot-settles" },
            });

            // 1. Coordinator's 40th turn settles -> maybeRotateProject launches boot run (rotated: true, runId != null).
            //    Runtime MUST NOT call scheduleDrain(projectId, 0) immediately while the boot run is in flight.
            harness.stats = { ...harness.stats, hasActiveRun: false };
            yield* Queue.offer(domainEvents, {
              type: "run.updated",
              threadId: coordinatorThreadId,
              payload: { id: RunId.make("run-40"), status: "completed" },
            });
            yield* Queue.offer(domainEvents, {
              type: "run.updated",
              threadId: barrierThreadId,
              payload: { id: RunId.make("run-barrier"), status: "completed" },
            });
            yield* Deferred.await(resetGate);
            // Stream processes events sequentially, so awaiting the barrier guarantees the
            // settlement handler has completed its scheduling decision for run-40.
            yield* Deferred.await(settlementBarrierGate);
            yield* TestClock.adjust(Duration.millis(50));
            yield* Effect.yieldNow;

            expect(harness.resets).toHaveLength(1);
            expect(harness.wakes).toHaveLength(0);
            expect(yield* inbox.countPending(projectId)).toBe(1);
            expect(rotation.hasDeferredRotation(projectId)).toBe(false);

            // 2. Boot run settles -> maybeRotateProject sees 0 turns (no second rotation)
            //    and Runtime drains the held pending inbox event cleanly.
            yield* Queue.offer(domainEvents, {
              type: "run.updated",
              threadId: coordinatorThreadId,
              payload: { id: RunId.make("rot-run-1"), status: "completed" },
            });
            yield* Deferred.await(wakeGate);

            expect(harness.resets).toHaveLength(1);
            expect(harness.wakes).toHaveLength(1);
            expect(harness.wakes[0]?.prompt).toContain("drain-after-boot-settles");
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }),
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "ProjectHubRuntime still drains pending inbox when boot run settlement recovers a pending rotation attempt for that same boot run",
  () =>
    Effect.gen(function* () {
      const domainEvents = yield* Queue.unbounded<{
        readonly type: "run.updated";
        readonly threadId: ThreadId;
        readonly payload: { readonly id: RunId; readonly status: "completed" };
      }>();
      const wakeGate = yield* Deferred.make<void>();

      const projectId = ProjectId.make("proj-runtime-recover-same-boot");
      const coordinatorThreadId = ThreadId.make("thread-coord-runtime-recover-same-boot");
      const recoveredBootRunId = RunId.make("rot-recovered-boot-1");
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 0,
          hasActiveRun: false,
          sessionStartedAt: "2026-12-03T16:00:00.000Z",
        },
        completedAttempts: new Map([["attempt-recover-same-boot", recoveredBootRunId]]),
        resets: [],
        wakes: [],
        timeline: [],
        onWake: () => Deferred.succeed(wakeGate, undefined).pipe(Effect.asVoid),
      };

      const orchestratorLayer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromQueue(
            domainEvents,
          ) as unknown as Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"],
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === coordinatorThreadId
                ? ({
                    id: coordinatorThreadId,
                    projectId,
                    title: "Project Coordinator",
                    deletedAt: null,
                    activeRunId: null,
                  } as unknown as OrchestrationV2ThreadShell)
                : null,
            ),
        }),
      );

      const env = makeTestEnv("runtime-recover-same-boot", harness).pipe(
        Layer.provide(orchestratorLayer),
      );

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        yield* hub.enable({
          projectId,
          goal: "Drain inbox when recovering boot run on its own settlement",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId, inboxCoalesceMs: 60_000 });

        // Simulate a pending rotation attempt whose boot run was dispatched, but metadata
        // finalization had not completed before the boot run's own terminal event arrived.
        yield* configService.savePendingRotationAttempt({
          projectId,
          expectedCoordinatorThreadId: coordinatorThreadId,
          attempt: {
            attemptId: "attempt-recover-same-boot",
            coordinatorThreadId,
            trigger: "max_turns",
            reason: "Turn threshold reached (40/40 turns).",
            checkpointRelPath: "episodic/2026-12-03.md",
            handoffPrompt: "Re-anchor",
            requestedAt: "2026-12-03T16:00:00.000Z",
            targetRotationCount: 1,
            checkpointWritten: true,
          },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* runtime.start();
            yield* Effect.yieldNow;

            yield* inbox.enqueue({
              projectId,
              kind: "task_completed",
              sourceType: "board",
              sourceId: "task-recover-drain",
              payload: { case: "drain-on-recovered-boot-settlement" },
            });

            yield* Queue.offer(domainEvents, {
              type: "run.updated",
              threadId: coordinatorThreadId,
              payload: { id: recoveredBootRunId, status: "completed" },
            });
            yield* Deferred.await(wakeGate);

            expect(harness.resets).toHaveLength(0);
            expect(harness.wakes).toHaveLength(1);
            expect(harness.wakes[0]?.prompt).toContain("drain-on-recovered-boot-settlement");
            expect(yield* inbox.countPending(projectId)).toBe(0);
          }),
        );

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "preserves a crisp workerModelPreferences summary in rotated Coordinator handoff prompts and omits it when unconfigured",
  () =>
    Effect.gen(function* () {
      const harness: MockRotationHarness = {
        stats: {
          turnsSinceBoundary: 45,
          hasActiveRun: false,
          sessionStartedAt: "2026-12-04T09:00:00.000Z",
        },
        resets: [],
        wakes: [],
        timeline: [],
      };
      const env = makeTestEnv("rotation-worker-model-prefs", harness);
      const projectId = ProjectId.make("project-rot-worker-prefs");
      const coordinatorThreadId = ThreadId.make("thread-rot-worker-prefs-coord");

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;

        yield* hub.enable({
          projectId,
          goal: "Keep worker model defaults sticky across rotation",
          createCoordinatorThread: false,
          dreamConfig: { enabled: false },
          workerModelPreferences: { implementation: null, review: null },
        });
        yield* hub.updateConfig({ projectId, coordinatorThreadId });

        // First rotation with no preferences configured -> summary omitted.
        const first = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Unconfigured prefs baseline",
          nowIso: "2026-12-04T10:00:00.000Z",
        });
        expect(first.rotated).toBe(true);
        expect(harness.resets[0]?.handoffPrompt).not.toContain("Worker model defaults");

        // Configure workerModelPreferences and rotate again -> crisp summary preserved.
        yield* hub.updateConfig({
          projectId,
          workerModelPreferences: {
            implementation: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
            review: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          },
        });

        const second = yield* rotation.rotateCoordinator({
          projectId,
          reason: "Configured prefs handoff",
          nowIso: "2026-12-04T11:00:00.000Z",
        });
        expect(second.rotated).toBe(true);
        const handoff = harness.resets[1]?.handoffPrompt ?? "";
        expect(handoff).toContain(
          "Worker model defaults (auto-applied by `delegate_task` `role`; omit `target` unless overriding):",
        );
        expect(handoff).toContain(
          "default/implementation=`antigravity/gemini-4-neon (thought_level=high)`",
        );
        expect(handoff).toContain("review=`codex/gpt-6.2-sol (reasoningEffort=high)`");

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);
