import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CoordinatorAwarenessPublisher from "./CoordinatorAwarenessPublisher.ts";
import { COORDINATOR_FAILURE_ALERT } from "./ProjectCoordinatorRotationService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ThreadNotificationSummaryService from "./ThreadNotificationSummaryService.ts";

const ENVIRONMENT_ID = EnvironmentId.make("hub-environment");
const PROJECT_ID = ProjectId.make("hub-project");
const COORDINATOR = ThreadId.make("coordinator-thread");
const NOW = "2026-12-09T15:00:00.000Z";

function coordinatorShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: COORDINATOR,
    projectId: PROJECT_ID,
    title: "Project Coordinator",
    providerInstanceId: ProviderInstanceId.make("claude"),
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: COORDINATOR, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "server",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const makeHarness = Effect.fnUntraced(function* (suffix: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const rootDir = path.join(NodeOS.tmpdir(), `t3-hub-coord-summary-${suffix}`);
  yield* Effect.addFinalizer(() =>
    fs.remove(rootDir, { recursive: true, force: true }).pipe(Effect.ignore),
  );
  let currentShell = coordinatorShell();
  const published: Array<RelayAgentActivityState | null> = [];
  const summaryService = yield* ThreadNotificationSummaryService.make();

  const deps = Layer.mergeAll(
    ProjectHubLayer.layerTest(rootDir),
    Layer.succeed(
      ThreadNotificationSummaryService.ThreadNotificationSummaryService,
      summaryService,
    ),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === PROJECT_ID
            ? Option.some({
                id: PROJECT_ID,
                title: "T3 Code",
                workspaceRoot: rootDir,
                defaultModelSelection: null,
                scripts: [],
                createdAt: NOW,
                updatedAt: NOW,
                deletedAt: null,
              })
            : Option.none(),
        ),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getAgentAwarenessSnapshot: (threadId) =>
        Effect.succeed({
          snapshotSequence: 1,
          threads: threadId === COORDINATOR ? [currentShell] : [],
        }),
      streamDomainEvents: Stream.empty,
    }),
    Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({
      publishState: (_threadId, state) =>
        Effect.sync(() => {
          published.push(state);
        }),
      releaseState: () => Effect.succeed(true),
    }),
  );

  const layer = CoordinatorAwarenessPublisher.layer.pipe(Layer.provideMerge(deps));
  return {
    layer,
    summaryService,
    published,
    setShell: (next: OrchestrationV2ThreadShell) => {
      currentShell = next;
    },
  };
});

