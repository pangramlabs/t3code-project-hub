import { describe, expect, it } from "@effect/vitest";
import type {
  ProjectBoardGroomingSuggestion,
  ProjectBoardTask,
} from "@t3tools/contracts/projectHub";

import {
  buildSelectedBoardGroomingActions,
  computeBoardGroomingTasksFingerprint,
  createInitialGroomingSelection,
  groupBoardGroomingSuggestions,
  reconcileGroomingSelectionOnRefresh,
  resolveBoardGroomingBadgeCount,
  selectAllBoardGroomingSuggestions,
  toggleBoardGroomingSelection,
} from "./projectHubBoardGrooming.ts";

const NOW = "2026-12-01T12:00:00.000Z";

const SAMPLE_SUGGESTIONS: ReadonlyArray<ProjectBoardGroomingSuggestion> = [
  {
    id: "reprioritize_stale:t-prio",
    category: "reprioritize_stale",
    taskId: "t-prio",
    taskSeq: 12,
    taskTitle: "Investigate flaky cache",
    currentStatus: "ready",
    fromPriority: 2,
    toPriority: 50,
    staleDays: 18,
    expectedUpdatedAt: NOW,
    reason: "High-priority (P2) task untouched for 18d; demote to normal priority (P50).",
  },
  {
    id: "close_stale_parent:t-parent",
    category: "close_stale_parent",
    taskId: "t-parent",
    taskSeq: 52,
    taskTitle: "Epic: Board hygiene",
    currentStatus: "ready",
    targetStatus: "completed",
    completedChildSeqs: [53, 54],
    expectedCompletedTaskIds: ["t-53", "t-54"],
    expectedUpdatedAt: NOW,
    reason: "All 2 child task(s) (#53, #54) are completed.",
  },
  {
    id: "merge_duplicate_label:Bug=>bug",
    category: "merge_duplicate_label",
    fromLabel: "Bug",
    toLabel: "bug",
    matchKind: "exact",
    tasks: [
      { taskId: "t-1", seq: 1, title: "Fix crash", expectedUpdatedAt: NOW },
      { taskId: "t-2", seq: 2, title: "Fix scroll", expectedUpdatedAt: NOW },
    ],
    canonicalUsageCount: 4,
    reason: 'Case or separator variant of "bug" (4 open task(s)).',
  },
  {
    id: "merge_duplicate_label:dreamign=>dreaming",
    category: "merge_duplicate_label",
    fromLabel: "dreamign",
    toLabel: "dreaming",
    matchKind: "fuzzy",
    tasks: [{ taskId: "t-3", seq: 3, title: "Dream polish", expectedUpdatedAt: NOW }],
    canonicalUsageCount: 5,
    reason: 'Near-duplicate typo of "dreaming" (5 open task(s)).',
  },
  {
    id: "archive_stale_waiting:t-wait",
    category: "archive_stale_waiting",
    taskId: "t-wait",
    taskSeq: 88,
    taskTitle: "Dream idea",
    currentStatus: "waiting",
    targetStatus: "canceled",
    staleDays: 11,
    isDreamProposed: true,
    expectedUpdatedAt: NOW,
    reason: "Dream-proposed waiting task untouched for 11d.",
  },
];

