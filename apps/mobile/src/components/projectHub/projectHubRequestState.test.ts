import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectBoardPost, ProjectBoardPostKind } from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import {
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
  accumulateLiveBoardPostsIntoAllPosts,
  accumulateLiveBoardPostsIntoScopedHistory,
  appendScopedBoardHistoryPage,
  buildScopedBoardHistoryRequestKey,
  buildScopedBoardHistoryScopeKey,
  createInitialMemorySearchState,
  createLatestRequestTracker,
  isScopedBoardHistorySettled,
  mergeRefreshedScopedBoardHistory,
  reduceMemorySearchClear,
  reduceMemorySearchError,
  reduceMemorySearchStart,
  reduceMemorySearchSuccess,
  resolveBoardHighlightScrollAction,
  resolveBoardPostById,
  resolveBoardScopedPostsLimit,
  resolveScopedBoardPosts,
  retainScopedBoardHistoryOnScopeChange,
  seedScopedBoardHistoryPosts,
  settleScopedBoardHistoryError,
  settleScopedBoardHistorySuccess,
  shouldReloadArtifactVersion,
  type AllBoardPostsHistoryState,
} from "./projectHubRequestState";
import { boardPostKindLabel } from "./projectHubUtils";

function makePost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string },
): ProjectBoardPost {
  return {
    projectId: ProjectId.make("project-1"),
    channelId: "chan-general",
    taskId: null,
    authorKind: "user",
    authorThreadId: null,
    authorLabel: "User",
    kind: "note",
    body: "Hello",
    artifactIds: [],
    mentions: [],
    createdAt: "2026-11-27T12:00:00.000Z",
    ...overrides,
  };
}

describe("shouldReloadArtifactVersion", () => {
  it("prevents infinite loading when re-tapping the already loaded active version", () => {
    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 2,
        hasLoadedVersion: true,
        hasError: false,
      }),
    ).toBe(false);
  });

  it("reloads when switching versions or retrying after an error", () => {
    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 1,
        hasLoadedVersion: true,
        hasError: false,
      }),
    ).toBe(true);

    expect(
      shouldReloadArtifactVersion({
        activeVersion: 2,
        targetVersion: 2,
        hasLoadedVersion: false,
        hasError: true,
      }),
    ).toBe(true);
  });
});

describe("Memory search stale-request cancellation and error state", () => {
  it("invalidates in-flight search requests when the query is cleared or superseded", () => {
    const tracker = createLatestRequestTracker();
    const first = tracker.next();
    expect(tracker.isCurrent(first)).toBe(true);

    // Clearing invalidates the in-flight request immediately.
    tracker.invalidate();
    expect(tracker.isCurrent(first)).toBe(false);

    // A newer request supersedes an older one.
    const second = tracker.next();
    const third = tracker.next();
    expect(tracker.isCurrent(second)).toBe(false);
    expect(tracker.isCurrent(third)).toBe(true);
  });

  it("keeps search errors distinct from empty search results and resets cleanly on clear", () => {
    let state = createInitialMemorySearchState<string>();
    state = reduceMemorySearchStart(state);
    expect(state.searching).toBe(true);
    expect(state.error).toBeNull();

    state = reduceMemorySearchError("Connection lost");
    expect(state).toEqual({
      searching: false,
      hits: null,
      error: "Connection lost",
    });

    state = reduceMemorySearchSuccess([]);
    expect(state).toEqual({
      searching: false,
      hits: [],
      error: null,
    });

    state = reduceMemorySearchClear();
    expect(state).toEqual({
      searching: false,
      hits: null,
      error: null,
    });
  });
});

