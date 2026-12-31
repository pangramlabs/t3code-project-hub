import { describe, expect, it } from "vite-plus/test";

import { resolveReviewScope, type ReviewScopeTask } from "./projectReviewCap.ts";

const makeTask = (
  overrides: Partial<ReviewScopeTask> & { readonly id: string; readonly seq: number },
): ReviewScopeTask => ({
  status: "claimed",
  linkedPrUrl: null,
  linkedBranch: null,
  reviewRound: 0,
  updatedAt: "2026-12-30T10:00:00.000Z",
  ...overrides,
});

describe("projectReviewCap scope resolution regressions (#337)", () => {
  it("prioritizes explicit Board Task #N in prompt over loose #N in title (Loophole #1 vs Board Task #40)", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-1", seq: 1, status: "completed" }),
      makeTask({
        id: "t-40",
        seq: 40,
        status: "claimed",
        linkedPrUrl: "https://github.com/acme/app/pull/168",
        linkedBranch: "t3/trial-card-abuse-guard",
      }),
    ];

    const resolved = resolveReviewScope({
      tasks,
      title: "Opus 5.6 R2 Blocker Verification: PR #168 Loophole #1 (#40)",
      taskPrompt:
        "Independent R2 Blocker Verification Review of Graphite PR #168 (Board Task #40 — Fix 1: Loophole #1).",
    });

    expect(resolved.scopeKey).toBe("task:t-40");
    expect(resolved.scopeLabel).toBe("task #40");
  });

  it("matches explicit Board task refs with colons and markdown formatting", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-1", seq: 1, status: "claimed" }),
      makeTask({ id: "t-385", seq: 385, status: "claimed" }),
      makeTask({ id: "t-386", seq: 386, status: "claimed" }),
    ];

    expect(
      resolveReviewScope({
        tasks,
        title: "Review Widget #1",
        taskPrompt: "Perform an independent R1 Code Review of Board task **#385**.",
      }).scopeKey,
    ).toBe("task:t-385");

    expect(
      resolveReviewScope({
        tasks,
        title: "Review Widget #1",
        taskPrompt: "Conduct an independent R1 code review of Board task `#386`.",
      }).scopeKey,
    ).toBe("task:t-386");

    expect(
      resolveReviewScope({
        tasks,
        title: "Review Widget #1",
        taskPrompt: "Board Task: #385",
      }).scopeKey,
    ).toBe("task:t-385");
  });

  it("prefers active linkedPrUrl and linkedBranch matches over prose #N references", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-1", seq: 1, status: "claimed" }),
      makeTask({
        id: "t-42",
        seq: 42,
        status: "claimed",
        linkedPrUrl: "https://github.com/acme/app/pull/169",
        linkedBranch: "t3/block-free-api-credit-grants",
      }),
    ];

    expect(
      resolveReviewScope({
        tasks,
        title: "R1 Review: Widget #1",
        taskPrompt: "Inspect PR #169 at https://github.com/acme/app/pull/169.",
      }).scopeKey,
    ).toBe("task:t-42");

    expect(
      resolveReviewScope({
        tasks,
        title: "R1 Review: Widget #1",
        taskPrompt: "Inspect diff on branch `t3/block-free-api-credit-grants`.",
      }).scopeKey,
    ).toBe("task:t-42");
  });

  it("never lets bare #N prose references hijack completed or canceled Board tasks", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-1", seq: 1, status: "completed" }),
      makeTask({ id: "t-2", seq: 2, status: "canceled" }),
    ];

    const externalPr = resolveReviewScope({
      tasks,
      title: "Review PR #500: Fix Widget #1 and Check #2",
      taskPrompt: "Verify changes for Widget #1 and Check #2 on PR #500.",
    });

    expect(externalPr).toEqual({
      scopeKey: "pr:500",
      scopeLabel: "PR #500",
      taskId: null,
      taskReviewRound: 0,
    });
  });

  it("ignores non-task prose item numbers like Loophole #1 and Finding #1 even when task #1 is active", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-1", seq: 1, status: "claimed" }),
      makeTask({ id: "t-40", seq: 40, status: "claimed" }),
    ];

    const resolved = resolveReviewScope({
      tasks,
      title: "R1 Review: Loophole #1 and Finding #1 (#40)",
      taskPrompt: "Check P1 #1 and Step #1.",
    });

    expect(resolved.scopeKey).toBe("task:t-40");
  });

  it("ignores stacked diff base branch on the left side of A..B / A...B ranges", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({
        id: "t-39",
        seq: 39,
        status: "claimed",
        linkedBranch: "t3/t39-base-stack-feature",
      }),
      makeTask({
        id: "t-40",
        seq: 40,
        status: "claimed",
        linkedBranch: "t3/t40-child",
      }),
    ];

    const resolved = resolveReviewScope({
      tasks,
      title: "Review #40 (R1)",
      taskPrompt: "Inspect `git diff t3/t39-base-stack-feature..t3/t40-child`.",
    });

    expect(resolved.scopeKey).toBe("task:t-40");
  });

  it("prefers an active task over an explicit reference to a completed dependency task", () => {
    const tasks: ReadonlyArray<ReviewScopeTask> = [
      makeTask({ id: "t-30", seq: 30, status: "completed", reviewRound: 2 }),
      makeTask({
        id: "t-40",
        seq: 40,
        status: "claimed",
        linkedBranch: "t3/t40-followup",
      }),
    ];

    const resolved = resolveReviewScope({
      tasks,
      title: "Review #40 (R2)",
      taskPrompt: "Builds on Board Task #30 (landed). Inspect branch `t3/t40-followup`.",
    });

    expect(resolved.scopeKey).toBe("task:t-40");
  });
});
