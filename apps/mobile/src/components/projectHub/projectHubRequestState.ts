import {
  mergeScopedBoardPosts,
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
  PROJECT_HUB_BOARD_PAGE_LIMIT,
  resolveBoardScopedPostsLimit,
} from "@t3tools/client-runtime/project-hub-board-search";
import type { ProjectBoardPost } from "@t3tools/contracts/projectHub";

export {
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
  PROJECT_HUB_BOARD_PAGE_LIMIT,
  resolveBoardScopedPostsLimit,
};

/**
 * Determines whether tapping an artifact version chip should trigger a fresh read RPC.
 * Re-tapping the already loaded active version (without an error) is a no-op so loading never hangs.
 */
export function shouldReloadArtifactVersion(input: {
  readonly activeVersion: number | null;
  readonly targetVersion: number;
  readonly hasLoadedVersion: boolean;
  readonly hasError: boolean;
}): boolean {
  if (input.hasError || !input.hasLoadedVersion) return true;
  return input.activeVersion !== input.targetVersion;
}

export interface LatestRequestTracker {
  next(): number;
  invalidate(): number;
  isCurrent(requestId: number): boolean;
  current(): number;
}

/**
 * Monotonic request sequence guard used to discard stale async RPC responses when a user
 * clears a query, changes scope, or fires a newer request while an earlier one is in flight.
 */
export function createLatestRequestTracker(): LatestRequestTracker {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    invalidate() {
      seq += 1;
      return seq;
    },
    isCurrent(requestId: number) {
      return requestId === seq;
    },
    current() {
      return seq;
    },
  };
}

export interface MemorySearchState<THit> {
  readonly searching: boolean;
  readonly hits: ReadonlyArray<THit> | null;
  readonly error: string | null;
}

export function createInitialMemorySearchState<THit>(): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error: null,
  };
}

export function reduceMemorySearchStart<THit>(
  prev: MemorySearchState<THit>,
): MemorySearchState<THit> {
  return {
    searching: true,
    hits: prev.hits,
    error: null,
  };
}

export function reduceMemorySearchSuccess<THit>(
  hits: ReadonlyArray<THit>,
): MemorySearchState<THit> {
  return {
    searching: false,
    hits,
    error: null,
  };
}

export function reduceMemorySearchError<THit>(error: string): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error,
  };
}

export function reduceMemorySearchClear<THit>(): MemorySearchState<THit> {
  return {
    searching: false,
    hits: null,
    error: null,
  };
}

export type BoardHighlightScrollAction =
  | { readonly action: "reset" }
  | { readonly action: "wait" }
  | { readonly action: "scroll"; readonly postId: string; readonly index: number };

export interface ScopedBoardHistoryScopeInput {
  readonly environmentId: string;
  readonly projectId: string;
  readonly channelId: string | null;
  readonly taskId: string | null;
}

export interface ScopedBoardHistoryRequestKeyInput extends ScopedBoardHistoryScopeInput {
  readonly snapshotRevision: number;
  readonly fetchNonce: number;
}

export interface ScopedBoardHistoryState {
  readonly requestKey: string | null;
  readonly scopeKey: string;
  readonly posts: ReadonlyArray<ProjectBoardPost> | null;
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
  readonly totalCount?: number | null;
  readonly pagedOlder?: boolean;
  readonly error: string | null;
}

/**
 * Builds the canonical scope key for channel/task-scoped board history, or `null` for
 * unscoped ("All") views.
 */
export function buildScopedBoardHistoryScopeKey(
  input: ScopedBoardHistoryScopeInput,
): string | null {
  if (input.taskId !== null) {
    return JSON.stringify([input.environmentId, input.projectId, "task", input.taskId]);
  }
  if (input.channelId !== null) {
    return JSON.stringify([input.environmentId, input.projectId, "channel", input.channelId]);
  }
  return null;
}

/**
 * Builds the canonical request key for a scoped board history fetch from every input that
 * causes `ProjectHubBoardTab`'s scoped history effect to run a fresh fetch. Returns `null`
 * for unscoped ("All") views that do not fetch scoped history.
 */
export function buildScopedBoardHistoryRequestKey(
  input: ScopedBoardHistoryRequestKeyInput,
): string | null {
  const scopeKey = buildScopedBoardHistoryScopeKey(input);
  if (scopeKey === null) return null;
  return JSON.stringify([scopeKey, input.snapshotRevision, input.fetchNonce]);
}

/**
 * Clears cached/settled scoped history whenever the active board scope switches to `"All"`
 * or a different channel/task. When entering a scope pre-seeded for display, preserves its
 * seeded `posts` while keeping `requestKey: null` until that scope's RPC settles.
 */
export function retainScopedBoardHistoryOnScopeChange<
  TState extends { readonly scopeKey: string; readonly requestKey: string | null },
