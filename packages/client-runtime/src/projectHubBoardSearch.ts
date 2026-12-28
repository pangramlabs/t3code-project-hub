import {
  boardTaskDisplayStatus,
  parseProjectBoardBranch,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskDisplayStatus,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";

export type ProjectBoardTaskStatusFilter = "all" | ProjectBoardTaskDisplayStatus;

export type ProjectBoardTaskSort = "priority" | "updated" | "seq_desc" | "seq_asc";

export interface ProjectBoardComposerDraft {
  readonly body: string;
  readonly kind: ProjectBoardPostKind;
}

export type ProjectBoardComposerDraftMap = Readonly<Record<string, ProjectBoardComposerDraft>>;

export const DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT: ProjectBoardComposerDraft = {
  body: "",
  kind: "note",
};

export interface ProjectBoardLabelFacet {
  readonly label: string;
  readonly count: number;
}

export interface ParsedBoardSearchQuery {
  readonly tokens: ReadonlyArray<string>;
  readonly textTokens: ReadonlyArray<string>;
  readonly labelTokens: ReadonlyArray<string>;
}

export type WorkerThreadTitleLookup =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

export interface ProjectBoardFilterInput {
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly allTasks?: ReadonlyArray<ProjectBoardTask>;
  readonly query: string;
  readonly statusFilter: ProjectBoardTaskStatusFilter;
  readonly labelFilter?: string | null;
  readonly selectedLabels?: ReadonlyArray<string>;
  readonly sortBy?: ProjectBoardTaskSort;
  readonly workerThreadTitles?: WorkerThreadTitleLookup;
}

export interface ProjectBoardStatusCounts {
  readonly all: number;
  readonly waiting: number;
  readonly ready: number;
  readonly claimed: number;
  readonly blocked: number;
  readonly in_review: number;
  readonly completed: number;
  readonly failed: number;
  readonly canceled: number;
}

export interface ProjectBoardFilterResult {
  readonly tokens: ReadonlyArray<string>;
  readonly textTokens: ReadonlyArray<string>;
  readonly queryLabels: ReadonlyArray<string>;
  readonly selectedLabels: ReadonlyArray<string>;
  readonly activeLabelFilters: ReadonlyArray<string>;
  readonly normalizedLabelFilter: string | null;
  readonly hasSearchQuery: boolean;
  readonly hasActiveFilters: boolean;
  readonly hasActiveTaskFilters: boolean;
  readonly hasActivePostFilters: boolean;
  readonly availableLabelFacets: ReadonlyArray<ProjectBoardLabelFacet>;
  readonly statusCounts: ProjectBoardStatusCounts;
  readonly tasks: ReadonlyArray<ProjectBoardTask>;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly totalTaskCount: number;
  readonly totalPostCount: number;
  readonly matchedTaskCount: number;
  readonly matchedPostCount: number;
}

const LABEL_PREFIX = "label:";
const TASK_SEQ_MENTION_IN_BODY_REGEX = /(?:^|[^a-z0-9_])task:#(\d+)(?=$|[^0-9a-z_])/gi;
const TASK_SEQ_MENTION_EXACT_REGEX = /^task:#(\d+)$/i;

function isWhitespaceChar(char: string): boolean {
  return char.trim().length === 0;
}

function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function compareIsoTimestampsDesc(a: string, b: string): number {
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== null && bMs !== null) {
    return bMs - aMs;
  }
  if (aMs !== null) {
    return -1;
  }
  if (bMs !== null) {
    return 1;
  }
  return 0;
}

export function getBoardComposerDraftKey(input: {
  readonly focusedTaskId: string | null;
  readonly selectedChannelId: string | null;
}): string {
  if (input.focusedTaskId !== null) {
    return `task:${input.focusedTaskId}`;
  }
  return `channel:${input.selectedChannelId ?? "all"}`;
}

export function getBoardComposerDraft(
  drafts: ProjectBoardComposerDraftMap,
  key: string,
): ProjectBoardComposerDraft {
  return Object.hasOwn(drafts, key) ? drafts[key]! : DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT;
}

