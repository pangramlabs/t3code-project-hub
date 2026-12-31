import type { ProjectBoardTaskStatus } from "@t3tools/contracts/projectHub";

export interface ReviewScopeTask {
  readonly id: string;
  readonly seq: number;
  readonly status: ProjectBoardTaskStatus;
  readonly linkedPrUrl: string | null;
  readonly linkedBranch: string | null;
  readonly reviewRound: number;
  readonly updatedAt: string;
}

export interface ResolvedReviewScope {
  readonly scopeKey: string;
  readonly scopeLabel: string;
  readonly taskId: string | null;
  readonly taskReviewRound: number;
}

const LEADING_REVIEW_BANNER_REGEX = /^\[Project Hub Review - [^\n]*\]\r?\n*/;
const GENERIC_BRANCHES = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "head",
  "origin/main",
  "origin/master",
  "fork/main",
  "fork/master",
  "upstream/main",
  "upstream/master",
]);
const RAW_COMMIT_SHA_REGEX = /^[0-9a-f]{7,40}$/i;

const PR_URL_WITH_REPO_REGEX =
  /https?:\/\/[^/\s]+\/([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+)(?:\/-)?\/(?:pull|pulls|merge_requests)\/(\d+)\b/gi;

const PR_BARE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:pr|pull\s+request|mr|merge\s+request)\s*#\s*(\d+)\b/gi,
  /\/(?:pull|pulls|merge_requests)\/(\d+)\b/gi,
];

const EXPLICIT_TASK_SEQ_PATTERNS: ReadonlyArray<RegExp> = [
  /\btask:#(\d+)\b/gi,
  /\b(?:board(?:\s+task)?|task)(?:\s*:)?\s*(?:[`*_]{1,3})?#(\d+)\b/gi,
];

const STANDALONE_HASH_SEQ_REGEX =
  /(?:^|[^\w/#])(?<!\b(?:pr|pull\s+request|mr|merge\s+request|cr|issue|gh|github|round|r|pass|attempt|finding|bug|loophole|item|step|point|option|case|check|part|phase|slice|wave|blocker|nit|defect|commit|comment|p0|p1|p2)\s*)#(\d+)\b/gi;

const EXPLICIT_BRANCH_PATTERNS: ReadonlyArray<RegExp> = [
  /\bbranch\s*[:=]\s*`?([a-zA-Z0-9._/-]{3,120})`?/gi,
  /\bbranch\s+`([a-zA-Z0-9._/-]{3,120})`/gi,
  /`((?:t3|feat|fix|chore|docs|refactor|release|hotfix|bugfix|ci|test|perf)\/[a-zA-Z0-9._/-]{2,100})`/g,
];

const GIT_DIFF_RANGE_REGEX =
  /\b([a-zA-Z0-9._~^/-]{1,119}[a-zA-Z0-9_~^/-])\.{2,3}([a-zA-Z0-9_/-][a-zA-Z0-9._/-]{2,119})(?=$|[^a-zA-Z0-9._/-])/g;

interface ExtractedPrRef {
  readonly number: number;
  readonly repoSlug: string | null;
}

function taskPreferenceRank(status: ProjectBoardTaskStatus): number {
  if (status === "canceled") return 2;
  if (status === "completed" || status === "failed") return 1;
  return 0;
}

function sortTasksByPreference(
  tasks: ReadonlyArray<ReviewScopeTask>,
): ReadonlyArray<ReviewScopeTask> {
  return tasks.toSorted((left, right) => {
    const rankDiff = taskPreferenceRank(left.status) - taskPreferenceRank(right.status);
    if (rankDiff !== 0) return rankDiff;
    if (left.updatedAt !== right.updatedAt) {
      return left.updatedAt > right.updatedAt ? -1 : 1;
    }
    return right.seq - left.seq;
  });
}

function collectPositiveIntMatches(
  texts: ReadonlyArray<string>,
  patterns: ReadonlyArray<RegExp>,
): ReadonlyArray<number> {
  const seen = new Set<number>();
  const results: number[] = [];
  for (const text of texts) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      while (match !== null) {
        const parsed = Number.parseInt(match[1] ?? "", 10);
        if (Number.isSafeInteger(parsed) && parsed > 0 && !seen.has(parsed)) {
          seen.add(parsed);
          results.push(parsed);
        }
        match = pattern.exec(text);
      }
    }
  }
  return results;
}

function extractPrRefFromUrl(url: string | null): ExtractedPrRef | null {
  if (url === null) return null;
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;
  PR_URL_WITH_REPO_REGEX.lastIndex = 0;
  const withRepo = PR_URL_WITH_REPO_REGEX.exec(trimmed);
  if (withRepo !== null) {
    const parsed = Number.parseInt(withRepo[2] ?? "", 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return {
        number: parsed,
        repoSlug: (withRepo[1] ?? "").toLowerCase(),
      };
    }
  }
  const bare = /\/(?:pull|pulls|merge_requests)\/(\d+)\b/i.exec(trimmed);
  if (bare === null) return null;
  const parsed = Number.parseInt(bare[1] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? { number: parsed, repoSlug: null } : null;
}

function collectPrRefs(texts: ReadonlyArray<string>): ReadonlyArray<ExtractedPrRef> {
  const qualified: ExtractedPrRef[] = [];
  const qualifiedSeen = new Set<string>();
  const qualifiedNumbers = new Set<number>();

  for (const text of texts) {
    PR_URL_WITH_REPO_REGEX.lastIndex = 0;
    let match = PR_URL_WITH_REPO_REGEX.exec(text);
    while (match !== null) {
      const repoSlug = (match[1] ?? "").toLowerCase();
      const parsed = Number.parseInt(match[2] ?? "", 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        const key = `${repoSlug}#${parsed}`;
        if (!qualifiedSeen.has(key)) {
          qualifiedSeen.add(key);
          qualifiedNumbers.add(parsed);
          qualified.push({ number: parsed, repoSlug });
        }
      }
      match = PR_URL_WITH_REPO_REGEX.exec(text);
    }
  }

  const results: ExtractedPrRef[] = [...qualified];
  const bareNumbers = collectPositiveIntMatches(texts, PR_BARE_PATTERNS);
  for (const number of bareNumbers) {
    if (!qualifiedNumbers.has(number)) {
      results.push({ number, repoSlug: null });
    }
  }
  return results;
}

