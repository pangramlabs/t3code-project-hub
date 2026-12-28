// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure synchronous SHA-256 fingerprint helper outside Effect.
import * as NodeCrypto from "node:crypto";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS,
  type ProjectHubPrStack,
  type ProjectHubPrStackCiStatus,
  type ProjectHubPrStackGroup,
  type ProjectHubPrStackItem,
  type ProjectHubPrStackReviewState,
  type ProjectHubPrStacksScope,
} from "@t3tools/contracts/projectHub";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

interface DedupedPr {
  readonly entry: PullRequestListEntry;
  readonly hubProjectIds: ProjectId[];
}

export interface RawModelStackGroup {
  readonly label: string;
  readonly summary?: string | null | undefined;
  readonly stackIds: ReadonlyArray<string>;
}

const MAX_MODEL_GROUPS = 8;

const COMMON_TRUNK_BRANCHES = new Set(["main", "master", "develop", "trunk"]);

const GENERIC_BRANCH_SEGMENTS = new Set([
  "feat",
  "feature",
  "fix",
  "bugfix",
  "chore",
  "refactor",
  "docs",
  "doc",
  "ci",
  "test",
  "tests",
  "perf",
  "style",
  "build",
  "t3",
  "pr",
  "wip",
  "main",
  "master",
  "dev",
]);

export function graphiteUrlForPr(
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
  number: number,
): string | null {
  if (provider !== "github") return null;
  if (host.toLowerCase() !== "github.com") return null;
  const trimmed = repository.trim();
  if (!trimmed.includes("/")) return null;
  return `https://app.graphite.dev/github/pr/${trimmed}/${number}`;
}