export function updateBoardComposerDraft(
  drafts: ProjectBoardComposerDraftMap,
  key: string,
  updater: (prev: ProjectBoardComposerDraft) => ProjectBoardComposerDraft,
): ProjectBoardComposerDraftMap {
  const prev = getBoardComposerDraft(drafts, key);
  const next = updater(prev);
  if (next.body === prev.body && next.kind === prev.kind) {
    return drafts;
  }
  if (next.body === "" && next.kind === DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT.kind) {
    if (!Object.hasOwn(drafts, key)) {
      return drafts;
    }
    const copy = { ...drafts };
    delete copy[key];
    return copy;
  }
  return {
    ...drafts,
    [key]: next,
  };
}

export function clearSubmittedBoardComposerDraft(
  drafts: ProjectBoardComposerDraftMap,
  key: string,
  submittedDraft: ProjectBoardComposerDraft,
): ProjectBoardComposerDraftMap {
  const current = getBoardComposerDraft(drafts, key);
  if (current !== submittedDraft) {
    return drafts;
  }
  return updateBoardComposerDraft(drafts, key, (prev) => ({
    ...prev,
    body: "",
  }));
}

function normalizeUniqueLabels(labels: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

export function tokenizeBoardSearchQuery(query: string): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return [];
  }
  return normalized.split(/\s+/).filter((token) => token.length > 0);
}

export function parseBoardSearchQuery(query: string): ParsedBoardSearchQuery {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return { tokens: [], textTokens: [], labelTokens: [] };
  }

  const tokens: string[] = [];
  const textTokens: string[] = [];
  const labelTokens: string[] = [];
  const seenLabels = new Set<string>();

  const len = trimmed.length;
  let index = 0;

  while (index < len) {
    while (index < len && isWhitespaceChar(trimmed[index]!)) {
      index += 1;
    }
    if (index >= len) {
      break;
    }

    if (trimmed.slice(index, index + LABEL_PREFIX.length).toLowerCase() === LABEL_PREFIX) {
      const valueStart = index + LABEL_PREFIX.length;
      const quoteChar = trimmed[valueStart];
      if (quoteChar === '"' || quoteChar === "'") {
        const closeQuoteIndex = trimmed.indexOf(quoteChar, valueStart + 1);
        if (closeQuoteIndex !== -1) {
          const rawToken = trimmed.slice(index, closeQuoteIndex + 1);
          const cleanedLabel = trimmed
            .slice(valueStart + 1, closeQuoteIndex)
            .trim()
            .toLowerCase();
          tokens.push(rawToken.toLowerCase());
          if (cleanedLabel.length > 0 && !seenLabels.has(cleanedLabel)) {
            seenLabels.add(cleanedLabel);
            labelTokens.push(cleanedLabel);
          }
          // Advance right past the closing quote so glued suffix text becomes the next token.
          index = closeQuoteIndex + 1;
          continue;
        }
      }

      let end = valueStart;
      while (end < len && !isWhitespaceChar(trimmed[end]!)) {
        end += 1;
      }
      const rawToken = trimmed.slice(index, end);
      const cleanedLabel = trimmed.slice(valueStart, end).trim().toLowerCase();
      tokens.push(rawToken.toLowerCase());
      if (cleanedLabel.length > 0 && !seenLabels.has(cleanedLabel)) {
        seenLabels.add(cleanedLabel);
        labelTokens.push(cleanedLabel);
      }
      index = end;
      continue;
    }

    let end = index;
    while (end < len && !isWhitespaceChar(trimmed[end]!)) {
      end += 1;
    }
    const lower = trimmed.slice(index, end).toLowerCase();
    tokens.push(lower);
    textTokens.push(lower);
    index = end;
  }

  return { tokens, textTokens, labelTokens };
}

