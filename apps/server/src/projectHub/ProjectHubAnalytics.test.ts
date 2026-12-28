import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_OUTBOX_OTHER_OPTION_ID } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectCoordinatorRotationService from "./ProjectCoordinatorRotationService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

interface RecordedAnalyticsEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

const makeRecordedAnalyticsLayer = (recorded: Array<RecordedAnalyticsEvent>) =>
  Layer.succeed(
    AnalyticsService.AnalyticsService,
    makeTestAnalytics((event, properties) =>
      Effect.sync(() => {
        recorded.push({ event, properties });
        return true;
      }),
    ),
  );

const makeAnalyticsHubEnv = (
  suffix: string,
  recorded: Array<RecordedAnalyticsEvent>,
  options?: {
    readonly failWake?: boolean;
  },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-analytics-${suffix}`);
      const dispatcher = Layer.succeed(ProjectHubRuntime.ProjectHubCoordinatorDispatcher, {
        wakeCoordinator: () =>
          options?.failWake === true
            ? Effect.fail(new Error("wake failed") as never)
            : Effect.succeed({ runId: RunId.make("run-coord-1") }),
      });
      const rotationPort = Layer.succeed(
        ProjectCoordinatorRotationService.CoordinatorSessionRotationPort,
        {
          inspectSession: () =>
            Effect.succeed({
              turnsSinceBoundary: 5,
              hasActiveRun: false,
              sessionStartedAt: "2026-12-01T00:00:00.000Z",
            }),
          resetSession: () =>
            Effect.succeed({
              runId: RunId.make("run-rot-1"),
              modelSelection: null,
            }),
          listFailedRuns: () => Effect.succeed([]),
          resolveFallbackModelSelection: () => Effect.succeed(null),
        },
      );
      const dreamExecutor = Layer.succeed(ProjectDreamService.ProjectDreamExecutor, {
        start: ({ threadId }) => Effect.succeed({ threadId }),
        isSettled: () => Effect.succeed(false),
        stop: () => Effect.succeed(true),
        archive: () => Effect.succeed(true),
      });
      return ProjectHubLayer.layerTest(rootDir, dispatcher, rotationPort, dreamExecutor).pipe(
        Layer.provide(makeRecordedAnalyticsLayer(recorded)),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "emits closed-enum lifecycle, board, outbox, wake, rotation, and dream analytics without PII",
  () => {
    const recorded: Array<RecordedAnalyticsEvent> = [];
    const projectId = ProjectId.make("proj-secret-name-123");
    const coordinatorThreadId = ThreadId.make("thread-secret-coord-456");
    const workerThreadId = ThreadId.make("thread-secret-worker-789");
    const crossProjectId = ProjectId.make("proj-cross-bootstrap-999");

    return Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
      const rotation = yield* ProjectCoordinatorRotationService.ProjectCoordinatorRotationService;
      const dream = yield* ProjectDreamService.ProjectDreamService;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;

      // 1. Enable (UI), disable (MCP), re-enable (UI), and cross-project bootstrap
      yield* hub.enable({
        projectId,
        goal: "Top Secret Goal Text",
        createCoordinatorThread: false,
        dreamConfig: {
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
        },
      });
      yield* config.updateExisting({ projectId, coordinatorThreadId });
      yield* hub.disable({ projectId, analyticsSource: "mcp" });
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* hub.bootstrapProject({
        projectId: crossProjectId,
        goal: "Bootstrapped Secret Goal",
        createCoordinatorThread: false,
        sourceProjectId: projectId,
      });

      // 2. Board task created, claimed, delivered, landed (with reviewRound), and failed
      const task = yield* board.createTask({
        projectId,
        title: "Secret Task Title /Users/ben/private",
        description: "Sensitive description",
      });
      const claimed = yield* board.claimTask({
        projectId,
        taskId: task.id,
        claimedByThreadId: workerThreadId,
      });
      expect(claimed).not.toBeNull();
      const delivered = yield* board.completeTask({
        projectId,
        taskId: task.id,
        leaseToken: claimed!.leaseToken,
        linkedBranch: "t3/secret-branch",
        headSha: "abc1234",
        reviewRound: 2,
      });
      expect(delivered.task.review).not.toBeNull();
      yield* board.completeTask({
        projectId,
        taskId: task.id,
        force: true,
        land: { deliveryId: delivered.task.review!.deliveryId, headSha: "abc1234" },
      });

      const failingTask = yield* board.createTask({
        projectId,
        title: "Failing Task Secret",
        dependsOn: [task.id],
      });
      yield* board.failTask({
        projectId,
        taskId: failingTask.id,
        force: true,
        resultSummary: "Private failure text",
      });

      // 3. Outbox sent + answered (in_app custom + push_button option)
      const msg = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Secret Question Title",
        body: "Sensitive question body",
        options: [
          { id: "opt_a", label: "Approve" },
          { id: "opt_b", label: "Defer" },
        ],
      });
      yield* outbox.answer({
        projectId,
        messageId: msg.id,
        optionId: "opt_a",
        answerChannel: "push_button",
      });
      yield* outbox.answer({
        projectId,
        messageId: msg.id,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "My private custom answer text",
        answerChannel: "in_app",
      });

      // 4. Coordinator wake
      yield* inbox.enqueue({
        projectId,
        kind: "manual_wake",
        sourceType: "user",
        sourceId: "secret-user-source",
        priority: 0,
        payload: { note: "secret wake note" },
      });
      yield* runtime.drainProjectNow(projectId);

      // 5. Coordinator rotation
      const rotResult = yield* rotation.rotateCoordinator({
        projectId,
        reason: "Sensitive rotation reason",
      });
      expect(rotResult.rotated).toBe(true);

      // 6. Dream run finished with memory change + proposed task
      const run = yield* dream.triggerDream({ projectId, trigger: "manual" });
      expect(run.status).toBe("running");
      yield* memory.write({
        projectId,
        relPath: "topics/secret-topic.md",
        content: "# Secret notes",
        reason: "dream update",
        actorKind: "dream",
        actorThreadId: run.threadId,
        dreamRunId: run.id,
      });
      yield* dream.finishDream({
        projectId,
        dreamRunId: run.id,
        summary: "Secret dream summary",
        proposedTasks: [{ title: "Proposed secret task", description: "desc" }],
      });

      const byName = (name: string) => recorded.filter((entry) => entry.event === name);

      expect(byName("project_hub.enabled")).toEqual([
        {
          event: "project_hub.enabled",
          properties: { source: "ui", bootstrapped: false, isReenable: false },
        },
        {
          event: "project_hub.enabled",
          properties: { source: "ui", bootstrapped: false, isReenable: true },
        },
        {
          event: "project_hub.enabled",
          properties: { source: "cross_project", bootstrapped: true, isReenable: false },
        },
      ]);

      expect(byName("project_hub.disabled")).toEqual([
        { event: "project_hub.disabled", properties: { source: "mcp" } },
      ]);

      expect(byName("project_hub.board.task_event")).toEqual(
        expect.arrayContaining([
          {
            event: "project_hub.board.task_event",
            properties: { action: "created", hasDependencies: false },
          },
          { event: "project_hub.board.task_event", properties: { action: "claimed" } },
          {
            event: "project_hub.board.task_event",
            properties: { action: "delivered", hasDelivery: true, landed: false },
          },
          {
            event: "project_hub.board.task_event",
            properties: { action: "completed", hasDelivery: true, landed: true },
          },
          {
            event: "project_hub.board.task_event",
            properties: { action: "created", hasDependencies: true },
          },
          { event: "project_hub.board.task_event", properties: { action: "failed" } },
        ]),
      );

      expect(byName("project_hub.worker.delivery_landed")).toEqual([
        {
          event: "project_hub.worker.delivery_landed",
          properties: { outcome: "landed", reviewRoundBucket: "2", hasPrUrl: false },
        },
      ]);

      expect(byName("project_hub.outbox.sent")).toEqual(
        expect.arrayContaining([
          {
            event: "project_hub.outbox.sent",
            properties: { level: "attention", hasOptions: true },
          },
        ]),
      );

      expect(byName("project_hub.outbox.answered")).toEqual([
        {
          event: "project_hub.outbox.answered",
          properties: {
            level: "attention",
            answerChannel: "push_button",
            isCustom: false,
            isRevision: false,
          },
        },
        {
          event: "project_hub.outbox.answered",
          properties: {
            level: "attention",
            answerChannel: "in_app",
            isCustom: true,
            isRevision: true,
          },
        },
      ]);

      expect(byName("project_hub.coordinator.woke")).toEqual([
        {
          event: "project_hub.coordinator.woke",
          properties: {
            triggerKind: expect.any(String),
            triggerKinds: expect.arrayContaining(["manual_wake"]),
            eventCountBucket: expect.stringMatching(/^(1|2_5|6_20|21_plus)$/),
            outcome: "dispatched",
          },
        },
      ]);

      expect(byName("project_hub.coordinator.rotated")).toEqual([
        {
          event: "project_hub.coordinator.rotated",
          properties: { trigger: "manual" },
        },
      ]);

      expect(byName("project_hub.dream.finished")).toEqual([
        {
          event: "project_hub.dream.finished",
          properties: {
            status: "completed",
            trigger: "manual",
            filesChangedBucket: "1",
            proposedTasksBucket: "1",
          },
        },
      ]);

      // Strict PII boundary check across every serialized event payload
      const serialized = JSON.stringify(recorded);
      for (const forbidden of [
        "proj-secret-name-123",
        "proj-cross-bootstrap-999",
        "thread-secret-coord-456",
        "thread-secret-worker-789",
        "Top Secret Goal",
        "Secret Task Title",
        "/Users/ben/private",
        "t3/secret-branch",
        "Secret Question Title",
        "My private custom answer",
        "topics/secret-topic.md",
        "Secret dream summary",
        "Proposed secret task",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    }).pipe(Effect.provide(makeAnalyticsHubEnv("full", recorded)));
  },
);

it.effect(
  "does not double-count completeTask retries, suppresses uncommitted creations, and emits bootstrap task creations once",
  () => {
    const recorded: Array<RecordedAnalyticsEvent> = [];
    const projectId = ProjectId.make("proj-regression-1");
    const bootstrapProjectId = ProjectId.make("proj-regression-bootstrap");

    return Effect.gen(function* () {
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;
      const db = yield* ProjectHubDb.ProjectHubDb;

      yield* hub.enable({
        projectId,
        goal: "Regression test project",
        createCoordinatorThread: false,
      });

      // P1-4: Retrying completeTask on an already-completed task emits `completed` only once.
      const task = yield* board.createTask({ projectId, title: "Complete once" });
      yield* board.completeTask({ projectId, taskId: task.id, force: true });
      yield* board.completeTask({ projectId, taskId: task.id, force: true });
      const completedEvents = recorded.filter(
        (entry) =>
          entry.event === "project_hub.board.task_event" &&
          entry.properties?.action === "completed",
      );
      expect(completedEvents).toHaveLength(1);

      // P2-6a: Suppressing analytics inside a rolled-back outer tx emits zero `created` events.
      const createdBeforeRollback = recorded.filter(
        (entry) =>
          entry.event === "project_hub.board.task_event" && entry.properties?.action === "created",
      ).length;
      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* board.createTask({
              projectId,
              title: "Will roll back",
              suppressAnalytics: true,
            });
            return yield* Effect.fail("rollback" as const);
          }),
        )
        .pipe(Effect.ignore);
      const createdAfterRollback = recorded.filter(
        (entry) =>
          entry.event === "project_hub.board.task_event" && entry.properties?.action === "created",
      ).length;
      expect(createdAfterRollback).toBe(createdBeforeRollback);

      // P2-6b: Hub bootstrap emits post-commit `created` events for initial tasks, and replay does not double-count.
      const createdBeforeBootstrap = createdAfterRollback;
      yield* hub.bootstrapProject({
        projectId: bootstrapProjectId,
        goal: "Bootstrapped tasks",
        createCoordinatorThread: false,
        bootstrapKey: "bootstrap-key-1",
        tasks: [
          { title: "Initial Task 1", description: "desc 1" },
          { title: "Initial Task 2", description: "desc 2" },
        ],
      });
      yield* hub.bootstrapProject({
        projectId: bootstrapProjectId,
        goal: "Bootstrapped tasks",
        createCoordinatorThread: false,
        bootstrapKey: "bootstrap-key-1",
        tasks: [
          { title: "Initial Task 1", description: "desc 1" },
          { title: "Initial Task 2", description: "desc 2" },
        ],
      });
      const createdAfterBootstrap = recorded.filter(
        (entry) =>
          entry.event === "project_hub.board.task_event" && entry.properties?.action === "created",
      ).length;
      expect(createdAfterBootstrap - createdBeforeBootstrap).toBe(2);
    }).pipe(Effect.provide(makeAnalyticsHubEnv("regression", recorded)));
  },
);
