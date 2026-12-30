import {
  clearSubmittedBoardComposerDraft,
  getBoardComposerDraft,
  getBoardComposerDraftKey,
  removeBoardSelectedLabel,
  toggleBoardSelectedLabel,
  updateBoardComposerDraft,
  type ProjectBoardComposerDraft,
  type ProjectBoardComposerDraftMap,
  type ProjectBoardTaskSort,
} from "@t3tools/client-runtime/project-hub-board-search";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProjectBoardPost,
  ProjectBoardPostKind,
  ProjectBoardTaskDisplayStatus,
} from "@t3tools/contracts/projectHub";
import { parseArtifactLinkHref } from "@t3tools/shared/artifactLinks";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { SplitPageMode } from "../../features/layout/split-page";

export type ProjectHubMobileTab = "inbox" | "threads" | "board" | "memory" | "artifacts";
export type ProjectHubCompactPane = "thread" | "hub";
export type ProjectHubLayoutMode = SplitPageMode;
export type ProjectHubBoardView = "tasks" | "posts";
export type ProjectHubBoardStatusFilter = "all" | ProjectBoardTaskDisplayStatus;
export type ProjectHubBoardPostLookupNotice = "not_found" | "error";

export type BoardPostResolutionOutcome =
  | { readonly status: "found"; readonly post: ProjectBoardPost }
  | { readonly status: "not_found" }
  | { readonly status: "error" };

export interface ProjectHubDeepLinkParams {
  readonly tab?: string | undefined;
  readonly channelId?: string | undefined;
  readonly postId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly artifactId?: string | undefined;
  readonly linkEventId?: number | string | undefined;
}

export interface ProjectHubBoardState {
  readonly boardView: ProjectHubBoardView;
  readonly selectedChannelId: string | null;
  readonly statusFilter: ProjectHubBoardStatusFilter;
  readonly searchQuery: string;
  readonly selectedLabels: ReadonlyArray<string>;
  readonly sortBy: ProjectBoardTaskSort;
  readonly focusedTaskId: string | null;
  readonly highlightedPostId: string | null;
  readonly highlightNonce: number;
  readonly pendingPostResolutionId: string | null;
  readonly pinnedPost: ProjectBoardPost | null;
  readonly postLookupNotice: ProjectHubBoardPostLookupNotice | null;
  readonly composerDrafts: ProjectBoardComposerDraftMap;
}

export interface ProjectHubViewState {
  readonly activeTab: ProjectHubMobileTab;
  readonly compactPane: ProjectHubCompactPane;
  readonly inspectedThreadId: ThreadId | null;
  readonly inspectedThread?: ScopedThreadRef | null | undefined;
  readonly requestedArtifactId: string | null;
  readonly requestedArtifactNonce?: number | undefined;
}

export function normalizeProjectHubMobileTab(
  value: string | undefined,
): ProjectHubMobileTab | null {
  switch (value) {
    case "overview":
    case "inbox":
      return "inbox";
    case "threads":
    case "board":
    case "memory":
    case "artifacts":
      return value;
    default:
      return null;
  }
}

function nonEmptyParam(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function normalizeLinkEventId(value: number | string | undefined): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "";
}

export function buildProjectHubDeepLinkSignature(
  deepLink?: ProjectHubDeepLinkParams | null,
): string {
  return JSON.stringify([
    normalizeLinkEventId(deepLink?.linkEventId),
    deepLink?.tab ?? "",
    deepLink?.channelId ?? "",
    deepLink?.postId ?? "",
    deepLink?.taskId ?? "",
    deepLink?.artifactId ?? "",
  ]);
}