function isTokenChar(char: string | undefined): boolean {
  return char !== undefined && /[a-zA-Z0-9._/-]/.test(char);
}

function containsBranchToken(text: string, branch: string): boolean {
  const haystack = text.toLowerCase();
  const needle = branch.toLowerCase();
  let startIndex = 0;
  while (startIndex <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, startIndex);
    if (index === -1) return false;
    const before = index > 0 ? haystack[index - 1] : undefined;
    const beforePrev = index > 1 ? haystack[index - 2] : undefined;
    const after =
      index + needle.length < haystack.length ? haystack[index + needle.length] : undefined;
    const beforeBoundary = !isTokenChar(before) || (before === "." && beforePrev === ".");
    const afterBoundary = !isTokenChar(after);
    if (beforeBoundary && afterBoundary) {
      return true;
    }
    startIndex = index + 1;
  }
  return false;
}

function normalizeSlug(raw: string): string {
  const cleaned = raw
    .replace(/\([^)]*\b(?:round|r)\s*#?\d+[^)]*\)/gi, " ")
    .replace(/\b(?:round|r)\s*#?\d+(?:\s*\/\s*\d+)?\b/gi, " ")
    .replace(/\b(?:re-?review|final\s+review|follow-?up\s+review|code\s+review|review)\b/gi, " ")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : "default";
}

function isValidFallbackBranch(candidate: string): boolean {
  if (candidate.length < 3) return false;
  const lower = candidate.toLowerCase();
  if (GENERIC_BRANCHES.has(lower)) return false;
  if (RAW_COMMIT_SHA_REGEX.test(candidate)) return false;
  return true;
}

function isLikelyGitRange(base: string, head: string): boolean {
  const lowerBase = base.toLowerCase();
  if (
    GENERIC_BRANCHES.has(lowerBase) ||
    lowerBase.includes("/") ||
    lowerBase.startsWith("head~") ||
    lowerBase.startsWith("head^") ||
    RAW_COMMIT_SHA_REGEX.test(base)
  ) {
    return true;
  }
  return head.includes("/") || head.includes("-") || head.includes("_");
}

function extractFallbackBranch(texts: ReadonlyArray<string>): string | null {
  for (const text of texts) {
    for (const pattern of EXPLICIT_BRANCH_PATTERNS) {
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      while (match !== null) {
        const candidate = (match[1] ?? "")
          .trim()
          .replace(/^refs\/heads\//i, "")
          .replace(/\.+$/, "");
        if (isValidFallbackBranch(candidate)) {
          return candidate;
        }
        match = pattern.exec(text);
      }
    }
  }
  for (const text of texts) {
    GIT_DIFF_RANGE_REGEX.lastIndex = 0;
    let match = GIT_DIFF_RANGE_REGEX.exec(text);
    while (match !== null) {
      const base = (match[1] ?? "").trim();
      const head = (match[2] ?? "")
        .trim()
        .replace(/^refs\/heads\//i, "")
        .replace(/\.+$/, "");
      if (isLikelyGitRange(base, head) && isValidFallbackBranch(head)) {
        return head;
      }
      match = GIT_DIFF_RANGE_REGEX.exec(text);
    }
  }
  return null;
}

function toTaskScope(task: ReviewScopeTask): ResolvedReviewScope {
  return {
    scopeKey: `task:${task.id}`,
    scopeLabel: `task #${task.seq}`,
    taskId: task.id,
    taskReviewRound: task.reviewRound,
  };
}

function matchTaskBySeqs(
  seqs: ReadonlyArray<number>,
  preferredTasks: ReadonlyArray<ReviewScopeTask>,
): ReviewScopeTask | undefined {
  let best: ReviewScopeTask | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const seq of seqs) {
    const matched = preferredTasks.find((task) => task.seq === seq);
    if (matched === undefined) continue;
    const rank = taskPreferenceRank(matched.status);
    if (rank < bestRank) {
      best = matched;
      bestRank = rank;
      if (rank === 0) return best;
    }
  }
  return best;
}

function matchTaskByPr(
  prRefs: ReadonlyArray<ExtractedPrRef>,
  preferredTasks: ReadonlyArray<ReviewScopeTask>,
): ReviewScopeTask | undefined {
  for (const prRef of prRefs) {
    const matched = preferredTasks.find((task) => {
      const taskPr = extractPrRefFromUrl(task.linkedPrUrl);
      if (taskPr === null || taskPr.number !== prRef.number) return false;
      if (prRef.repoSlug !== null && taskPr.repoSlug !== null) {
        return prRef.repoSlug === taskPr.repoSlug;
      }
      return true;
    });
    if (matched !== undefined) return matched;
  }
  return undefined;
}

function matchTaskByBranch(
  texts: ReadonlyArray<string>,
  preferredTasks: ReadonlyArray<ReviewScopeTask>,
): ReviewScopeTask | undefined {
  const branchCandidates = preferredTasks
    .filter((task) => {
      const branch = task.linkedBranch?.trim() ?? "";
      return branch.length >= 3 && !GENERIC_BRANCHES.has(branch.toLowerCase());
    })
    .toSorted((left, right) => {
      const rankDiff = taskPreferenceRank(left.status) - taskPreferenceRank(right.status);
      if (rankDiff !== 0) return rankDiff;
      const lenDiff =
        (right.linkedBranch?.trim().length ?? 0) - (left.linkedBranch?.trim().length ?? 0);
      if (lenDiff !== 0) return lenDiff;
      return left.updatedAt > right.updatedAt ? -1 : left.updatedAt < right.updatedAt ? 1 : 0;
    });
  for (const task of branchCandidates) {
    const branch = task.linkedBranch!.trim();
    if (texts.some((text) => containsBranchToken(text, branch))) {
      return task;
    }
  }
  return undefined;
}

export function resolveReviewScope(input: {
  readonly tasks: ReadonlyArray<ReviewScopeTask>;
  readonly title?: string | undefined;
  readonly taskPrompt: string;
}): ResolvedReviewScope {
  const titleText = input.title?.trim() ?? "";
  const texts = titleText.length > 0 ? [titleText, input.taskPrompt] : [input.taskPrompt];
  const preferredTasks = sortTasksByPreference(input.tasks);
  const activeTasks = preferredTasks.filter((task) => taskPreferenceRank(task.status) === 0);
  const inactiveTasks = preferredTasks.filter((task) => taskPreferenceRank(task.status) > 0);

  const prRefs = collectPrRefs(texts);
  const explicitTaskSeqs = collectPositiveIntMatches(texts, EXPLICIT_TASK_SEQ_PATTERNS);
  const standaloneHashSeqs = collectPositiveIntMatches(texts, [STANDALONE_HASH_SEQ_REGEX]);

  // Tier 1a (active): explicit Board task reference (task:#N / Board Task #N) across title and prompt.
  const activeExplicitMatch = matchTaskBySeqs(explicitTaskSeqs, activeTasks);
  if (activeExplicitMatch !== undefined) return toTaskScope(activeExplicitMatch);

  // Tier 1b (active): PR ref matching an active task's linkedPrUrl.
  const activePrMatch = matchTaskByPr(prRefs, activeTasks);
  if (activePrMatch !== undefined) return toTaskScope(activePrMatch);

  // Tier 1c (active): linkedBranch of an active task mentioned in title or prompt.
  const activeBranchMatch = matchTaskByBranch(texts, activeTasks);
  if (activeBranchMatch !== undefined) return toTaskScope(activeBranchMatch);

  // Tier 1d (active only): bare #N fallback binds only to active tasks so prose item numbers
  // cannot hijack completed or canceled tasks.
  const activeBareSeqMatch = matchTaskBySeqs(standaloneHashSeqs, activeTasks);
  if (activeBareSeqMatch !== undefined) return toTaskScope(activeBareSeqMatch);

  // Tier 1a–1c (closed): explicit task ref, PR, or branch match on completed/failed/canceled tasks.
  const inactiveExplicitMatch = matchTaskBySeqs(explicitTaskSeqs, inactiveTasks);
  if (inactiveExplicitMatch !== undefined) return toTaskScope(inactiveExplicitMatch);
  const inactivePrMatch = matchTaskByPr(prRefs, inactiveTasks);
  if (inactivePrMatch !== undefined) return toTaskScope(inactivePrMatch);

  const inactiveBranchMatch = matchTaskByBranch(texts, inactiveTasks);
  if (inactiveBranchMatch !== undefined) return toTaskScope(inactiveBranchMatch);

  // Tier 2: explicit PR number with no matching Board task.
  const firstPrRef = prRefs[0];
  if (firstPrRef !== undefined) {
    return {
      scopeKey: `pr:${firstPrRef.number}`,
      scopeLabel: `PR #${firstPrRef.number}`,
      taskId: null,
      taskReviewRound: 0,
    };
  }

  // Tier 3: normalized branch or cleaned title fallback.
  const fallbackBranch = extractFallbackBranch(texts);
  const firstPromptLine = input.taskPrompt.split(/\r?\n/, 1)[0] ?? "";
  const slug = normalizeSlug(
    fallbackBranch ?? (titleText.length > 0 ? titleText : firstPromptLine),
  );
  return {
    scopeKey: `target:${slug}`,
    scopeLabel: slug,
    taskId: null,
    taskReviewRound: 0,
  };
}

export function formatReviewRoundBanner(input: {
  readonly roundNumber: number;
  readonly effectiveCap: number;
  readonly isFinalRound: boolean;
}): string {
  if (input.isFinalRound && input.roundNumber === 1) {
    return `[Project Hub Review - Final Round R${input.roundNumber}/${input.effectiveCap} (Single-Pass Review): Classify findings strictly as P1 (blocker: broken intended behavior, security/auth bug, data loss, or regression), P2 (real bug users or callers will actually hit), or nit (non-blocking: style, minor polish, or extreme edge cases users will almost never hit where the fix is disproportionate). Only REQUEST_CHANGES for concrete P0/P1 bugs, regressions, security, or data-loss issues; report P2s and nits as non-blocking notes so the branch can converge and land.]`;
  }
  if (input.isFinalRound && input.roundNumber > 1) {
    return `[Project Hub Review - Final Round R${input.roundNumber}/${input.effectiveCap} (Blocker Verification Only): Verify prior fixes and check only for concrete P0/P1 bugs, regressions, security, or data-loss issues. Do not reopen settled design choices or REQUEST_CHANGES for P2s, nits, or extreme/speculative edge cases; report non-blockers as notes so the branch can converge and land.]`;
  }
  return `[Project Hub Review - Round ${input.roundNumber}/${input.effectiveCap} (Full Review): Classify findings strictly as P1 (blocker: broken intended behavior, security/auth bug, data loss, or regression), P2 (real bug users or callers will actually hit), or nit (non-blocking: style, minor polish, or extreme edge cases users will almost never hit where the fix is disproportionate). Verify every claim against the diff; judge fixes against the task's stated scope and threat model, favoring the smallest sound design over speculative machinery.]`;
}

export function prependReviewRoundBanner(
  taskPrompt: string,
  input: {
    readonly roundNumber: number;
    readonly effectiveCap: number;
    readonly isFinalRound: boolean;
  },
): string {
  let body = taskPrompt.trimStart();
  while (LEADING_REVIEW_BANNER_REGEX.test(body)) {
    body = body.replace(LEADING_REVIEW_BANNER_REGEX, "").trimStart();
  }
  return `${formatReviewRoundBanner(input)}\n\n${body}`;
}
