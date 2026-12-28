import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectBoardPost, ProjectBoardTask } from "@t3tools/contracts/projectHub";
import { describe, expect, it } from "vite-plus/test";

import {
  clearSubmittedBoardComposerDraft,
  collectBoardLabelFacets,
  collectBoardLabels,
  countLinkedBoardPostsByTaskId,
  DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT,
  extractTaskSeqMentionsFromPost,
  filterBoardLabelFacets,
  filterProjectHubBoard,
  getBoardComposerDraft,
  getBoardComposerDraftKey,
  getLinkedBoardPostsForTask,
  isBoardPostLinkedToTask,
  matchesProjectBoardPost,
  matchesProjectBoardTask,
  mergeScopedBoardPosts,
  parseBoardSearchQuery,
  removeBoardSelectedLabel,
  resolveBoardScopedPostsLimit,
  sortProjectBoardTasks,
  toggleBoardSelectedLabel,
  tokenizeBoardSearchQuery,
  updateBoardComposerDraft,
} from "./projectHubBoardSearch.ts";

const PROJECT_ID = ProjectId.make("proj-search");
const NOW = "2026-11-28T12:00:00.000Z";

function makeTask(
  overrides: Partial<ProjectBoardTask> & { readonly id: string; readonly seq: number },
): ProjectBoardTask {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    title: `Task ${overrides.seq}`,
    description: "",
    status: "ready",
    priority: 0,
    labels: [],
    dependsOn: [],
    claimedByThreadId: null,
    leaseExpiresAt: null,
    resultSummary: null,
    resultArtifactIds: [],
    linkedPrUrl: null,
    linkedBranch: null,
    createdByThreadId: null,
    reviewRound: 0,
    reviewBonusRounds: 0,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function makePost(
  overrides: Partial<ProjectBoardPost> & { readonly id: string },
): ProjectBoardPost {
  return {
    projectId: PROJECT_ID,
    channelId: "chan-general",
    taskId: null,
    authorKind: "coordinator",
    authorThreadId: null,
    authorLabel: "Coordinator",
    kind: "note",
    body: "",
    artifactIds: [],
    mentions: [],
    createdAt: NOW,
    ...overrides,
  };
}

describe("projectHubBoardSearch", () => {
  it("tokenizes whitespace-separated queries case-insensitively", () => {
    expect(tokenizeBoardSearchQuery("")).toEqual([]);
    expect(tokenizeBoardSearchQuery("   \t\n  ")).toEqual([]);
    expect(tokenizeBoardSearchQuery("  #23   Area=Web  Ready ")).toEqual([
      "#23",
      "area=web",
      "ready",
    ]);
  });

  it("matches tasks by #seq, bare seq, title, description, labels, status, and worker thread ID/title", () => {
    const workerThreadId = ThreadId.make("worker-thread-alpha-42");
    const task = makeTask({
      id: "task-23",
      seq: 23,
      title: "Search & Filter Bar on Board Tab",
      description: "Implement instant client-side filtering for tasks and posts.",
      status: "claimed",
      labels: ["area=web", "area=mobile", "ux-polish"],
      claimedByThreadId: workerThreadId,
    });
    const workerTitles = new Map<string, string>([
      [workerThreadId, "Impl Worker: Board Search Polish"],
    ]);

    expect(matchesProjectBoardTask(task, ["#23"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["23"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["filter", "board"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["client-side", "posts"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["area=mobile"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["claimed"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["worker-thread-alpha-42"], workerTitles)).toBe(true);
    expect(matchesProjectBoardTask(task, ["impl", "polish"], workerTitles)).toBe(true);
    expect(
      matchesProjectBoardTask(task, ["#23", "claimed", "area=web", "impl"], workerTitles),
    ).toBe(true);
    expect(matchesProjectBoardTask(task, ["#23", "nonexistent"], workerTitles)).toBe(false);
    expect(matchesProjectBoardTask(task, ["#24"], workerTitles)).toBe(false);
  });

  it("supports plain object worker title lookups without prototype-key leakage", () => {
    const task = makeTask({
      id: "task-proto",
      seq: 5,
      title: "Check worker lookup",
      claimedByThreadId: ThreadId.make("toString"),
    });

    expect(matchesProjectBoardTask(task, ["function"], {})).toBe(false);
    expect(
      matchesProjectBoardTask(task, ["custom-worker"], {
        toString: "Custom-Worker Thread",
      }),
    ).toBe(true);
  });

  it("matches posts by body, authorLabel, kind (including system_event), and linked task #seq/title", () => {
    const linkedTask = makeTask({
      id: "task-23",
      seq: 23,
      title: "Board Search Bar",
    });
    const taskById = new Map<string, ProjectBoardTask>([[linkedTask.id, linkedTask]]);

    const reviewPost = makePost({
      id: "post-1",
      taskId: linkedTask.id,
      authorLabel: "Code Reviewer",
      kind: "review",
      body: "Looks clean; check keyboard shortcuts.",
    });
    const systemPost = makePost({
      id: "post-2",
      authorLabel: "Hub System",
      kind: "system_event",
      body: "Lease expired on background worker.",
    });

    expect(matchesProjectBoardPost(reviewPost, ["keyboard", "reviewer"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["review", "#23"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["board", "search"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(reviewPost, ["handoff"], taskById)).toBe(false);

    expect(matchesProjectBoardPost(systemPost, ["system_event"], taskById)).toBe(true);
    expect(matchesProjectBoardPost(systemPost, ["system", "event", "lease"], taskById)).toBe(true);
  });

  it("collects unique sorted labels across tasks case-insensitively", () => {
    const tasks = [
      makeTask({ id: "t1", seq: 1, labels: ["ux-polish", "area=web"] }),
      makeTask({ id: "t2", seq: 2, labels: ["Area=Web", "area=mobile", "  "] }),
    ];

    expect(collectBoardLabels(tasks)).toEqual(["area=mobile", "area=web", "ux-polish"]);
  });

  it("filters tasks and posts together, computes live statusCounts, and tracks hasActiveFilters", () => {
    const workerA = ThreadId.make("worker-a");
    const task1 = makeTask({
      id: "t1",
      seq: 11,
      title: "Add OAuth login",
      status: "ready",
      labels: ["area=web", "auth"],
    });
    const task2 = makeTask({
      id: "t2",
      seq: 23,
      title: "Add Board search bar",
      status: "claimed",
      labels: ["area=web", "ux-polish"],
      claimedByThreadId: workerA,
    });
    const task3 = makeTask({
      id: "t3",
      seq: 24,
      title: "Sync mobile board filters",
      status: "completed",
      labels: ["area=mobile", "ux-polish"],
    });
    const post1 = makePost({
      id: "p1",
      taskId: "t2",
      authorLabel: "Coordinator",
      kind: "handoff",
      body: "Ready for review on web and mobile.",
    });
    const post2 = makePost({
      id: "p2",
      authorLabel: "Security Bot",
      kind: "decision",
      body: "Use PKCE for OAuth.",
    });

    const workerTitles = new Map<string, string>([[workerA, "Search Specialist"]]);

    const unfiltered = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "",
      statusFilter: "all",
      labelFilter: null,
      workerThreadTitles: workerTitles,
    });
    expect(unfiltered.hasActiveFilters).toBe(false);
    expect(unfiltered.hasSearchQuery).toBe(false);
    expect(unfiltered.matchedTaskCount).toBe(3);
    expect(unfiltered.matchedPostCount).toBe(2);
    expect(unfiltered.statusCounts).toEqual({
      all: 3,
      waiting: 0,
      ready: 1,
      claimed: 1,
      blocked: 0,
      in_review: 0,
      completed: 1,
      failed: 0,
      canceled: 0,
    });

    const byWorkerAndStatus = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "specialist",
      statusFilter: "claimed",
      labelFilter: "area=web",
      workerThreadTitles: workerTitles,
    });
    expect(byWorkerAndStatus.hasActiveFilters).toBe(true);
    expect(byWorkerAndStatus.hasSearchQuery).toBe(true);
    expect(byWorkerAndStatus.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(byWorkerAndStatus.posts).toEqual([]);
    expect(byWorkerAndStatus.statusCounts.all).toBe(1);
    expect(byWorkerAndStatus.statusCounts.claimed).toBe(1);
    expect(byWorkerAndStatus.statusCounts.ready).toBe(0);

    const byLabelOnly = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "",
      statusFilter: "all",
      labelFilter: "ux-polish",
      workerThreadTitles: workerTitles,
    });
    expect(byLabelOnly.hasActiveFilters).toBe(true);
    expect(byLabelOnly.hasSearchQuery).toBe(false);
    expect(byLabelOnly.tasks.map((t) => t.id)).toEqual(["t2", "t3"]);
    // Label filter scopes tasks without hiding channel posts when search query is empty.
    expect(byLabelOnly.posts.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(byLabelOnly.statusCounts.all).toBe(2);
    expect(byLabelOnly.statusCounts.claimed).toBe(1);
    expect(byLabelOnly.statusCounts.completed).toBe(1);

    const byLinkedTaskSeq = filterProjectHubBoard({
      tasks: [task1, task2, task3],
      posts: [post1, post2],
      query: "#23",
      statusFilter: "all",
      labelFilter: null,
      workerThreadTitles: workerTitles,
    });
    expect(byLinkedTaskSeq.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(byLinkedTaskSeq.posts.map((p) => p.id)).toEqual(["p1"]);
  });

  it("counts and filters a delivered branch as in review, not claimed", () => {
    const claimed = makeTask({ id: "t1", seq: 1, status: "claimed" });
    const inReview = makeTask({
      id: "t2",
      seq: 2,
      status: "claimed",
      linkedBranch: "t3/branch",
      review: { deliveryId: "delivery-1", branch: "t3/branch", headSha: null, deliveredAt: NOW },
    });
    const result = filterProjectHubBoard({
      tasks: [claimed, inReview],
      posts: [],
      query: "",
      statusFilter: "in_review",
      labelFilter: null,
    });
    expect(result.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(result.statusCounts.claimed).toBe(1);
    expect(result.statusCounts.in_review).toBe(1);
  });

  it("resolves linked posts against allTasks when scoped tasks exclude the linked task", () => {
    const otherChannelTask = makeTask({
      id: "t-other",
      seq: 99,
      channelId: "chan-ops",
      title: "Deploy release train",
    });
    const post = makePost({
      id: "p-cross",
      taskId: otherChannelTask.id,
      body: "Deployment started",
    });

    const result = filterProjectHubBoard({
      tasks: [],
      allTasks: [otherChannelTask],
      posts: [post],
      query: "#99 train",
      statusFilter: "all",
      labelFilter: null,
    });
    expect(result.posts.map((p) => p.id)).toEqual(["p-cross"]);
  });

  it("merges scoped history posts with snapshot posts newest-first without duplicates", () => {
    const olderChannelPost = makePost({
      id: "p-old",
      channelId: "chan-general",
      createdAt: "2026-11-28T01:00:00.000Z",
      body: "Older archived post outside snapshot 100",
    });
    const recentChannelPost = makePost({
      id: "p-recent",
      channelId: "chan-general",
      createdAt: "2026-11-28T10:00:00.000Z",
      body: "Latest snapshot post",
    });
    const otherChannelPost = makePost({
      id: "p-other",
      channelId: "chan-reviews",
      createdAt: "2026-11-28T11:00:00.000Z",
      body: "Different channel",
    });

    const merged = mergeScopedBoardPosts({
      snapshotPosts: [recentChannelPost, otherChannelPost],
      scopedPosts: [recentChannelPost, olderChannelPost, otherChannelPost],
      channelId: "chan-general",
      taskId: null,
    });
    expect(merged.map((post) => post.id)).toEqual(["p-recent", "p-old"]);
  });

  it("parses label:<name> tokens (including quoted values) separately from free-text tokens", () => {
    expect(parseBoardSearchQuery("")).toEqual({ tokens: [], textTokens: [], labelTokens: [] });
    expect(
      parseBoardSearchQuery('  label:Area=Web  oauth  label:"ux polish"  LABEL:area=web  #23 '),
    ).toEqual({
      tokens: ["label:area=web", "oauth", 'label:"ux polish"', "label:area=web", "#23"],
      textTokens: ["oauth", "#23"],
      labelTokens: ["area=web", "ux polish"],
    });
    // Mid-typing bare `label:` is ignored rather than filtering out all tasks; prefix words stay text tokens.
    expect(parseBoardSearchQuery("label: my-label:foo")).toEqual({
      tokens: ["label:", "my-label:foo"],
      textTokens: ["my-label:foo"],
      labelTokens: [],
    });
    // Glued suffix text after a closing quote is preserved as subsequent tokens instead of dropped.
    expect(parseBoardSearchQuery('label:"release candidate"extra text')).toEqual({
      tokens: ['label:"release candidate"', "extra", "text"],
      textTokens: ["extra", "text"],
      labelTokens: ["release candidate"],
    });
    expect(parseBoardSearchQuery("label:'area:web'label:\"ux polish\"tail")).toEqual({
      tokens: ["label:'area:web'", 'label:"ux polish"', "tail"],
      textTokens: ["tail"],
      labelTokens: ["area:web", "ux polish"],
    });
  });

  it("collects faceted label counts, filters label facets, and toggles multi-label selections", () => {
    const tasks = [
      makeTask({ id: "t1", seq: 1, labels: ["area=web", "area=web", "board"] }),
      makeTask({ id: "t2", seq: 2, labels: ["Area=Web", "area=mobile"] }),
      makeTask({ id: "t3", seq: 3, labels: ["area=web", "auth", "board"] }),
    ];

    const facets = collectBoardLabelFacets(tasks);
    expect(facets).toEqual([
      { label: "area=web", count: 3 },
      { label: "board", count: 2 },
      { label: "area=mobile", count: 1 },
      { label: "auth", count: 1 },
    ]);
    expect(filterBoardLabelFacets(facets, "AREA=")).toEqual([
      { label: "area=web", count: 3 },
      { label: "area=mobile", count: 1 },
    ]);
    expect(filterBoardLabelFacets(facets, "  ")).toEqual(facets);

    let selected = toggleBoardSelectedLabel([], "area=web");
    selected = toggleBoardSelectedLabel(selected, "board");
    expect(selected).toEqual(["area=web", "board"]);
    expect(toggleBoardSelectedLabel(selected, "AREA=WEB")).toEqual(["board"]);
    expect(removeBoardSelectedLabel(selected, "BOARD")).toEqual(["area=web"]);
    expect(removeBoardSelectedLabel(selected, "missing")).toBe(selected);
  });

  it("combines multi-label selectedLabels and query label: facets with AND semantics", () => {
    const t1 = makeTask({
      id: "t1",
      seq: 1,
      title: "Web board polish",
      status: "ready",
      labels: ["area=web", "board"],
    });
    const t2 = makeTask({
      id: "t2",
      seq: 2,
      title: "Mobile board polish",
      status: "ready",
      labels: ["area=mobile", "board"],
    });
    const t3 = makeTask({
      id: "t3",
      seq: 3,
      title: "Web OAuth",
      status: "claimed",
      labels: ["area=web", "auth"],
    });
    const p1 = makePost({ id: "p1", taskId: "t1", body: "Ready on web" });
    const p2 = makePost({ id: "p2", taskId: "t2", body: "Ready on mobile" });
    const p3 = makePost({ id: "p3", taskId: null, body: "See task:#1 for details" });

    const multi = filterProjectHubBoard({
      tasks: [t1, t2, t3],
      posts: [p1, p2, p3],
      query: "",
      statusFilter: "all",
      selectedLabels: ["area=web", "board"],
    });
    expect(multi.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(multi.selectedLabels).toEqual(["area=web", "board"]);
    expect(multi.activeLabelFilters).toEqual(["area=web", "board"]);
    expect(multi.hasActiveFilters).toBe(true);
    expect(multi.hasSearchQuery).toBe(false);

    const viaQueryFacet = filterProjectHubBoard({
      tasks: [t1, t2, t3],
      posts: [p1, p2, p3],
      query: "label:area=web label:board",
      statusFilter: "all",
      selectedLabels: [],
    });
    expect(viaQueryFacet.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(viaQueryFacet.posts.map((p) => p.id)).toEqual(["p1", "p3"]);
    expect(viaQueryFacet.queryLabels).toEqual(["area=web", "board"]);
    expect(viaQueryFacet.hasSearchQuery).toBe(true);
  });

  it("matches task-linked posts via direct taskId and task:#<seq> mentions without prefix false positives", () => {
    const task12 = makeTask({ id: "task-12", seq: 12, title: "Faceted filter" });
    const task120 = makeTask({ id: "task-120", seq: 120, title: "Other task" });

    const directPost = makePost({
      id: "p-direct",
      taskId: "task-12",
      body: "Direct update",
      createdAt: "2026-11-28T10:00:00.000Z",
    });
    const mentionArrayPost = makePost({
      id: "p-mention-array",
      taskId: null,
      mentions: ["task:#12", "coordinator"],
      body: "Handoff ready",
      createdAt: "2026-11-28T11:00:00.000Z",
    });
    const bodyMentionPost = makePost({
      id: "p-body-mention",
      taskId: null,
      body: "Blocked on TASK:#12, see notes.",
      createdAt: "2026-11-28T12:00:00.000Z",
    });
    const unrelatedPost = makePost({
      id: "p-unrelated",
      taskId: null,
      mentions: ["task:#120"],
      body: "Mentions task:#120 and subtask:#12 and task:#012 only.",
      createdAt: "2026-11-28T13:00:00.000Z",
    });

    expect(extractTaskSeqMentionsFromPost(unrelatedPost)).toEqual([120]);
    expect(isBoardPostLinkedToTask(directPost, task12)).toBe(true);
    expect(isBoardPostLinkedToTask(mentionArrayPost, task12)).toBe(true);
    expect(isBoardPostLinkedToTask(bodyMentionPost, task12)).toBe(true);
    expect(isBoardPostLinkedToTask(unrelatedPost, task12)).toBe(false);
    expect(isBoardPostLinkedToTask(unrelatedPost, task120)).toBe(true);

    const allPosts = [directPost, mentionArrayPost, bodyMentionPost, unrelatedPost];
    expect(getLinkedBoardPostsForTask(task12, allPosts).map((p) => p.id)).toEqual([
      "p-direct",
      "p-mention-array",
      "p-body-mention",
    ]);

    const counts = countLinkedBoardPostsByTaskId([task12, task120], allPosts);
    expect(counts.get("task-12")).toBe(3);
    expect(counts.get("task-120")).toBe(1);

    const merged = mergeScopedBoardPosts({
      snapshotPosts: [mentionArrayPost, bodyMentionPost, unrelatedPost],
      scopedPosts: [directPost],
      channelId: null,
      taskId: task12.id,
      taskSeq: task12.seq,
    });
    expect(merged.map((p) => p.id)).toEqual(["p-body-mention", "p-mention-array", "p-direct"]);
  });

  it("sorts tasks by priority (active first, P0/P1 before P50/P900), updated, seq_desc, and seq_asc", () => {
    const completedP1 = makeTask({
      id: "completed-p1",
      seq: 1,
      status: "completed",
      priority: 1,
      updatedAt: "2026-11-30T10:00:00.000Z",
    });
    const readyP50 = makeTask({
      id: "ready-p50",
      seq: 2,
      status: "ready",
      priority: 50,
      updatedAt: "2026-11-30T12:00:00.000Z",
    });
    const claimedP1 = makeTask({
      id: "claimed-p1",
      seq: 3,
      status: "claimed",
      priority: 1,
      updatedAt: "2026-11-30T09:00:00.000Z",
    });
    const readyP3 = makeTask({
      id: "ready-p3",
      seq: 4,
      status: "ready",
      priority: 3,
      updatedAt: "2026-11-30T15:00:00.000Z",
    });
    const waitingP900 = makeTask({
      id: "waiting-p900",
      seq: 5,
      status: "waiting",
      priority: 900,
      updatedAt: "2026-11-30T11:00:00.000Z",
    });

    const tasks = [completedP1, readyP50, claimedP1, readyP3, waitingP900];

    expect(sortProjectBoardTasks(tasks, "priority").map((t) => t.id)).toEqual([
      "claimed-p1",
      "ready-p3",
      "ready-p50",
      "waiting-p900",
      "completed-p1",
    ]);
    expect(sortProjectBoardTasks(tasks, "updated").map((t) => t.id)).toEqual([
      "ready-p3",
      "ready-p50",
      "waiting-p900",
      "completed-p1",
      "claimed-p1",
    ]);
    expect(sortProjectBoardTasks(tasks, "seq_desc").map((t) => t.id)).toEqual([
      "waiting-p900",
      "ready-p3",
      "claimed-p1",
      "ready-p50",
      "completed-p1",
    ]);
    expect(sortProjectBoardTasks(tasks, "seq_asc").map((t) => t.id)).toEqual([
      "completed-p1",
      "ready-p50",
      "claimed-p1",
      "ready-p3",
      "waiting-p900",
    ]);
  });

  it("sorts updated timestamps by epoch across mixed UTC offsets and places invalid dates last", () => {
    // 10:00+02:00 is 08:00Z, which is OLDER than 09:30Z even though "10:00" > "09:30" lexicographically.
    const offsetOlder = makeTask({
      id: "offset-older",
      seq: 1,
      updatedAt: "2026-11-30T10:00:00.000+02:00",
    });
    const utcNewer = makeTask({
      id: "utc-newer",
      seq: 2,
      updatedAt: "2026-11-30T09:30:00.000Z",
    });
    const offsetEqualInstantHigherSeq = makeTask({
      id: "offset-equal-high-seq",
      seq: 9,
      updatedAt: "2026-11-30T08:00:00.000Z",
    });
    const invalidLowSeq = makeTask({
      id: "invalid-low",
      seq: 3,
      updatedAt: "not-a-timestamp",
    });
    const invalidHighSeq = makeTask({
      id: "invalid-high",
      seq: 8,
      updatedAt: "",
    });

    expect(
      sortProjectBoardTasks(
        [invalidLowSeq, offsetOlder, invalidHighSeq, utcNewer, offsetEqualInstantHigherSeq],
        "updated",
      ).map((t) => t.id),
    ).toEqual([
      "utc-newer",
      "offset-equal-high-seq",
      "offset-older",
      "invalid-high",
      "invalid-low",
    ]);
  });

  it("computes prospective label facet counts under text, status, and selected-label AND constraints while preserving zero-count selected labels", () => {
    const redUiWeb = makeTask({
      id: "t1",
      seq: 1,
      title: "Red button polish",
      status: "ready",
      labels: ["ui", "web"],
    });
    const redUiMobile = makeTask({
      id: "t2",
      seq: 2,
      title: "Red modal polish",
      status: "ready",
      labels: ["ui", "mobile"],
    });
    const blueFailedRelease = makeTask({
      id: "t3",
      seq: 3,
      title: "Blue release failure",
      status: "failed",
      labels: ["release"],
    });
    const redReadyRelease = makeTask({
      id: "t4",
      seq: 4,
      title: "Red release ready",
      status: "ready",
      labels: ["release"],
    });

    // Ready + search "red" + selected label "ui": only t1 and t2 match, so "release" must NOT show a misleading count.
    const scoped = filterProjectHubBoard({
      tasks: [redUiWeb, redUiMobile, blueFailedRelease, redReadyRelease],
      posts: [],
      query: "red",
      statusFilter: "ready",
      selectedLabels: ["ui"],
    });
    expect(scoped.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(scoped.availableLabelFacets).toEqual([
      { label: "ui", count: 2 },
      { label: "mobile", count: 1 },
      { label: "web", count: 1 },
    ]);

    // Disjoint selected labels ("ui" + "release") yield 0 matches, yet both selected labels remain removable with count 0.
    const disjoint = filterProjectHubBoard({
      tasks: [redUiWeb, redUiMobile, blueFailedRelease, redReadyRelease],
      posts: [],
      query: "red",
      statusFilter: "ready",
      selectedLabels: ["ui", "release"],
    });
    expect(disjoint.tasks).toEqual([]);
    expect(disjoint.availableLabelFacets).toEqual([
      { label: "release", count: 0 },
      { label: "ui", count: 0 },
    ]);

    // Task-only filters mark hasActiveTaskFilters without falsely marking hasActivePostFilters.
    const taskOnly = filterProjectHubBoard({
      tasks: [redUiWeb, redUiMobile],
      posts: [makePost({ id: "p1", body: "General update" })],
      query: "",
      statusFilter: "ready",
      selectedLabels: ["ui"],
    });
    expect(taskOnly.hasActiveTaskFilters).toBe(true);
    expect(taskOnly.hasActivePostFilters).toBe(false);
  });

  it("keys composer drafts by destination and clears only matching submitted drafts", () => {
    const taskAKey = getBoardComposerDraftKey({ focusedTaskId: "task-a", selectedChannelId: null });
    const taskBKey = getBoardComposerDraftKey({ focusedTaskId: "task-b", selectedChannelId: null });
    const channelAllKey = getBoardComposerDraftKey({
      focusedTaskId: null,
      selectedChannelId: null,
    });
    const channelReviewsKey = getBoardComposerDraftKey({
      focusedTaskId: null,
      selectedChannelId: "chan-reviews",
    });

    expect(taskAKey).toBe("task:task-a");
    expect(taskBKey).toBe("task:task-b");
    expect(channelAllKey).toBe("channel:all");
    expect(channelReviewsKey).toBe("channel:chan-reviews");

    let drafts = updateBoardComposerDraft({}, taskAKey, () => ({
      body: "Reply on task A",
      kind: "review",
    }));
    const submittedTaskADraft = getBoardComposerDraft(drafts, taskAKey);
    expect(submittedTaskADraft).toEqual({
      body: "Reply on task A",
      kind: "review",
    });
    expect(getBoardComposerDraft(drafts, taskBKey)).toEqual(DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT);
    expect(getBoardComposerDraft(drafts, channelAllKey)).toEqual(
      DEFAULT_PROJECT_BOARD_COMPOSER_DRAFT,
    );

    // User switches to task B and types a separate draft while task A send is in flight.
    drafts = updateBoardComposerDraft(drafts, taskBKey, (prev) => ({
      ...prev,
      body: "Draft on task B",
    }));

    // When task A's send resolves, task A's body clears while task B's draft stays untouched.
    const afterTaskASend = clearSubmittedBoardComposerDraft(drafts, taskAKey, submittedTaskADraft);
    expect(getBoardComposerDraft(afterTaskASend, taskAKey)).toEqual({
      body: "",
      kind: "review",
    });
    expect(getBoardComposerDraft(afterTaskASend, taskBKey)).toEqual({
      body: "Draft on task B",
      kind: "note",
    });

    // If the user edited task A before the in-flight send resolved, the newer text is preserved.
    const editedInFlight = updateBoardComposerDraft(drafts, taskAKey, (prev) => ({
      ...prev,
      body: "Reply on task A + extra note",
    }));
    const afterLateResolve = clearSubmittedBoardComposerDraft(
      editedInFlight,
      taskAKey,
      submittedTaskADraft,
    );
    expect(afterLateResolve).toBe(editedInFlight);
    expect(getBoardComposerDraft(afterLateResolve, taskAKey).body).toBe(
      "Reply on task A + extra note",
    );

    // Changing only the kind while in flight creates a new draft object and is not cleared.
    const kindChangedInFlight = updateBoardComposerDraft(drafts, taskAKey, (prev) => ({
      ...prev,
      kind: "decision",
    }));
    const afterKindChangeResolve = clearSubmittedBoardComposerDraft(
      kindChangedInFlight,
      taskAKey,
      submittedTaskADraft,
    );
    expect(afterKindChangeResolve).toBe(kindChangedInFlight);
    expect(getBoardComposerDraft(afterKindChangeResolve, taskAKey)).toEqual({
      body: "Reply on task A",
      kind: "decision",
    });

    // Deleting and retyping the identical text while in flight also creates a new draft object.
    const clearedInFlight = updateBoardComposerDraft(drafts, taskAKey, (prev) => ({
      ...prev,
      body: "",
    }));
    const retypedSameText = updateBoardComposerDraft(clearedInFlight, taskAKey, (prev) => ({
      ...prev,
      body: "Reply on task A",
    }));
    const afterRetypeResolve = clearSubmittedBoardComposerDraft(
      retypedSameText,
      taskAKey,
      submittedTaskADraft,
    );
    expect(afterRetypeResolve).toBe(retypedSameText);
    expect(getBoardComposerDraft(afterRetypeResolve, taskAKey).body).toBe("Reply on task A");
  });

  it("orders mixed-offset and invalid post timestamps consistently in snapshot-only and merged views", () => {
    const olderOffset = makePost({
      id: "post-offset-older",
      createdAt: "2026-12-01T10:00:00.000+02:00",
    });
    const newerUtc = makePost({
      id: "post-utc-newer",
      createdAt: "2026-12-01T09:30:00.000Z",
    });
    const invalidDate = makePost({
      id: "post-invalid",
      createdAt: "not-a-date",
    });

    const snapshotOnly = mergeScopedBoardPosts({
      snapshotPosts: [invalidDate, olderOffset, newerUtc],
      scopedPosts: null,
      channelId: null,
      taskId: null,
    });
    const withScopedHistory = mergeScopedBoardPosts({
      snapshotPosts: [invalidDate, olderOffset],
      scopedPosts: [newerUtc],
      channelId: null,
      taskId: null,
    });
    expect(snapshotOnly.map((p) => p.id)).toEqual([
      "post-utc-newer",
      "post-offset-older",
      "post-invalid",
    ]);
    expect(withScopedHistory.map((p) => p.id)).toEqual(snapshotOnly.map((p) => p.id));

    // Identical timestamps break ties by binary id DESC (matching SQLite ORDER BY id DESC: 'post-a' > 'post-B').
    const tiedLower = makePost({ id: "post-a", createdAt: "2026-12-01T12:00:00.000Z" });
    const tiedUpper = makePost({ id: "post-B", createdAt: "2026-12-01T14:00:00.000+02:00" });
    const tiedSorted = mergeScopedBoardPosts({
      snapshotPosts: [tiedUpper, tiedLower],
      scopedPosts: null,
      channelId: null,
      taskId: null,
    });
    expect(tiedSorted.map((p) => p.id)).toEqual(["post-a", "post-B"]);
  });

  it("uses 50-item cursor pages on upgraded servers and preserves limit 500 on older servers without pagination fields", () => {
    expect(resolveBoardScopedPostsLimit({})).toBe(500);
    expect(resolveBoardScopedPostsLimit({ recentPostsTotalCount: undefined })).toBe(500);
    expect(resolveBoardScopedPostsLimit({ recentPostsTotalCount: 0 })).toBe(50);
    expect(resolveBoardScopedPostsLimit({ recentPostsTotalCount: 150 })).toBe(50);
  });
});