function isTerminalBoardTaskStatus(status: ProjectBoardTaskDisplayStatus): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export function sortProjectBoardTasks(
  tasks: ReadonlyArray<ProjectBoardTask>,
  sortBy: ProjectBoardTaskSort,
): ReadonlyArray<ProjectBoardTask> {
  if (tasks.length <= 1) {
    return tasks;
  }

  return [...tasks].sort((a, b) => {
    switch (sortBy) {
      case "priority": {
        const aTerminal = isTerminalBoardTaskStatus(boardTaskDisplayStatus(a));
        const bTerminal = isTerminalBoardTaskStatus(boardTaskDisplayStatus(b));
        if (aTerminal !== bTerminal) {
          return aTerminal ? 1 : -1;
        }
        // Lower numeric priority = higher urgency (P0 > P1 > P3 > P50 > P900), matching server ORDER BY priority ASC, seq ASC.
        if (a.priority !== b.priority) {
          return a.priority - b.priority;
        }
        return a.seq - b.seq;
      }
      case "updated": {
        const updatedDiff = compareIsoTimestampsDesc(a.updatedAt, b.updatedAt);
        if (updatedDiff !== 0) {
          return updatedDiff;
        }
        return b.seq - a.seq;
      }
      case "seq_desc":
        return b.seq - a.seq;
      case "seq_asc":
        return a.seq - b.seq;
    }
  });
}

export function extractTaskSeqMentionsFromPost(post: ProjectBoardPost): ReadonlyArray<number> {
  const seen = new Set<number>();
  const seqs: number[] = [];

  for (const mention of post.mentions) {
    const match = TASK_SEQ_MENTION_EXACT_REGEX.exec(mention.trim());
    if (match?.[1] !== undefined) {
      const seq = Number.parseInt(match[1], 10);
      if (Number.isInteger(seq) && seq > 0 && String(seq) === match[1] && !seen.has(seq)) {
        seen.add(seq);
        seqs.push(seq);
      }
    }
  }

  TASK_SEQ_MENTION_IN_BODY_REGEX.lastIndex = 0;
  let bodyMatch = TASK_SEQ_MENTION_IN_BODY_REGEX.exec(post.body);
  while (bodyMatch !== null) {
    const raw = bodyMatch[1];
    if (raw !== undefined) {
      const seq = Number.parseInt(raw, 10);
      if (Number.isInteger(seq) && seq > 0 && String(seq) === raw && !seen.has(seq)) {
        seen.add(seq);
        seqs.push(seq);
      }
    }
    bodyMatch = TASK_SEQ_MENTION_IN_BODY_REGEX.exec(post.body);
  }

  return seqs;
}

export function isBoardPostLinkedToTask(
  post: ProjectBoardPost,
  task: Pick<ProjectBoardTask, "id" | "seq">,
): boolean {
  if (post.taskId === task.id) {
    return true;
  }
  return extractTaskSeqMentionsFromPost(post).includes(task.seq);
}

export function getLinkedBoardPostsForTask(
  task: Pick<ProjectBoardTask, "id" | "seq">,
  posts: ReadonlyArray<ProjectBoardPost>,
): ReadonlyArray<ProjectBoardPost> {
  return posts.filter((post) => isBoardPostLinkedToTask(post, task));
}

export function countLinkedBoardPostsByTaskId(
  tasks: ReadonlyArray<Pick<ProjectBoardTask, "id" | "seq">>,
  posts: ReadonlyArray<ProjectBoardPost>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const taskIdBySeq = new Map<number, string>();
  for (const task of tasks) {
    taskIdBySeq.set(task.seq, task.id);
  }

  for (const post of posts) {
    const matchedIds = new Set<string>();
    if (post.taskId !== null) {
      matchedIds.add(post.taskId);
    }
    for (const seq of extractTaskSeqMentionsFromPost(post)) {
      const targetId = taskIdBySeq.get(seq);
      if (targetId !== undefined) {
        matchedIds.add(targetId);
      }
    }
    for (const taskId of matchedIds) {
      counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    }
  }

  return counts;
}

function resolveWorkerThreadTitle(
  threadId: string,
  lookup: WorkerThreadTitleLookup | undefined,
): string | undefined {
  if (!lookup) {
    return undefined;
  }
  if (lookup instanceof Map) {
    return lookup.get(threadId);
  }
  return Object.hasOwn(lookup, threadId)
    ? (lookup as Readonly<Record<string, string>>)[threadId]
    : undefined;
}

function taskHasAllLabels(
  task: ProjectBoardTask,
  requiredLabelsLower: ReadonlyArray<string>,
): boolean {
  if (requiredLabelsLower.length === 0) {
    return true;
  }
  const taskLabelsLower = new Set(
    task.labels.map((label) => label.trim().toLowerCase()).filter((label) => label.length > 0),
  );
  return requiredLabelsLower.every((label) => taskLabelsLower.has(label));
}