export function sanitizeMetadataText(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

export function sanitizeGroupingInstructions(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .trim()
    .slice(0, PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS)
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function stripMarkupAndControl(raw: string, maxLen: number): string {
  return sanitizeMetadataText(raw.replace(/[<>]/g, ""), maxLen);
}

function repoShortName(repository: string): string {
  const slash = repository.lastIndexOf("/");
  return slash >= 0 && slash < repository.length - 1 ? repository.slice(slash + 1) : repository;
}

function slugifyGroupId(label: string, used: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "group";
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix++;
  const unique = `${base}-${suffix}`;
  used.add(unique);
  return unique;
}

function findViewerForHost(viewers: Readonly<Record<string, string>>, host: string): string | null {
  const lower = host.toLowerCase();
  for (const [key, value] of Object.entries(viewers)) {
    if (key.toLowerCase() === lower && value.trim().length > 0) return value.trim();
  }
  return null;
}

function toStackItem(
  deduped: DedupedPr,
  depth: number,
  parentNumber: number | null,
  isForkBranch: boolean,
): ProjectHubPrStackItem {
  const { entry, hubProjectIds } = deduped;
  return {
    provider: entry.provider,
    host: entry.host,
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    url: entry.url,
    graphiteUrl: graphiteUrlForPr(entry.provider, entry.host, entry.repository, entry.number),
    authorLogin: entry.author?.login ?? null,
    headBranch: entry.headBranch,
    baseBranch: entry.baseBranch,
    isDraft: entry.isDraft,
    mergeability: entry.mergeability,
    rebaseRequired: entry.rebaseRequired === true,
    reviewDecision: entry.reviewDecision ?? null,
    checksState: entry.checksState ?? null,
    viewerReviewRequested: entry.viewerReviewRequested,
    labels: entry.labels.map((label) => label.name),
    updatedAt: entry.updatedAt,
    depth,
    parentNumber,
    isForkBranch,
    primaryProjectId: entry.projectId,
    hubProjectIds: [...hubProjectIds],
  };
}

function finalizeStack(
  orderedItems: readonly ProjectHubPrStackItem[],
  rootEntry: PullRequestListEntry,
  trunkBranch: ProjectHubPrStack["trunkBranch"],
  isBranching: boolean,
  viewer: string | null,
): ProjectHubPrStack {
  const failing = orderedItems.filter((pr) => pr.checksState === "failing").length;
  const pending = orderedItems.filter((pr) => pr.checksState === "pending").length;
  const passing = orderedItems.filter((pr) => pr.checksState === "passing").length;
  const ciStatus: ProjectHubPrStackCiStatus =
    failing > 0 ? "failing" : pending > 0 ? "pending" : passing > 0 ? "passing" : "none";

  const hasChanges = orderedItems.some((pr) => pr.reviewDecision === "changes-requested");
  const allDraft = orderedItems.every((pr) => pr.isDraft);
  const nonDraft = orderedItems.filter((pr) => !pr.isDraft);
  const allApproved =
    nonDraft.length > 0 && nonDraft.every((pr) => pr.reviewDecision === "approved");
  const reviewState: ProjectHubPrStackReviewState = hasChanges
    ? "changes_requested"
    : allDraft
      ? "draft"
      : allApproved
        ? "approved"
        : "review_required";

  const needsRestack = orderedItems.some(
    (pr) => pr.mergeability === "conflicting" || pr.rebaseRequired,
  );
  let updatedAt = orderedItems[0]!.updatedAt;
  const hubProjectIdSet = new Set<ProjectId>();
  for (const pr of orderedItems) {
    if (pr.updatedAt > updatedAt) updatedAt = pr.updatedAt;
    for (const id of pr.hubProjectIds) hubProjectIdSet.add(id);
  }
  const viewerLower = viewer?.toLowerCase() ?? null;
  const containsMine =
    viewerLower !== null &&
    orderedItems.some((pr) => pr.authorLogin?.toLowerCase() === viewerLower);

  return {
    stackKey: `${rootEntry.host.toLowerCase()}/${rootEntry.repository.toLowerCase()}#root:${rootEntry.number}`,
    provider: rootEntry.provider,
    host: rootEntry.host,
    repository: rootEntry.repository,
    repoShort: repoShortName(rootEntry.repository),
    trunkBranch,
    primaryProjectId: rootEntry.projectId,
    primaryProjectTitle: rootEntry.projectTitle,
    hubProjectIds: Array.from(hubProjectIdSet),
    size: orderedItems.length,
    isBranching,
    containsMine,
    ciStatus,
    ciFailingCount: failing,
    ciPassingCount: passing,
    reviewState,
    needsRestack,
    updatedAt,
    prs: [...orderedItems],
  };
}

function buildBranchDagStacks(
  entries: readonly DedupedPr[],
  viewer: string | null,
): ProjectHubPrStack[] {
  const byNumber = new Map<number, DedupedPr>();
  const headCounts = new Map<string, number>();
  const sortedEntries = [...entries].sort((a, b) => a.entry.number - b.entry.number);
  for (const item of sortedEntries) {
    byNumber.set(item.entry.number, item);
    headCounts.set(item.entry.headBranch, (headCounts.get(item.entry.headBranch) ?? 0) + 1);
  }

  const byHead = new Map<string, DedupedPr>();
  for (const item of sortedEntries) {
    const head = item.entry.headBranch;
    if (
      head === item.entry.baseBranch ||
      COMMON_TRUNK_BRANCHES.has(head.trim().toLowerCase()) ||
      (headCounts.get(head) ?? 0) > 1
    ) {
      continue;
    }
    byHead.set(head, item);
  }

  const parentOf = new Map<number, number>();
  for (const item of sortedEntries) {
    const parent = byHead.get(item.entry.baseBranch);
    if (parent && parent.entry.number !== item.entry.number) {
      parentOf.set(item.entry.number, parent.entry.number);
    }
  }

  // Break any accidental cycles deterministically at the lowest PR number in the cycle.
  for (const item of sortedEntries) {
    const visited = new Map<number, number>();
    const path: number[] = [];
    let cursor: number | undefined = item.entry.number;
    while (cursor !== undefined) {
      const cycleStart = visited.get(cursor);
      if (cycleStart !== undefined) {
        const cycle = path.slice(cycleStart);
        const lowest = Math.min(...cycle);
        parentOf.delete(lowest);
        break;
      }
      visited.set(cursor, path.length);
      path.push(cursor);
      cursor = parentOf.get(cursor);
    }
  }

  const childrenOf = new Map<number, number[]>();
  for (const [child, parent] of parentOf) {
    const list = childrenOf.get(parent) ?? [];
    list.push(child);
    childrenOf.set(parent, list);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a - b);

  const subtreeStats = new Map<number, { depth: number; updatedAt: string; tipNumber: number }>();
  const computeStats = (num: number): { depth: number; updatedAt: string; tipNumber: number } => {
    const cached = subtreeStats.get(num);
    if (cached) return cached;
    const node = byNumber.get(num)!;
    const children = childrenOf.get(num) ?? [];
    let best = { depth: 0, updatedAt: node.entry.updatedAt, tipNumber: num };
    for (const child of children) {
      const childStats = computeStats(child);
      const candidate = {
        depth: childStats.depth + 1,
        updatedAt: childStats.updatedAt,
        tipNumber: childStats.tipNumber,
      };
      if (
        candidate.depth > best.depth ||
        (candidate.depth === best.depth &&
          (candidate.updatedAt > best.updatedAt ||
            (candidate.updatedAt === best.updatedAt && candidate.tipNumber > best.tipNumber)))
      ) {
        best = candidate;
      }
    }
    subtreeStats.set(num, best);
    return best;
  };

  const stacks: ProjectHubPrStack[] = [];
  for (const rootItem of sortedEntries) {
    const rootNum = rootItem.entry.number;
    if (parentOf.has(rootNum)) continue;
    computeStats(rootNum);

    const primaryChain = new Set<number>();
    let spineCursor: number | undefined = rootNum;
    while (spineCursor !== undefined) {
      primaryChain.add(spineCursor);
      const children: readonly number[] = childrenOf.get(spineCursor) ?? [];
      if (children.length === 0) break;
      spineCursor = [...children].sort((a, b) => {
        const sa = computeStats(a);
        const sb = computeStats(b);
        if (sb.depth !== sa.depth) return sb.depth - sa.depth;
        if (sb.updatedAt !== sa.updatedAt) return sb.updatedAt > sa.updatedAt ? 1 : -1;
        return sb.tipNumber - sa.tipNumber;
      })[0];
    }

    let isBranching = false;
    const checkBranching = (num: number) => {
      const children = childrenOf.get(num) ?? [];
      if (children.length > 1) isBranching = true;
      for (const child of children) checkBranching(child);
    };
    checkBranching(rootNum);

    const ordered: ProjectHubPrStackItem[] = [];
    const emitTopDown = (num: number, depth: number) => {
      const children = [...(childrenOf.get(num) ?? [])].sort((a, b) => {
        const aPrimary = primaryChain.has(a) ? 1 : 0;
        const bPrimary = primaryChain.has(b) ? 1 : 0;
        if (bPrimary !== aPrimary) return bPrimary - aPrimary;
        const sa = computeStats(a);
        const sb = computeStats(b);
        if (sb.depth !== sa.depth) return sb.depth - sa.depth;
        if (sb.updatedAt !== sa.updatedAt) return sb.updatedAt > sa.updatedAt ? 1 : -1;
        return sb.tipNumber - sa.tipNumber;
      });
      for (const child of children) emitTopDown(child, depth + 1);
      ordered.push(
        toStackItem(
          byNumber.get(num)!,
          depth,
          parentOf.get(num) ?? null,
          isBranching && !primaryChain.has(num),
        ),
      );
    };
    emitTopDown(rootNum, 0);

    stacks.push(
      finalizeStack(ordered, rootItem.entry, rootItem.entry.baseBranch, isBranching, viewer),
    );
  }
  return stacks;
}

export function buildPrStacks(input: {
  readonly entries: ReadonlyArray<PullRequestListEntry>;
  readonly viewers: Readonly<Record<string, string>>;
  readonly scope: ProjectHubPrStacksScope;
}): ReadonlyArray<ProjectHubPrStack> {
  const dedupedByPr = new Map<string, DedupedPr>();
  for (const entry of input.entries) {
    if (entry.state !== "open") continue;
    const prKey = `${entry.host.toLowerCase()}/${entry.repository.toLowerCase()}#${entry.number}`;
    const existing = dedupedByPr.get(prKey);
    if (!existing) {
      dedupedByPr.set(prKey, { entry, hubProjectIds: [entry.projectId] });
      continue;
    }
    if (!existing.hubProjectIds.includes(entry.projectId)) {
      existing.hubProjectIds.push(entry.projectId);
    }
  }

  const byRepo = new Map<string, DedupedPr[]>();
  for (const item of dedupedByPr.values()) {
    const repoKey = `${item.entry.host.toLowerCase()}/${item.entry.repository.toLowerCase()}`;
    const list = byRepo.get(repoKey) ?? [];
    list.push(item);
    byRepo.set(repoKey, list);
  }

  const stacks: ProjectHubPrStack[] = [];
  for (const repoEntries of byRepo.values()) {
    const viewer = findViewerForHost(input.viewers, repoEntries[0]!.entry.host);
    const nativeGroups = new Map<number, DedupedPr[]>();
    const branchEntries: DedupedPr[] = [];
    for (const item of repoEntries) {
      if (item.entry.stack) {
        const list = nativeGroups.get(item.entry.stack.number) ?? [];
        list.push(item);
        nativeGroups.set(item.entry.stack.number, list);
      } else {
        branchEntries.push(item);
      }
    }

    for (const group of nativeGroups.values()) {
      const bottomUp = [...group].sort((a, b) => {
        const posDiff = a.entry.stack!.position - b.entry.stack!.position;
        return posDiff !== 0 ? posDiff : a.entry.number - b.entry.number;
      });
      const root = bottomUp[0]!;
      const orderedBottomUp = bottomUp.map((item, index) =>
        toStackItem(item, index, index === 0 ? null : bottomUp[index - 1]!.entry.number, false),
      );
      stacks.push(
        finalizeStack(
          orderedBottomUp.toReversed(),
          root.entry,
          root.entry.stack!.base,
          false,
          viewer,
        ),
      );
    }

    if (branchEntries.length > 0) {
      stacks.push(...buildBranchDagStacks(branchEntries, viewer));
    }
  }

  return stacks
    .filter((stack) => (input.scope === "mine" ? stack.containsMine : true))
    .sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt > a.updatedAt ? 1 : -1;
      return a.stackKey.localeCompare(b.stackKey);
    });
}