describe("resolveScopedBoardPosts", () => {
  it("returns scoped history for quiet channels beyond snapshot.recentPosts and deduplicates newest-first", () => {
    const snapshotPosts = [
      makePost({
        id: "post-general-new",
        channelId: "chan-general",
        createdAt: "2026-11-27T15:00:00.000Z",
      }),
      makePost({
        id: "post-quiet-new",
        channelId: "chan-quiet",
        createdAt: "2026-11-27T14:00:00.000Z",
      }),
    ];
    const scopedPosts = [
      makePost({
        id: "post-quiet-old",
        channelId: "chan-quiet",
        createdAt: "2026-11-20T09:00:00.000Z",
      }),
      makePost({
        id: "post-quiet-new",
        channelId: "chan-quiet",
        createdAt: "2026-11-27T14:00:00.000Z",
      }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts,
      scopedPosts,
      channelId: "chan-quiet",
      taskId: null,
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-quiet-new", "post-quiet-old"]);
  });

  it("filters strictly by taskId when a task is focused", () => {
    const snapshotPosts = [
      makePost({ id: "post-other-task", taskId: "task-2" }),
      makePost({ id: "post-task-1-live", taskId: "task-1", createdAt: "2026-11-27T16:00:00.000Z" }),
    ];
    const scopedPosts = [
      makePost({ id: "post-task-1-hist", taskId: "task-1", createdAt: "2026-11-25T10:00:00.000Z" }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts,
      scopedPosts,
      channelId: "chan-general",
      taskId: "task-1",
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-task-1-live", "post-task-1-hist"]);
  });

  it("keeps a pinned deep-linked post visible even when scoped history contains only newer posts", () => {
    const olderPinned = makePost({
      id: "post-ancient-1",
      channelId: "chan-general",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newerScoped = [
      makePost({
        id: "post-new-500",
        channelId: "chan-general",
        createdAt: "2026-11-27T16:00:00.000Z",
      }),
    ];

    const resolved = resolveScopedBoardPosts({
      snapshotPosts: [],
      scopedPosts: newerScoped,
      pinnedPost: olderPinned,
      channelId: "chan-general",
      taskId: null,
    });

    expect(resolved.map((post) => post.id)).toEqual(["post-new-500", "post-ancient-1"]);
  });
});

describe("resolveBoardPostById", () => {
  it("resolves a postId already in snapshot.recentPosts without extra RPCs", async () => {
    const target = makePost({ id: "post-live", channelId: "chan-reviews" });
    let calls = 0;
    const result = await resolveBoardPostById({
      postId: "post-live",
      snapshotPosts: [target],
      channelIds: ["chan-general", "chan-reviews"],
      listPosts: async () => {
        calls += 1;
        return [];
      },
    });
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-live");
    expect(result.post?.channelId).toBe("chan-reviews");
    expect(calls).toBe(0);
  });

  it("resolves a historical post with >500 newer posts in the same channel via direct postId lookup", async () => {
    const ancientPost = makePost({
      id: "post-ancient-550",
      channelId: "chan-general",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-ancient-550",
      snapshotPosts: [makePost({ id: "post-latest", channelId: "chan-general" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        queries.push(query);
        if (query.postId === "post-ancient-550") {
          return [ancientPost];
        }
        // Bounded channel/project queries would only see the newest 500 posts.
        return [makePost({ id: "post-latest", channelId: "chan-general" })];
      },
    });

    expect(queries).toEqual([{ postId: "post-ancient-550", limit: 1 }]);
    expect(result).toEqual({
      status: "found",
      post: ancientPost,
      channelPosts: null,
    });
  });

  it("queries project-wide history when an older server ignores postId and post is outside latest 100 snapshot posts", async () => {
    const olderPost = makePost({
      id: "post-older-142",
      channelId: "chan-decisions",
      createdAt: "2026-11-10T08:00:00.000Z",
    });
    const siblingPost = makePost({
      id: "post-decisions-other",
      channelId: "chan-decisions",
      createdAt: "2026-11-12T08:00:00.000Z",
    });
    const latestGeneral = makePost({ id: "post-latest", channelId: "chan-general" });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-older-142",
      snapshotPosts: [latestGeneral],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        queries.push(query);
        // Simulate an older server that strips unknown `postId` and returns newest `limit` rows.
        const all = [latestGeneral, siblingPost, olderPost];
        return all.slice(0, query.limit);
      },
    });

    expect(queries).toEqual([
      { postId: "post-older-142", limit: 1 },
      { limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-older-142");
    expect(result.post?.channelId).toBe("chan-decisions");
    expect(result.channelPosts?.map((post) => post.id)).toEqual([
      "post-decisions-other",
      "post-older-142",
    ]);
  });

  it("executes per-channel fallback on a legacy 200-row-cap remote server instead of skipping when posts.length < 500", async () => {
    const quietPost = makePost({
      id: "post-quiet-archive",
      channelId: "chan-decisions",
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    const legacyProjectPosts = Array.from({ length: 200 }, (_, index) =>
      makePost({
        id: `post-general-${index + 1}`,
        channelId: "chan-general",
      }),
    );
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-quiet-archive",
      snapshotPosts: [legacyProjectPosts[0]!],
      channelIds: ["chan-general", "chan-decisions", "chan-reviews"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        queries.push(query);
        // Legacy server ignores `postId` and caps all queries at 200 rows.
        const cap = Math.min(query.limit, 200);
        if (query.channelId === undefined) {
          return legacyProjectPosts.slice(0, cap);
        }
        if (query.channelId === "chan-general") {
          return legacyProjectPosts.slice(0, cap);
        }
        if (query.channelId === "chan-decisions") {
          return [quietPost];
        }
        return [];
      },
    });

    expect(queries).toEqual([
      { postId: "post-quiet-archive", limit: 1 },
      { limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
      { channelId: "chan-general", limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
      { channelId: "chan-decisions", limit: PROJECT_HUB_BOARD_HISTORY_LIMIT },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-quiet-archive");
    expect(result.channelPosts?.map((post) => post.id)).toEqual(["post-quiet-archive"]);
  });

  it("falls back cleanly when a strict older server rejects postId with null", async () => {
    const quietPost = makePost({
      id: "post-strict-legacy",
      channelId: "chan-decisions",
    });
    const queries: Array<{
      readonly postId?: string;
      readonly channelId?: string;
      readonly limit: number;
    }> = [];

    const result = await resolveBoardPostById({
      postId: "post-strict-legacy",
      snapshotPosts: [],
      channelIds: ["chan-decisions"],
      limit: 500,
      listPosts: async (query) => {
        queries.push(query);
        if (query.postId !== undefined) return null;
        if (query.channelId === "chan-decisions") return [quietPost];
        return [];
      },
    });

    expect(queries).toEqual([
      { postId: "post-strict-legacy", limit: 1 },
      { limit: 500 },
      { channelId: "chan-decisions", limit: 500 },
    ]);
    expect(result.status).toBe("found");
    expect(result.post?.id).toBe("post-strict-legacy");
  });

  it("returns structured not_found status when a post does not exist on upgraded or legacy servers, and error when all RPCs fail", async () => {
    const upgradedNotFound = await resolveBoardPostById({
      postId: "post-deleted",
      snapshotPosts: [makePost({ id: "post-live" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async (query) => {
        if (query.postId !== undefined) return [];
        return [makePost({ id: "post-live" })];
      },
    });
    expect(upgradedNotFound).toEqual({
      status: "not_found",
      post: null,
      channelPosts: null,
    });

    const legacyNotFound = await resolveBoardPostById({
      postId: "post-deleted",
      snapshotPosts: [makePost({ id: "post-live" })],
      channelIds: ["chan-general", "chan-decisions"],
      listPosts: async () => [makePost({ id: "post-live" })],
    });
    expect(legacyNotFound).toEqual({
      status: "not_found",
      post: null,
      channelPosts: null,
    });

    const transportError = await resolveBoardPostById({
      postId: "post-unreachable",
      snapshotPosts: [],
      channelIds: ["chan-general"],
      listPosts: async () => null,
    });
    expect(transportError).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });
  });

  it("returns retryable error status instead of not_found when a per-channel legacy fallback fails after a capped project scan", async () => {
    const newerProjectPosts = Array.from({ length: 200 }, (_, index) =>
      makePost({
        id: `post-newer-${index + 1}`,
        channelId: "chan-a",
      }),
    );

    // Project-wide scan returns 200 newer posts without postId, channel A succeeds without postId,
    // and channel B throws an error -> scan is incomplete, must return "error" so Retry is offered.
    const thrownChannelResult = await resolveBoardPostById({
      postId: "post-in-chan-b",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.postId !== undefined) {
          return newerProjectPosts.slice(0, query.limit);
        }
        if (query.channelId === undefined) {
          return newerProjectPosts;
        }
        if (query.channelId === "chan-a") {
          return newerProjectPosts;
        }
        if (query.channelId === "chan-b") {
          throw new Error("Channel B request timed out");
        }
        return [];
      },
    });
    expect(thrownChannelResult).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });

    // Same partial failure when the transport reports failure via null (as ProjectHubBoardTab does).
    const nullChannelResult = await resolveBoardPostById({
      postId: "post-in-chan-b",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.channelId === "chan-b") return null;
        return newerProjectPosts.slice(0, Math.min(query.limit, 200));
      },
    });
    expect(nullChannelResult).toEqual({
      status: "error",
      post: null,
      channelPosts: null,
    });

    // If a later channel still contains the target post after an earlier channel fails, return found.
    const foundInChanC = makePost({ id: "post-in-chan-c", channelId: "chan-c" });
    const recoveredResult = await resolveBoardPostById({
      postId: "post-in-chan-c",
      snapshotPosts: [newerProjectPosts[0]!],
      channelIds: ["chan-a", "chan-b", "chan-c"],
      limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
      listPosts: async (query) => {
        if (query.channelId === "chan-b") {
          throw new Error("Transient channel B failure");
        }
        if (query.channelId === "chan-c") {
          return [foundInChanC];
        }
        return newerProjectPosts.slice(0, Math.min(query.limit, 200));
      },
    });
    expect(recoveredResult).toEqual({
      status: "found",
      post: foundInChanC,
      channelPosts: [foundInChanC],
    });
  });
});

describe("boardPostKindLabel", () => {
  it("localizes all board post kinds including system_event", () => {
    const kinds: ReadonlyArray<ProjectBoardPostKind> = [
      "note",
      "status",
      "decision",
      "handoff",
      "question",
      "review",
      "system_event",
    ];
    expect(kinds.map((kind) => boardPostKindLabel(kind))).toEqual([
      "Note",
      "Status",
      "Decision",
      "Handoff",
      "Question",
      "Review",
      "System event",
    ]);
  });
});

describe("Board highlight scroll readiness", () => {
  it("waits on Board remount while delayed channel history shifts a pinned post from index 4 to index 503", () => {
    const ancientPinned = makePost({
      id: "post-ancient-550",
      channelId: "chan-decisions",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const recentSnapshotPost = makePost({
      id: "post-recent-1",
      channelId: "chan-decisions",
      createdAt: "2026-11-27T12:00:00.000Z",
    });
    // Simulate 3 leading feed rows (tasks-header, tasks-empty, posts-header) before the post rows.
    const leadingFeedRows = 3;
    const activeHistoryRequestKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    expect(activeHistoryRequestKey).not.toBeNull();

    // 1. Immediately after Board -> Overview -> Board remount, scoped channel history is still
    // in flight (`settledHistoryRequestKey: null`), so `pinnedPost` sits at interim feed index 4.
    const interimPosts = resolveScopedBoardPosts({
      snapshotPosts: [recentSnapshotPost],
      scopedPosts: null,
      pinnedPost: ancientPinned,
      channelId: "chan-decisions",
      taskId: null,
    });
    const interimIndex =
      leadingFeedRows + interimPosts.findIndex((post) => post.id === ancientPinned.id);
    expect(interimIndex).toBe(4);

    let lastScrolledPostId: string | null = null;
    const settledBeforeHistory = isScopedBoardHistorySettled({
      activeHistoryRequestKey,
      settledHistoryRequestKey: null,
    });
    expect(settledBeforeHistory).toBe(false);

    const interimDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: ancientPinned.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledBeforeHistory,
      highlightedIndex: interimIndex,
      lastScrolledPostId,
    });
    expect(interimDecision).toEqual({ action: "wait" });
    expect(lastScrolledPostId).toBeNull();

    // 2. Delayed channel history resolves with 500 newer posts, shifting the pinned post to 503.
    const channelHistoryPosts = Array.from({ length: 500 }, (_, index) =>
      makePost({
        id: index === 0 ? recentSnapshotPost.id : `post-history-${index + 1}`,
        channelId: "chan-decisions",
        createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0) - index * 60_000).toISOString(),
      }),
    );
    const settledPosts = resolveScopedBoardPosts({
      snapshotPosts: [recentSnapshotPost],
      scopedPosts: channelHistoryPosts,
      pinnedPost: ancientPinned,
      channelId: "chan-decisions",
      taskId: null,
    });
    const finalIndex =
      leadingFeedRows + settledPosts.findIndex((post) => post.id === ancientPinned.id);
    expect(finalIndex).toBe(503);

    const settledAfterHistory = isScopedBoardHistorySettled({
      activeHistoryRequestKey,
      settledHistoryRequestKey: activeHistoryRequestKey,
    });
    expect(settledAfterHistory).toBe(true);

    const finalDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: ancientPinned.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledAfterHistory,
      highlightedIndex: finalIndex,
      lastScrolledPostId,
    });
    expect(finalDecision).toEqual({
      action: "scroll",
      postId: ancientPinned.id,
      index: 503,
    });

    // 3. Once locked, subsequent renders do not re-scroll; clearing the highlight resets the lock.
    lastScrolledPostId = finalDecision.action === "scroll" ? finalDecision.postId : null;
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: ancientPinned.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 503,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: null,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: -1,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "reset" });
  });

  it("waits when reopening a previously settled channel after snapshot advances until fresh history moves highlighted post from index 3 to 502", () => {
    const highlightedPost = makePost({
      id: "post-reentry-target",
      channelId: "chan-decisions",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const leadingFeedRows = 3;

    // 1. Earlier visit to #decisions settled on older snapshot revision 10.
    const earlierScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
    });
    const earlierRequestKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    expect(earlierScopeKey).not.toBeNull();
    expect(earlierRequestKey).not.toBeNull();
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey: earlierRequestKey,
        settledHistoryRequestKey: earlierRequestKey,
      }),
    ).toBe(true);

    // 2. Snapshot advances to revision 11 and #decisions reopens with a fresh history fetch in
    // flight. Even if the earlier visit's settled key were still retained, it MUST NOT satisfy
    // the revision-11 request key, so highlightedPost at interim index 3 waits without locking.
    const freshRequestKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 11,
      fetchNonce: 0,
    });
    expect(freshRequestKey).not.toBe(earlierRequestKey);

    const interimPosts = resolveScopedBoardPosts({
      snapshotPosts: [],
      scopedPosts: null,
      pinnedPost: highlightedPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    const interimIndex =
      leadingFeedRows + interimPosts.findIndex((post) => post.id === highlightedPost.id);
    expect(interimIndex).toBe(3);

    let lastScrolledPostId: string | null = null;
    const settledWithStaleRevisionKey = isScopedBoardHistorySettled({
      activeHistoryRequestKey: freshRequestKey,
      settledHistoryRequestKey: earlierRequestKey,
    });
    expect(settledWithStaleRevisionKey).toBe(false);

    const interimDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: highlightedPost.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledWithStaleRevisionKey,
      highlightedIndex: interimIndex,
      lastScrolledPostId,
    });
    expect(interimDecision).toEqual({ action: "wait" });
    expect(lastScrolledPostId).toBeNull();

    // Switching away to "All" or another channel also clears settled history so re-entering the
    // same channel at the same snapshot revision waits until its fresh fetch resolves.
    const settledState = { scopeKey: earlierScopeKey!, requestKey: earlierRequestKey! };
    const afterSwitchingToAll = retainScopedBoardHistoryOnScopeChange(settledState, null);
    expect(afterSwitchingToAll).toBeNull();
    const otherChannelScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
    });
    expect(retainScopedBoardHistoryOnScopeChange(settledState, otherChannelScopeKey)).toBeNull();
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey: earlierRequestKey,
        settledHistoryRequestKey: afterSwitchingToAll?.requestKey ?? null,
      }),
    ).toBe(false);

    // 3. Fresh revision-11 history settles with 499 newer posts, moving highlightedPost to 502.
    const freshChannelHistory = Array.from({ length: 499 }, (_, index) =>
      makePost({
        id: `post-fresh-${index + 1}`,
        channelId: "chan-decisions",
        createdAt: new Date(Date.UTC(2026, 10, 28, 12, 0, 0) - index * 60_000).toISOString(),
      }),
    );
    const settledPosts = resolveScopedBoardPosts({
      snapshotPosts: [],
      scopedPosts: freshChannelHistory,
      pinnedPost: highlightedPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    const finalIndex =
      leadingFeedRows + settledPosts.findIndex((post) => post.id === highlightedPost.id);
    expect(finalIndex).toBe(502);

    const settledAfterFreshFetch = isScopedBoardHistorySettled({
      activeHistoryRequestKey: freshRequestKey,
      settledHistoryRequestKey: freshRequestKey,
    });
    expect(settledAfterFreshFetch).toBe(true);

    const finalDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: highlightedPost.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledAfterFreshFetch,
      highlightedIndex: finalIndex,
      lastScrolledPostId,
    });
    expect(finalDecision).toEqual({
      action: "scroll",
      postId: highlightedPost.id,
      index: 502,
    });

    // Lock prevents duplicate scrolling on subsequent renders.
    lastScrolledPostId = finalDecision.action === "scroll" ? finalDecision.postId : null;
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: highlightedPost.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: finalIndex,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
  });

  it("handles unscoped All views, pending postId resolution, all request-key inputs, and scoped fetch errors cleanly", () => {
    const unscopedKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: null,
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    expect(unscopedKey).toBeNull();

    // Unscoped ("All") requires no scoped fetch and is immediately settled.
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey: unscopedKey,
        settledHistoryRequestKey: null,
      }),
    ).toBe(true);

    // Even when unscoped history is settled, do not scroll while postId resolution is still pending.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-42",
        pendingPostResolutionId: "post-42",
        scopedHistorySettled: true,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "wait" });

    // Once pendingPostResolutionId clears in an unscoped view, scroll immediately.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-42",
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "scroll", postId: "post-42", index: 4 });

    // Every input that triggers a scoped history fetch produces a distinct request key.
    const baseKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    const differentEnvKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-2",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    const differentProjectKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-2",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    const differentChannelKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    const taskKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: null,
      taskId: "task-1",
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    const newerRevisionKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 11,
      fetchNonce: 0,
    });
    const retriedKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 1,
    });

    for (const staleKey of [
      differentEnvKey,
      differentProjectKey,
      differentChannelKey,
      taskKey,
      newerRevisionKey,
      retriedKey,
    ]) {
      expect(
        isScopedBoardHistorySettled({
          activeHistoryRequestKey: baseKey,
          settledHistoryRequestKey: staleKey,
        }),
      ).toBe(false);
    }

    // If a scoped fetch errors, scopedState still records the active requestKey so history is
    // settled and the user still scrolls to the visible pinned post.
    const settledAfterError = isScopedBoardHistorySettled({
      activeHistoryRequestKey: baseKey,
      settledHistoryRequestKey: baseKey,
    });
    expect(settledAfterError).toBe(true);
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-ancient-550",
        pendingPostResolutionId: null,
        scopedHistorySettled: settledAfterError,
        highlightedIndex: 4,
        lastScrolledPostId: null,
      }),
    ).toEqual({ action: "scroll", postId: "post-ancient-550", index: 4 });

    // Retrying scoped fetch bumps fetchNonce so it waits until the retry settles.
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey: retriedKey,
        settledHistoryRequestKey: baseKey,
      }),
    ).toBe(false);

    // Seeded postId channelPosts for the newly selected channel are retained for display when
    // scope matches, while keeping `requestKey: null` so only the scoped RPC settles history.
    const decisionsScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
    });
    const seededDisplayState = seedScopedBoardHistoryPosts(null, {
      scopeKey: decisionsScopeKey!,
      activeHistoryRequestKey: null,
      posts: [makePost({ id: "post-seeded-1", channelId: "chan-decisions" })],
    });
    expect(seededDisplayState.requestKey).toBeNull();
    expect(retainScopedBoardHistoryOnScopeChange(seededDisplayState, decisionsScopeKey)).toBe(
      seededDisplayState,
    );
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey: baseKey,
        settledHistoryRequestKey: seededDisplayState.requestKey,
      }),
    ).toBe(false);

    // Even if a non-null requestKey were ever present across a scope transition,
    // retainScopedBoardHistoryOnScopeChange clears settlement while preserving display rows.
    const staleSettledSameScope = {
      ...seededDisplayState,
      requestKey: baseKey!,
    };
    expect(retainScopedBoardHistoryOnScopeChange(staleSettledSameScope, decisionsScopeKey)).toEqual(
      {
        ...seededDisplayState,
        requestKey: null,
      },
    );
  });

  it("keeps same-revision legacy resolveBoardPostById seed unsettled until the scoped channel RPC succeeds and scrolls once to the final index", () => {
    const targetPost = makePost({
      id: "post-legacy-142",
      channelId: "chan-decisions",
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    const siblingSeededPost = makePost({
      id: "post-seeded-sibling",
      channelId: "chan-decisions",
      createdAt: "2026-11-15T00:00:00.000Z",
    });
    const snapshotPost = makePost({
      id: "post-snapshot-latest",
      channelId: "chan-decisions",
      createdAt: "2026-11-27T12:00:00.000Z",
    });
    const leadingFeedRows = 3;

    const decisionsScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
    });
    const activeHistoryRequestKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });
    expect(decisionsScopeKey).not.toBeNull();
    expect(activeHistoryRequestKey).not.toBeNull();

    // 1. Legacy resolveBoardPostById seeds channelPosts on the same snapshot revision before the
    // channel transitions from "All" -> #decisions and its scoped history RPC starts.
    let scopedState = seedScopedBoardHistoryPosts(null, {
      scopeKey: decisionsScopeKey!,
      activeHistoryRequestKey: null,
      posts: [siblingSeededPost, targetPost],
    });
    expect(scopedState).toEqual({
      requestKey: null,
      scopeKey: decisionsScopeKey,
      posts: [siblingSeededPost, targetPost],
      error: null,
    });

    // Transitioning into #decisions preserves the seeded display rows while keeping requestKey null.
    const retainedOnEnter = retainScopedBoardHistoryOnScopeChange(scopedState, decisionsScopeKey);
    expect(retainedOnEnter).toBe(scopedState);
    expect(retainedOnEnter?.requestKey).toBeNull();
    expect(retainedOnEnter?.posts?.map((post) => post.id)).toEqual([
      "post-seeded-sibling",
      "post-legacy-142",
    ]);

    const interimPosts = resolveScopedBoardPosts({
      snapshotPosts: [snapshotPost],
      scopedPosts: retainedOnEnter?.posts ?? null,
      pinnedPost: targetPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    const interimIndex =
      leadingFeedRows + interimPosts.findIndex((post) => post.id === targetPost.id);
    expect(interimPosts.map((post) => post.id)).toEqual([
      "post-snapshot-latest",
      "post-seeded-sibling",
      "post-legacy-142",
    ]);
    expect(interimIndex).toBe(5);

    // While the scoped channel RPC is still in flight, history is NOT settled -> no early scroll lock.
    let lastScrolledPostId: string | null = null;
    const settledWhileSeededOnly = isScopedBoardHistorySettled({
      activeHistoryRequestKey,
      settledHistoryRequestKey: retainedOnEnter?.requestKey ?? null,
    });
    expect(settledWhileSeededOnly).toBe(false);
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: targetPost.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: settledWhileSeededOnly,
        highlightedIndex: interimIndex,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
    expect(lastScrolledPostId).toBeNull();

    // 2. The delayed scoped channel RPC settles with 10 newer channel rows, shifting targetPost
    // from interim index 5 to final index 13.
    const fullChannelHistory = Array.from({ length: 10 }, (_, index) =>
      makePost({
        id: index === 0 ? snapshotPost.id : `post-channel-newer-${index}`,
        channelId: "chan-decisions",
        createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0) - index * 60_000).toISOString(),
      }),
    );
    scopedState = settleScopedBoardHistorySuccess({
      requestKey: activeHistoryRequestKey!,
      scopeKey: decisionsScopeKey!,
      posts: fullChannelHistory,
    });
    expect(scopedState.requestKey).toBe(activeHistoryRequestKey);

    const settledPosts = resolveScopedBoardPosts({
      snapshotPosts: [snapshotPost],
      scopedPosts: scopedState.posts,
      pinnedPost: targetPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    const finalIndex =
      leadingFeedRows + settledPosts.findIndex((post) => post.id === targetPost.id);
    expect(finalIndex).toBe(13);

    const settledAfterRpc = isScopedBoardHistorySettled({
      activeHistoryRequestKey,
      settledHistoryRequestKey: scopedState.requestKey,
    });
    expect(settledAfterRpc).toBe(true);

    const scrollDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: targetPost.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledAfterRpc,
      highlightedIndex: finalIndex,
      lastScrolledPostId,
    });
    expect(scrollDecision).toEqual({
      action: "scroll",
      postId: targetPost.id,
      index: 13,
    });

    // Lock prevents re-scrolling, and a slower legacy seed cannot overwrite an already-settled RPC.
    lastScrolledPostId = scrollDecision.action === "scroll" ? scrollDecision.postId : null;
    const afterLateSeed = seedScopedBoardHistoryPosts(scopedState, {
      scopeKey: decisionsScopeKey!,
      activeHistoryRequestKey,
      posts: [siblingSeededPost, targetPost],
    });
    expect(afterLateSeed).toBe(scopedState);
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: targetPost.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: finalIndex,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
  });

  it("clears same-revision legacy seeded rows on scoped RPC failure and releases the scroll once to the fallback snapshot + pinned post index", () => {
    const targetPost = makePost({
      id: "post-legacy-fallback",
      channelId: "chan-decisions",
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    const seededOnlySibling = makePost({
      id: "post-seeded-only",
      channelId: "chan-decisions",
      createdAt: "2026-11-15T00:00:00.000Z",
    });
    const snapshotPost = makePost({
      id: "post-snapshot-1",
      channelId: "chan-decisions",
      createdAt: "2026-11-27T12:00:00.000Z",
    });
    const leadingFeedRows = 3;

    const decisionsScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
    });
    const activeHistoryRequestKey = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-decisions",
      taskId: null,
      snapshotRevision: 10,
      fetchNonce: 0,
    });

    // 1. Legacy seed is shown while the scoped RPC is in flight (requestKey: null -> wait).
    const seededState = seedScopedBoardHistoryPosts(null, {
      scopeKey: decisionsScopeKey!,
      activeHistoryRequestKey,
      posts: [seededOnlySibling, targetPost],
    });
    expect(seededState.requestKey).toBeNull();
    expect(
      isScopedBoardHistorySettled({
        activeHistoryRequestKey,
        settledHistoryRequestKey: seededState.requestKey,
      }),
    ).toBe(false);

    const interimPosts = resolveScopedBoardPosts({
      snapshotPosts: [snapshotPost],
      scopedPosts: seededState.posts,
      pinnedPost: targetPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    expect(interimPosts.map((post) => post.id)).toEqual([
      "post-snapshot-1",
      "post-seeded-only",
      "post-legacy-fallback",
    ]);
    const interimIndex =
      leadingFeedRows + interimPosts.findIndex((post) => post.id === targetPost.id);
    expect(interimIndex).toBe(5);

    let lastScrolledPostId: string | null = null;
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: targetPost.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: false,
        highlightedIndex: interimIndex,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });

    // 2. Scoped RPC fails -> clears seeded rows to null, sets requestKey = activeHistoryRequestKey,
    // and releases the scroll once to the fallback snapshot + pinned post index (4).
    const failedState = settleScopedBoardHistoryError({
      requestKey: activeHistoryRequestKey!,
      scopeKey: decisionsScopeKey!,
      error: "Scoped history RPC failed",
    });
    expect(failedState).toEqual({
      requestKey: activeHistoryRequestKey,
      scopeKey: decisionsScopeKey,
      posts: null,
      error: "Scoped history RPC failed",
    });

    const fallbackPosts = resolveScopedBoardPosts({
      snapshotPosts: [snapshotPost],
      scopedPosts: failedState.posts,
      pinnedPost: targetPost,
      channelId: "chan-decisions",
      taskId: null,
    });
    expect(fallbackPosts.map((post) => post.id)).toEqual([
      "post-snapshot-1",
      "post-legacy-fallback",
    ]);
    const fallbackIndex =
      leadingFeedRows + fallbackPosts.findIndex((post) => post.id === targetPost.id);
    expect(fallbackIndex).toBe(4);

    const settledAfterFailure = isScopedBoardHistorySettled({
      activeHistoryRequestKey,
      settledHistoryRequestKey: failedState.requestKey,
    });
    expect(settledAfterFailure).toBe(true);

    const fallbackDecision = resolveBoardHighlightScrollAction({
      highlightedPostId: targetPost.id,
      pendingPostResolutionId: null,
      scopedHistorySettled: settledAfterFailure,
      highlightedIndex: fallbackIndex,
      lastScrolledPostId,
    });
    expect(fallbackDecision).toEqual({
      action: "scroll",
      postId: targetPost.id,
      index: 4,
    });

    lastScrolledPostId = fallbackDecision.action === "scroll" ? fallbackDecision.postId : null;
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: targetPost.id,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: fallbackIndex,
        lastScrolledPostId,
      }),
    ).toEqual({ action: "wait" });
  });

  it("allows scrolling again when an identical Board post link is reopened after selecting All or while still highlighted", () => {
    // 1. First open (highlightNonce = 1) scrolls once and locks.
    const firstScroll = resolveBoardHighlightScrollAction({
      highlightedPostId: "post-99",
      highlightNonce: 1,
      pendingPostResolutionId: null,
      scopedHistorySettled: true,
      highlightedIndex: 7,
      lastScrolledPostId: null,
      lastScrolledHighlightNonce: null,
    });
    expect(firstScroll).toEqual({ action: "scroll", postId: "post-99", index: 7 });
    let lastScrolled: { readonly postId: string; readonly highlightNonce: number } = {
      postId: "post-99",
      highlightNonce: 1,
    };

    // Same highlightNonce stays locked so user scrolling is never fought.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-99",
        highlightNonce: 1,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 7,
        lastScrolledPostId: lastScrolled.postId,
        lastScrolledHighlightNonce: lastScrolled.highlightNonce,
      }),
    ).toEqual({ action: "wait" });

    // 2. Selecting "All" clears highlightedPostId -> resets scroll lock.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: null,
        highlightNonce: 1,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: -1,
        lastScrolledPostId: lastScrolled.postId,
        lastScrolledHighlightNonce: lastScrolled.highlightNonce,
      }),
    ).toEqual({ action: "reset" });

    // 3. Reopening the identical post link (highlightNonce = 2) waits while pending, then scrolls.
    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-99",
        highlightNonce: 2,
        pendingPostResolutionId: "post-99",
        scopedHistorySettled: true,
        highlightedIndex: 7,
        lastScrolledPostId: null,
        lastScrolledHighlightNonce: null,
      }),
    ).toEqual({ action: "wait" });

    const secondScroll = resolveBoardHighlightScrollAction({
      highlightedPostId: "post-99",
      highlightNonce: 2,
      pendingPostResolutionId: null,
      scopedHistorySettled: true,
      highlightedIndex: 7,
      lastScrolledPostId: null,
      lastScrolledHighlightNonce: null,
    });
    expect(secondScroll).toEqual({ action: "scroll", postId: "post-99", index: 7 });
    lastScrolled = { postId: "post-99", highlightNonce: 2 };

    // 4. Reopening the identical post link AGAIN while still highlighted (without selecting All,
    // e.g. user manually scrolled away) bumps highlightNonce to 3 -> scrolls again even though
    // lastScrolled.postId is already "post-99".
    const thirdScroll = resolveBoardHighlightScrollAction({
      highlightedPostId: "post-99",
      highlightNonce: 3,
      pendingPostResolutionId: null,
      scopedHistorySettled: true,
      highlightedIndex: 7,
      lastScrolledPostId: lastScrolled.postId,
      lastScrolledHighlightNonce: lastScrolled.highlightNonce,
    });
    expect(thirdScroll).toEqual({ action: "scroll", postId: "post-99", index: 7 });
    lastScrolled = { postId: "post-99", highlightNonce: 3 };

    expect(
      resolveBoardHighlightScrollAction({
        highlightedPostId: "post-99",
        highlightNonce: 3,
        pendingPostResolutionId: null,
        scopedHistorySettled: true,
        highlightedIndex: 7,
        lastScrolledPostId: lastScrolled.postId,
        lastScrolledHighlightNonce: lastScrolled.highlightNonce,
      }),
    ).toEqual({ action: "wait" });
  });
});