export function boardTaskLinks(
  task: Pick<ProjectBoardTask, "linkedBranch" | "linkedPrUrl" | "review">,
) {
  const ref = parseProjectBoardBranch(task.review?.branch ?? task.linkedBranch);
  const branch = ref.repository ? `${ref.repository} · ${ref.branch}` : ref.branch;
  if (task.linkedPrUrl) {
    try {
      const url = new URL(task.linkedPrUrl);
      if (url.protocol === "https:" || url.protocol === "http:") {
        const match = /\/([^/]+)\/(?:-\/)?(?:pulls?|merge_requests)\/(\d+)(?:\/|$)/.exec(
          url.pathname,
        );
        return {
          branch,
          pr: {
            href: url.href,
            label: match ? `${match[1]}#${match[2]}` : url.host + url.pathname,
          },
        };
      }
    } catch {
      // Older tasks can contain free text in the PR field.
    }
  }
  return { branch, pr: null };
}

export function matchesProjectBoardTask(
  task: ProjectBoardTask,
  tokens: ReadonlyArray<string>,
  workerThreadTitles?: WorkerThreadTitleLookup,
): boolean {
  if (tokens.length === 0) {
    return true;
  }

  const fields: string[] = [
    `#${task.seq}`,
    task.title.toLowerCase(),
    task.description.toLowerCase(),
    task.linkedBranch?.toLowerCase() ?? "",
    task.linkedPrUrl?.toLowerCase() ?? "",
    task.status.toLowerCase(),
    boardTaskDisplayStatus(task).replaceAll("_", " "),
  ];

  for (const label of task.labels) {
    fields.push(label.toLowerCase());
  }

  if (task.claimedByThreadId) {
    fields.push(task.claimedByThreadId.toLowerCase());
    const workerTitle = resolveWorkerThreadTitle(task.claimedByThreadId, workerThreadTitles);
    if (workerTitle && workerTitle.trim().length > 0) {
      fields.push(workerTitle.toLowerCase());
    }
  }

  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

function collectTasksLinkedToPost(
  post: ProjectBoardPost,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
  taskBySeq?: ReadonlyMap<number, ProjectBoardTask>,
): ReadonlyArray<ProjectBoardTask> {
  const linked: ProjectBoardTask[] = [];
  const seen = new Set<string>();
  if (post.taskId) {
    const direct = taskById.get(post.taskId);
    if (direct) {
      seen.add(direct.id);
      linked.push(direct);
    }
  }
  if (taskBySeq) {
    for (const seq of extractTaskSeqMentionsFromPost(post)) {
      const mentioned = taskBySeq.get(seq);
      if (mentioned && !seen.has(mentioned.id)) {
        seen.add(mentioned.id);
        linked.push(mentioned);
      }
    }
  }
  return linked;
}

export function matchesProjectBoardPost(
  post: ProjectBoardPost,
  tokens: ReadonlyArray<string>,
  taskById: ReadonlyMap<string, ProjectBoardTask>,
  options?: {
    readonly taskBySeq?: ReadonlyMap<number, ProjectBoardTask>;
    readonly requiredLabelsLower?: ReadonlyArray<string>;
  },
): boolean {
  const linkedTasks = collectTasksLinkedToPost(post, taskById, options?.taskBySeq);

  if (options?.requiredLabelsLower && options.requiredLabelsLower.length > 0) {
    const matchesLabel = linkedTasks.some((task) =>
      taskHasAllLabels(task, options.requiredLabelsLower!),
    );
    if (!matchesLabel) {
      return false;
    }
  }

  if (tokens.length === 0) {
    return true;
  }

  const fields: string[] = [
    post.body.toLowerCase(),
    post.authorLabel.toLowerCase(),
    post.kind.toLowerCase(),
  ];

  if (post.kind.includes("_")) {
    fields.push(post.kind.replaceAll("_", " ").toLowerCase());
  }

  for (const linkedTask of linkedTasks) {
    fields.push(`#${linkedTask.seq}`, linkedTask.title.toLowerCase());
    for (const label of linkedTask.labels) {
      fields.push(label.toLowerCase());
    }
  }

  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

export function collectBoardLabels(tasks: ReadonlyArray<ProjectBoardTask>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const task of tasks) {
    for (const label of task.labels) {
      const trimmed = label.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(trimmed);
    }
  }
  return labels.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function collectBoardLabelFacets(
  tasks: ReadonlyArray<ProjectBoardTask>,
  preservedLabels?: ReadonlyArray<string>,
): ReadonlyArray<ProjectBoardLabelFacet> {
  const byKey = new Map<string, { readonly label: string; count: number }>();
  for (const task of tasks) {
    const seenInTask = new Set<string>();
    for (const label of task.labels) {
      const trimmed = label.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seenInTask.has(key)) continue;
      seenInTask.add(key);
      const existing = byKey.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        byKey.set(key, { label: trimmed, count: 1 });
      }
    }
  }
  if (preservedLabels !== undefined) {
    for (const label of preservedLabels) {
      const trimmed = label.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, { label: trimmed, count: 0 });
      }
    }
  }

  return [...byKey.values()]
    .map((entry) => ({ label: entry.label, count: entry.count }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    });
}

