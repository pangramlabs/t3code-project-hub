import type { PullRequestCheck, ThreadPullRequestWatch } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { evaluatePullRequestWatch, isNonBlockingGraphiteUpstackCheck } from "./pullRequestWatch.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");

const makeWatch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: "2026-12-24T11:50:00.000Z",
  headSha: "sha-1",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  owedChecks: [],
  awaitingApproval: [],
  approvalAnnounced: false,
  remarksThrough: "2026-12-24T11:50:00.000Z",
  remarkIds: [],
  conflicting: false,
  mergeQueueRemovalId: null,
  wakes: 0,
  checksAwaitedSince: null,
  checksPending: true,
  ...overrides,
});

const makeCheck = (
  name: string,
  status: PullRequestCheck["status"],
  overrides: Partial<PullRequestCheck> = {},
): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: null,
  ...overrides,
});

const makeDetail = (overrides: {
  readonly baseBranch?: string;
  readonly defaultBranch?: string | null;
  readonly checks: ReadonlyArray<PullRequestCheck>;
}) => ({
  capabilities: { checksAlwaysReport: true } as never,
  headSha: "sha-1",
  mergeability: "mergeable" as const,
  viewer: "octocat",
  author: { login: "octocat", name: null, avatarUrl: null },
  rebaseRequired: false,
  mergeQueueRemoval: undefined,
  ...overrides,
});

describe("pullRequestWatch upstack Graphite / mergeability_check", () => {
  it("does not stall an upstack PR when real CI checks pass and Graphite / mergeability_check is pending", () => {
    const detail = makeDetail({
      baseBranch: "feat/downstack-pr",
      checks: [
        makeCheck("CI / lint", "success", { required: true }),
        makeCheck("CI / test", "success", { required: true }),
        makeCheck("Graphite / mergeability_check", "pending", { required: false }),
      ],
    });

    const report = evaluatePullRequestWatch(makeWatch(), detail, [], NOW);
    expect(report.changes).toEqual([{ kind: "checks-passed", count: 2, required: true }]);
    expect(report.next.passed).toBe(true);
    expect(report.next.checksPending).toBe(false);
    expect(report.next.owedChecks).toEqual([]);
  });

  it("keeps waiting when only pending Graphite / mergeability_check exists on an upstack PR", () => {
    const detail = makeDetail({
      baseBranch: "feat/downstack-pr",
      checks: [makeCheck("Graphite / mergeability_check", "pending")],
    });

    const report = evaluatePullRequestWatch(
      makeWatch({ awaitingBaseline: "all" }),
      detail,
      [],
      NOW,
    );
    expect(report.changes).toEqual([]);
    expect(report.next.passed).toBe(false);
    expect(report.next.checksPending).toBe(true);
  });

  it("still treats a failed Graphite / mergeability_check on an upstack PR as a failure", () => {
    const detail = makeDetail({
      baseBranch: "feat/downstack-pr",
      checks: [
        makeCheck("CI / test", "success"),
        makeCheck("Graphite / mergeability_check", "failure"),
      ],
    });

    const report = evaluatePullRequestWatch(makeWatch(), detail, [], NOW);
    expect(report.changes.some((change) => change.kind === "checks-failed")).toBe(true);
    expect(report.next.passed).toBe(false);
    expect(report.next.failedChecks).toEqual(["Graphite / mergeability_check"]);
  });

  it("keeps Graphite / mergeability_check pending/blocking on trunk-targeted PRs and respects explicit defaultBranch", () => {
    const trunkDetail = makeDetail({
      baseBranch: "main",
      checks: [
        makeCheck("CI / test", "success"),
        makeCheck("Graphite / mergeability_check", "pending"),
      ],
    });

    const trunkReport = evaluatePullRequestWatch(makeWatch(), trunkDetail, [], NOW);
    expect(trunkReport.changes).toEqual([]);
    expect(trunkReport.next.passed).toBe(false);
    expect(trunkReport.next.checksPending).toBe(true);

    expect(
      isNonBlockingGraphiteUpstackCheck(makeCheck("Graphite / mergeability_check", "pending"), {
        baseBranch: "release",
        defaultBranch: "release",
      }),
    ).toBe(false);
    expect(
      isNonBlockingGraphiteUpstackCheck(makeCheck("Graphite / mergeability_check", "pending"), {
        baseBranch: "main",
        defaultBranch: "release",
      }),
    ).toBe(true);
  });
});