export function createInitialProjectHubBoardState(
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubBoardState {
  const postId = nonEmptyParam(deepLink?.postId);
  const taskId = nonEmptyParam(deepLink?.taskId);
  return {
    boardView: postId !== null && taskId === null ? "posts" : "tasks",
    selectedChannelId: nonEmptyParam(deepLink?.channelId),
    statusFilter: "all",
    searchQuery: "",
    selectedLabels: [],
    sortBy: "priority",
    focusedTaskId: taskId,
    highlightedPostId: postId,
    highlightNonce: postId !== null ? 1 : 0,
    pendingPostResolutionId: postId,
    pinnedPost: null,
    postLookupNotice: null,
    composerDrafts: {},
  };
}

export function applyDeepLinkToBoardState(
  prev: ProjectHubBoardState,
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubBoardState {
  const channelId = nonEmptyParam(deepLink?.channelId);
  const taskId = nonEmptyParam(deepLink?.taskId);
  const postId = nonEmptyParam(deepLink?.postId);
  if (channelId === null && taskId === null && postId === null) {
    return prev;
  }
  const boardView: ProjectHubBoardView =
    taskId !== null ? "tasks" : postId !== null ? "posts" : prev.boardView;
  return {
    ...prev,
    boardView,
    selectedChannelId:
      channelId !== null ? channelId : taskId === null ? null : prev.selectedChannelId,
    statusFilter: "all",
    searchQuery: "",
    selectedLabels: [],
    focusedTaskId: taskId,
    highlightedPostId: postId,
    highlightNonce: postId !== null ? prev.highlightNonce + 1 : prev.highlightNonce,
    pendingPostResolutionId: postId,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function setBoardView(
  prev: ProjectHubBoardState,
  boardView: ProjectHubBoardView,
): ProjectHubBoardState {
  if (prev.boardView === boardView) {
    return prev;
  }
  return {
    ...prev,
    boardView,
    focusedTaskId: boardView === "posts" ? null : prev.focusedTaskId,
  };
}

export function setBoardTaskSort(
  prev: ProjectHubBoardState,
  sortBy: ProjectBoardTaskSort,
): ProjectHubBoardState {
  if (prev.sortBy === sortBy) {
    return prev;
  }
  return {
    ...prev,
    sortBy,
  };
}

export function setBoardSearchQuery(
  prev: ProjectHubBoardState,
  searchQuery: string,
): ProjectHubBoardState {
  if (prev.searchQuery === searchQuery) {
    return prev;
  }
  return {
    ...prev,
    searchQuery,
  };
}

export function toggleBoardLabelFilter(
  prev: ProjectHubBoardState,
  label: string,
): ProjectHubBoardState {
  const nextLabels = toggleBoardSelectedLabel(prev.selectedLabels, label);
  if (nextLabels === prev.selectedLabels) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: nextLabels,
  };
}

export function removeBoardLabelFilter(
  prev: ProjectHubBoardState,
  label: string,
): ProjectHubBoardState {
  const nextLabels = removeBoardSelectedLabel(prev.selectedLabels, label);
  if (nextLabels === prev.selectedLabels) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: nextLabels,
  };
}

export function clearBoardLabelFilters(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.selectedLabels.length === 0) {
    return prev;
  }
  return {
    ...prev,
    selectedLabels: [],
  };
}

export function getActiveBoardComposerDraftKey(state: ProjectHubBoardState): string {
  return getBoardComposerDraftKey({
    focusedTaskId: state.boardView === "tasks" ? state.focusedTaskId : null,
    selectedChannelId: state.selectedChannelId,
  });
}

export function getActiveBoardComposerDraft(
  state: ProjectHubBoardState,
): ProjectBoardComposerDraft {
  return getBoardComposerDraft(state.composerDrafts, getActiveBoardComposerDraftKey(state));
}

export function setBoardComposerBody(
  prev: ProjectHubBoardState,
  body: string,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => ({
    ...current,
    body,
  }));
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function setBoardComposerKind(
  prev: ProjectHubBoardState,
  kind: ProjectBoardPostKind,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => ({
    ...current,
    kind,
  }));
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function insertBoardComposerCoordinatorMention(
  prev: ProjectHubBoardState,
  draftKey = getActiveBoardComposerDraftKey(prev),
): ProjectHubBoardState {
  const nextDrafts = updateBoardComposerDraft(prev.composerDrafts, draftKey, (current) => {
    if (current.body.includes("@coordinator")) return current;
    const trimmed = current.body.trimStart();
    return {
      ...current,
      body: trimmed.length === 0 ? "@coordinator " : `@coordinator ${current.body}`,
    };
  });
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function clearSubmittedBoardComposer(
  prev: ProjectHubBoardState,
  draftKey: string,
  submittedDraft: ProjectBoardComposerDraft,
): ProjectHubBoardState {
  const nextDrafts = clearSubmittedBoardComposerDraft(
    prev.composerDrafts,
    draftKey,
    submittedDraft,
  );
  return nextDrafts === prev.composerDrafts ? prev : { ...prev, composerDrafts: nextDrafts };
}

export function clearBoardFilters(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.boardView === "posts") {
    if (prev.searchQuery === "" && prev.selectedChannelId === null) {
      return prev;
    }
    return {
      ...prev,
      searchQuery: "",
      selectedChannelId: null,
      focusedTaskId: null,
      highlightedPostId: null,
      pendingPostResolutionId: null,
      pinnedPost: null,
      postLookupNotice: null,
    };
  }
  if (prev.searchQuery === "" && prev.statusFilter === "all" && prev.selectedLabels.length === 0) {
    return prev;
  }
  return {
    ...prev,
    searchQuery: "",
    statusFilter: "all",
    selectedLabels: [],
  };
}

export function selectBoardChannel(
  prev: ProjectHubBoardState,
  channelId: string | null,
): ProjectHubBoardState {
  return {
    ...prev,
    selectedChannelId: channelId,
    focusedTaskId: null,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function openBoardWithStatusFilter(
  prev: ProjectHubBoardState,
  statusFilter: ProjectHubBoardStatusFilter,
): ProjectHubBoardState {
  return {
    ...prev,
    boardView: "tasks",
    selectedChannelId: null,
    statusFilter,
    searchQuery: "",
    selectedLabels: [],
    focusedTaskId: null,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function toggleBoardTaskFocus(
  prev: ProjectHubBoardState,
  taskId: string,
): ProjectHubBoardState {
  return {
    ...prev,
    boardView: "tasks",
    focusedTaskId: prev.focusedTaskId === taskId ? null : taskId,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function openBoardTaskDetail(
  prev: ProjectHubBoardState,
  taskId: string,
): ProjectHubBoardState {
  return {
    ...prev,
    boardView: "tasks",
    focusedTaskId: taskId,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function clearBoardTaskFocus(prev: ProjectHubBoardState): ProjectHubBoardState {
  return {
    ...prev,
    focusedTaskId: null,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function clearBoardHighlight(prev: ProjectHubBoardState): ProjectHubBoardState {
  return {
    ...prev,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function dismissBoardPostNotice(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.postLookupNotice === null) {
    return prev;
  }
  return {
    ...prev,
    highlightedPostId: null,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function retryBoardPostResolution(prev: ProjectHubBoardState): ProjectHubBoardState {
  if (prev.highlightedPostId === null) {
    return prev;
  }
  return {
    ...prev,
    highlightNonce: prev.highlightNonce + 1,
    pendingPostResolutionId: prev.highlightedPostId,
    pinnedPost: null,
    postLookupNotice: null,
  };
}

export function completeBoardPostResolution(
  prev: ProjectHubBoardState,
  postId: string,
  outcome: BoardPostResolutionOutcome,
  expectedHighlightNonce?: number,
): ProjectHubBoardState {
  if (prev.pendingPostResolutionId !== postId) {
    return prev;
  }
  if (expectedHighlightNonce !== undefined && prev.highlightNonce !== expectedHighlightNonce) {
    return prev;
  }
  if (outcome.status === "found") {
    return {
      ...prev,
      selectedChannelId:
        prev.selectedChannelId === null && prev.focusedTaskId === null
          ? outcome.post.channelId
          : prev.selectedChannelId,
      pendingPostResolutionId: null,
      pinnedPost: outcome.post,
      postLookupNotice: null,
    };
  }
  return {
    ...prev,
    pendingPostResolutionId: null,
    pinnedPost: null,
    postLookupNotice: outcome.status,
  };
}

export function createInitialProjectHubViewState(input?: {
  readonly initialTab?: ProjectHubMobileTab;
  readonly initialCompactPane?: ProjectHubCompactPane;
  readonly deepLink?: ProjectHubDeepLinkParams | null;
}): ProjectHubViewState {
  const deepLinkTab = normalizeProjectHubMobileTab(input?.deepLink?.tab);
  const requestedArtifactId = nonEmptyParam(input?.deepLink?.artifactId);
  const hasBoardDeepLink =
    nonEmptyParam(input?.deepLink?.channelId) !== null ||
    nonEmptyParam(input?.deepLink?.postId) !== null ||
    nonEmptyParam(input?.deepLink?.taskId) !== null;
  const activeTab =
    deepLinkTab ??
    (requestedArtifactId !== null
      ? "artifacts"
      : hasBoardDeepLink
        ? "board"
        : (input?.initialTab ?? "inbox"));

  return {
    activeTab,
    compactPane: input?.initialCompactPane ?? "hub",
    inspectedThreadId: null,
    inspectedThread: null,
    requestedArtifactId,
    ...(requestedArtifactId !== null ? { requestedArtifactNonce: 1 } : {}),
  };
}

export function applyDeepLinkToViewState(
  prev: ProjectHubViewState,
  deepLink?: ProjectHubDeepLinkParams | null,
): ProjectHubViewState {
  const deepLinkTab = normalizeProjectHubMobileTab(deepLink?.tab);
  const requestedArtifactId = nonEmptyParam(deepLink?.artifactId);
  const hasBoardDeepLink =
    nonEmptyParam(deepLink?.channelId) !== null ||
    nonEmptyParam(deepLink?.postId) !== null ||
    nonEmptyParam(deepLink?.taskId) !== null;
  if (deepLinkTab === null && !hasBoardDeepLink && requestedArtifactId === null) {
    return prev;
  }
  return {
    ...prev,
    activeTab: deepLinkTab ?? (requestedArtifactId !== null ? "artifacts" : "board"),
    compactPane: "hub",
    ...(requestedArtifactId !== null
      ? {
          requestedArtifactId,
          requestedArtifactNonce: (prev.requestedArtifactNonce ?? 0) + 1,
        }
      : {}),
  };
}

export function resolveActiveProjectHubThreadId(
  state: ProjectHubViewState,
  coordinatorThreadId: ThreadId | null,
): ThreadId | null {
  return state.inspectedThread?.threadId ?? state.inspectedThreadId ?? coordinatorThreadId;
}

export function resolveActiveProjectHubThreadRef(
  state: ProjectHubViewState,
  hubEnvironmentId: EnvironmentId,
  coordinatorThreadId: ThreadId | null,
): ScopedThreadRef | null {
  if (state.inspectedThread) return state.inspectedThread;
  if (state.inspectedThreadId !== null) {
    return { environmentId: hubEnvironmentId, threadId: state.inspectedThreadId };
  }
  return coordinatorThreadId !== null
    ? { environmentId: hubEnvironmentId, threadId: coordinatorThreadId }
    : null;
}

export function selectHubTab(
  state: ProjectHubViewState,
  tab: ProjectHubMobileTab,
): ProjectHubViewState {
  return {
    ...state,
    activeTab: tab,
    compactPane: "hub",
  };
}

export function selectCompactPane(
  state: ProjectHubViewState,
  pane: ProjectHubCompactPane,
): ProjectHubViewState {
  return {
    ...state,
    compactPane: pane,
  };
}

/**
 * Selects a worker (or coordinator) thread from a Board card or link.
 * In unfolded split mode both panes remain visible and the primary thread pane updates in place;
 * in compact mode this also focuses the thread pane so the tap gives immediate feedback.
 */
export function selectHubThread(
  state: ProjectHubViewState,
  threadId: ThreadId,
  coordinatorThreadId: ThreadId | null,
  layoutMode: ProjectHubLayoutMode,
): ProjectHubViewState {
  const isCoordinator = coordinatorThreadId !== null && threadId === coordinatorThreadId;
  return {
    ...state,
    inspectedThreadId: isCoordinator ? null : threadId,
    inspectedThread: null,
    compactPane: layoutMode === "single" ? "thread" : state.compactPane,
  };
}

export function selectHubScopedThread(
  state: ProjectHubViewState,
  ref: ScopedThreadRef,
  hubEnvironmentId: EnvironmentId,
  coordinatorThreadId: ThreadId | null,
  layoutMode: ProjectHubLayoutMode,
): ProjectHubViewState {
  const isCoordinator =
    ref.environmentId === hubEnvironmentId &&
    coordinatorThreadId !== null &&
    ref.threadId === coordinatorThreadId;
  return {
    ...state,
    inspectedThreadId: isCoordinator ? null : ref.threadId,
    inspectedThread: isCoordinator ? null : ref,
    compactPane: layoutMode === "single" ? "thread" : state.compactPane,
  };
}

export function returnToCoordinatorThread(
  state: ProjectHubViewState,
  layoutMode: ProjectHubLayoutMode,
): ProjectHubViewState {
  return {
    ...state,
    inspectedThreadId: null,
    inspectedThread: null,
    compactPane: layoutMode === "single" ? "thread" : state.compactPane,
  };
}

export function openArtifactInHub(
  state: ProjectHubViewState,
  artifactId: string,
): ProjectHubViewState {
  return {
    ...state,
    activeTab: "artifacts",
    requestedArtifactId: artifactId,
    requestedArtifactNonce: (state.requestedArtifactNonce ?? 0) + 1,
    compactPane: "hub",
  };
}

export type ProjectHubMarkdownLinkAction =
  | {
      readonly kind: "artifact";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly artifactId: string;
    }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly sameEnvironment: boolean;
    }
  | { readonly kind: "external"; readonly href: string };

export function resolveProjectHubMarkdownLinkAction(
  href: string,
  environmentId: EnvironmentId,
): ProjectHubMarkdownLinkAction {
  const parsedArtifact = parseArtifactLinkHref(href);
  if (parsedArtifact) {
    return {
      kind: "artifact",
      environmentId: parsedArtifact.environmentId,
      projectId: parsedArtifact.projectId,
      artifactId: parsedArtifact.artifactId,
    };
  }
  const parsedThread = parseThreadLinkHref(href);
  if (parsedThread) {
    return {
      kind: "thread",
      environmentId: parsedThread.environmentId ?? environmentId,
      threadId: parsedThread.threadId,
      sameEnvironment:
        parsedThread.environmentId === null || parsedThread.environmentId === environmentId,
    };
  }
  return { kind: "external", href };
}