describe("CoordinatorAwarenessPublisher rich summaries", () => {
  it.effect(
    "propagates clipped Outbox body as detail for non-option attention items and omits redundant body",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness("outbox-detail");
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const publisher = yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher;

            yield* hub.enable({ projectId: PROJECT_ID, createCoordinatorThread: false });
            yield* config.updateExisting({
              projectId: PROJECT_ID,
              coordinatorThreadId: COORDINATOR,
            });
            const msg1 = yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "attention",
              title: "Release .33 ready",
              body: "## Summary\n\nAll **9 checks** passed on `fork/main`. Token sk-proj-1234567890abcdef1234567890 scrubbed.",
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const first = harness.published.at(-1);
            assert.isNotNull(first);
            assert.equal(first!.phase, "waiting_for_input");
            assert.equal(first!.headline, "Release .33 ready");
            assert.equal(
              first!.detail,
              "All 9 checks passed on fork/main. Token [redacted] scrubbed.",
            );
            assert.isUndefined(first!.actions);

            // Reading clears the episode, and a notice whose body duplicates its title omits detail.
            yield* outbox.markRead(PROJECT_ID, msg1.id);
            yield* publisher.reconcile;
            assert.isNull(harness.published.at(-1));

            yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "urgent",
              title: "Approve deploy",
              body: "Approve deploy",
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const second = harness.published.at(-1);
            assert.isNotNull(second);
            assert.equal(second!.headline, "Approve deploy");
            assert.isUndefined(second!.detail);
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps failure alert detail omitted and keeps silent completed turns null", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness("silent-and-failure");
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;
          const publisher = yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher;

          yield* hub.enable({ projectId: PROJECT_ID, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId: PROJECT_ID, coordinatorThreadId: COORDINATOR });
          harness.setShell(
            coordinatorShell({
              status: "completed",
              latestRunId: RunId.make("silent-timer-run"),
              latestRunCompletedAt: DateTime.makeUnsafe(NOW),
            }),
          );
          yield* publisher.reconcile;
          assert.isNull(harness.published.at(-1));

          yield* outbox.publish({
            projectId: PROJECT_ID,
            level: "urgent",
            title: "Coordinator stalled after 3 retries",
            body: "Raw internal stack trace that should not leak",
            dedupeKey: `${COORDINATOR_FAILURE_ALERT.dedupeKeyPrefix}1`,
            nowIso: NOW,
          });
          yield* publisher.reconcile;
          const failed = harness.published.at(-1);
          assert.isNotNull(failed);
          assert.equal(failed!.phase, "failed");
          assert.equal(failed!.headline, "Coordinator stalled after 3 retries");
          assert.isUndefined(failed!.detail);
        }).pipe(Effect.provide(harness.layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "surfaces explicit t3_thread_notify summary on Coordinator turns without leaking into later silent runs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness("explicit-notify");
          const run1 = RunId.make("coord-run-1");
          const run2 = RunId.make("coord-run-2");
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const publisher = yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher;

            yield* hub.enable({ projectId: PROJECT_ID, createCoordinatorThread: false });
            yield* config.updateExisting({
              projectId: PROJECT_ID,
              coordinatorThreadId: COORDINATOR,
            });
            harness.setShell(
              coordinatorShell({
                status: "running",
                activityRunStatus: "running",
                activeRunId: run1,
                latestRunId: run1,
              }),
            );
            yield* harness.summaryService.setSummary({
              threadId: COORDINATOR,
              runId: run1,
              summary: "Merged #231 and verified CI green",
            });
            yield* publisher.reconcile;
            const running = harness.published.at(-1);
            assert.equal(running?.phase, "running");
            assert.equal(running?.detail, "Merged #231 and verified CI green");

            harness.setShell(
              coordinatorShell({
                status: "completed",
                activeRunId: null,
                latestRunId: run1,
                latestRunCompletedAt: DateTime.makeUnsafe(NOW),
              }),
            );
            yield* publisher.reconcile;
            const completed = harness.published.at(-1);
            assert.equal(completed?.phase, "completed");
            assert.equal(completed?.detail, "Merged #231 and verified CI green");

            // Next silent timer turn completes without calling t3_thread_notify -> returns null.
            harness.setShell(
              coordinatorShell({
                status: "completed",
                activeRunId: null,
                latestRunId: run2,
                latestRunCompletedAt: DateTime.makeUnsafe(NOW),
              }),
            );
            yield* publisher.reconcile;
            assert.isNull(harness.published.at(-1));
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scrubs credential-bearing Outbox titles while preserving 1-tap choice actions for safe headlines",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness("outbox-headline-scrub");
          yield* Effect.gen(function* () {
            const hub = yield* ProjectHubService.ProjectHubService;
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const publisher = yield* CoordinatorAwarenessPublisher.CoordinatorAwarenessPublisher;

            yield* hub.enable({ projectId: PROJECT_ID, createCoordinatorThread: false });
            yield* config.updateExisting({
              projectId: PROJECT_ID,
              coordinatorThreadId: COORDINATOR,
            });

            // Safe choice headline retains 1-tap actions unchanged.
            const safeChoice = yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "attention",
              title: "Deploy release .33 now?",
              body: "All checks are green.",
              options: [
                { id: "yes", label: "Deploy now" },
                { id: "no", label: "Hold" },
              ],
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const safeState = harness.published.at(-1);
            assert.equal(safeState?.phase, "waiting_for_input");
            assert.equal(safeState?.headline, "Deploy release .33 now?");
            assert.deepEqual(safeState?.actions, [
              { id: "yes", label: "Deploy now" },
              { id: "no", label: "Hold" },
            ]);
            assert.equal(safeState?.actionTarget?.outboxId, safeChoice.id);

            // Clear episode before publishing credential-bearing headline.
            yield* outbox.markRead(PROJECT_ID, safeChoice.id);
            yield* publisher.reconcile;

            const leakyNotice = yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "attention",
              title:
                "Token ghp_abcdefghijklmnopqrstuvwxyz123456 expired on /pair#token=abcdef123456",
              body: "Rotate in settings.",
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const scrubbedAttention = harness.published.at(-1);
            assert.equal(
              scrubbedAttention?.headline,
              "Token [redacted] expired on /pair#token=[redacted]",
            );
            assert.notInclude(scrubbedAttention?.headline ?? "", "ghp_");
            assert.notInclude(scrubbedAttention?.headline ?? "", "abcdef123456");

            yield* outbox.markRead(PROJECT_ID, leakyNotice.id);
            yield* publisher.reconcile;

            const leakyChoice = yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "attention",
              title: 'Rotate password="my-secret-value" and Bearer `secret12345678`?',
              body: "Confirm in the Outbox.",
              options: [
                { id: "yes", label: "Rotate" },
                { id: "no", label: "Skip" },
              ],
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const scrubbedChoice = harness.published.at(-1);
            assert.equal(
              scrubbedChoice?.headline,
              "Rotate password=[redacted] and Bearer [redacted]?",
            );
            assert.isUndefined(scrubbedChoice?.actions);
            assert.isUndefined(scrubbedChoice?.actionTarget);
            assert.notInclude(scrubbedChoice?.headline ?? "", "my-secret-value");
            assert.notInclude(scrubbedChoice?.headline ?? "", "secret12345678");

            yield* outbox.markRead(PROJECT_ID, leakyChoice.id);
            yield* publisher.reconcile;

            yield* outbox.publish({
              projectId: PROJECT_ID,
              level: "urgent",
              title: "Coordinator failed with Bearer secret12345678",
              body: "Internal failure",
              dedupeKey: `${COORDINATOR_FAILURE_ALERT.dedupeKeyPrefix}2`,
              nowIso: NOW,
            });
            yield* publisher.reconcile;
            const scrubbedFailure = harness.published.at(-1);
            assert.equal(scrubbedFailure?.phase, "failed");
            assert.equal(scrubbedFailure?.headline, "Coordinator failed with Bearer [redacted]");
            assert.notInclude(scrubbedFailure?.headline ?? "", "secret12345678");
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