describe("mobile scoped Board history pagination", () => {
  it("appends older pages and preserves loaded older posts across snapshot revision refreshes", () => {
    const scopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
    })!;
    const req1 = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
      snapshotRevision: 1,
      fetchNonce: 0,
    })!;
    const req2 = buildScopedBoardHistoryRequestKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
      snapshotRevision: 2,
      fetchNonce: 0,
    })!;

    const p3 = makePost({ id: "post-3", createdAt: "2026-11-27T12:03:00.000Z" });
    const p2 = makePost({ id: "post-2", createdAt: "2026-11-27T12:02:00.000Z" });
    const p1 = makePost({ id: "post-1", createdAt: "2026-11-27T12:01:00.000Z" });
    const p4 = makePost({ id: "post-4", createdAt: "2026-11-27T12:04:00.000Z" });

    let state = mergeRefreshedScopedBoardHistory(null, {
      requestKey: req1,
      scopeKey,
      posts: [p3],
      nextCursor: "cursor-p3",
      hasMore: true,
      totalCount: 3,
      channelId: "chan-general",
      taskId: null,
    });
    expect(state.posts?.map((p) => p.id)).toEqual(["post-3"]);
    expect(state.nextCursor).toBe("cursor-p3");
    expect(state.hasMore).toBe(true);
    expect(state.totalCount).toBe(3);

    state = appendScopedBoardHistoryPage(state, {
      scopeKey,
      posts: [p2],
      nextCursor: "cursor-p2",
      hasMore: true,
      totalCount: 3,
      channelId: "chan-general",
      taskId: null,
    })!;
    expect(state.posts?.map((p) => p.id)).toEqual(["post-3", "post-2"]);
    expect(state.nextCursor).toBe("cursor-p2");

    // Snapshot revision refresh brings p4 at the top without discarding p2 or resetting cursor-p2!
    state = mergeRefreshedScopedBoardHistory(state, {
      requestKey: req2,
      scopeKey,
      posts: [p4, p3],
      nextCursor: "cursor-p3",
      hasMore: true,
      totalCount: 4,
      channelId: "chan-general",
      taskId: null,
    });
    expect(state.posts?.map((p) => p.id)).toEqual(["post-4", "post-3", "post-2"]);
    expect(state.nextCursor).toBe("cursor-p2");
    expect(state.hasMore).toBe(true);
    expect(state.totalCount).toBe(4);

    // Loading the final page drains the remaining older post p1.
    state = appendScopedBoardHistoryPage(state, {
      scopeKey,
      posts: [p1],
      nextCursor: null,
      hasMore: false,
      totalCount: 4,
      channelId: "chan-general",
      taskId: null,
    })!;
    expect(state.posts?.map((p) => p.id)).toEqual(["post-4", "post-3", "post-2", "post-1"]);
    expect(state.nextCursor).toBeNull();
    expect(state.hasMore).toBe(false);
    expect(state.totalCount).toBe(4);
  });

  it("retains live snapshot posts in Board All and scoped history after they age out of the bounded snapshot window", () => {
    const allScopeKey = JSON.stringify(["env-1", "project-1", "all"]);
    const pOlder = makePost({ id: "post-010", createdAt: "2026-11-27T10:00:00.000Z" });
    const pInitialSnap = makePost({ id: "post-100", createdAt: "2026-11-27T11:00:00.000Z" });
    const pLiveMid = makePost({ id: "post-101-live", createdAt: "2026-11-27T12:00:00.000Z" });
    const pNewerSnap = makePost({ id: "post-205-newest", createdAt: "2026-11-27T13:00:00.000Z" });

    // 1. User loaded an older page on Board All (retaining pInitialSnap + pOlder with cursor below pOlder).
    let allState: AllBoardPostsHistoryState | null = {
      scopeKey: allScopeKey,
      posts: [pInitialSnap, pOlder],
      nextCursor: "cursor-below-010",
      hasMore: true,
      totalCount: 150,
    };

    // 2. Live snapshot arrives with pLiveMid -> accumulated into retained allPostsState.
    allState = accumulateLiveBoardPostsIntoAllPosts(allState, {
      scopeKey: allScopeKey,
      snapshotPosts: [pLiveMid, pInitialSnap],
      snapshotTotalCount: 151,
    });
    expect(allState?.posts.map((p) => p.id)).toEqual(["post-101-live", "post-100", "post-010"]);
    expect(allState?.totalCount).toBe(151);

    // 3. 100+ newer posts arrive so pLiveMid ages out of snapshot.recentPosts -> pLiveMid stays visible & ordered!
    allState = accumulateLiveBoardPostsIntoAllPosts(allState, {
      scopeKey: allScopeKey,
      snapshotPosts: [pNewerSnap],
      snapshotTotalCount: 255,
    });
    expect(allState?.posts.map((p) => p.id)).toEqual([
      "post-205-newest",
      "post-101-live",
      "post-100",
      "post-010",
    ]);
    expect(allState?.nextCursor).toBe("cursor-below-010");
    expect(allState?.totalCount).toBe(255);

    // 4. If a truncated snapshot advances disjointly (>100 posts with zero overlap), reset to null so Load older walks from snapshot.recentPostsNextCursor with no gap.
    const resetOnGap = accumulateLiveBoardPostsIntoAllPosts(allState, {
      scopeKey: allScopeKey,
      snapshotPosts: [makePost({ id: "post-400-disjoint", createdAt: "2026-12-01T14:00:00.000Z" })],
      snapshotNextCursor: "cursor-below-400",
      snapshotTotalCount: 400,
    });
    expect(resetOnGap).toBeNull();

    // Same guarantee for channel-scoped history between refreshes.
    const scopedScopeKey = buildScopedBoardHistoryScopeKey({
      environmentId: "env-1",
      projectId: "project-1",
      channelId: "chan-general",
      taskId: null,
    })!;
    let scopedState = settleScopedBoardHistorySuccess({
      requestKey: "req-1",
      scopeKey: scopedScopeKey,
      posts: [pInitialSnap, pOlder],
      nextCursor: "cursor-below-010",
      hasMore: true,
      totalCount: 50,
    });
    scopedState = accumulateLiveBoardPostsIntoScopedHistory(scopedState, {
      scopeKey: scopedScopeKey,
      snapshotPosts: [pLiveMid],
      channelId: "chan-general",
      taskId: null,
    })!;
    scopedState = accumulateLiveBoardPostsIntoScopedHistory(scopedState, {
      scopeKey: scopedScopeKey,
      snapshotPosts: [pNewerSnap],
      channelId: "chan-general",
      taskId: null,
    })!;
    expect(scopedState.posts?.map((p) => p.id)).toEqual([
      "post-205-newest",
      "post-101-live",
      "post-100",
      "post-010",
    ]);

    // Older servers without pagination fields keep limit: 500; upgraded servers use limit: 50.
    expect(resolveBoardScopedPostsLimit({})).toBe(500);
    expect(resolveBoardScopedPostsLimit({ recentPostsTotalCount: 150 })).toBe(50);
  });
});