export function computeStacksFingerprint(stacks: ReadonlyArray<ProjectHubPrStack>): string {
  const canonical = [...stacks]
    .sort((a, b) => a.stackKey.localeCompare(b.stackKey))
    .map((stack) => ({
      stackKey: stack.stackKey,
      repository: stack.repository.toLowerCase(),
      prs: stack.prs.map((pr) => ({
        number: pr.number,
        parentNumber: pr.parentNumber,
        title: sanitizeMetadataText(pr.title, 100),
        headBranch: sanitizeMetadataText(pr.headBranch, 60),
        labels: [...pr.labels]
          .map((label) => sanitizeMetadataText(label, 30))
          .filter(Boolean)
          .sort(),
      })),
    }));
  return NodeCrypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function computeCategoryFingerprint(
  stacks: ReadonlyArray<ProjectHubPrStack>,
  options: {
    readonly modelSelection: ModelSelection | null;
    readonly groupingInstructions: string | null;
  },
): string {
  const stacksHash = computeStacksFingerprint(stacks);
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        stacksHash,
        modelSelection: options.modelSelection,
        groupingInstructions: options.groupingInstructions,
      }),
    )
    .digest("hex");
}

function titleCase(token: string): string {
  return token
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function extractSubTopic(stack: ProjectHubPrStack): string | null {
  const tip = stack.prs[0];
  if (!tip) return null;
  const conventional = /^[a-z]+\(([a-z0-9][a-z0-9/_-]{1,24})\):/i.exec(tip.title.trim());
  if (conventional?.[1]) {
    const scope = conventional[1].split("/")[0]!;
    if (!GENERIC_BRANCH_SEGMENTS.has(scope.toLowerCase())) return titleCase(scope);
  }
  const branchParts = tip.headBranch
    .split(/[/_-]+/)
    .map((segment) => segment.toLowerCase())
    .filter((segment) => segment.length >= 2 && !GENERIC_BRANCH_SEGMENTS.has(segment));
  if (branchParts[0]) return titleCase(branchParts[0]);
  const label = tip.labels.find((item) => item.trim().length > 0);
  return label ? titleCase(label.slice(0, 24)) : null;
}

export function buildDeterministicGroups(
  stacks: ReadonlyArray<ProjectHubPrStack>,
): ReadonlyArray<ProjectHubPrStackGroup> {
  if (stacks.length === 0) return [];
  const byRepo = new Map<string, ProjectHubPrStack[]>();
  for (const stack of stacks) {
    const repoLabel = stack.primaryProjectTitle.trim() || stack.repoShort;
    const list = byRepo.get(repoLabel) ?? [];
    list.push(stack);
    byRepo.set(repoLabel, list);
  }

  const multiRepo = byRepo.size > 1;
  const usedIds = new Set<string>();
  const built: Array<{ group: ProjectHubPrStackGroup; latestUpdatedAt: string }> = [];

  for (const [repoLabel, repoStacks] of byRepo) {
    if (repoStacks.length <= 4) {
      built.push({
        group: {
          id: slugifyGroupId(repoLabel, usedIds),
          label: repoLabel,
          summary: null,
          stackKeys: repoStacks.map((stack) => stack.stackKey),
        },
        latestUpdatedAt: repoStacks[0]!.updatedAt,
      });
      continue;
    }

    const byTopic = new Map<string, ProjectHubPrStack[]>();
    const remainder: ProjectHubPrStack[] = [];
    for (const stack of repoStacks) {
      const topic = extractSubTopic(stack);
      if (!topic) {
        remainder.push(stack);
        continue;
      }
      const list = byTopic.get(topic) ?? [];
      list.push(stack);
      byTopic.set(topic, list);
    }

    for (const [topic, topicStacks] of byTopic) {
      if (topicStacks.length < 2) {
        remainder.push(...topicStacks);
        continue;
      }
      const label = multiRepo ? `${repoLabel} · ${topic}` : topic;
      built.push({
        group: {
          id: slugifyGroupId(label, usedIds),
          label,
          summary: null,
          stackKeys: topicStacks.map((stack) => stack.stackKey),
        },
        latestUpdatedAt: topicStacks[0]!.updatedAt,
      });
    }

    if (remainder.length > 0) {
      remainder.sort((a, b) =>
        b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0,
      );
      built.push({
        group: {
          id: slugifyGroupId(repoLabel, usedIds),
          label: repoLabel,
          summary: null,
          stackKeys: remainder.map((stack) => stack.stackKey),
        },
        latestUpdatedAt: remainder[0]!.updatedAt,
      });
    }
  }

  return built
    .sort((a, b) => {
      if (b.latestUpdatedAt !== a.latestUpdatedAt) {
        return b.latestUpdatedAt > a.latestUpdatedAt ? 1 : -1;
      }
      return a.group.label.localeCompare(b.group.label);
    })
    .map((entry) => entry.group);
}

export function validateAndNormalizeModelGroups(
  rawGroups: ReadonlyArray<RawModelStackGroup>,
  idToStackKey: ReadonlyMap<string, string>,
  stacks: ReadonlyArray<ProjectHubPrStack>,
): ReadonlyArray<ProjectHubPrStackGroup> {
  if (stacks.length === 0) return [];
  const validStackKeys = new Set(stacks.map((stack) => stack.stackKey));
  const assigned = new Set<string>();
  const usedIds = new Set<string>();
  const groups: Array<{
    id: string;
    label: string;
    summary: string | null;
    stackKeys: string[];
  }> = [];

  for (const raw of rawGroups) {
    if (groups.length >= MAX_MODEL_GROUPS) break;
    const label = stripMarkupAndControl(raw.label, 40);
    if (!label) continue;
    const summary =
      raw.summary !== undefined && raw.summary !== null
        ? stripMarkupAndControl(raw.summary, 90) || null
        : null;
    const stackKeys: string[] = [];
    for (const stackId of raw.stackIds) {
      const stackKey = idToStackKey.get(stackId);
      if (!stackKey || !validStackKeys.has(stackKey) || assigned.has(stackKey)) continue;
      assigned.add(stackKey);
      stackKeys.push(stackKey);
    }
    if (stackKeys.length === 0) continue;
    groups.push({
      id: slugifyGroupId(label, usedIds),
      label,
      summary,
      stackKeys,
    });
  }

  const remaining = stacks
    .map((stack) => stack.stackKey)
    .filter((stackKey) => !assigned.has(stackKey));
  if (remaining.length > 0) {
    const existingOther = groups.find((group) => group.label.toLowerCase() === "other");
    if (existingOther) {
      existingOther.stackKeys.push(...remaining);
    } else {
      groups.push({
        id: slugifyGroupId("Other", usedIds),
        label: "Other",
        summary: null,
        stackKeys: remaining,
      });
    }
  }

  return groups;
}

export function mergeStaleGroupsWithFallback(
  cachedGroups: ReadonlyArray<ProjectHubPrStackGroup>,
  stacks: ReadonlyArray<ProjectHubPrStack>,
): ReadonlyArray<ProjectHubPrStackGroup> {
  if (stacks.length === 0) return [];
  const validStackKeys = new Set(stacks.map((stack) => stack.stackKey));
  const assigned = new Set<string>();
  const usedIds = new Set<string>();
  const merged: Array<{
    id: string;
    label: string;
    summary: string | null;
    stackKeys: string[];
  }> = [];

  for (const group of cachedGroups) {
    const keys: string[] = [];
    for (const stackKey of group.stackKeys) {
      if (!validStackKeys.has(stackKey) || assigned.has(stackKey)) continue;
      assigned.add(stackKey);
      keys.push(stackKey);
    }
    if (keys.length === 0) continue;
    merged.push({
      id: slugifyGroupId(group.label, usedIds),
      label: group.label,
      summary: group.summary,
      stackKeys: keys,
    });
  }

  const unmatched = stacks.filter((stack) => !assigned.has(stack.stackKey));
  if (unmatched.length > 0) {
    for (const fallback of buildDeterministicGroups(unmatched)) {
      const existing = merged.find(
        (group) => group.label.toLowerCase() === fallback.label.toLowerCase(),
      );
      if (existing) {
        existing.stackKeys.push(...fallback.stackKeys);
      } else {
        merged.push({
          id: slugifyGroupId(fallback.label, usedIds),
          label: fallback.label,
          summary: fallback.summary,
          stackKeys: [...fallback.stackKeys],
        });
      }
    }
  }

  return merged;
}