export function filterBoardLabelFacets(
  facets: ReadonlyArray<ProjectBoardLabelFacet>,
  query: string,
): ReadonlyArray<ProjectBoardLabelFacet> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return facets;
  }
  return facets.filter((facet) => facet.label.toLowerCase().includes(normalized));
}

export function toggleBoardSelectedLabel(
  selectedLabels: ReadonlyArray<string>,
  label: string,
): ReadonlyArray<string> {
  const trimmed = label.trim();
  if (trimmed.length === 0) {
    return selectedLabels;
  }
  const lower = trimmed.toLowerCase();
  const exists = selectedLabels.some((existing) => existing.trim().toLowerCase() === lower);
  if (exists) {
    return selectedLabels.filter((existing) => existing.trim().toLowerCase() !== lower);
  }
  return [...selectedLabels, trimmed];
}

export function removeBoardSelectedLabel(
  selectedLabels: ReadonlyArray<string>,
  label: string,
): ReadonlyArray<string> {
  const lower = label.trim().toLowerCase();
  if (lower.length === 0) {
    return selectedLabels;
  }
  const next = selectedLabels.filter((existing) => existing.trim().toLowerCase() !== lower);
  return next.length === selectedLabels.length ? selectedLabels : next;
}

export function filterProjectHubBoard(input: ProjectBoardFilterInput): ProjectBoardFilterResult {
  const parsed = parseBoardSearchQuery(input.query);
  const explicitLabels = normalizeUniqueLabels([
    ...(input.selectedLabels ?? []),
    ...(input.labelFilter !== undefined && input.labelFilter !== null ? [input.labelFilter] : []),
  ]);
  const activeLabelFilters = normalizeUniqueLabels([...explicitLabels, ...parsed.labelTokens]);
  const activeLabelFiltersLower = activeLabelFilters.map((label) => label.toLowerCase());
  const normalizedLabelFilter = explicitLabels[0] ?? null;
  const hasSearchQuery = parsed.textTokens.length > 0 || parsed.labelTokens.length > 0;
  const hasActiveTaskFilters =
    hasSearchQuery || input.statusFilter !== "all" || activeLabelFilters.length > 0;
  const hasActivePostFilters = hasSearchQuery;
  const hasActiveFilters = hasActiveTaskFilters;

  const taskById = new Map<string, ProjectBoardTask>();
  const taskBySeq = new Map<number, ProjectBoardTask>();
  for (const task of input.allTasks ?? input.tasks) {
    taskById.set(task.id, task);
    taskBySeq.set(task.seq, task);
  }

  const counts = {
    all: 0,
    waiting: 0,
    ready: 0,
    claimed: 0,
    blocked: 0,
    in_review: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
  };

  const tasksMatchingQueryAndLabel: ProjectBoardTask[] = [];
  for (const task of input.tasks) {
    if (!taskHasAllLabels(task, activeLabelFiltersLower)) {
      continue;
    }
    if (!matchesProjectBoardTask(task, parsed.textTokens, input.workerThreadTitles)) {
      continue;
    }
    tasksMatchingQueryAndLabel.push(task);
    counts.all += 1;
    counts[boardTaskDisplayStatus(task)] += 1;
  }

  const statusFilteredTasks =
    input.statusFilter === "all"
      ? tasksMatchingQueryAndLabel
      : tasksMatchingQueryAndLabel.filter(
          (task) => boardTaskDisplayStatus(task) === input.statusFilter,
        );

  const availableLabelFacets = collectBoardLabelFacets(statusFilteredTasks, explicitLabels);

  const tasks =
    input.sortBy !== undefined
      ? sortProjectBoardTasks(statusFilteredTasks, input.sortBy)
      : statusFilteredTasks;

  const posts = hasSearchQuery
    ? input.posts.filter((post) =>
        matchesProjectBoardPost(post, parsed.textTokens, taskById, {
          taskBySeq,
          requiredLabelsLower: parsed.labelTokens,
        }),
      )
    : input.posts;

  return {
    tokens: parsed.tokens,
    textTokens: parsed.textTokens,
    queryLabels: parsed.labelTokens,
    selectedLabels: explicitLabels,
    activeLabelFilters,
    normalizedLabelFilter,
    hasSearchQuery,
    hasActiveFilters,
    hasActiveTaskFilters,
    hasActivePostFilters,
    availableLabelFacets,
    statusCounts: counts,
    tasks,
    posts,
    totalTaskCount: input.tasks.length,
    totalPostCount: input.posts.length,
    matchedTaskCount: tasks.length,
    matchedPostCount: posts.length,
  };
}