describe("projectHubBoardGrooming", () => {
  it("resolves badge count from snapshot summary with zero fallback", () => {
    expect(resolveBoardGroomingBadgeCount({ boardGroomingSummary: undefined })).toBe(0);
    expect(
      resolveBoardGroomingBadgeCount({
        boardGroomingSummary: { suggestionCount: 3, detectedAt: NOW },
      }),
    ).toBe(3);
  });

  it("groups suggestions in canonical category order and skips empty categories", () => {
    const groups = groupBoardGroomingSuggestions(SAMPLE_SUGGESTIONS);
    expect(groups.map((group) => group.category)).toEqual([
      "close_stale_parent",
      "merge_duplicate_label",
      "archive_stale_waiting",
      "reprioritize_stale",
    ]);

    const partial = groupBoardGroomingSuggestions([SAMPLE_SUGGESTIONS[2]!]);
    expect(partial.map((group) => group.category)).toEqual(["merge_duplicate_label"]);
  });

  it("leaves fuzzy label merges unchecked by default while selecting exact and high-confidence items", () => {
    const initial = createInitialGroomingSelection(SAMPLE_SUGGESTIONS);
    expect(initial).toEqual([
      "reprioritize_stale:t-prio",
      "close_stale_parent:t-parent",
      "merge_duplicate_label:Bug=>bug",
      "archive_stale_waiting:t-wait",
    ]);
    expect(initial).not.toContain("merge_duplicate_label:dreamign=>dreaming");
  });

  it("preserves user choices for still-present suggestions on preview refresh and defaults new ones", () => {
    const previousSuggestionIds = SAMPLE_SUGGESTIONS.map((item) => item.id);
    // User unchecked close_stale_parent and opted into the fuzzy merge.
    const previousSelectedIds = [
      "reprioritize_stale:t-prio",
      "merge_duplicate_label:Bug=>bug",
      "merge_duplicate_label:dreamign=>dreaming",
    ];
    const nextSuggestions: ReadonlyArray<ProjectBoardGroomingSuggestion> = [
      SAMPLE_SUGGESTIONS[1]!, // close_stale_parent (kept unchecked!)
      SAMPLE_SUGGESTIONS[2]!, // exact merge (kept checked!)
      SAMPLE_SUGGESTIONS[3]!, // fuzzy merge (kept checked!)
      {
        id: "archive_stale_waiting:t-new",
        category: "archive_stale_waiting",
        taskId: "t-new",
        taskSeq: 90,
        taskTitle: "Newly stale waiting",
        currentStatus: "waiting",
        targetStatus: "canceled",
        staleDays: 15,
        isDreamProposed: false,
        expectedUpdatedAt: NOW,
        reason: "Waiting task with no active blockers untouched for 15d.",
      },
      {
        id: "merge_duplicate_label:frontned=>frontend",
        category: "merge_duplicate_label",
        fromLabel: "frontned",
        toLabel: "frontend",
        matchKind: "fuzzy",
        tasks: [{ taskId: "t-9", seq: 9, title: "UI fix", expectedUpdatedAt: NOW }],
        canonicalUsageCount: 4,
        reason: 'Near-duplicate typo of "frontend" (4 open task(s)).',
      },
    ];

    const reconciled = reconcileGroomingSelectionOnRefresh({
      previousSelectedIds,
      previousSuggestionIds,
      nextSuggestions,
    });
    expect(reconciled).toEqual([
      "merge_duplicate_label:Bug=>bug",
      "merge_duplicate_label:dreamign=>dreaming",
      "archive_stale_waiting:t-new",
    ]);
  });

  it("computes a stable task fingerprint that changes on relevant Board mutations", () => {
    const baseTask: Pick<
      ProjectBoardTask,
      | "id"
      | "status"
      | "priority"
      | "updatedAt"
      | "review"
      | "linkedBranch"
      | "dependsOn"
      | "labels"
    > = {
      id: "t-1",
      status: "ready",
      priority: 50,
      updatedAt: NOW,
      linkedBranch: null,
      dependsOn: ["t-0"],
      labels: ["bug", "area=web"],
    };
    const fp1 = computeBoardGroomingTasksFingerprint([baseTask]);
    const fpSameOrderInsensitive = computeBoardGroomingTasksFingerprint([
      { ...baseTask, labels: ["area=web", "bug"] },
    ]);
    expect(fp1).toBe(fpSameOrderInsensitive);

    expect(computeBoardGroomingTasksFingerprint([{ ...baseTask, status: "claimed" }])).not.toBe(
      fp1,
    );
    expect(
      computeBoardGroomingTasksFingerprint([{ ...baseTask, dependsOn: ["t-0", "t-2"] }]),
    ).not.toBe(fp1);
    expect(
      computeBoardGroomingTasksFingerprint([{ ...baseTask, linkedBranch: "t3/branch" }]),
    ).not.toBe(fp1);
  });

  it("toggles selection and builds actions only for checked suggestions", () => {
    const all = selectAllBoardGroomingSuggestions(SAMPLE_SUGGESTIONS);
    expect(all).toHaveLength(5);

    const toggled = toggleBoardGroomingSelection(all, "reprioritize_stale:t-prio");
    expect(toggled).not.toContain("reprioritize_stale:t-prio");
    expect(toggled).toHaveLength(4);

    const retoggled = toggleBoardGroomingSelection(toggled, "reprioritize_stale:t-prio");
    expect(retoggled).toContain("reprioritize_stale:t-prio");

    const actions = buildSelectedBoardGroomingActions(SAMPLE_SUGGESTIONS, [
      "close_stale_parent:t-parent",
      "merge_duplicate_label:Bug=>bug",
    ]);
    expect(actions).toEqual([
      {
        suggestionId: "close_stale_parent:t-parent",
        category: "close_stale_parent",
        taskId: "t-parent",
        expectedStatus: "ready",
        expectedUpdatedAt: NOW,
        expectedCompletedTaskIds: ["t-53", "t-54"],
      },
      {
        suggestionId: "merge_duplicate_label:Bug=>bug",
        category: "merge_duplicate_label",
        fromLabel: "Bug",
        toLabel: "bug",
        tasks: [
          { taskId: "t-1", expectedUpdatedAt: NOW },
          { taskId: "t-2", expectedUpdatedAt: NOW },
        ],
      },
    ]);
  });
});