>(state: TState | null, nextScopeKey: string | null): TState | null {
  if (state === null || nextScopeKey === null) return null;
  if (state.scopeKey !== nextScopeKey) return null;
  return state.requestKey === null ? state : { ...state, requestKey: null };
}

/**
 * Seeds display rows from a legacy `resolveBoardPostById` fallback without claiming RPC
 * settlement (`requestKey: null`). Preserves an already-settled state for the active request.
 */
export function seedScopedBoardHistoryPosts(
  prev: ScopedBoardHistoryState | null,
  input: {
    readonly scopeKey: string;
    readonly activeHistoryRequestKey: string | null;
    readonly posts: ReadonlyArray<ProjectBoardPost>;
  },
): ScopedBoardHistoryState {
  if (
    prev !== null &&
    prev.scopeKey === input.scopeKey &&
    input.activeHistoryRequestKey !== null &&
    prev.requestKey === input.activeHistoryRequestKey
  ) {
    return prev;
  }
  return {
    requestKey: null,
    scopeKey: input.scopeKey,
    posts: input.posts,
    error: null,
  };
}

export function settleScopedBoardHistorySuccess(input: {
  readonly requestKey: string;
  readonly scopeKey: string;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly nextCursor?: string | null | undefined;
  readonly hasMore?: boolean | undefined;
  readonly totalCount?: number | null | undefined;
}): ScopedBoardHistoryState {
  return {
    requestKey: input.requestKey,
    scopeKey: input.scopeKey,
    posts: input.posts,
    ...(input.nextCursor !== undefined ? { nextCursor: input.nextCursor } : {}),
    ...(input.hasMore !== undefined ? { hasMore: input.hasMore } : {}),
    ...(input.totalCount !== undefined ? { totalCount: input.totalCount } : {}),
    error: null,
  };
}

/**
 * Merges a refreshed first page into existing scoped history for the same scope so unrelated
 * snapshot revisions never discard older pages the user already loaded.
 */
export function mergeRefreshedScopedBoardHistory(
  prev: ScopedBoardHistoryState | null,
  input: {
    readonly requestKey: string;
    readonly scopeKey: string;
    readonly posts: ReadonlyArray<ProjectBoardPost>;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
    readonly channelId: string | null;
    readonly taskId: string | null;
    readonly taskSeq?: number | null;
  },
): ScopedBoardHistoryState {
  if (
    prev === null ||
    prev.scopeKey !== input.scopeKey ||
    prev.posts === null ||
    prev.pagedOlder !== true
  ) {
    return {
      requestKey: input.requestKey,
      scopeKey: input.scopeKey,
      posts: input.posts,
      nextCursor: input.nextCursor,
      hasMore: input.hasMore,
      totalCount: input.totalCount,
      pagedOlder: false,
      error: null,
    };
  }
  const merged = mergeScopedBoardPosts({
    snapshotPosts: input.posts,
    scopedPosts: prev.posts,
    channelId: input.channelId,
    taskId: input.taskId,
    taskSeq: input.taskSeq ?? null,
  });
  return {
    requestKey: input.requestKey,
    scopeKey: input.scopeKey,
    posts: merged,
    nextCursor: prev.nextCursor ?? null,
    hasMore: prev.hasMore ?? false,
    totalCount:
      input.totalCount !== null
        ? Math.max(merged.length, input.totalCount)
        : (prev.totalCount ?? null),
    pagedOlder: true,
    error: null,
  };
}

/** Appends a cursor-paginated older page of posts onto the active scoped history state. */
export function appendScopedBoardHistoryPage(
  prev: ScopedBoardHistoryState | null,
  input: {
    readonly scopeKey: string;
    readonly posts: ReadonlyArray<ProjectBoardPost>;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
    readonly channelId: string | null;
    readonly taskId: string | null;
    readonly taskSeq?: number | null;
  },
): ScopedBoardHistoryState | null {
  if (prev === null || prev.scopeKey !== input.scopeKey) return prev;
  const merged = mergeScopedBoardPosts({
    snapshotPosts: [],
    scopedPosts: [...(prev.posts ?? []), ...input.posts],
    channelId: input.channelId,
    taskId: input.taskId,
    taskSeq: input.taskSeq ?? null,
  });
  return {
    ...prev,
    posts: merged,
    nextCursor: input.nextCursor,
    hasMore: input.hasMore,
    totalCount:
      input.totalCount !== null
        ? Math.max(merged.length, input.totalCount)
        : prev.totalCount != null
          ? Math.max(merged.length, prev.totalCount)
          : null,
    pagedOlder: true,
    error: null,
  };
}

export interface AllBoardPostsHistoryState {
  readonly scopeKey: string;
  readonly posts: ReadonlyArray<ProjectBoardPost>;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number | null;
}

