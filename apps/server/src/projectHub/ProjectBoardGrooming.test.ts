import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import {
  boardGroomingSuggestionToAction,
  PROJECT_BOARD_GROOMING_MAX_ACTIONS,
  PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH,
  PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS,
  ProjectHubBoardGroomApplyInput,
  type ProjectBoardTask,
} from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import {
  BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY,
  BOARD_GROOMING_DREAM_PROPOSED_LABEL,
  BOARD_GROOMING_MAX_FUZZY_DISTINCT_LABELS,
  detectBoardGrooming,
} from "./ProjectBoardGrooming.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectDreamService from "./ProjectDreamService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import { isoFromEpochMs } from "./projectHubUtils.ts";

const PROJECT_ID = ProjectId.make("proj-groom");
const CHANNEL_ID = "chan-general";
const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const DAY_MS = 86_400_000;

function makeTask(
  overrides: Partial<ProjectBoardTask> & { readonly id: string; readonly seq: number },
): ProjectBoardTask {
  const iso = isoFromEpochMs(NOW_MS);
  return {
    projectId: PROJECT_ID,
    channelId: CHANNEL_ID,
    title: `Task #${overrides.seq}`,
    description: "",
    status: "ready",
    priority: 50,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    targetEnvironmentId: null,
    reviewRound: 0,
    reviewBonusRounds: 0,
    createdByThreadId: null,
    createdAt: iso,
    updatedAt: iso,
    completedAt: null,
    ...overrides,
  };
}

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-board-grooming-${suffix}`);
      return ProjectHubLayer.layerTest(rootDir);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

describe("detectBoardGrooming (pure read-only rot detection)", () => {
  it("detects stale parent tasks via dependsOn or referenced children while blocking branch-linked, in-review, claimed, and open-child parents", () => {
    const childDone1 = makeTask({
      id: "t-c1",
      seq: 10,
      status: "completed",
      completedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
      updatedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
    });
    const childDone2 = makeTask({
      id: "t-c2",
      seq: 11,
      status: "completed",
      completedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
      updatedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
    });
    const childOpen = makeTask({
      id: "t-c3",
      seq: 12,
      status: "ready",
    });
    const childClaimed = makeTask({
      id: "t-c4",
      seq: 13,
      status: "claimed",
      claimedByThreadId: ThreadId.make("thread-worker-child"),
    });

    const parentByDepsAndCue = makeTask({
      id: "t-parent-deps",
      seq: 52,
      title: "Epic: Board hygiene",
      status: "ready",
      dependsOn: [childDone1.id, childDone2.id],
    });
    const parentByChecklist = makeTask({
      id: "t-parent-checklist",
      seq: 53,
      title: "Rollout checklist",
      description: "- [ ] #10\n- [x] task:#11\nSee PR #999 for background",
      status: "ready",
    });
    const parentImplicitMultiDepStale = makeTask({
      id: "t-parent-implicit",
      seq: 54,
      title: "Ship release bundle",
      status: "ready",
      dependsOn: [childDone1.id, childDone2.id],
      updatedAt: isoFromEpochMs(NOW_MS - 2 * DAY_MS),
    });
    const parentWithOpenChild = makeTask({
      id: "t-parent-open-child",
      seq: 55,
      title: "Epic: Still in progress",
      description: "Subtasks: #10, #12",
      status: "ready",
    });
    // Regression for P1 #2: completed formal dependsOn (#10) PLUS description reference to claimed #13.
    const parentWithCompletedDepAndClaimedRefChild = makeTask({
      id: "t-parent-mixed-open-ref",
      seq: 58,
      title: "Epic: Mixed children",
      description: "Subtasks: #10, #13",
      status: "ready",
      dependsOn: [childDone1.id],
    });
    // Both formal dependsOn (#10) and description ref (#11) completed -> BOTH included in preconditions.
    const parentWithCombinedCompletedChildren = makeTask({
      id: "t-parent-combined-done",
      seq: 59,
      title: "Epic: Combined completed",
      description: "Subtasks: #10, #11",
      status: "ready",
      dependsOn: [childDone1.id],
    });
    const claimedParent = makeTask({
      id: "t-parent-claimed",
      seq: 56,
      title: "Epic: Actively worked",
      status: "claimed",
      claimedByThreadId: ThreadId.make("thread-worker"),
      dependsOn: [childDone1.id, childDone2.id],
    });
    // Regression for P1 #1: linkedBranch parent must NEVER close directly via grooming.
    const branchLinkedParent = makeTask({
      id: "t-parent-branch",
      seq: 60,
      title: "Epic: Has branch delivery",
      status: "ready",
      linkedBranch: "t3/feat-epic-branch",
      dependsOn: [childDone1.id, childDone2.id],
    });
    const inReviewParent = makeTask({
      id: "t-parent-review",
      seq: 61,
      title: "Epic: Under review",
      status: "ready",
      review: {
        deliveryId: "deliv-1",
        branch: "t3/feat-review",
        headSha: "abc1234",
        deliveredAt: isoFromEpochMs(NOW_MS - DAY_MS),
      },
      dependsOn: [childDone1.id, childDone2.id],
    });
    const freshDownstream = makeTask({
      id: "t-downstream",
      seq: 57,
      title: "Deploy after build",
      status: "ready",
      dependsOn: [childDone1.id],
      updatedAt: isoFromEpochMs(NOW_MS - 60_000),
    });

    const tasks = [
      childDone1,
      childDone2,
      childOpen,
      childClaimed,
      parentByDepsAndCue,
      parentByChecklist,
      parentImplicitMultiDepStale,
      parentWithOpenChild,
      parentWithCompletedDepAndClaimedRefChild,
      parentWithCombinedCompletedChildren,
      claimedParent,
      branchLinkedParent,
      inReviewParent,
      freshDownstream,
    ];
    const snapshotBefore = JSON.stringify(tasks);
    const report = detectBoardGrooming({ projectId: PROJECT_ID, tasks, nowMs: NOW_MS });

    expect(JSON.stringify(tasks)).toBe(snapshotBefore);
    const closeParents = report.suggestions.filter((s) => s.category === "close_stale_parent");
    expect(closeParents.map((s) => s.taskSeq)).toEqual([52, 53, 54, 59]);
    expect(closeParents[0]?.completedChildSeqs).toEqual([10, 11]);
    expect(closeParents[1]?.completedChildSeqs).toEqual([10, 11]);
    expect(closeParents[2]?.expectedCompletedTaskIds).toEqual(["t-c1", "t-c2"]);
    expect(closeParents[3]?.completedChildSeqs).toEqual([10, 11]);
    expect(closeParents[3]?.expectedCompletedTaskIds).toEqual(["t-c1", "t-c2"]);
  });

  it("detects exact case/separator variants and bounded fuzzy typos while excluding claimed/in-review tasks and distinct short scoped labels", () => {
    const tasks = [
      makeTask({
        id: "t-1",
        seq: 1,
        labels: [
          "bug",
          "area=web",
          "area=api",
          "area=frontend",
          "front-end",
          "dreaming",
          "ui",
          "phase-1",
        ],
      }),
      makeTask({
        id: "t-2",
        seq: 2,
        labels: [
          "bug",
          "area=web",
          "area=api",
          "area=frontend",
          "front-end",
          "dreaming",
          "ux",
          "phase-2",
        ],
      }),
      makeTask({
        id: "t-3",
        seq: 3,
        labels: ["bug", "area=web", "area=api", "area=frontend", "dreaming", "p=1"],
      }),
      makeTask({
        id: "t-9",
        seq: 9,
        labels: ["bug", "dreaming"],
      }),
      makeTask({
        id: "t-4",
        seq: 4,
        labels: ["Bug", "Area=Web", "area=app", "area=ios", "front_end", "dreamign", "p=2"],
      }),
      makeTask({
        id: "t-5",
        seq: 5,
        labels: ["Bug", "area=frontned", "area=frontnd", "area=frontends", "area=frontemd"],
      }),
      // Claimed & in-review tasks must NEVER be targeted for label merge mutations.
      makeTask({
        id: "t-claimed",
        seq: 6,
        status: "claimed",
        claimedByThreadId: ThreadId.make("thread-worker"),
        labels: ["Bug", "dreamign"],
      }),
      makeTask({
        id: "t-in-review",
        seq: 7,
        status: "ready",
        review: {
          deliveryId: "deliv-2",
          branch: "t3/review-labels",
          headSha: "1234567",
          deliveredAt: isoFromEpochMs(NOW_MS - DAY_MS),
        },
        labels: ["Bug"],
      }),
      // Completed tasks should not be targeted for label merge mutations.
      makeTask({ id: "t-8", seq: 8, status: "completed", labels: ["LEGACY"] }),
    ];

    const report = detectBoardGrooming({ projectId: PROJECT_ID, tasks, nowMs: NOW_MS });
    const merges = report.suggestions.filter((s) => s.category === "merge_duplicate_label");
    expect(
      merges.map((m) => ({
        from: m.fromLabel,
        to: m.toLabel,
        matchKind: m.matchKind,
        seqs: m.tasks.map((t) => t.seq),
      })),
    ).toEqual([
      { from: "area=frontemd", to: "area=frontend", matchKind: "fuzzy", seqs: [5] },
      { from: "area=frontends", to: "area=frontend", matchKind: "fuzzy", seqs: [5] },
      { from: "area=frontnd", to: "area=frontend", matchKind: "fuzzy", seqs: [5] },
      { from: "area=frontned", to: "area=frontend", matchKind: "fuzzy", seqs: [5] },
      { from: "Area=Web", to: "area=web", matchKind: "exact", seqs: [4] },
      { from: "Bug", to: "bug", matchKind: "exact", seqs: [4, 5] },
      { from: "dreamign", to: "dreaming", matchKind: "fuzzy", seqs: [4] },
      { from: "front_end", to: "front-end", matchKind: "exact", seqs: [4] },
    ]);
  });

  it("keeps exact duplicate detection O(L) and skips fuzzy typo scanning past the distinct-label cap", () => {
    const tasks: Array<ProjectBoardTask> = [];
    for (let i = 1; i <= BOARD_GROOMING_MAX_FUZZY_DISTINCT_LABELS + 20; i += 1) {
      tasks.push(
        makeTask({
          id: `t-lbl-${i}`,
          seq: i,
          labels: [`distinct-label-${String(i).padStart(4, "0")}`],
        }),
      );
    }
    tasks.push(
      makeTask({ id: "t-exact-1", seq: 500, labels: ["feature-alpha", "observability"] }),
      makeTask({ id: "t-exact-2", seq: 501, labels: ["feature-alpha", "observability"] }),
      makeTask({ id: "t-exact-3", seq: 502, labels: ["Feature_Alpha", "observabilty"] }),
    );

    const report = detectBoardGrooming({ projectId: PROJECT_ID, tasks, nowMs: NOW_MS });
    const merges = report.suggestions.filter((s) => s.category === "merge_duplicate_label");
    expect(
      merges.map((m) => ({ from: m.fromLabel, to: m.toLabel, matchKind: m.matchKind })),
    ).toEqual([{ from: "Feature_Alpha", to: "feature-alpha", matchKind: "exact" }]);
  });

  it("detects stale waiting and stale high-priority anomalies while respecting readiness and blocked/dependency semantics", () => {
    const blockerOpen = makeTask({ id: "t-blocker", seq: 1, status: "ready" });
    const blockerCanceled = makeTask({ id: "t-blocker-canceled", seq: 10, status: "canceled" });
    const blockerFailed = makeTask({ id: "t-blocker-failed", seq: 11, status: "failed" });
    const blockerCompleted = makeTask({ id: "t-blocker-done", seq: 12, status: "completed" });
    const staleDreamWaiting = makeTask({
      id: "t-dream-stale",
      seq: 2,
      status: "waiting",
      priority: 900,
      labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      updatedAt: isoFromEpochMs(NOW_MS - 9 * DAY_MS),
    });
    const freshDreamWaiting = makeTask({
      id: "t-dream-fresh",
      seq: 3,
      status: "waiting",
      priority: 900,
      labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      updatedAt: isoFromEpochMs(NOW_MS - 3 * DAY_MS),
    });
    const blockedWaitingOld = makeTask({
      id: "t-waiting-blocked",
      seq: 4,
      status: "waiting",
      dependsOn: [blockerOpen.id],
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const canceledDepWaitingOld = makeTask({
      id: "t-waiting-canceled-dep",
      seq: 13,
      status: "waiting",
      dependsOn: [blockerCanceled.id],
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const failedDepWaitingOld = makeTask({
      id: "t-waiting-failed-dep",
      seq: 14,
      status: "waiting",
      dependsOn: [blockerFailed.id],
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const staleUnblockedWaiting = makeTask({
      id: "t-waiting-stale",
      seq: 5,
      status: "waiting",
      dependsOn: [blockerCompleted.id],
      updatedAt: isoFromEpochMs(NOW_MS - 16 * DAY_MS),
    });
    const staleUrgent = makeTask({
      id: "t-urgent-stale",
      seq: 6,
      status: "ready",
      priority: 2,
      updatedAt: isoFromEpochMs(NOW_MS - 18 * DAY_MS),
    });
    const staleBlockedUrgent = makeTask({
      id: "t-urgent-blocked",
      seq: 15,
      status: "blocked",
      priority: 1,
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const staleUrgentWithOpenDep = makeTask({
      id: "t-urgent-open-dep",
      seq: 16,
      status: "ready",
      priority: 1,
      dependsOn: [blockerOpen.id],
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });
    const recentUrgent = makeTask({
      id: "t-urgent-fresh",
      seq: 7,
      status: "ready",
      priority: 2,
      updatedAt: isoFromEpochMs(NOW_MS - 4 * DAY_MS),
    });
    const staleNormal = makeTask({
      id: "t-normal-stale",
      seq: 8,
      status: "ready",
      priority: 50,
      updatedAt: isoFromEpochMs(NOW_MS - 30 * DAY_MS),
    });
    const staleClaimedUrgent = makeTask({
      id: "t-claimed-urgent",
      seq: 9,
      status: "claimed",
      priority: 1,
      claimedByThreadId: ThreadId.make("thread-worker"),
      updatedAt: isoFromEpochMs(NOW_MS - 20 * DAY_MS),
    });

    const report = detectBoardGrooming({
      projectId: PROJECT_ID,
      tasks: [
        blockerOpen,
        blockerCanceled,
        blockerFailed,
        blockerCompleted,
        staleDreamWaiting,
        freshDreamWaiting,
        blockedWaitingOld,
        canceledDepWaitingOld,
        failedDepWaitingOld,
        staleUnblockedWaiting,
        staleUrgent,
        staleBlockedUrgent,
        staleUrgentWithOpenDep,
        recentUrgent,
        staleNormal,
        staleClaimedUrgent,
      ],
      nowMs: NOW_MS,
    });

    const archived = report.suggestions.filter((s) => s.category === "archive_stale_waiting");
    expect(archived.map((s) => ({ seq: s.taskSeq, isDream: s.isDreamProposed }))).toEqual([
      { seq: 2, isDream: true },
      { seq: 5, isDream: false },
    ]);

    const reprio = report.suggestions.filter((s) => s.category === "reprioritize_stale");
    expect(reprio.map((s) => ({ seq: s.taskSeq, from: s.fromPriority, to: s.toPriority }))).toEqual(
      [{ seq: 6, from: 2, to: BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY }],
    );
  });

  it("enforces bounded wire schema limits on ProjectHubBoardGroomApplyInput", () => {
    const decode = Schema.decodeUnknownSync(ProjectHubBoardGroomApplyInput);
    const nowIso = isoFromEpochMs(NOW_MS);

    expect(() =>
      decode({
        projectId: PROJECT_ID,
        actions: Array.from({ length: PROJECT_BOARD_GROOMING_MAX_ACTIONS + 1 }, (_, i) => ({
          suggestionId: `archive_stale_waiting:t-${i}`,
          category: "archive_stale_waiting",
          taskId: `t-${i}`,
          targetStatus: "canceled",
          expectedUpdatedAt: nowIso,
        })),
      }),
    ).toThrow();

    expect(() =>
      decode({
        projectId: PROJECT_ID,
        actions: [
          {
            suggestionId: "close_stale_parent:t-1",
            category: "close_stale_parent",
            taskId: "t-1",
            expectedStatus: "ready",
            expectedUpdatedAt: nowIso,
            expectedCompletedTaskIds: Array.from(
              { length: PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS + 1 },
              (_, i) => `child-${i}`,
            ),
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      decode({
        projectId: PROJECT_ID,
        actions: [
          {
            suggestionId: "merge_duplicate_label:long",
            category: "merge_duplicate_label",
            fromLabel: "a".repeat(PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH + 1),
            toLabel: "bug",
            tasks: [{ taskId: "t-1", expectedUpdatedAt: nowIso }],
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      decode({
        projectId: PROJECT_ID,
        actions: [
          {
            suggestionId: "reprioritize_stale:t-1",
            category: "reprioritize_stale",
            taskId: "t-1",
            expectedStatus: "ready",
            expectedPriority: 1,
            toPriority: 1001,
            expectedUpdatedAt: nowIso,
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      decode({
        projectId: PROJECT_ID,
        actions: [
          {
            suggestionId: "archive_stale_waiting:t-1",
            category: "archive_stale_waiting",
            taskId: "t-1",
            targetStatus: "ready",
            expectedUpdatedAt: nowIso,
          },
        ],
      }),
    ).toThrow();
  });
});

describe("ProjectBoardGrooming service integration", () => {
  it("declares read scope for preview and operate scope for apply", () => {
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubBoardGroomPreview]).toBe(
      AuthOrchestrationReadScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.projectHubBoardGroomApply]).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectHubBoardGroomPreview)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectHubBoardGroomApply)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it.effect(
    "records passive rot diagnostics during Dreaming without mutating Board tasks, surfaces summary on snapshot, and applies only checked valid actions transactionally",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const dreams = yield* ProjectDreamService.ProjectDreamService;
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;

        const projectId = ProjectId.make("proj-groom-integration");
        yield* hub.enable({
          projectId,
          goal: "Keep Board clean",
          coordinatorModelSelection: null,
          dreamConfig: { modelSelection: null },
          createCoordinatorThread: false,
        });
        yield* hub.updateConfig({ projectId, coordinatorModelSelection: null });

        // 1. Stale parent task with completed child + waiting downstream dependent.
        const child = yield* board.createTask({
          projectId,
          title: "Child implementation",
          labels: ["bug"],
        });
        yield* board.completeTask({ projectId, taskId: child.id, force: true });

        const parent = yield* board.createTask({
          projectId,
          title: "Epic: Finish hygiene",
          dependsOn: [child.id],
          labels: ["bug"],
        });
        const downstream = yield* board.createTask({
          projectId,
          title: "Announce release",
          dependsOn: [parent.id],
          labels: ["bug"],
        });
        expect(downstream.status).toBe("waiting");

        // 2. Case-variant label + stale urgent priority on the same task.
        const staleUrgentVariant = yield* board.createTask({
          projectId,
          title: "Legacy alert",
          priority: 1,
          labels: ["Bug"],
        });

        // 3. Stale dream-proposed waiting task (will be modified concurrently before apply).
        const staleDreamTask = yield* board.createTask({
          projectId,
          title: "Old dream proposal",
          priority: 900,
          labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
          initialStatus: "waiting",
        });

        // Backdate timestamps to trigger stale detection.
        const oldUrgentIso = isoFromEpochMs(NOW_MS - 16 * DAY_MS);
        const oldDreamIso = isoFromEpochMs(NOW_MS - 10 * DAY_MS);
        yield* db.sql`
          UPDATE hub_tasks SET updated_at = ${oldUrgentIso}
          WHERE project_id = ${projectId} AND id = ${staleUrgentVariant.id}
        `;
        yield* db.sql`
          UPDATE hub_tasks SET updated_at = ${oldDreamIso}
          WHERE project_id = ${projectId} AND id = ${staleDreamTask.id}
        `;

        // Snapshot exposes lightweight summary without extra RPCs.
        const initialSnapshot = yield* hub.getSnapshot(projectId);
        expect(initialSnapshot.boardGroomingSummary?.suggestionCount).toBe(4);

        // Passive Dreaming records boardRotCount in diagnostics and NEVER mutates the Board.
        const dreamRun = yield* dreams.triggerDream({ projectId, trigger: "manual" });
        expect(dreamRun.diagnostics?.boardRotCount).toBe(4);
        expect(dreamRun.diagnostics?.boardGroomingSummary?.suggestionCount).toBe(4);

        const listedDreams = yield* dreams.listRuns(projectId, 5);
        expect(listedDreams[0]?.diagnostics?.boardRotCount).toBe(4);

        const tasksAfterDream = yield* board.listTasks(projectId);
        expect(tasksAfterDream.find((t) => t.id === parent.id)?.status).toBe("ready");
        expect(tasksAfterDream.find((t) => t.id === staleUrgentVariant.id)?.labels).toEqual([
          "Bug",
        ]);
        expect(tasksAfterDream.find((t) => t.id === staleUrgentVariant.id)?.priority).toBe(1);
        expect(tasksAfterDream.find((t) => t.id === staleDreamTask.id)?.status).toBe("waiting");

        // Preview returns all 4 suggestions read-only.
        const preview = yield* hub.previewBoardGrooming(projectId);
        expect(preview.suggestionCount).toBe(4);
        const closeParentSuggestion = preview.suggestions.find(
          (s) => s.category === "close_stale_parent",
        )!;
        const mergeLabelSuggestion = preview.suggestions.find(
          (s) => s.category === "merge_duplicate_label",
        )!;
        const reprioSuggestion = preview.suggestions.find(
          (s) => s.category === "reprioritize_stale",
        )!;
        const staleWaitingSuggestion = preview.suggestions.find(
          (s) => s.category === "archive_stale_waiting",
        )!;

        // Subscribe to board change signals before mutating; the concurrent edit below proves
        // the subscription is live before applyBoardGrooming runs.
        const subscriptionLive = yield* Deferred.make<void>();
        const boardChangesFiber = yield* configService.changes.pipe(
          Stream.filter((signal) => signal.projectId === projectId && signal.area === "board"),
          Stream.tap(() => Deferred.succeed(subscriptionLive, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.setTime(NOW_MS + 60_000);
        yield* board.updateTask({
          projectId,
          taskId: staleDreamTask.id,
          title: "Old dream proposal (edited by user)",
          force: true,
        });
        yield* Deferred.await(subscriptionLive);

        // Apply all 4 suggestions:
        // - close_stale_parent applies & unblocks downstream
        // - merge_duplicate_label + reprioritize_stale BOTH apply on staleUrgentVariant
        // - stale archive_stale_waiting is skipped safely without corrupting the concurrent edit
        const applyResult = yield* hub.applyBoardGrooming({
          projectId,
          actions: [
            boardGroomingSuggestionToAction(closeParentSuggestion),
            boardGroomingSuggestionToAction(mergeLabelSuggestion),
            boardGroomingSuggestionToAction(reprioSuggestion),
            boardGroomingSuggestionToAction(staleWaitingSuggestion),
          ],
        });

        expect(applyResult.appliedCount).toBe(3);
        expect(applyResult.skippedCount).toBe(1);
        expect(applyResult.skipped[0]?.suggestionId).toBe(staleWaitingSuggestion.id);

        const boardChanges = Array.from(yield* Fiber.join(boardChangesFiber));
        expect(boardChanges).toHaveLength(2);

        const tasksAfterApply = yield* board.listTasks(projectId);
        const updatedParent = tasksAfterApply.find((t) => t.id === parent.id)!;
        const updatedDownstream = tasksAfterApply.find((t) => t.id === downstream.id)!;
        const updatedUrgent = tasksAfterApply.find((t) => t.id === staleUrgentVariant.id)!;
        const updatedDream = tasksAfterApply.find((t) => t.id === staleDreamTask.id)!;

        expect(updatedParent.status).toBe("completed");
        expect(updatedParent.completedAt).not.toBeNull();
        expect(updatedDownstream.status).toBe("ready");
        expect(updatedUrgent.labels).toEqual(["bug"]);
        expect(updatedUrgent.priority).toBe(BOARD_GROOMING_DEFAULT_REPRIORITIZE_PRIORITY);
        expect(updatedDream.status).toBe("waiting");
        expect(updatedDream.title).toBe("Old dream proposal (edited by user)");

        // Snapshot summary drops to 0 now that all remaining rot is resolved (staleDreamTask was just edited).
        const finalSnapshot = yield* hub.getSnapshot(projectId);
        expect(finalSnapshot.boardGroomingSummary?.suggestionCount).toBe(0);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("integration"))),
  );

  it.effect(
    "enforces branch-review, open-child, claimed/in-review, dependency, staleness, and live in-tx invariants on direct applyGrooming",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;

        const projectId = ProjectId.make("proj-groom-guards");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        // 1. P1 #1: Parent with linkedBranch + completed child + waiting dependent.
        const childDone = yield* board.createTask({ projectId, title: "Done child #1" });
        yield* board.completeTask({ projectId, taskId: childDone.id, force: true });

        const branchParent = yield* board.createTask({
          projectId,
          title: "Epic: Branch linked parent",
          dependsOn: [childDone.id],
        });
        const branchParentUpdated = yield* board.updateTask({
          projectId,
          taskId: branchParent.id,
          linkedBranch: "t3/epic-review-required",
          force: true,
        });
        const branchDependent = yield* board.createTask({
          projectId,
          title: "Waiting on branch parent",
          dependsOn: [branchParent.id],
        });

        // 2. P1 #2: Parent with completed formal dep (#1) + claimed description-referenced child (#4).
        const claimedChild = yield* board.createTask({
          projectId,
          title: "Claimed subtask",
          labels: ["Bug"],
        });
        const claimedRes = yield* board.claimTask({
          projectId,
          taskId: claimedChild.id,
          claimedByThreadId: ThreadId.make("thread-worker-guard"),
        });
        expect(claimedRes).not.toBeNull();
        const claimedTask = claimedRes!.task;

        const mixedParent = yield* board.createTask({
          projectId,
          title: "Epic: Mixed children",
          description: `Subtasks: #${childDone.seq}, #${claimedChild.seq}`,
          dependsOn: [childDone.id],
        });

        // 3. P2 #3 & #5: Duplicate reprioritize_stale on same task + fresh urgent task + waiting task whose dep reopens.
        const staleUrgent = yield* board.createTask({
          projectId,
          title: "Stale urgent task",
          priority: 1,
        });
        const freshUrgent = yield* board.createTask({
          projectId,
          title: "Fresh urgent task",
          priority: 1,
        });
        const prereq = yield* board.createTask({ projectId, title: "Prereq for waiting" });
        yield* board.completeTask({ projectId, taskId: prereq.id, force: true });
        const staleWaitingWithDep = yield* board.createTask({
          projectId,
          title: "Stale waiting with dep",
          initialStatus: "waiting",
          dependsOn: [prereq.id],
        });
        const canonicalLabelTask = yield* board.createTask({
          projectId,
          title: "Canonical label holder",
          labels: ["bug", "area=api"],
        });
        const distinctScopedTask = yield* board.createTask({
          projectId,
          title: "Distinct short scoped label",
          labels: ["area=app"],
        });

        const oldIso = isoFromEpochMs(NOW_MS - 18 * DAY_MS);
        yield* db.sql`
          UPDATE hub_tasks SET updated_at = ${oldIso}
          WHERE project_id = ${projectId} AND id IN (${staleUrgent.id}, ${staleWaitingWithDep.id})
        `;

        // Preview must NOT include branchParent, mixedParent, claimedTask label merge, or area=app->area=api.
        const preview = yield* hub.previewBoardGrooming(projectId);
        expect(
          preview.suggestions.some(
            (s) => s.category === "close_stale_parent" && s.taskId === branchParent.id,
          ),
        ).toBe(false);
        expect(
          preview.suggestions.some(
            (s) => s.category === "close_stale_parent" && s.taskId === mixedParent.id,
          ),
        ).toBe(false);
        expect(preview.suggestions.some((s) => s.category === "merge_duplicate_label")).toBe(false);
        const staleWaitingSuggestion = preview.suggestions.find(
          (s) => s.category === "archive_stale_waiting" && s.taskId === staleWaitingWithDep.id,
        )!;
        expect(staleWaitingSuggestion).toBeDefined();

        // Reopen prereq AFTER preview, before apply!
        yield* board.updateTask({
          projectId,
          taskId: prereq.id,
          status: "ready",
          force: true,
        });

        const result = yield* hub.applyBoardGrooming({
          projectId,
          actions: [
            // Direct apply against branch-linked parent -> must skip!
            {
              suggestionId: "direct-branch-parent",
              category: "close_stale_parent",
              taskId: branchParent.id,
              expectedStatus: "ready",
              expectedUpdatedAt: branchParentUpdated.updatedAt,
              expectedCompletedTaskIds: [childDone.id],
            },
            // Direct apply against mixed parent omitting claimed referenced child -> must skip!
            {
              suggestionId: "direct-mixed-parent",
              category: "close_stale_parent",
              taskId: mixedParent.id,
              expectedStatus: "ready",
              expectedUpdatedAt: mixedParent.updatedAt,
              expectedCompletedTaskIds: [childDone.id],
            },
            // Direct apply against non-parent task with unrelated completed child -> must skip!
            {
              suggestionId: "direct-non-parent",
              category: "close_stale_parent",
              taskId: canonicalLabelTask.id,
              expectedStatus: "ready",
              expectedUpdatedAt: canonicalLabelTask.updatedAt,
              expectedCompletedTaskIds: [childDone.id],
            },
            // Direct apply label merge against claimed task -> must skip!
            {
              suggestionId: "direct-claimed-label",
              category: "merge_duplicate_label",
              fromLabel: "Bug",
              toLabel: "bug",
              tasks: [{ taskId: claimedTask.id, expectedUpdatedAt: claimedTask.updatedAt }],
            },
            // Direct apply distinct short scoped label merge (area=app -> area=api) -> must skip!
            {
              suggestionId: "direct-distinct-scoped",
              category: "merge_duplicate_label",
              fromLabel: "area=app",
              toLabel: "area=api",
              tasks: [
                {
                  taskId: distinctScopedTask.id,
                  expectedUpdatedAt: distinctScopedTask.updatedAt,
                },
              ],
            },
            // Direct apply archive_stale_waiting after prereq was reopened -> must skip!
            boardGroomingSuggestionToAction(staleWaitingSuggestion),
            // Direct apply reprioritize_stale on fresh urgent task -> must skip!
            {
              suggestionId: "direct-fresh-urgent",
              category: "reprioritize_stale",
              taskId: freshUrgent.id,
              expectedStatus: "ready",
              expectedPriority: 1,
              toPriority: 50,
              expectedUpdatedAt: freshUrgent.updatedAt,
            },
            // Two reprioritize_stale actions targeting the SAME stale task:
            // first applies (1 -> 50), second MUST skip (live in-tx priority is 50 !== 1)!
            {
              suggestionId: "reprio-first",
              category: "reprioritize_stale",
              taskId: staleUrgent.id,
              expectedStatus: "ready",
              expectedPriority: 1,
              toPriority: 50,
              expectedUpdatedAt: oldIso,
            },
            {
              suggestionId: "reprio-second",
              category: "reprioritize_stale",
              taskId: staleUrgent.id,
              expectedStatus: "ready",
              expectedPriority: 1,
              toPriority: 60,
              expectedUpdatedAt: oldIso,
            },
          ],
        });

        expect(result.appliedSuggestionIds).toEqual(["reprio-first"]);
        expect(result.appliedCount).toBe(1);
        expect(result.skippedCount).toBe(8);
        expect(result.skipped.map((item) => item.suggestionId)).toEqual(
          expect.arrayContaining([
            "direct-branch-parent",
            "direct-mixed-parent",
            "direct-non-parent",
            "direct-claimed-label",
            "direct-distinct-scoped",
            staleWaitingSuggestion.id,
            "direct-fresh-urgent",
            "reprio-second",
          ]),
        );

        const afterTasks = yield* board.listTasks(projectId);
        expect(afterTasks.find((t) => t.id === branchParent.id)?.status).toBe("ready");
        expect(afterTasks.find((t) => t.id === branchDependent.id)?.status).toBe("waiting");
        expect(afterTasks.find((t) => t.id === mixedParent.id)?.status).toBe("ready");
        expect(afterTasks.find((t) => t.id === claimedTask.id)?.labels).toEqual(["Bug"]);
        expect(afterTasks.find((t) => t.id === distinctScopedTask.id)?.labels).toEqual([
          "area=app",
        ]);
        expect(afterTasks.find((t) => t.id === staleWaitingWithDep.id)?.status).toBe("waiting");
        expect(afterTasks.find((t) => t.id === freshUrgent.id)?.priority).toBe(1);
        expect(afterTasks.find((t) => t.id === staleUrgent.id)?.priority).toBe(50);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("guards"))),
  );

  it.effect("applies only checked suggestions and leaves unchecked ones untouched", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const hub = yield* ProjectHubService.ProjectHubService;
      const board = yield* ProjectBoardService.ProjectBoardService;

      const projectId = ProjectId.make("proj-groom-selective");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const t1 = yield* board.createTask({ projectId, title: "Canonical", labels: ["bug"] });
      const t2 = yield* board.createTask({ projectId, title: "Variant", labels: ["Bug"] });
      const t3 = yield* board.createTask({
        projectId,
        title: "Stale waiting",
        initialStatus: "waiting",
        labels: [BOARD_GROOMING_DREAM_PROPOSED_LABEL],
      });
      yield* db.sql`
        UPDATE hub_tasks SET updated_at = ${isoFromEpochMs(NOW_MS - 10 * DAY_MS)}
        WHERE project_id = ${projectId} AND id = ${t3.id}
      `;

      const preview = yield* hub.previewBoardGrooming(projectId);
      expect(preview.suggestionCount).toBe(2);
      const onlyMerge = preview.suggestions.find((s) => s.category === "merge_duplicate_label")!;

      const applied = yield* hub.applyBoardGrooming({
        projectId,
        actions: [boardGroomingSuggestionToAction(onlyMerge)],
      });
      expect(applied.appliedCount).toBe(1);
      expect(applied.skippedCount).toBe(0);

      const tasks = yield* board.listTasks(projectId);
      expect(tasks.find((t) => t.id === t1.id)?.labels).toEqual(["bug"]);
      expect(tasks.find((t) => t.id === t2.id)?.labels).toEqual(["bug"]);
      expect(tasks.find((t) => t.id === t3.id)?.status).toBe("waiting");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("selective"))),
  );

  it.effect(
    "blocks implicit parents with open #seq refs, enforces apply precedence & canonical label direction, bounds 128-char label IDs, and caps fuzzy scan on total distinct labels",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const db = yield* ProjectHubDb.ProjectHubDb;
        const hub = yield* ProjectHubService.ProjectHubService;
        const board = yield* ProjectBoardService.ProjectBoardService;

        const projectId = ProjectId.make("proj-groom-r2");
        yield* hub.enable({ projectId, createCoordinatorThread: false });

        const oldIso = isoFromEpochMs(NOW_MS - 20 * DAY_MS);
        const done1 = yield* board.createTask({ projectId, title: "Dep 1" });
        const done2 = yield* board.createTask({ projectId, title: "Dep 2" });
        const open3 = yield* board.createTask({ projectId, title: "Still open #3" });
        yield* board.completeTask({ projectId, taskId: done1.id, force: true });
        yield* board.completeTask({ projectId, taskId: done2.id, force: true });

        // 1. Implicit parent (no explicit parent cue) with 2 stale completed deps + "Includes #3" open.
        const implicitParent = yield* board.createTask({
          projectId,
          title: "Ship release bundle",
          description: `Includes #${open3.seq}`,
          dependsOn: [done1.id, done2.id],
        });

        // 2. Stale waiting parent that is close-eligible: apply must NOT allow archive_stale_waiting.
        const closeableWaitingParent = yield* board.createTask({
          projectId,
          title: "Epic: Waiting parent ready to close",
          initialStatus: "waiting",
          dependsOn: [done1.id],
        });

        // 3. Exact canonical direction (Bug -> bug) & 128-char label variants producing <= 256-char ID.
        const longLower = "a".repeat(128);
        const longUpper = `A${"a".repeat(127)}`;
        const canonicalBug = yield* board.createTask({
          projectId,
          title: "Canonical bug",
          labels: ["bug", longLower],
        });
        const variantBug = yield* board.createTask({
          projectId,
          title: "Variant Bug",
          labels: ["Bug", longUpper],
        });

        yield* db.sql`
          UPDATE hub_tasks
          SET updated_at = ${oldIso}, completed_at = CASE WHEN status = 'completed' THEN ${oldIso} ELSE completed_at END
          WHERE project_id = ${projectId}
            AND id IN (${done1.id}, ${done2.id}, ${implicitParent.id}, ${closeableWaitingParent.id}, ${canonicalBug.id}, ${variantBug.id})
        `;

        const preview = yield* hub.previewBoardGrooming(projectId);
        // Implicit parent with open #3 must NOT be offered for close.
        expect(
          preview.suggestions.some(
            (s) => s.category === "close_stale_parent" && s.taskId === implicitParent.id,
          ),
        ).toBe(false);
        // 128-char case variant ID stays strictly <= 256 chars and decodes cleanly.
        const longMerge = preview.suggestions.find(
          (s) => s.category === "merge_duplicate_label" && s.fromLabel === longUpper,
        );
        expect(longMerge).toBeDefined();
        expect(longMerge!.id.length).toBeLessThanOrEqual(256);

        // Apply must reject archiving closeableWaitingParent AND reversing exact canonical direction (bug -> Bug).
        const applyRes = yield* hub.applyBoardGrooming({
          projectId,
          actions: [
            {
              suggestionId: "archive-closeable-parent",
              category: "archive_stale_waiting",
              taskId: closeableWaitingParent.id,
              targetStatus: "canceled",
              expectedUpdatedAt: oldIso,
            },
            {
              suggestionId: "reverse-exact-label",
              category: "merge_duplicate_label",
              fromLabel: "bug",
              toLabel: "Bug",
              tasks: [{ taskId: canonicalBug.id, expectedUpdatedAt: oldIso }],
            },
          ],
        });
        expect(applyRes.appliedCount).toBe(0);
        expect(applyRes.skippedCount).toBe(2);

        // 4. Fuzzy cap counts total distinct open labels BEFORE removing exact aliases (201 > 200).
        const syntheticTasks: Array<ProjectBoardTask> = [
          makeTask({ id: "cap-1", seq: 1, labels: ["exact-alias"] }),
          makeTask({ id: "cap-2", seq: 2, labels: ["Exact-Alias"] }),
          makeTask({ id: "cap-3", seq: 3, labels: ["authentication"] }),
          makeTask({ id: "cap-4", seq: 4, labels: ["authentication"] }),
          makeTask({ id: "cap-5", seq: 5, labels: ["authentiction"] }),
        ];
        for (let i = 0; i < 197; i += 1) {
          syntheticTasks.push(
            makeTask({ id: `cap-u-${i}`, seq: 10 + i, labels: [`unique-label-${i}`] }),
          );
        }
        // 201 distinct open labels total (including 1 exact alias pair) -> exact still runs, fuzzy skipped.
        const cappedReport = detectBoardGrooming({
          projectId,
          tasks: syntheticTasks,
          nowMs: NOW_MS,
        });
        expect(
          cappedReport.suggestions.some(
            (s) => s.category === "merge_duplicate_label" && s.matchKind === "exact",
          ),
        ).toBe(true);
        expect(
          cappedReport.suggestions.some(
            (s) => s.category === "merge_duplicate_label" && s.matchKind === "fuzzy",
          ),
        ).toBe(false);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(makeTestEnv("r2-regressions"))),
  );
});