export const PROJECT_HUB_BOARD_PAGE_LIMIT = 50;
export const PROJECT_HUB_BOARD_HISTORY_LIMIT = 500;

/** Uses bounded 50-item cursor pages on upgraded servers, preserving 500-item history on older hosts. */
export function resolveBoardScopedPostsLimit(
  snapshot: Pick<ProjectHubSnapshot, "recentPostsTotalCount">,
): number {
  return snapshot.recentPostsTotalCount !== undefined
    ? PROJECT_HUB_BOARD_PAGE_LIMIT
    : PROJECT_HUB_BOARD_HISTORY_LIMIT;
}

function compareBoardPostsDesc(
  a: Pick<ProjectBoardPost, "createdAt" | "id">,
  b: Pick<ProjectBoardPost, "createdAt" | "id">,
): number {
  const timeDiff = compareIsoTimestampsDesc(a.createdAt, b.createdAt);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  if (a.id === b.id) return 0;
  return b.id > a.id ? 1 : -1;
}

export function mergeScopedBoardPosts(input: {
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly scopedPosts: ReadonlyArray<ProjectBoardPost> | null;
  readonly pinnedPost?: ProjectBoardPost | null;
  readonly channelId: string | null;
  readonly taskId: string | null;
  readonly taskSeq?: number | null;
}): ReadonlyArray<ProjectBoardPost> {
  const matchesScope = (post: ProjectBoardPost) => {
    if (input.taskId !== null) {
      if (input.taskSeq !== undefined && input.taskSeq !== null) {
        return isBoardPostLinkedToTask(post, { id: input.taskId, seq: input.taskSeq });
      }
      return post.taskId === input.taskId;
    }
    if (input.channelId !== null) return post.channelId === input.channelId;
    return true;
  };

  const pinned =
    input.pinnedPost !== undefined && input.pinnedPost !== null && matchesScope(input.pinnedPost)
      ? input.pinnedPost
      : null;

  const sortPostsDesc = (posts: ReadonlyArray<ProjectBoardPost>): ReadonlyArray<ProjectBoardPost> =>
    [...posts].sort(compareBoardPostsDesc);

  if (input.scopedPosts === null && pinned === null) {
    return sortPostsDesc(input.snapshotPosts.filter(matchesScope));
  }

  const byId = new Map<string, ProjectBoardPost>();
  if (input.scopedPosts !== null) {
    for (const post of input.scopedPosts) {
      if (matchesScope(post)) {
        byId.set(post.id, post);
      }
    }
  }
  for (const post of input.snapshotPosts) {
    if (matchesScope(post) && !byId.has(post.id)) {
      byId.set(post.id, post);
    }
  }
  if (pinned !== null && !byId.has(pinned.id)) {
    byId.set(pinned.id, pinned);
  }
  return sortPostsDesc([...byId.values()]);
}