/**
 * Persists seen live `snapshot.recentPosts` into retained Board All history so posts that
 * arrive after older pages were loaded never disappear when they later age out of the 100-item
 * bounded snapshot window.
 */
export function accumulateLiveBoardPostsIntoAllPosts(
  prev: AllBoardPostsHistoryState | null,
  input: {
    readonly scopeKey: string;
    readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
    readonly snapshotNextCursor?: string | null | undefined;
    readonly snapshotTotalCount?: number | undefined;
  },
): AllBoardPostsHistoryState | null {
  if (prev === null || prev.scopeKey !== input.scopeKey) return prev;
  const prevIds = new Set(prev.posts.map((post) => post.id));
  if (
    input.snapshotPosts.length > 0 &&
    prev.posts.length > 0 &&
    (input.snapshotNextCursor ?? null) !== null &&
    !input.snapshotPosts.some((post) => prevIds.has(post.id))
  ) {
    return null;
  }
  const merged = mergeScopedBoardPosts({
    snapshotPosts: input.snapshotPosts,
    scopedPosts: prev.posts,
    channelId: null,
    taskId: null,
  });
  let addedCount = 0;
  for (const post of merged) {
    if (!prevIds.has(post.id)) {
      addedCount += 1;
    }
  }
  const nextTotalCount =
    input.snapshotTotalCount !== undefined
      ? Math.max(merged.length, input.snapshotTotalCount)
      : prev.totalCount === null
        ? null
        : Math.max(merged.length, prev.totalCount + addedCount);
  const changed =
    addedCount > 0 ||
    merged.length !== prev.posts.length ||
    merged.some((post, index) => post.id !== prev.posts[index]?.id) ||
    nextTotalCount !== prev.totalCount;
  if (!changed) return prev;
  return {
    ...prev,
    posts: merged,
    totalCount: nextTotalCount,
  };
}

/**
 * Persists seen live `snapshot.recentPosts` matching the active scoped channel/task into retained
 * scoped history so live posts remain visible even if they later age out of `snapshot.recentPosts`.
 */
export function accumulateLiveBoardPostsIntoScopedHistory(
  prev: ScopedBoardHistoryState | null,
  input: {
    readonly scopeKey: string;
    readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
    readonly channelId: string | null;
    readonly taskId: string | null;
    readonly taskSeq?: number | null;
  },
): ScopedBoardHistoryState | null {
  if (prev === null || prev.scopeKey !== input.scopeKey || prev.posts === null) return prev;
  const prevPosts = prev.posts;
  const merged = mergeScopedBoardPosts({
    snapshotPosts: input.snapshotPosts,
    scopedPosts: prevPosts,
    channelId: input.channelId,
    taskId: input.taskId,
    taskSeq: input.taskSeq ?? null,
  });
  const prevIds = new Set(prevPosts.map((post) => post.id));
  let addedCount = 0;
  for (const post of merged) {
    if (!prevIds.has(post.id)) {
      addedCount += 1;
    }
  }
  const changed =
    addedCount > 0 ||
    merged.length !== prevPosts.length ||
    merged.some((post, index) => post.id !== prevPosts[index]?.id);
  if (!changed) return prev;
  return {
    ...prev,
    posts: merged,
    ...(prev.totalCount !== undefined
      ? {
          totalCount:
            prev.totalCount === null ? null : Math.max(merged.length, prev.totalCount + addedCount),
        }
      : {}),
  };
}

export function settleScopedBoardHistoryError(input: {
  readonly requestKey: string;
  readonly scopeKey: string;
  readonly error: string;
}): ScopedBoardHistoryState {
  return {
    requestKey: input.requestKey,
    scopeKey: input.scopeKey,
    posts: null,
    error: input.error,
  };
}

/**
 * Reports whether the exact active scoped board history request has settled (either succeeded
 * or errored). Unscoped ("All") views have `activeHistoryRequestKey === null` and are
 * immediately settled.
 */
export function isScopedBoardHistorySettled(input: {
  readonly activeHistoryRequestKey: string | null;
  readonly settledHistoryRequestKey: string | null;
}): boolean {
  if (input.activeHistoryRequestKey === null) return true;
  return input.settledHistoryRequestKey === input.activeHistoryRequestKey;
}

/**
 * Decides whether the Board feed should reset its scroll lock, wait for in-flight post
 * resolution / scoped history, or scroll once to the highlighted post's settled index.
 */
