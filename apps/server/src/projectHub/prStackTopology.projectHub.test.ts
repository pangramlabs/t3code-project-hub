import { describe, expect, it } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  buildDeterministicGroups,
  buildPrStacks,
  computeStacksFingerprint,
  graphiteUrlForPr,
  validateAndNormalizeModelGroups,
} from "./prStackTopology.ts";

function makeEntry(
  overrides: Partial<PullRequestListEntry> & { number: number },
): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("hub-1"),
    projectTitle: "t3code-project-hub",
    repository: "pangramlabs/t3code-project-hub",
    title: overrides.title ?? `PR #${overrides.number}`,
    url: `https://github.com/pangramlabs/t3code-project-hub/pull/${overrides.number}`,
    author: { login: "bglick13", name: "Ben", avatarUrl: null },
    headBranch: `feat/pr-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    rebaseRequired: false,
    additions: 0,
    deletions: 0,
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-13T12:00:00.000Z",
    viewerReviewRequested: false,
    labels: [],
    reviewDecision: "approved",
    checksState: "passing",
    ...overrides,
  };
}

describe("prStackTopology", () => {
  it("reconstructs linear stacks top-to-bottom with Graphite URLs and rollups", () => {
    const entries = [
      makeEntry({
        number: 101,
        headBranch: "feat/voice-base",
        baseBranch: "main",
        reviewDecision: "approved",
        checksState: "passing",
        updatedAt: "2026-12-13T10:00:00.000Z",
      }),
      makeEntry({
        number: 102,
        headBranch: "feat/voice-mid",
        baseBranch: "feat/voice-base",
        reviewDecision: "approved",
        checksState: "failing",
        mergeability: "conflicting",
        updatedAt: "2026-12-13T11:00:00.000Z",
      }),
      makeEntry({
        number: 103,
        headBranch: "feat/voice-tip",
        baseBranch: "feat/voice-mid",
        reviewDecision: "review-required",
        checksState: "passing",
        updatedAt: "2026-12-13T12:30:00.000Z",
      }),
    ];

    const stacks = buildPrStacks({ entries, viewers: { "github.com": "bglick13" }, scope: "mine" });
    expect(stacks).toHaveLength(1);
    const stack = stacks[0]!;
    expect(stack.stackKey).toBe("github.com/pangramlabs/t3code-project-hub#root:101");
    expect(stack.trunkBranch).toBe("main");
    expect(stack.size).toBe(3);
    expect(stack.isBranching).toBe(false);
    expect(stack.prs.map((p) => p.number)).toEqual([103, 102, 101]);
    expect(stack.prs[0]!.graphiteUrl).toBe(
      "https://app.graphite.dev/github/pr/pangramlabs/t3code-project-hub/103",
    );
    expect(stack.ciStatus).toBe("failing");
    expect(stack.ciFailingCount).toBe(1);
    expect(stack.ciPassingCount).toBe(2);
    expect(stack.reviewState).toBe("review_required");
    expect(stack.needsRestack).toBe(true);
    expect(stack.updatedAt).toBe("2026-12-13T12:30:00.000Z");
  });

  it("keeps branching stacks connected with fork flags and breaks cycles deterministically", () => {
    const branching = buildPrStacks({
      entries: [
        makeEntry({ number: 407, headBranch: "b1", baseBranch: "main" }),
        makeEntry({
          number: 412,
          headBranch: "b2-primary",
          baseBranch: "b1",
          updatedAt: "2026-12-13T13:00:00.000Z",
        }),
        makeEntry({
          number: 411,
          headBranch: "b2-fork",
          baseBranch: "b1",
          updatedAt: "2026-12-13T12:00:00.000Z",
        }),
      ],
      viewers: { "github.com": "bglick13" },
      scope: "all",
    });
    expect(branching).toHaveLength(1);
    expect(branching[0]!.isBranching).toBe(true);
    expect(branching[0]!.prs.map((p) => [p.number, p.isForkBranch])).toEqual([
      [412, false],
      [411, true],
      [407, false],
    ]);

    const cyclic = buildPrStacks({
      entries: [
        makeEntry({ number: 10, headBranch: "a", baseBranch: "b" }),
        makeEntry({ number: 11, headBranch: "b", baseBranch: "a" }),
      ],
      viewers: {},
      scope: "all",
    });
    expect(cyclic).toHaveLength(1);
    expect(cyclic[0]!.prs.map((p) => p.number)).toEqual([11, 10]);
  });

  it("never collapses repo PRs under a fork-trunk PR or ambiguous shared headBranch", () => {
    const forkMain = buildPrStacks({
      entries: [
        makeEntry({ number: 1, headBranch: "main", baseBranch: "main" }),
        makeEntry({ number: 2, headBranch: "feat/one", baseBranch: "main" }),
        makeEntry({ number: 3, headBranch: "feat/two", baseBranch: "main" }),
        makeEntry({ number: 4, headBranch: "feat/three", baseBranch: "main" }),
      ],
      viewers: {},
      scope: "all",
    });
    expect(forkMain).toHaveLength(4);
    expect(forkMain.every((stack) => stack.size === 1 && !stack.isBranching)).toBe(true);

    const ambiguousHead = buildPrStacks({
      entries: [
        makeEntry({ number: 10, headBranch: "patch-1", baseBranch: "main" }),
        makeEntry({ number: 11, headBranch: "patch-1", baseBranch: "main" }),
        makeEntry({ number: 12, headBranch: "feat/on-patch", baseBranch: "patch-1" }),
      ],
      viewers: {},
      scope: "all",
    });
    expect(ambiguousHead).toHaveLength(3);
    expect(ambiguousHead.every((stack) => stack.size === 1)).toBe(true);
  });

  it("applies Mine stack closure across teammate bases and deduplicates across Hubs", () => {
    const entries = [
      // Teammate base + Ben's tip -> included in Mine via stack closure
      makeEntry({
        number: 201,
        projectId: ProjectId.make("hub-a"),
        headBranch: "team/base",
        baseBranch: "main",
        author: { login: "teammate", name: "Sam", avatarUrl: null },
      }),
      // Duplicate PR reported by second Hub pointing to the same repo
      makeEntry({
        number: 201,
        projectId: ProjectId.make("hub-b"),
        headBranch: "team/base",
        baseBranch: "main",
        author: { login: "teammate", name: "Sam", avatarUrl: null },
      }),
      makeEntry({
        number: 202,
        projectId: ProjectId.make("hub-a"),
        headBranch: "ben/tip",
        baseBranch: "team/base",
        author: { login: "BGLICK13", name: "Ben", avatarUrl: null },
      }),
      // Unrelated teammate stack -> excluded from Mine, included in All
      makeEntry({
        number: 301,
        projectId: ProjectId.make("hub-a"),
        headBranch: "team/other",
        baseBranch: "main",
        author: { login: "teammate", name: "Sam", avatarUrl: null },
      }),
    ];

    const mine = buildPrStacks({ entries, viewers: { "github.com": "bglick13" }, scope: "mine" });
    expect(mine).toHaveLength(1);
    expect(mine[0]!.prs.map((p) => p.number)).toEqual([202, 201]);
    expect(mine[0]!.hubProjectIds).toEqual([ProjectId.make("hub-a"), ProjectId.make("hub-b")]);

    const all = buildPrStacks({ entries, viewers: { "github.com": "bglick13" }, scope: "all" });
    expect(all).toHaveLength(2);
  });

  it("supports native stack metadata and non-GitHub Graphite URL omission", () => {
    const entries = [
      makeEntry({
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.com",
        number: 51,
        stack: { number: 7, position: 1, size: 2, base: "main" },
      }),
      makeEntry({
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.com",
        number: 52,
        stack: { number: 7, position: 2, size: 2, base: "main" },
      }),
    ];
    const stacks = buildPrStacks({ entries, viewers: {}, scope: "all" });
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.prs.map((p) => p.number)).toEqual([52, 51]);
    expect(stacks[0]!.prs[0]!.graphiteUrl).toBeNull();
    expect(
      graphiteUrlForPr(
        SourceControlProviderKind.make("github"),
        "github.enterprise.local",
        "org/repo",
        1,
      ),
    ).toBeNull();
  });

  it("keeps fingerprint invariant across CI/review/timestamp ticks and changes on title edits", () => {
    const base = buildPrStacks({
      entries: [makeEntry({ number: 1, title: "feat(voice): add loop", checksState: "pending" })],
      viewers: {},
      scope: "all",
    });
    const afterCiTick = buildPrStacks({
      entries: [
        makeEntry({
          number: 1,
          title: "feat(voice): add loop",
          checksState: "passing",
          reviewDecision: "approved",
          updatedAt: "2026-12-13T18:00:00.000Z",
        }),
      ],
      viewers: {},
      scope: "all",
    });
    const afterRetitle = buildPrStacks({
      entries: [makeEntry({ number: 1, title: "feat(voice): add duplex loop" })],
      viewers: {},
      scope: "all",
    });

    expect(computeStacksFingerprint(base)).toBe(computeStacksFingerprint(afterCiTick));
    expect(computeStacksFingerprint(base)).not.toBe(computeStacksFingerprint(afterRetitle));
  });

  it("enforces closed-world stack placement, null summaries, max-group cap, and sanitizes untrusted model output", () => {
    const stacks = buildPrStacks({
      entries: [
        makeEntry({ number: 1, title: "feat(voice): a", headBranch: "feat/a" }),
        makeEntry({ number: 2, title: "feat(voice): b", headBranch: "feat/b" }),
        makeEntry({ number: 3, title: "fix(ci): c", headBranch: "fix/c" }),
      ],
      viewers: {},
      scope: "all",
    });
    const idMap = new Map(stacks.map((s, idx) => [`s${idx + 1}`, s.stackKey]));

    const normalized = validateAndNormalizeModelGroups(
      [
        {
          label: "<b>Voice</b>\nMode",
          summary: "<script>alert(1)</script> Audio work",
          stackIds: ["s1", "s1", "s999"],
        },
        {
          label: "Null summary group",
          summary: null,
          stackIds: ["s2"],
        },
        {
          label: "Duplicate only",
          summary: null,
          stackIds: ["s1"],
        },
      ],
      idMap,
      stacks,
    );

    expect(normalized).toHaveLength(3);
    expect(normalized[0]!.label).toBe("bVoice/b Mode");
    expect(normalized[0]!.summary).not.toContain("<");
    expect(normalized[0]!.stackKeys).toEqual([stacks[0]!.stackKey]);
    expect(normalized[1]!.label).toBe("Null summary group");
    expect(normalized[1]!.summary).toBeNull();
    expect(normalized[1]!.stackKeys).toEqual([stacks[1]!.stackKey]);
    expect(normalized[2]!.label).toBe("Other");
    expect(normalized[2]!.stackKeys).toEqual([stacks[2]!.stackKey]);

    // Caps accepted model groups at 8 and rolls overflow stacks into Other.
    const tenStacks = buildPrStacks({
      entries: Array.from({ length: 10 }, (_, idx) =>
        makeEntry({
          number: 500 + idx,
          title: `feat: stack ${idx + 1}`,
          headBranch: `feat/stack-${idx + 1}`,
        }),
      ),
      viewers: {},
      scope: "all",
    });
    const tenIdMap = new Map(tenStacks.map((s, idx) => [`s${idx + 1}`, s.stackKey]));
    const capped = validateAndNormalizeModelGroups(
      Array.from({ length: 10 }, (_, idx) => ({
        label: `Theme ${idx + 1}`,
        summary: null,
        stackIds: [`s${idx + 1}`],
      })),
      tenIdMap,
      tenStacks,
    );
    expect(capped.filter((g) => g.label !== "Other")).toHaveLength(8);
    expect(capped.find((g) => g.label === "Other")?.stackKeys).toHaveLength(2);

    const deterministic = buildDeterministicGroups(stacks);
    expect(deterministic.flatMap((g) => g.stackKeys).sort()).toEqual(
      stacks.map((s) => s.stackKey).sort(),
    );
  });

  it("stacks authored dynamic-config base #3883 and serving-profile tip #3885 under Mine", () => {
    const entries = [
      makeEntry({
        number: 3883,
        repository: "pangramlabs/pangram-internal",
        title: "feat: add selector_models dynamic config",
        headBranch: "t3/editlens-model-access-dynamic-config",
        baseBranch: "main",
        updatedAt: "2026-12-16T11:20:00.000Z",
      }),
      makeEntry({
        number: 3885,
        repository: "pangramlabs/pangram-internal",
        title: "feat: add pangram-4.2 serving profile",
        headBranch: "t3/pangram-4-2-serving-profile",
        baseBranch: "t3/editlens-model-access-dynamic-config",
        updatedAt: "2026-12-16T11:30:00.000Z",
      }),
    ];
    const stacks = buildPrStacks({ entries, viewers: { "github.com": "bglick13" }, scope: "mine" });
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.size).toBe(2);
    expect(stacks[0]!.containsMine).toBe(true);
    expect(stacks[0]!.prs.map((p) => p.number)).toEqual([3885, 3883]);
  });
});