export function resolveBoardHighlightScrollAction(input: {
  readonly highlightedPostId: string | null;
  readonly highlightNonce?: number;
  readonly pendingPostResolutionId: string | null;
  readonly scopedHistorySettled: boolean;
  readonly highlightedIndex: number;
  readonly lastScrolledPostId: string | null;
  readonly lastScrolledHighlightNonce?: number | null;
}): BoardHighlightScrollAction {
  if (input.highlightedPostId === null) {
    return { action: "reset" };
  }
  if (input.pendingPostResolutionId !== null || !input.scopedHistorySettled) {
    return { action: "wait" };
  }
  if (input.highlightedIndex < 0) {
    return { action: "wait" };
  }
  const samePost = input.lastScrolledPostId === input.highlightedPostId;
  const sameEvent =
    input.highlightNonce === undefined || input.lastScrolledHighlightNonce === input.highlightNonce;
  if (samePost && sameEvent) {
    return { action: "wait" };
  }
  return {
    action: "scroll",
    postId: input.highlightedPostId,
    index: input.highlightedIndex,
  };
}

export type ResolveBoardPostResult =
  | {
      readonly status: "found";
      readonly post: ProjectBoardPost;
      readonly channelPosts: ReadonlyArray<ProjectBoardPost> | null;
    }
  | {
      readonly status: "not_found";
      readonly post: null;
      readonly channelPosts: null;
    }
  | {
      readonly status: "error";
      readonly post: null;
      readonly channelPosts: null;
    };

/**
 * Merges live snapshot posts matching the active channel/task scope with paginated history
 * returned from `projectHub.boardListPosts` and an optional deep-linked pinned post,
 * deduplicating by id (newest first).
 */
export function resolveScopedBoardPosts(input: {
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly scopedPosts: ReadonlyArray<ProjectBoardPost> | null;
  readonly pinnedPost?: ProjectBoardPost | null;
  readonly channelId: string | null;
  readonly taskId: string | null;
  readonly taskSeq?: number | null;
}): ReadonlyArray<ProjectBoardPost> {
  return mergeScopedBoardPosts(input);
}

/**
 * Locates a deep-linked post by id when it is absent from `snapshot.recentPosts`.
 * Tries a direct `postId` lookup first (O(1) on upgraded servers even with >500 newer posts in
 * the same channel), then falls back to project-wide and per-channel scans for older servers that
 * ignore or reject `postId` or enforce smaller row caps (e.g. 200).
 */
export async function resolveBoardPostById(input: {
  readonly postId: string;
  readonly snapshotPosts: ReadonlyArray<ProjectBoardPost>;
  readonly channelIds: ReadonlyArray<string>;
  readonly limit?: number;
  readonly listPosts: (query: {
    readonly postId?: string;
    readonly channelId?: string;
    readonly limit: number;
  }) => Promise<ReadonlyArray<ProjectBoardPost> | null>;
}): Promise<ResolveBoardPostResult> {
  const inSnapshot = input.snapshotPosts.find((post) => post.id === input.postId) ?? null;
  if (inSnapshot !== null) {
    return { status: "found", post: inSnapshot, channelPosts: null };
  }

  const safeListPosts = async (query: {
    readonly postId?: string;
    readonly channelId?: string;
    readonly limit: number;
  }): Promise<ReadonlyArray<ProjectBoardPost> | null> => {
    try {
      return await input.listPosts(query);
    } catch {
      return null;
    }
  };

  const directPosts = await safeListPosts({ postId: input.postId, limit: 1 });
  if (directPosts !== null) {
    const directMatch = directPosts.find((post) => post.id === input.postId) ?? null;
    if (directMatch !== null) {
      return { status: "found", post: directMatch, channelPosts: null };
    }
    if (directPosts.length === 0) {
      return { status: "not_found", post: null, channelPosts: null };
    }
    // Non-empty result without `input.postId` indicates an older server stripped `postId` and
    // returned the latest project post instead; fall through to bounded history scans.
  }

  const limit = input.limit ?? PROJECT_HUB_BOARD_HISTORY_LIMIT;
  let anyFallbackSucceeded = false;
  let hadChannelScanError = false;

  const projectPosts = await safeListPosts({ limit });
  if (projectPosts !== null) {
    anyFallbackSucceeded = true;
    const inProject = projectPosts.find((post) => post.id === input.postId) ?? null;
    if (inProject !== null) {
      return {
        status: "found",
        post: inProject,
        channelPosts: projectPosts.filter((post) => post.channelId === inProject.channelId),
      };
    }
  }

  for (const channelId of input.channelIds) {
    const posts = await safeListPosts({ channelId, limit });
    if (posts === null) {
      hadChannelScanError = true;
      continue;
    }
    anyFallbackSucceeded = true;
    const match = posts.find((post) => post.id === input.postId) ?? null;
    if (match !== null) {
      return { status: "found", post: match, channelPosts: posts };
    }
  }

  if (anyFallbackSucceeded && !hadChannelScanError) {
    return { status: "not_found", post: null, channelPosts: null };
  }
  return { status: "error", post: null, channelPosts: null };
}
