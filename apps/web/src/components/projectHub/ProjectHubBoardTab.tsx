import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  indexThreadShellsByScopedKey,
  scopedHubThreadKey,
} from "@t3tools/client-runtime/project-hub-threads";
import {
  computeBoardGroomingTasksFingerprint,
  resolveBoardGroomingBadgeCount,
} from "@t3tools/client-runtime/project-hub-board-grooming";
import {
  clearSubmittedBoardComposerDraft,
  boardTaskLinks,
  countLinkedBoardPostsByTaskId,
  filterBoardLabelFacets,
  filterProjectHubBoard,
  getBoardComposerDraft,
  getBoardComposerDraftKey,
  mergeScopedBoardPosts,
  PROJECT_HUB_BOARD_PAGE_LIMIT,
  removeBoardSelectedLabel,
  resolveBoardScopedPostsLimit,
  toggleBoardSelectedLabel,
  updateBoardComposerDraft,
  type ProjectBoardComposerDraftMap,
  type ProjectBoardTaskSort,
} from "@t3tools/client-runtime/project-hub-board-search";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  boardTaskDisplayStatus,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  type ProjectBoardGroomingReport,
  type ProjectBoardPost,
  type ProjectBoardPostKind,
  type ProjectBoardTask,
  type ProjectBoardTaskDisplayStatus,
  type ProjectHubRemoteThread,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { Link } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpDownIcon,
  AtSignIcon,
  CheckCircle2Icon,
  CheckIcon,
  ExternalLinkIcon,
  FileTextIcon,
  HashIcon,
  ListChecksIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SendIcon,
  TagIcon,
  UnlockIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { useNowAfter } from "../../hooks/useDeadline";
import { cn } from "../../lib/utils";
import { useThreadShells, useThreadTitlesForProjectRefs } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ResizablePane, useSplitFits } from "../ResizablePane";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ProjectHubBoardGroomingDialog } from "./ProjectHubBoardGroomingDialog";
import {
  boardPostKindLabel,
  extractMentions,
  formatHubTimestamp,
  getTaskLeaseAlert,
  LEASE_EXPIRING_SOON_MS,
  parseCsvTokens,
  taskStatusBadgeVariant,
} from "./projectHubUtils";

type TaskStatusFilter = "all" | ProjectBoardTaskDisplayStatus;
type BoardView = "tasks" | "posts";

const BOARD_DETAIL_DEFAULT_WIDTH = 440;
const BOARD_DETAIL_DEFAULT_FRACTION = 5 / 12;
const BOARD_DETAIL_MIN_WIDTH = 300;
const BOARD_DETAIL_MAX_WIDTH = 760;
const BOARD_TASKS_MIN_WIDTH = 280;

const TASK_STATUS_FILTERS: ReadonlyArray<{
  readonly value: TaskStatusFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "board task filter" })`All` },
  { value: "ready", label: msg({ context: "board task status" })`Ready` },
  { value: "claimed", label: msg({ context: "board task status" })`Claimed` },
  { value: "waiting", label: msg({ context: "board task status" })`Waiting` },
  { value: "blocked", label: msg({ context: "board task status" })`Blocked` },
  { value: "in_review", label: msg({ context: "board task status" })`In review` },
  { value: "completed", label: msg({ context: "board task status" })`Completed` },
  { value: "failed", label: msg({ context: "board task status" })`Failed` },
];

const TASK_STATUS_DOT_CLASSES: Record<ProjectBoardTaskDisplayStatus, string> = {
  waiting: "bg-muted-foreground/50",
  ready: "bg-info-foreground",
  claimed: "bg-warning-foreground",
  blocked: "bg-destructive-foreground",
  in_review: "bg-warning-foreground",
  completed: "bg-success-foreground",
  failed: "bg-destructive-foreground",
  canceled: "bg-muted-foreground/50",
};

const TASK_STATUS_LABELS: Record<ProjectBoardTaskDisplayStatus, string | Msg> = {
  waiting: msg({ context: "board task status" })`Waiting`,
  ready: msg({ context: "board task status" })`Ready`,
  claimed: msg({ context: "board task status" })`Claimed`,
  blocked: msg({ context: "board task status" })`Blocked`,
  in_review: msg({ context: "board task status" })`In review`,
  completed: msg({ context: "board task status" })`Completed`,
  failed: msg({ context: "board task status" })`Failed`,
  canceled: msg({ context: "board task status" })`Canceled`,
};

const TASK_SORT_OPTIONS: ReadonlyArray<{
  readonly value: ProjectBoardTaskSort;
  readonly label: string | Msg;
}> = [
  { value: "priority", label: msg({ context: "board task sort" })`Priority` },
  { value: "updated", label: msg({ context: "board task sort" })`Recently updated` },
  { value: "seq_desc", label: msg({ context: "board task sort" })`Newest` },
  { value: "seq_asc", label: msg({ context: "board task sort" })`Oldest` },
];

const TASK_SORT_LABELS: Record<ProjectBoardTaskSort, string | Msg> = {
  priority: msg({ context: "board task sort" })`Priority`,
  updated: msg({ context: "board task sort" })`Recently updated`,
  seq_desc: msg({ context: "board task sort" })`Newest`,
  seq_asc: msg({ context: "board task sort" })`Oldest`,
};

const POST_KINDS: ReadonlyArray<{
  readonly value: ProjectBoardPostKind;
  readonly label: string | Msg;
}> = [
  { value: "note", label: msg({ context: "board post kind" })`Note` },
  { value: "status", label: msg({ context: "board post kind" })`Status` },
  { value: "decision", label: msg({ context: "board post kind" })`Decision` },
  { value: "handoff", label: msg({ context: "board post kind" })`Handoff` },
  { value: "question", label: msg({ context: "board post kind" })`Question` },
  { value: "review", label: msg({ context: "board post kind" })`Review` },
];

const BOARD_MARKDOWN_BASE_CLASS = "project-hub-board-markdown max-w-full text-xs leading-relaxed";
const BOARD_MARKDOWN_FOREGROUND_CLASS = `${BOARD_MARKDOWN_BASE_CLASS} text-foreground`;
const BOARD_MARKDOWN_MUTED_CLASS = `${BOARD_MARKDOWN_BASE_CLASS} text-muted-foreground`;

const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
const HIDDEN_OVERLAY_ANCESTOR_SELECTOR = '[hidden], [inert], [data-closed], [aria-hidden="true"]';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

function hasExternalActiveOverlay(target: EventTarget | null, input: HTMLInputElement): boolean {
  const isExternalOverlay = (element: Element | null) =>
    element !== null &&
    !element.contains(input) &&
    element.closest(HIDDEN_OVERLAY_ANCESTOR_SELECTOR) === null &&
    element.closest('[data-slot="toast-viewport"]') === null;

  if (target instanceof HTMLElement && isExternalOverlay(target.closest(OVERLAY_SELECTOR))) {
    return true;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && isExternalOverlay(active.closest(OVERLAY_SELECTOR))) {
    return true;
  }
  for (const modal of document.querySelectorAll(MODAL_SELECTOR)) {
    if (isExternalOverlay(modal)) {
      return true;
    }
  }
  return false;
}

function getNextTaskLeaseDeadlineMs(
  tasks: ReadonlyArray<ProjectBoardTask>,
  nowMs: number,
): number | null {
  let earliest: number | null = null;
  for (const task of tasks) {
    if (task.status !== "claimed" || !task.leaseExpiresAt) continue;
    const expiresAtMs = Date.parse(task.leaseExpiresAt);
    if (!Number.isFinite(expiresAtMs)) continue;
    // +1ms because getTaskLeaseAlert checks strict `< LEASE_EXPIRING_SOON_MS`.
    const expiringSoonAtMs = expiresAtMs - LEASE_EXPIRING_SOON_MS + 1;
    const nextThreshold =
      expiringSoonAtMs > nowMs ? expiringSoonAtMs : expiresAtMs > nowMs ? expiresAtMs : null;
    if (nextThreshold !== null && (earliest === null || nextThreshold < earliest)) {
      earliest = nextThreshold;
    }
  }
  return earliest;
}

export function ProjectHubBoardTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  requestedStatusFilter,
  onOpenArtifact,
  onSelectThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedStatusFilter?:
    | {
        readonly status: TaskStatusFilter;
        readonly taskId?: string | undefined;
        readonly nonce: number;
      }
    | null
    | undefined;
  readonly onOpenArtifact?: ((artifactId: string) => void) | undefined;
  readonly onSelectThread?: ((ref: ScopedThreadRef) => void) | undefined;
}) {
  const gt = useGT();
  const { fits: splitFits, observeRow: observeSplitRow } = useSplitFits(
    BOARD_TASKS_MIN_WIDTH + BOARD_DETAIL_MIN_WIDTH,
  );
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);

  const [boardView, setBoardView] = useState<BoardView>("tasks");
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>(
    requestedStatusFilter?.status ?? "all",
  );
  const nextStatusFilterNonce = requestedStatusFilter?.nonce ?? 0;
  const [syncedStatusFilterNonce, setSyncedStatusFilterNonce] = useState(nextStatusFilterNonce);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedLabels, setSelectedLabels] = useState<ReadonlyArray<string>>([]);
  const [labelPopoverOpen, setLabelPopoverOpen] = useState(false);
  const [labelSearchQuery, setLabelSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<ProjectBoardTaskSort>("priority");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(
    requestedStatusFilter?.taskId ?? null,
  );
  if (requestedStatusFilter && syncedStatusFilterNonce !== nextStatusFilterNonce) {
    setSyncedStatusFilterNonce(nextStatusFilterNonce);
    setBoardView("tasks");
    setStatusFilter(requestedStatusFilter.status);
    if (requestedStatusFilter.taskId !== undefined) {
      setFocusedTaskId(requestedStatusFilter.taskId);
      setSearchQuery("");
      setSelectedLabels([]);
      setSelectedChannelId(null);
    }
  }
  const [scopedHistoryRetryNonce, setScopedHistoryRetryNonce] = useState(0);
  const [scopedHistory, setScopedHistory] = useState<{
    readonly scopeKey: string;
    readonly requestKey: string;
    readonly posts: ReadonlyArray<ProjectBoardPost> | null;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
    readonly error: string | null;
  } | null>(null);
  const [allPostsHistory, setAllPostsHistory] = useState<{
    readonly scopeKey: string;
    readonly posts: ReadonlyArray<ProjectBoardPost>;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
  } | null>(null);
  const [loadingOlderPosts, setLoadingOlderPosts] = useState(false);
  const [loadOlderPostsError, setLoadOlderPostsError] = useState<string | null>(null);
  const loadOlderPostsAbortRef = useRef<AbortController | null>(null);
  const activeBoardScopeRef = useRef<string>("");

  const [showChannelForm, setShowChannelForm] = useState(false);
  const [channelName, setChannelName] = useState("");
  const [creatingChannel, setCreatingChannel] = useState(false);

  const [showTaskForm, setShowTaskForm] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskPriority, setTaskPriority] = useState("50");
  const [taskLabels, setTaskLabels] = useState("");
  const [taskDependsOn, setTaskDependsOn] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const [composerDrafts, setComposerDrafts] = useState<ProjectBoardComposerDraftMap>({});
  const [postingDraftKeys, setPostingDraftKeys] = useState<ReadonlyArray<string>>([]);

  const [groomDialogOpen, setGroomDialogOpen] = useState(false);
  const [groomReport, setGroomReport] = useState<ProjectBoardGroomingReport | null>(null);
  const [groomReportFingerprint, setGroomReportFingerprint] = useState<string | null>(null);
  const [groomLoading, setGroomLoading] = useState(false);
  const [groomError, setGroomError] = useState<string | null>(null);
  const groomPreviewSeqRef = useRef(0);

  const [leaseClockMs, setLeaseClockMs] = useState(() => Date.now());
  const nextLeaseDeadlineMs = getNextTaskLeaseDeadlineMs(snapshot.tasks, leaseClockMs);
  const taskLeaseNowMs = useNowAfter(nextLeaseDeadlineMs);
  if (taskLeaseNowMs !== leaseClockMs) {
    setLeaseClockMs(taskLeaseNowMs);
  }

  const searchInputRef = useRef<HTMLInputElement>(null);

  const workerThreadTitles = useThreadTitlesForProjectRefs([
    scopeProjectRef(environmentId, projectId),
  ]);
  const hasRemoteTaskWorkers = snapshot.tasks.some(
    (task) =>
      task.claimedByThreadId !== null &&
      task.targetEnvironmentId != null &&
      task.targetEnvironmentId !== environmentId,
  );
  const allThreadShells = useThreadShells(hasRemoteTaskWorkers);
  const connectedShellsByKey = hasRemoteTaskWorkers
    ? indexThreadShellsByScopedKey(allThreadShells)
    : null;
  const environmentLabelById = new Map(
    useEnvironmentIdentities().map((env) => [env.environmentId, env.label] as const),
  );
  const remoteThreadByKey = new Map<string, ProjectHubRemoteThread>();
  for (const remote of snapshot.remoteThreads ?? []) {
    remoteThreadByKey.set(
      scopedHubThreadKey(remote.remoteEnvironmentId, remote.remoteThreadId),
      remote,
    );
  }
  const resolveTaskWorkerInfo = (task: ProjectBoardTask) => {
    if (task.claimedByThreadId === null) return null;
    const targetEnvId = task.targetEnvironmentId ?? environmentId;
    const isRemoteWorker = targetEnvId !== environmentId;
    const key = scopedHubThreadKey(targetEnvId, task.claimedByThreadId);
    const liveShell = connectedShellsByKey?.get(key) ?? null;
    const remoteRecord = isRemoteWorker ? (remoteThreadByKey.get(key) ?? null) : null;
    const title = isRemoteWorker
      ? liveShell?.title?.trim() || remoteRecord?.title?.trim() || null
      : (workerThreadTitles.get(task.claimedByThreadId) ?? null);
    const machineLabel = isRemoteWorker
      ? environmentLabelById.get(targetEnvId)?.trim() ||
        remoteRecord?.remoteEnvironmentLabel?.trim() ||
        targetEnvId
      : null;
    return {
      ref: scopeThreadRef(targetEnvId, task.claimedByThreadId),
      targetEnvId,
      threadId: task.claimedByThreadId,
      isRemoteWorker,
      hasLiveShell: !isRemoteWorker || liveShell !== null,
      title,
      machineLabel,
    };
  };
  const combinedWorkerThreadTitles = (() => {
    if (!hasRemoteTaskWorkers) return workerThreadTitles;
    const merged = new Map<ThreadId, string>(workerThreadTitles);
    for (const task of snapshot.tasks) {
      const info = resolveTaskWorkerInfo(task);
      if (info?.isRemoteWorker && info.title) {
        merged.set(info.threadId, info.title);
      }
    }
    return merged;
  })();

  const createChannel = useAtomCommand(serverEnvironment.projectHubBoardCreateChannel);
  const createTask = useAtomCommand(serverEnvironment.projectHubBoardCreateTask);
  const completeTask = useAtomCommand(serverEnvironment.projectHubBoardCompleteTask);
  const failTask = useAtomCommand(serverEnvironment.projectHubBoardFailTask);
  const releaseLease = useAtomCommand(serverEnvironment.projectHubBoardReleaseLease);
  const updateTask = useAtomCommand(serverEnvironment.projectHubBoardUpdateTask);
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound);
  const createPost = useAtomCommand(serverEnvironment.projectHubBoardPost);
  const previewGrooming = useAtomCommand(serverEnvironment.projectHubBoardGroomPreview, {
    reportFailure: false,
  });
  const canOperateTasks = useAtomValue(
    serverEnvironment.projectHubBoardCompleteTask.permissionAtom(environmentId),
  );
  const canUpdateTasks = useAtomValue(
    serverEnvironment.projectHubBoardUpdateTask.permissionAtom(environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(serverEnvironment.projectHubGrantReviewRound.permissionAtom(environmentId)) &&
    snapshot.supportsReviewRoundGrant === true;
  const baseMaxReviewRounds =
    snapshot.config?.reviewPolicy.maxRounds ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds;
  const canPost = useAtomValue(serverEnvironment.projectHubBoardPost.permissionAtom(environmentId));
  const canGroomBoard = useAtomValue(
    serverEnvironment.projectHubBoardGroomApply.permissionAtom(environmentId),
  );
  const groomSuggestionCount = resolveBoardGroomingBadgeCount(snapshot);
  const boardTasksFingerprint = computeBoardGroomingTasksFingerprint(snapshot.tasks);
  const groomPreviewStale =
    groomDialogOpen &&
    groomReport !== null &&
    groomReportFingerprint !== null &&
    boardTasksFingerprint !== groomReportFingerprint;

  const loadGroomPreview = async () => {
    const seq = ++groomPreviewSeqRef.current;
    const fingerprintAtFetchStart = boardTasksFingerprint;
    setGroomLoading(true);
    setGroomError(null);
    const result = await previewGrooming({
      environmentId,
      input: { projectId },
    });
    if (groomPreviewSeqRef.current !== seq) return;
    setGroomLoading(false);
    if (result._tag === "Success") {
      setGroomReport(result.value);
      setGroomReportFingerprint(fingerprintAtFetchStart);
    } else {
      setGroomReport(null);
      setGroomReportFingerprint(null);
      setGroomError(formatEnvironmentQueryError(result.cause, resolveMessage));
    }
  };

  const handleOpenGroomDialog = () => {
    setGroomDialogOpen(true);
    void loadGroomPreview();
  };

  const handleGroomDialogOpenChange = (nextOpen: boolean) => {
    setGroomDialogOpen(nextOpen);
    if (!nextOpen) {
      groomPreviewSeqRef.current += 1;
      setGroomLoading(false);
      setGroomReport(null);
      setGroomReportFingerprint(null);
      setGroomError(null);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to global window keydown events for the '/' Board search focus shortcut.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.defaultPrevented
      ) {
        return;
      }
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) {
        return;
      }
      const input = searchInputRef.current;
      if (!input || hasExternalActiveOverlay(event.target, input)) {
        return;
      }
      event.preventDefault();
      input.focus();
      input.select();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const activeChannel =
    selectedChannelId === null
      ? null
      : (snapshot.channels.find((ch) => ch.id === selectedChannelId) ?? null);
  const defaultChannel =
    activeChannel ??
    snapshot.channels.find((ch) => ch.name === "general") ??
    snapshot.channels[0] ??
    null;

  const taskById = new Map<string, ProjectBoardTask>();
  for (const task of snapshot.tasks) {
    taskById.set(task.id, task);
  }
  const channelById = new Map(snapshot.channels.map((ch) => [ch.id, ch]));

  const channelTasks =
    activeChannel === null
      ? snapshot.tasks
      : snapshot.tasks.filter((task) => task.channelId === activeChannel.id);

  const focusedTask =
    boardView === "tasks" && focusedTaskId ? (taskById.get(focusedTaskId) ?? null) : null;
  const links = focusedTask ? boardTaskLinks(focusedTask) : null;
  const focusedTaskUpdatedLabel =
    focusedTask !== null ? formatHubTimestamp(focusedTask.updatedAt, resolveMessage) : "";
  const scopedTaskId = focusedTask?.id ?? null;
  const scopedTaskSeq = focusedTask?.seq ?? null;
  const scopedChannelId =
    scopedTaskId !== null ? null : boardView === "posts" ? (activeChannel?.id ?? null) : null;
  const scopedScopeKey =
    scopedTaskId !== null
      ? JSON.stringify([environmentId, projectId, "task", scopedTaskId])
      : scopedChannelId !== null
        ? JSON.stringify([environmentId, projectId, "channel", scopedChannelId])
        : null;
  const allPostsScopeKey = JSON.stringify([environmentId, projectId, "all"]);
  const activeHistoryRequestKey =
    scopedScopeKey === null ? null : JSON.stringify([scopedScopeKey, scopedHistoryRetryNonce]);

  const [trackedScopeKey, setTrackedScopeKey] = useState<string | null>(scopedScopeKey);
  const [trackedAllPostsScopeKey, setTrackedAllPostsScopeKey] = useState<string>(allPostsScopeKey);
  let activeScopedPosts: ReadonlyArray<ProjectBoardPost> | null = null;
  if (trackedScopeKey !== scopedScopeKey) {
    setTrackedScopeKey(scopedScopeKey);
    if (scopedHistory !== null) {
      setScopedHistory(null);
    }
    if (loadingOlderPosts) {
      setLoadingOlderPosts(false);
    }
    if (loadOlderPostsError !== null) {
      setLoadOlderPostsError(null);
    }
  } else if (
    scopedScopeKey !== null &&
    scopedHistory !== null &&
    scopedHistory.scopeKey === scopedScopeKey &&
    scopedHistory.posts !== null
  ) {
    const mergedLivePosts = mergeScopedBoardPosts({
      snapshotPosts: snapshot.recentPosts,
      scopedPosts: scopedHistory.posts,
      channelId: scopedChannelId,
      taskId: scopedTaskId,
      taskSeq: scopedTaskSeq,
    });
    activeScopedPosts = mergedLivePosts;
    const prevIds = new Set(scopedHistory.posts.map((post) => post.id));
    let addedCount = 0;
    for (const post of mergedLivePosts) {
      if (!prevIds.has(post.id)) {
        addedCount += 1;
      }
    }
    const hasNewScopedPost =
      addedCount > 0 ||
      mergedLivePosts.length !== scopedHistory.posts.length ||
      mergedLivePosts.some((post, index) => post.id !== scopedHistory.posts![index]?.id);
    if (hasNewScopedPost) {
      setScopedHistory({
        ...scopedHistory,
        posts: mergedLivePosts,
        totalCount:
          scopedHistory.totalCount === null
            ? null
            : Math.max(mergedLivePosts.length, scopedHistory.totalCount + addedCount),
      });
    }
  }

  let activeAllPosts: ReadonlyArray<ProjectBoardPost> | null = null;
  if (trackedAllPostsScopeKey !== allPostsScopeKey) {
    setTrackedAllPostsScopeKey(allPostsScopeKey);
    if (allPostsHistory !== null) {
      setAllPostsHistory(null);
    }
    if (loadingOlderPosts) {
      setLoadingOlderPosts(false);
    }
    if (loadOlderPostsError !== null) {
      setLoadOlderPostsError(null);
    }
  } else if (allPostsHistory !== null && allPostsHistory.scopeKey === allPostsScopeKey) {
    const prevIds = new Set(allPostsHistory.posts.map((post) => post.id));
    const snapshotHasGap =
      snapshot.recentPosts.length > 0 &&
      allPostsHistory.posts.length > 0 &&
      (snapshot.recentPostsNextCursor ?? null) !== null &&
      !snapshot.recentPosts.some((post) => prevIds.has(post.id));
    if (snapshotHasGap) {
      setAllPostsHistory(null);
    } else {
      const mergedAllPosts = mergeScopedBoardPosts({
        snapshotPosts: snapshot.recentPosts,
        scopedPosts: allPostsHistory.posts,
        channelId: null,
        taskId: null,
      });
      activeAllPosts = mergedAllPosts;
      let addedCount = 0;
      for (const post of mergedAllPosts) {
        if (!prevIds.has(post.id)) {
          addedCount += 1;
        }
      }
      const nextTotalCount =
        snapshot.recentPostsTotalCount !== undefined
          ? Math.max(mergedAllPosts.length, snapshot.recentPostsTotalCount)
          : allPostsHistory.totalCount === null
            ? null
            : Math.max(mergedAllPosts.length, allPostsHistory.totalCount + addedCount);
      if (
        addedCount > 0 ||
        mergedAllPosts.length !== allPostsHistory.posts.length ||
        nextTotalCount !== allPostsHistory.totalCount
      ) {
        setAllPostsHistory({
          ...allPostsHistory,
          posts: mergedAllPosts,
          totalCount: nextTotalCount,
        });
      }
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts any in-flight Load older posts RPC when switching scope or unmounting.
  useEffect(() => {
    activeBoardScopeRef.current = scopedScopeKey ?? allPostsScopeKey;
    return () => {
      loadOlderPostsAbortRef.current?.abort();
      loadOlderPostsAbortRef.current = null;
    };
  }, [scopedScopeKey, allPostsScopeKey]);

  const scopedPostsLimit = resolveBoardScopedPostsLimit(snapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches channel/task-scoped board post history once per scope (or manual retry) and aborts superseded reads.
  useEffect(() => {
    if (scopedScopeKey === null || activeHistoryRequestKey === null) return;
    const controller = new AbortController();
    const scopeKey = scopedScopeKey;
    const requestKey = activeHistoryRequestKey;

    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubBoardListPosts,
        {
          environmentId,
          input: {
            projectId,
            ...(scopedTaskId !== null ? { taskId: scopedTaskId } : {}),
            ...(scopedChannelId !== null ? { channelId: scopedChannelId } : {}),
            limit: scopedPostsLimit,
          },
        },
        { reportFailure: false, signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result._tag === "Success") {
        const nextCursor = result.value.nextCursor ?? null;
        const hasMore = result.value.hasMore ?? nextCursor !== null;
        const totalCount = result.value.totalCount ?? null;
        setScopedHistory({
          scopeKey,
          requestKey,
          posts: result.value.posts,
          nextCursor,
          hasMore,
          totalCount,
          error: null,
        });
      } else {
        setScopedHistory({
          scopeKey,
          requestKey,
          posts: null,
          nextCursor: null,
          hasMore: false,
          totalCount: null,
          error: formatEnvironmentQueryError(result.cause, resolveMessage),
        });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    resolveMessage,
    registry,
    environmentId,
    projectId,
    scopedChannelId,
    scopedTaskId,
    scopedScopeKey,
    scopedPostsLimit,
    activeHistoryRequestKey,
  ]);

  const scopedHistorySettled =
    activeHistoryRequestKey === null || scopedHistory?.requestKey === activeHistoryRequestKey;
  const scopedHistoryLoading = activeHistoryRequestKey !== null && !scopedHistorySettled;
  const scopedHistoryError =
    scopedScopeKey !== null &&
    scopedHistory?.scopeKey === scopedScopeKey &&
    scopedHistory.requestKey === activeHistoryRequestKey
      ? scopedHistory.error
      : null;

  const channelScopedPosts =
    boardView === "posts" && scopedChannelId !== null && activeScopedPosts !== null
      ? activeScopedPosts
      : boardView === "posts" && activeChannel === null && activeAllPosts !== null
        ? activeAllPosts
        : mergeScopedBoardPosts({
            snapshotPosts: snapshot.recentPosts,
            scopedPosts: null,
            channelId: activeChannel?.id ?? null,
            taskId: null,
          });

  const taskDetailPosts =
    focusedTask !== null
      ? activeScopedPosts !== null
        ? activeScopedPosts
        : mergeScopedBoardPosts({
            snapshotPosts: snapshot.recentPosts,
            scopedPosts: null,
            channelId: null,
            taskId: focusedTask.id,
            taskSeq: focusedTask.seq,
          })
      : [];

  const activeScopedMeta =
    scopedScopeKey !== null &&
    scopedHistory !== null &&
    scopedHistory.scopeKey === scopedScopeKey &&
    scopedHistory.posts !== null
      ? scopedHistory
      : null;

  const taskPostsNextCursor = focusedTask !== null ? (activeScopedMeta?.nextCursor ?? null) : null;
  const taskPostsHasMore =
    focusedTask !== null && (activeScopedMeta?.hasMore ?? false) && taskPostsNextCursor !== null;
  const taskPostsTotalCount =
    focusedTask !== null && activeScopedMeta?.totalCount != null
      ? Math.max(taskDetailPosts.length, activeScopedMeta.totalCount)
      : null;

  const channelPostsNextCursor =
    boardView === "posts"
      ? scopedChannelId !== null
        ? (activeScopedMeta?.nextCursor ?? null)
        : allPostsHistory !== null && allPostsHistory.scopeKey === allPostsScopeKey
          ? allPostsHistory.nextCursor
          : (snapshot.recentPostsNextCursor ?? null)
      : null;
  const channelPostsHasMore =
    boardView === "posts" &&
    channelPostsNextCursor !== null &&
    (scopedChannelId !== null
      ? (activeScopedMeta?.hasMore ?? false)
      : allPostsHistory !== null && allPostsHistory.scopeKey === allPostsScopeKey
        ? allPostsHistory.hasMore
        : true);
  const channelPostsTotalCount =
    boardView === "posts"
      ? scopedChannelId !== null
        ? activeScopedMeta?.totalCount != null
          ? Math.max(channelScopedPosts.length, activeScopedMeta.totalCount)
          : null
        : allPostsHistory !== null && allPostsHistory.scopeKey === allPostsScopeKey
          ? allPostsHistory.totalCount != null
            ? Math.max(channelScopedPosts.length, allPostsHistory.totalCount)
            : null
          : snapshot.recentPostsTotalCount !== undefined
            ? Math.max(channelScopedPosts.length, snapshot.recentPostsTotalCount)
            : null
      : null;

  const handleLoadOlderPosts = async () => {
    const cursor = focusedTask !== null ? taskPostsNextCursor : channelPostsNextCursor;
    if (cursor === null || loadingOlderPosts) return;
    loadOlderPostsAbortRef.current?.abort();
    const controller = new AbortController();
    loadOlderPostsAbortRef.current = controller;
    const isTaskScope = focusedTask !== null;
    const targetScopeKey = isTaskScope
      ? scopedScopeKey
      : scopedChannelId !== null
        ? scopedScopeKey
        : allPostsScopeKey;
    const targetTaskId = isTaskScope ? focusedTask.id : null;
    const targetTaskSeq = isTaskScope ? focusedTask.seq : null;
    const targetChannelId = isTaskScope ? null : scopedChannelId;

    setLoadingOlderPosts(true);
    setLoadOlderPostsError(null);
    const result = await runAtomCommand(
      registry,
      serverEnvironment.projectHubBoardListPosts,
      {
        environmentId,
        input: {
          projectId,
          ...(targetTaskId !== null ? { taskId: targetTaskId } : {}),
          ...(targetChannelId !== null ? { channelId: targetChannelId } : {}),
          cursor,
          limit: PROJECT_HUB_BOARD_PAGE_LIMIT,
        },
      },
      { reportFailure: false, signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    loadOlderPostsAbortRef.current = null;
    setLoadingOlderPosts(false);
    if (result._tag !== "Success") {
      setLoadOlderPostsError(formatEnvironmentQueryError(result.cause, resolveMessage));
      return;
    }

    const nextCursor = result.value.nextCursor ?? null;
    const hasMore = result.value.hasMore ?? nextCursor !== null;
    if (targetTaskId !== null || targetChannelId !== null) {
      setScopedHistory((prev) => {
        if (prev === null || prev.scopeKey !== targetScopeKey) return prev;
        const merged = mergeScopedBoardPosts({
          snapshotPosts: snapshot.recentPosts,
          scopedPosts: [...(prev.posts ?? []), ...result.value.posts],
          channelId: targetChannelId,
          taskId: targetTaskId,
          taskSeq: targetTaskSeq,
        });
        const totalCount =
          result.value.totalCount !== undefined
            ? Math.max(merged.length, result.value.totalCount)
            : prev.totalCount !== null
              ? Math.max(merged.length, prev.totalCount)
              : null;
        return {
          ...prev,
          posts: merged,
          nextCursor,
          hasMore,
          totalCount,
          error: null,
        };
      });
    } else {
      setAllPostsHistory((prev) => {
        const basePosts =
          prev !== null && prev.scopeKey === allPostsScopeKey ? prev.posts : snapshot.recentPosts;
        const merged = mergeScopedBoardPosts({
          snapshotPosts: snapshot.recentPosts,
          scopedPosts: [...basePosts, ...result.value.posts],
          channelId: null,
          taskId: null,
        });
        const totalCount =
          result.value.totalCount !== undefined
            ? Math.max(merged.length, result.value.totalCount)
            : snapshot.recentPostsTotalCount !== undefined
              ? Math.max(merged.length, snapshot.recentPostsTotalCount)
              : null;
        return {
          scopeKey: allPostsScopeKey,
          posts: merged,
          nextCursor,
          hasMore,
          totalCount,
        };
      });
    }
  };

  const linkedPostCountByTaskId =
    boardView === "tasks"
      ? countLinkedBoardPostsByTaskId(channelTasks, snapshot.recentPosts)
      : new Map<string, number>();

  const boardFilter = filterProjectHubBoard({
    tasks: channelTasks,
    allTasks: snapshot.tasks,
    posts: channelScopedPosts,
    query: searchQuery,
    statusFilter,
    selectedLabels,
    sortBy,
    workerThreadTitles: combinedWorkerThreadTitles,
  });

  const filteredTasks = boardFilter.tasks;
  const filteredPosts = boardFilter.posts;

  const labelFacets = boardFilter.availableLabelFacets;
  const visibleLabelFacets = filterBoardLabelFacets(labelFacets, labelSearchQuery);
  const selectedLabelsLower = new Set(
    boardFilter.selectedLabels.map((label) => label.toLowerCase()),
  );

  const hasActiveTaskFilters = boardFilter.hasActiveTaskFilters;
  const hasActivePostFilters = boardFilter.hasActivePostFilters || activeChannel !== null;
  const hasActiveVisibleFilters =
    boardView === "tasks" ? hasActiveTaskFilters : hasActivePostFilters;

  const handleClearVisibleFilters = () => {
    if (boardView === "tasks") {
      setSearchQuery("");
      setStatusFilter("all");
      setSelectedLabels([]);
      return;
    }
    setSearchQuery("");
    setSelectedChannelId(null);
  };

  const handleToggleLabel = (label: string) => {
    setSelectedLabels((prev) => toggleBoardSelectedLabel(prev, label));
  };

  const handleRemoveLabel = (label: string) => {
    setSelectedLabels((prev) => removeBoardSelectedLabel(prev, label));
  };

  const handleSelectBoardView = (nextView: BoardView) => {
    setBoardView(nextView);
    if (nextView === "posts") {
      setFocusedTaskId(null);
    }
  };

  const handleOpenTaskFromPost = (taskId: string) => {
    setBoardView("tasks");
    setFocusedTaskId(taskId);
  };

  const handleCreateChannel = async () => {
    const trimmed = channelName.trim().replace(/^#/, "");
    if (!trimmed) return;
    setCreatingChannel(true);
    const result = await createChannel({
      environmentId,
      input: { projectId, name: trimmed },
    });
    setCreatingChannel(false);
    if (result._tag === "Success") {
      setSelectedChannelId(result.value.id);
      setFocusedTaskId(null);
      setChannelName("");
      setShowChannelForm(false);
      toastManager.add({
        type: "success",
        title: gt`Created #${{ name: result.value.name }}`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to create channel`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleCreateTask = async () => {
    const trimmedTitle = taskTitle.trim();
    if (!trimmedTitle) {
      toastManager.add({ type: "error", title: gt`Enter a task title` });
      return;
    }
    const labels = parseCsvTokens(taskLabels);
    const rawDeps = parseCsvTokens(taskDependsOn);
    const dependsOn = rawDeps.map((token) => {
      if (token.startsWith("#")) {
        const seqNum = Number.parseInt(token.slice(1), 10);
        const matched = snapshot.tasks.find((task) => task.seq === seqNum);
        return matched ? matched.id : token;
      }
      return token;
    });
    const parsedPriority = Number.parseInt(taskPriority, 10);
    const priority = Math.max(0, Number.isNaN(parsedPriority) ? 50 : parsedPriority);

    setCreatingTask(true);
    const result = await createTask({
      environmentId,
      input: {
        projectId,
        ...(defaultChannel ? { channelName: defaultChannel.name } : {}),
        title: trimmedTitle,
        description: taskDescription.trim(),
        priority,
        ...(labels.length > 0 ? { labels } : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
      },
    });
    setCreatingTask(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Created task #${{ seq: result.value.seq }}`,
      });
      setTaskTitle("");
      setTaskDescription("");
      setTaskPriority("50");
      setTaskLabels("");
      setTaskDependsOn("");
      setShowTaskForm(false);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to create task`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleTaskAction = async (
    task: ProjectBoardTask,
    action: "complete" | "fail" | "release" | "reopen" | "cancel",
  ) => {
    const taskId = task.id;
    setBusyTaskId(taskId);
    const result =
      action === "complete"
        ? await completeTask({
            environmentId,
            input: {
              projectId,
              taskId,
              ...(task.review === undefined
                ? {}
                : { land: { deliveryId: task.review.deliveryId } }),
            },
          })
        : action === "fail"
          ? await failTask({ environmentId, input: { projectId, taskId } })
          : action === "release"
            ? await releaseLease({ environmentId, input: { projectId, taskId } })
            : await updateTask({
                environmentId,
                input: {
                  projectId,
                  taskId,
                  status: action === "reopen" ? "ready" : "canceled",
                },
              });
    setBusyTaskId(null);
    if (result._tag === "Success") {
      const label =
        action === "complete"
          ? result.value.review !== undefined
            ? gt`Task in review until its branch lands`
            : gt`Task marked completed`
          : action === "fail"
            ? gt`Task marked failed`
            : action === "release"
              ? gt`Task lease released`
              : action === "reopen"
                ? gt`Task reopened`
                : gt`Task canceled`;
      toastManager.add({ type: "success", title: label });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Task update failed`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handlePostSubmit = async (targetTask: ProjectBoardTask | null) => {
    const submittedDraftKey = getBoardComposerDraftKey({
      focusedTaskId: targetTask?.id ?? null,
      selectedChannelId: activeChannel?.id ?? null,
    });
    const draft = getBoardComposerDraft(composerDrafts, submittedDraftKey);
    const submittedBody = draft.body;
    const trimmed = submittedBody.trim();
    if (!trimmed || postingDraftKeys.includes(submittedDraftKey)) return;
    const mentions = extractMentions(trimmed);
    const targetChannel = targetTask
      ? (channelById.get(targetTask.channelId) ?? defaultChannel)
      : defaultChannel;

    setPostingDraftKeys((prev) =>
      prev.includes(submittedDraftKey) ? prev : [...prev, submittedDraftKey],
    );
    const result = await createPost({
      environmentId,
      input: {
        projectId,
        ...(targetChannel ? { channelId: targetChannel.id } : { channelName: "general" }),
        ...(targetTask ? { taskId: targetTask.id } : {}),
        kind: draft.kind,
        body: trimmed,
        ...(mentions.length > 0 ? { mentions } : {}),
      },
    });
    setPostingDraftKeys((prev) => prev.filter((key) => key !== submittedDraftKey));
    if (result._tag === "Success") {
      setComposerDrafts((prev) => clearSubmittedBoardComposerDraft(prev, submittedDraftKey, draft));
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to post message`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const handleGrantReviewRound = async (task: ProjectBoardTask) => {
    if (!canGrantReviewRound || busyTaskId === task.id) return;
    setBusyTaskId(task.id);
    const result = await grantReviewRound({
      environmentId,
      input: { projectId, taskId: task.id, rounds: 1 },
    });
    setBusyTaskId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Granted +1 review round`,
      });
    }
  };

  const appendDependencyToken = (task: ProjectBoardTask) => {
    const existing = parseCsvTokens(taskDependsOn);
    const seqToken = `#${task.seq}`;
    if (existing.includes(task.id) || existing.includes(seqToken)) return;
    setTaskDependsOn([...existing, seqToken].join(", "));
  };

  const renderTaskActions = (task: ProjectBoardTask) => {
    const isBusy = busyTaskId === task.id;
    const inReview = task.review !== undefined;
    const isTerminal =
      task.status === "completed" || task.status === "failed" || task.status === "canceled";
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {canOperateTasks && task.status === "claimed" && !inReview ? (
          <Button
            size="micro"
            variant="outline"
            disabled={isBusy}
            title={gt`Unassign worker and return task to Ready`}
            onClick={() => void handleTaskAction(task, "release")}
          >
            <UnlockIcon />
            <T>Unassign</T>
          </Button>
        ) : null}
        {canOperateTasks && !isTerminal ? (
          <Button
            size="micro"
            variant="outline"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "complete")}
          >
            {inReview ? (
              <>
                <PullRequestGlyph.merged />
                <T>Mark Landed</T>
              </>
            ) : (
              <>
                <CheckCircle2Icon />
                <T>Complete</T>
              </>
            )}
          </Button>
        ) : null}
        {canUpdateTasks && (isTerminal || inReview) ? (
          <Button
            size="micro"
            variant="outline"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "reopen")}
          >
            <RotateCcwIcon />
            {gt({ context: "reopen board task" })`Reopen`}
          </Button>
        ) : null}
        {canOperateTasks && !isTerminal ? (
          <Button
            size="micro"
            variant="ghost-destructive"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "fail")}
          >
            <XCircleIcon />
            <T>Fail</T>
          </Button>
        ) : null}
        {canUpdateTasks && !isTerminal ? (
          <Button
            size="micro"
            variant="ghost"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "cancel")}
          >
            <XIcon />
            {gt({ context: "cancel board task" })`Cancel`}
          </Button>
        ) : null}
      </div>
    );
  };

  const renderTaskRowActions = (task: ProjectBoardTask, isFocused: boolean) => {
    const isBusy = busyTaskId === task.id;
    const inReview = task.review !== undefined;
    const isTerminal =
      task.status === "completed" || task.status === "failed" || task.status === "canceled";
    const showComplete = canOperateTasks && !isTerminal;
    const showUnassign = canOperateTasks && task.status === "claimed" && !inReview;
    const showReopen = canUpdateTasks && (isTerminal || inReview);
    const showFail = canOperateTasks && !isTerminal;
    const showCancel = canUpdateTasks && !isTerminal;
    const hasSecondaryMutations = showUnassign || showReopen || showFail || showCancel;
    const showOverflowMenu = hasSecondaryMutations || task.claimedByThreadId !== null;
    if (!showComplete && !showOverflowMenu) {
      return null;
    }

    return (
      <div className="flex shrink-0 items-center gap-1 opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        {showComplete ? (
          <Button
            size="micro"
            variant="ghost"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "complete")}
          >
            {inReview ? (
              <>
                <PullRequestGlyph.merged />
                <T>Mark Landed</T>
              </>
            ) : (
              <>
                <CheckCircle2Icon />
                <T>Complete</T>
              </>
            )}
          </Button>
        ) : showReopen ? (
          <Button
            size="micro"
            variant="ghost"
            disabled={isBusy}
            onClick={() => void handleTaskAction(task, "reopen")}
          >
            <RotateCcwIcon />
            {gt({ context: "reopen board task" })`Reopen`}
          </Button>
        ) : null}
        {showOverflowMenu ? (
          <Menu>
            <MenuTrigger
              aria-label={gt`More actions for task #${{ seq: task.seq }}`}
              render={<Button size="icon-micro" variant="ghost" disabled={isBusy} />}
            >
              <MoreHorizontalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setFocusedTaskId(isFocused ? null : task.id)}>
                <MessageSquareIcon />
                {isFocused
                  ? gt({ context: "close board task detail" })`Close details`
                  : gt({ context: "open board task detail" })`Details`}
              </MenuItem>
              {(() => {
                const worker = resolveTaskWorkerInfo(task);
                if (!worker) return null;
                if (worker.isRemoteWorker && !worker.hasLiveShell && onSelectThread) {
                  return (
                    <MenuItem onClick={() => onSelectThread(worker.ref)}>
                      <ExternalLinkIcon />
                      <span>{worker.title ?? <T>Worker Thread</T>}</span>
                      {worker.machineLabel ? (
                        <Badge variant="outline" size="sm">
                          {worker.machineLabel}
                        </Badge>
                      ) : null}
                    </MenuItem>
                  );
                }
                return (
                  <MenuItem
                    render={
                      <Link
                        to="/$environmentId/$threadId"
                        params={{
                          environmentId: worker.targetEnvId,
                          threadId: worker.threadId,
                        }}
                      />
                    }
                  >
                    <ExternalLinkIcon />
                    <span>{worker.title ?? <T>Worker Thread</T>}</span>
                    {worker.machineLabel ? (
                      <Badge variant="outline" size="sm">
                        {worker.machineLabel}
                      </Badge>
                    ) : null}
                  </MenuItem>
                );
              })()}
              {hasSecondaryMutations ? <MenuSeparator /> : null}
              {showUnassign ? (
                <MenuItem onClick={() => void handleTaskAction(task, "release")}>
                  <UnlockIcon />
                  <T>Unassign</T>
                </MenuItem>
              ) : null}
              {showReopen ? (
                <MenuItem onClick={() => void handleTaskAction(task, "reopen")}>
                  <RotateCcwIcon />
                  {gt({ context: "reopen board task" })`Reopen`}
                </MenuItem>
              ) : null}
              {showFail ? (
                <MenuItem variant="destructive" onClick={() => void handleTaskAction(task, "fail")}>
                  <XCircleIcon />
                  <T>Fail</T>
                </MenuItem>
              ) : null}
              {showCancel ? (
                <MenuItem onClick={() => void handleTaskAction(task, "cancel")}>
                  <XIcon />
                  {gt({ context: "cancel board task" })`Cancel`}
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
    );
  };

  const renderPostCard = (
    post: ProjectBoardPost,
    options?: { readonly inTaskDetail?: boolean },
  ) => {
    const postChannel = channelById.get(post.channelId);
    const postTask = post.taskId ? taskById.get(post.taskId) : null;
    const inTaskDetail = options?.inTaskDetail === true;
    return (
      <div
        key={post.id}
        data-board-post-id={post.id}
        className="flex min-w-0 flex-col gap-1.5 py-3"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span className="min-w-0 max-w-full wrap-anywhere text-xs font-semibold text-foreground">
              {post.authorLabel}
            </span>
            {post.kind !== "note" && post.kind !== "system_event" ? (
              <Badge variant="outline" size="sm">
                {boardPostKindLabel(post.kind, resolveMessage)}
              </Badge>
            ) : null}
            {postChannel && (activeChannel === null || inTaskDetail) ? (
              <span className="text-xs text-muted-foreground">#{postChannel.name}</span>
            ) : null}
            {postTask && !inTaskDetail ? (
              <Badge
                variant="outline"
                size="sm"
                render={
                  <button
                    type="button"
                    aria-label={gt`Open task #${{ seq: postTask.seq }}`}
                    onClick={() => handleOpenTaskFromPost(postTask.id)}
                  />
                }
              >
                #{postTask.seq}
              </Badge>
            ) : null}
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">
            {formatHubTimestamp(post.createdAt, resolveMessage)}
          </span>
        </div>
        <div className="min-w-0 overflow-hidden">
          <ChatMarkdown
            text={post.body}
            cwd={workspaceRoot}
            environmentId={environmentId}
            lineBreaks
            headingLevelOffset={3}
            className={BOARD_MARKDOWN_FOREGROUND_CLASS}
          />
        </div>
        {post.mentions.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {post.mentions.map((mention) => (
              <Badge key={mention} variant="info" size="sm">
                @{mention}
              </Badge>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  const renderPostComposer = (targetTask: ProjectBoardTask | null) => {
    if (!canPost) {
      return null;
    }
    const draftKey = getBoardComposerDraftKey({
      focusedTaskId: targetTask?.id ?? null,
      selectedChannelId: activeChannel?.id ?? null,
    });
    const draft = getBoardComposerDraft(composerDrafts, draftKey);
    const isPosting = postingDraftKeys.includes(draftKey);
    const activeKindLabel = POST_KINDS.find((item) => item.value === draft.kind)?.label;
    return (
      <div className="flex flex-col gap-2 border-t border-border bg-card/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="w-32">
            <Select
              value={draft.kind}
              onValueChange={(value) => {
                if (value !== null) {
                  setComposerDrafts((prev) =>
                    updateBoardComposerDraft(prev, draftKey, (current) => ({
                      ...current,
                      kind: value as ProjectBoardPostKind,
                    })),
                  );
                }
              }}
            >
              <SelectTrigger size="xs" aria-label={gt`Post kind`}>
                <SelectValue>
                  {activeKindLabel ? resolveMessage(activeKindLabel) : draft.kind}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {POST_KINDS.map((kind) => (
                  <SelectItem key={kind.value} value={kind.value}>
                    {resolveMessage(kind.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <Button
            size="micro"
            variant="ghost"
            onClick={() =>
              setComposerDrafts((prev) =>
                updateBoardComposerDraft(prev, draftKey, (current) => ({
                  ...current,
                  body: current.body.includes("@coordinator")
                    ? current.body
                    : current.body.length > 0
                      ? `${current.body} @coordinator `
                      : "@coordinator ",
                })),
              )
            }
          >
            <AtSignIcon />
            <T>Mention @coordinator</T>
          </Button>
        </div>
        <Textarea
          rows={2}
          size="sm"
          value={draft.body}
          onChange={(event) => {
            const nextBody = event.target.value;
            setComposerDrafts((prev) =>
              updateBoardComposerDraft(prev, draftKey, (current) => ({
                ...current,
                body: nextBody,
              })),
            );
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              void handlePostSubmit(targetTask);
            }
          }}
          placeholder={
            targetTask
              ? gt`Post an update on task #${{ seq: targetTask.seq }}... (Cmd+Enter to send)`
              : gt`Post to #${{ channel: defaultChannel?.name ?? "general" }}... (supports @coordinator)`
          }
          aria-label={gt`Board post body`}
        />
        <div className="flex justify-end">
          <Button
            size="xs"
            disabled={isPosting || !draft.body.trim()}
            onClick={() => void handlePostSubmit(targetTask)}
          >
            <SendIcon />
            {isPosting ? <T>Posting...</T> : <T>Post</T>}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <ToggleGroup
            value={[boardView]}
            onValueChange={(next) => {
              const picked = next[0];
              if (picked === "tasks" || picked === "posts") {
                handleSelectBoardView(picked);
              }
            }}
            aria-label={gt`Board views`}
          >
            <Toggle value="tasks">
              {gt({ context: "board view tab" })`Tasks`}
              <span className="text-xs font-normal text-muted-foreground tabular-nums">
                {boardFilter.matchedTaskCount}
              </span>
            </Toggle>
            <Toggle value="posts">
              {gt({ context: "board view tab" })`Posts`}
              {activeChannel === null ? (
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {boardFilter.matchedPostCount}
                </span>
              ) : null}
            </Toggle>
          </ToggleGroup>

          <div aria-hidden className="hidden h-4 w-px bg-border sm:block" />

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant={selectedChannelId === null ? "secondary" : "ghost"}
              onClick={() => {
                setSelectedChannelId(null);
                setFocusedTaskId(null);
              }}
            >
              <T>All channels</T>
            </Button>
            {snapshot.channels.map((channel) => (
              <Button
                key={channel.id}
                size="xs"
                variant={selectedChannelId === channel.id ? "secondary" : "ghost"}
                onClick={() => {
                  setSelectedChannelId(channel.id);
                  setFocusedTaskId(null);
                }}
              >
                <HashIcon />
                {channel.name}
              </Button>
            ))}
            {showChannelForm ? (
              <div className="flex items-center gap-1">
                <div className="w-32">
                  <Input
                    size="compact"
                    value={channelName}
                    onChange={(event) => setChannelName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void handleCreateChannel();
                      if (event.key === "Escape") setShowChannelForm(false);
                    }}
                    placeholder={gt`channel-name`}
                    aria-label={gt`New channel name`}
                  />
                </div>
                <Button
                  size="xs"
                  disabled={creatingChannel || !channelName.trim()}
                  onClick={() => void handleCreateChannel()}
                >
                  <T>Add</T>
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setShowChannelForm(false)}>
                  <T>Cancel</T>
                </Button>
              </div>
            ) : (
              <Button size="xs" variant="ghost-muted" onClick={() => setShowChannelForm(true)}>
                <PlusIcon />
                <T>Channel</T>
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canGroomBoard && groomSuggestionCount > 0 ? (
            <Button
              size="sm"
              variant="outline"
              onClick={handleOpenGroomDialog}
              data-board-groom-trigger=""
            >
              <ListChecksIcon />
              <T>Groom Board</T>
              <Badge variant="secondary" size="sm">
                {groomSuggestionCount}
              </Badge>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={showTaskForm ? "secondary" : "default"}
            onClick={() => setShowTaskForm((prev) => !prev)}
          >
            <PlusIcon />
            <T>New Task</T>
          </Button>
        </div>
      </div>

      <div
        data-board-filter-toolbar=""
        className="flex shrink-0 flex-col gap-2 border-b border-border bg-card/30 px-6 py-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-52 flex-1 sm:max-w-md">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchInputRef}
                size="compact"
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  ) {
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  setSearchQuery("");
                  event.currentTarget.blur();
                }}
                placeholder={gt`Search tasks, #222, or workers...`}
                aria-label={gt`Search board tasks and posts`}
              />
              <InputGroupAddon align="inline-end">
                {searchQuery.length > 0 ? (
                  <Button
                    size="icon-micro"
                    variant="ghost"
                    aria-label={gt`Clear search`}
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                  >
                    <XIcon />
                  </Button>
                ) : (
                  <Kbd>/</Kbd>
                )}
              </InputGroupAddon>
            </InputGroup>
          </div>

          {boardView === "tasks" ? (
            <>
              {labelFacets.length > 0 ? (
                <Popover
                  open={labelPopoverOpen}
                  onOpenChange={(open) => {
                    setLabelPopoverOpen(open);
                    if (!open) {
                      setLabelSearchQuery("");
                    }
                  }}
                >
                  <PopoverTrigger
                    render={
                      <Button
                        size="compact"
                        variant={boardFilter.selectedLabels.length > 0 ? "secondary" : "outline"}
                        aria-label={gt`Filter by labels`}
                      />
                    }
                  >
                    <TagIcon />
                    {gt({ context: "board label filter trigger" })`Labels`}
                    {boardFilter.selectedLabels.length > 0 ? (
                      <Badge variant="default" size="sm">
                        {boardFilter.selectedLabels.length}
                      </Badge>
                    ) : null}
                  </PopoverTrigger>
                  <PopoverPopup align="start" width="sm" padding="compact">
                    <div className="flex flex-col gap-2">
                      <Input
                        size="compact"
                        value={labelSearchQuery}
                        onChange={(event) => setLabelSearchQuery(event.target.value)}
                        placeholder={gt`Filter labels...`}
                        aria-label={gt`Filter labels`}
                      />
                      <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                        {visibleLabelFacets.length === 0 ? (
                          <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                            <T>No labels match.</T>
                          </p>
                        ) : (
                          visibleLabelFacets.map((facet) => {
                            const isSelected = selectedLabelsLower.has(facet.label.toLowerCase());
                            return (
                              <button
                                key={facet.label}
                                type="button"
                                role="checkbox"
                                aria-checked={isSelected}
                                onClick={() => handleToggleLabel(facet.label)}
                                className={cn(
                                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                                  isSelected
                                    ? "bg-accent/70 font-medium text-foreground"
                                    : "text-foreground",
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <CheckIcon
                                    aria-hidden
                                    className={cn(
                                      "size-3.5 shrink-0",
                                      isSelected ? "opacity-100" : "opacity-0",
                                    )}
                                  />
                                  <span className="truncate">{facet.label}</span>
                                </span>
                                <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                                  {facet.count}
                                </span>
                              </button>
                            );
                          })
                        )}
                      </div>
                      {boardFilter.selectedLabels.length > 0 ? (
                        <div className="flex justify-end border-t border-border pt-1.5">
                          <Button
                            size="micro"
                            variant="ghost"
                            onClick={() => setSelectedLabels([])}
                          >
                            <XIcon />
                            <T>Clear labels</T>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : null}

              <div className="w-40">
                <Select
                  value={sortBy}
                  onValueChange={(value) => {
                    if (value !== null) setSortBy(value as ProjectBoardTaskSort);
                  }}
                >
                  <SelectTrigger size="compact" aria-label={gt`Sort tasks`}>
                    <ArrowUpDownIcon aria-hidden />
                    <SelectValue>{resolveMessage(TASK_SORT_LABELS[sortBy])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {TASK_SORT_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {resolveMessage(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </>
          ) : null}

          {hasActiveVisibleFilters ? (
            <div className="flex flex-wrap items-center gap-2">
              {boardView === "tasks" ? (
                <span className="text-xs text-muted-foreground">
                  <T>
                    Showing <Var>{boardFilter.matchedTaskCount}</Var> of{" "}
                    <Var>{boardFilter.totalTaskCount}</Var> tasks
                  </T>
                </span>
              ) : boardFilter.hasSearchQuery ? (
                <span className="text-xs text-muted-foreground">
                  <T>
                    Showing <Var>{boardFilter.matchedPostCount}</Var> of{" "}
                    <Var>{boardFilter.totalPostCount}</Var> posts
                  </T>
                </span>
              ) : null}
              <Button size="xs" variant="ghost" onClick={handleClearVisibleFilters}>
                <XIcon />
                <T>Clear filters</T>
              </Button>
            </div>
          ) : null}
        </div>

        {boardView === "tasks" && boardFilter.selectedLabels.length > 0 ? (
          <div data-board-active-labels="" className="flex flex-wrap items-center gap-1.5">
            {boardFilter.selectedLabels.map((label) => (
              <Badge
                key={label}
                variant="secondary"
                size="default"
                render={
                  <button
                    type="button"
                    aria-label={gt`Remove label ${{ label }}`}
                    onClick={() => handleRemoveLabel(label)}
                  />
                }
              >
                <TagIcon />
                {label}
                <XIcon />
              </Badge>
            ))}
            {boardFilter.selectedLabels.length > 1 ? (
              <Button size="micro" variant="ghost" onClick={() => setSelectedLabels([])}>
                <T>Clear labels</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {showTaskForm ? (
        <div className="border-b border-border bg-card/60 px-6 py-4">
          <div className="mx-auto flex max-w-4xl flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {defaultChannel ? (
                  <T>
                    New Task in #<Var>{defaultChannel.name}</Var>
                  </T>
                ) : (
                  <T>New Task</T>
                )}
              </h3>
              <Button size="xs" variant="ghost" onClick={() => setShowTaskForm(false)}>
                <T>Close</T>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
              <div className="sm:col-span-3">
                <Input
                  size="sm"
                  value={taskTitle}
                  onChange={(event) => setTaskTitle(event.target.value)}
                  placeholder={gt`Task title`}
                  aria-label={gt`Task title`}
                />
              </div>
              <Input
                size="sm"
                type="number"
                min={0}
                value={taskPriority}
                onChange={(event) => setTaskPriority(event.target.value)}
                placeholder={gt`Priority (50)`}
                aria-label={gt`Task priority`}
              />
            </div>
            <Textarea
              rows={2}
              size="sm"
              value={taskDescription}
              onChange={(event) => setTaskDescription(event.target.value)}
              placeholder={gt`Acceptance criteria, context, or links...`}
              aria-label={gt`Task description`}
            />
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Input
                size="sm"
                value={taskLabels}
                onChange={(event) => setTaskLabels(event.target.value)}
                placeholder={gt`Labels (comma-separated, e.g. frontend, auth)`}
                aria-label={gt`Task labels`}
              />
              <Input
                size="sm"
                value={taskDependsOn}
                onChange={(event) => setTaskDependsOn(event.target.value)}
                placeholder={gt`Depends on (e.g. #12, #15)`}
                aria-label={gt`Task dependencies`}
              />
            </div>
            {snapshot.tasks.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground">
                  <T>Quick add dependency:</T>
                </span>
                {snapshot.tasks.slice(0, 8).map((task) => (
                  <Button
                    key={task.id}
                    size="micro"
                    variant="outline"
                    onClick={() => appendDependencyToken(task)}
                  >
                    #{task.seq} {task.title.slice(0, 24)}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setShowTaskForm(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={creatingTask || !taskTitle.trim()}
                onClick={() => void handleCreateTask()}
              >
                {creatingTask ? <T>Creating...</T> : <T>Create Task</T>}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {boardView === "tasks" ? (
        <div
          ref={observeSplitRow}
          className={cn(
            "flex min-h-0 flex-1 divide-border",
            focusedTask !== null
              ? splitFits
                ? "flex-row divide-x"
                : "flex-col divide-y"
              : "flex-col",
          )}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex flex-wrap items-center gap-1 border-b border-border px-6 py-2">
              {TASK_STATUS_FILTERS.map((filter) => {
                const count = boardFilter.statusCounts[filter.value];
                return (
                  <Button
                    key={filter.value}
                    size="micro"
                    variant={statusFilter === filter.value ? "secondary" : "ghost"}
                    onClick={() => setStatusFilter(filter.value)}
                  >
                    {resolveMessage(filter.label)} ({count})
                  </Button>
                );
              })}
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="flex min-w-0 flex-col">
                {filteredTasks.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
                    <p className="text-xs text-muted-foreground">
                      {boardFilter.hasSearchQuery ? (
                        <T>No tasks match your search.</T>
                      ) : hasActiveTaskFilters ? (
                        <T>No tasks match this filter.</T>
                      ) : (
                        <T>No tasks yet.</T>
                      )}
                    </p>
                    {hasActiveTaskFilters ? (
                      <Button size="xs" variant="outline" onClick={handleClearVisibleFilters}>
                        <T>Clear filters</T>
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <div className="divide-y divide-border/70">
                    {filteredTasks.map((task) => {
                      const isFocused = focusedTaskId === task.id;
                      const channel = channelById.get(task.channelId);
                      const displayStatus = boardTaskDisplayStatus(task);
                      const linkedPostCount = linkedPostCountByTaskId.get(task.id) ?? 0;
                      const updatedLabel = formatHubTimestamp(task.updatedAt, resolveMessage);
                      const leaseAlert =
                        task.status === "claimed"
                          ? getTaskLeaseAlert(task.leaseExpiresAt, taskLeaseNowMs)
                          : null;
                      const maxReviewRounds = baseMaxReviewRounds + (task.reviewBonusRounds ?? 0);
                      const workerInfo = resolveTaskWorkerInfo(task);
                      const workerTitle = workerInfo?.title ?? null;
                      const labelSummary =
                        task.labels.length > 0
                          ? task.labels.length > 2
                            ? `${task.labels.slice(0, 2).join(", ")} +${task.labels.length - 2}`
                            : task.labels.join(", ")
                          : null;
                      return (
                        <div
                          key={task.id}
                          data-board-task-id={task.id}
                          className={cn(
                            "group flex min-w-0 items-start justify-between gap-3 px-6 py-3 transition-colors",
                            isFocused ? "bg-accent/50" : "hover:bg-accent/30",
                          )}
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "size-2 shrink-0 rounded-full",
                                  TASK_STATUS_DOT_CLASSES[displayStatus],
                                )}
                              />
                              <button
                                type="button"
                                aria-expanded={isFocused}
                                onClick={() => setFocusedTaskId(isFocused ? null : task.id)}
                                className="inline-flex min-w-0 max-w-full cursor-pointer items-baseline gap-1.5 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              >
                                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                                  #{task.seq}
                                </span>
                                <span className="min-w-0 max-w-full wrap-anywhere text-sm font-medium text-foreground">
                                  {task.title}
                                </span>
                              </button>
                              {task.priority <= 1 ? (
                                <Badge
                                  variant={task.priority === 0 ? "destructive" : "warning"}
                                  size="sm"
                                >
                                  {`P${task.priority}`}
                                </Badge>
                              ) : null}
                              {leaseAlert !== null ? (
                                <Badge variant="warning" size="sm">
                                  {leaseAlert === "expired" ? (
                                    <T>Claim expired</T>
                                  ) : (
                                    <T>
                                      Expiring{" "}
                                      <Var>
                                        {formatHubTimestamp(
                                          task.leaseExpiresAt,
                                          resolveMessage,
                                          taskLeaseNowMs,
                                        )}
                                      </Var>
                                    </T>
                                  )}
                                </Badge>
                              ) : null}
                              {task.reviewRound >= maxReviewRounds && canGrantReviewRound ? (
                                <Button
                                  size="micro"
                                  variant="outline"
                                  disabled={busyTaskId === task.id}
                                  onClick={() => void handleGrantReviewRound(task)}
                                >
                                  {gt({ context: "grant extra review round button" })`+1 round`}
                                </Button>
                              ) : null}
                            </div>

                            {task.description ? (
                              <div className="min-w-0 ps-4 line-clamp-2 overflow-hidden">
                                <ChatMarkdown
                                  text={task.description}
                                  cwd={workspaceRoot}
                                  environmentId={environmentId}
                                  lineBreaks
                                  headingLevelOffset={3}
                                  className={BOARD_MARKDOWN_MUTED_CLASS}
                                />
                              </div>
                            ) : null}

                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 ps-4 text-xs text-muted-foreground">
                              <span>
                                {resolveMessage(TASK_STATUS_LABELS[displayStatus])}
                                {workerTitle ? ` · ${workerTitle}` : ""}
                              </span>
                              {workerInfo?.machineLabel ? (
                                <Badge variant="outline" size="sm">
                                  {workerInfo.machineLabel}
                                </Badge>
                              ) : null}
                              {task.reviewRound > 0 ? (
                                <span className="tabular-nums">
                                  {gt({
                                    context: "board task review round",
                                  })`Round ${{ round: task.reviewRound }}/${{
                                    max: maxReviewRounds,
                                  }}`}
                                </span>
                              ) : null}
                              {channel && activeChannel === null ? (
                                <span>#{channel.name}</span>
                              ) : null}
                              {labelSummary ? <span>{labelSummary}</span> : null}
                              {linkedPostCount > 0 ? (
                                <span className="tabular-nums">
                                  {gt`${plural(
                                    { count: linkedPostCount },
                                    {
                                      one: part`${{ count: linkedPostCount }} post`,
                                      other: part`${{ count: linkedPostCount }} posts`,
                                    },
                                  )}`}
                                </span>
                              ) : null}
                              <span className="tabular-nums">{updatedLabel}</span>
                            </div>
                          </div>

                          {renderTaskRowActions(task, isFocused)}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>

          {focusedTask !== null ? (
            <ResizablePane
              aria-label={gt`Task details`}
              resizable={splitFits}
              storageKey="t3code.projectHub.boardTaskDetailWidth"
              edge="left"
              defaultWidth={BOARD_DETAIL_DEFAULT_WIDTH}
              defaultWidthFraction={BOARD_DETAIL_DEFAULT_FRACTION}
              minWidth={BOARD_DETAIL_MIN_WIDTH}
              maxWidth={BOARD_DETAIL_MAX_WIDTH}
              contentMinWidth={BOARD_TASKS_MIN_WIDTH}
              resizeLabel={gt`Resize task details`}
              className="flex flex-col"
            >
              <div data-board-task-detail={focusedTask.id} className="flex min-h-0 flex-1 flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      #{focusedTask.seq}
                    </span>
                    <span className="truncate text-xs font-semibold text-foreground">
                      {focusedTask.title}
                    </span>
                    <Badge
                      variant={taskStatusBadgeVariant(boardTaskDisplayStatus(focusedTask))}
                      size="sm"
                    >
                      {resolveMessage(TASK_STATUS_LABELS[boardTaskDisplayStatus(focusedTask)])}
                    </Badge>
                    {focusedTask.reviewRound > 0 ? (
                      <Badge variant="outline" size="sm">
                        {gt({
                          context: "board task review round",
                        })`Round ${{ round: focusedTask.reviewRound }}/${{
                          max: baseMaxReviewRounds + (focusedTask.reviewBonusRounds ?? 0),
                        }}`}
                      </Badge>
                    ) : null}
                    {focusedTask.reviewRound >=
                      baseMaxReviewRounds + (focusedTask.reviewBonusRounds ?? 0) &&
                    canGrantReviewRound ? (
                      <Button
                        size="micro"
                        variant="outline"
                        disabled={busyTaskId === focusedTask.id}
                        onClick={() => void handleGrantReviewRound(focusedTask)}
                      >
                        {gt({ context: "grant extra review round button" })`+1 round`}
                      </Button>
                    ) : null}
                    {focusedTask.review?.headSha?.trim() ? (
                      <Badge variant="outline" size="sm" title={focusedTask.review.headSha}>
                        <span className="font-mono">
                          {focusedTask.review.headSha.trim().slice(0, 7)}
                        </span>
                      </Badge>
                    ) : null}
                    <Badge variant="outline" size="sm">
                      {`P${focusedTask.priority}`}
                    </Badge>
                  </div>
                  <Button
                    size="icon-micro"
                    variant="ghost"
                    aria-label={gt`Close task details`}
                    onClick={() => setFocusedTaskId(null)}
                  >
                    <XIcon />
                  </Button>
                </div>

                <ScrollArea className="min-h-0 flex-1">
                  <div className="flex min-w-0 flex-col gap-3 p-4">
                    {links && (links.branch || links.pr) ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {links.branch ? (
                          <span className="break-all font-mono">{links.branch}</span>
                        ) : null}
                        {links.pr ? (
                          <a
                            className="break-all text-primary underline"
                            target="_blank"
                            rel="noopener noreferrer"
                            href={links.pr.href}
                          >
                            {links.pr.label}
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                    {focusedTask.description ? (
                      <div className="min-w-0 overflow-hidden">
                        <ChatMarkdown
                          text={focusedTask.description}
                          cwd={workspaceRoot}
                          environmentId={environmentId}
                          lineBreaks
                          headingLevelOffset={3}
                          className={BOARD_MARKDOWN_MUTED_CLASS}
                        />
                      </div>
                    ) : null}

                    {focusedTask.resultSummary ? (
                      <div className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-foreground">
                        <T>
                          <span className="font-medium">Result:</span>{" "}
                          <Var>
                            <div className="min-w-0 overflow-hidden">
                              <ChatMarkdown
                                text={focusedTask.resultSummary}
                                cwd={workspaceRoot}
                                environmentId={environmentId}
                                lineBreaks
                                headingLevelOffset={3}
                                className={BOARD_MARKDOWN_FOREGROUND_CLASS}
                              />
                            </div>
                          </Var>
                        </T>
                      </div>
                    ) : null}

                    {focusedTask.labels.length > 0 ||
                    focusedTask.dependsOn.length > 0 ||
                    focusedTask.resultArtifactIds.length > 0 ||
                    focusedTask.claimedByThreadId !== null ||
                    (focusedTask.status === "claimed" && focusedTask.leaseExpiresAt !== null) ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {focusedTask.resultArtifactIds.map((artifactId) => {
                          const artifact = snapshot.artifacts.find((a) => a.id === artifactId);
                          const artifactLabel = artifact?.title ?? artifactId.slice(0, 8);
                          return onOpenArtifact ? (
                            <Button
                              key={artifactId}
                              size="micro"
                              variant="outline"
                              onClick={() => onOpenArtifact(artifactId)}
                            >
                              <FileTextIcon className="size-3" />
                              <span className="max-w-44 truncate">{artifactLabel}</span>
                            </Button>
                          ) : (
                            <Badge key={artifactId} variant="secondary" size="sm">
                              <FileTextIcon className="size-3" />
                              <span className="max-w-44 truncate">{artifactLabel}</span>
                            </Badge>
                          );
                        })}
                        {focusedTask.labels.map((label) => {
                          const isSelectedLabel = selectedLabelsLower.has(label.toLowerCase());
                          return (
                            <Badge
                              key={label}
                              variant={isSelectedLabel ? "secondary" : "outline"}
                              size="sm"
                              render={
                                <button
                                  type="button"
                                  aria-pressed={isSelectedLabel}
                                  onClick={() => handleToggleLabel(label)}
                                />
                              }
                            >
                              {label}
                            </Badge>
                          );
                        })}
                        {focusedTask.dependsOn.map((depId) => {
                          const dep = taskById.get(depId);
                          const depLabel = dep ? `#${dep.seq}` : depId.slice(0, 8);
                          return (
                            <Badge key={depId} variant="secondary" size="sm">
                              <T>
                                depends: <Var>{depLabel}</Var>
                              </T>
                            </Badge>
                          );
                        })}
                        {focusedTask.status === "claimed" && focusedTask.leaseExpiresAt !== null
                          ? (() => {
                              const detailLeaseAlert = getTaskLeaseAlert(
                                focusedTask.leaseExpiresAt,
                                taskLeaseNowMs,
                              );
                              if (detailLeaseAlert !== null) {
                                return (
                                  <Badge variant="warning" size="sm">
                                    {detailLeaseAlert === "expired" ? (
                                      <T>Claim expired</T>
                                    ) : (
                                      <T>
                                        Expiring{" "}
                                        <Var>
                                          {formatHubTimestamp(
                                            focusedTask.leaseExpiresAt,
                                            resolveMessage,
                                            taskLeaseNowMs,
                                          )}
                                        </Var>
                                      </T>
                                    )}
                                  </Badge>
                                );
                              }
                              return (
                                <span className="text-xs text-muted-foreground">
                                  <T>
                                    Claim active until{" "}
                                    <Var>
                                      {formatHubTimestamp(
                                        focusedTask.leaseExpiresAt,
                                        resolveMessage,
                                        taskLeaseNowMs,
                                      )}
                                    </Var>
                                  </T>
                                </span>
                              );
                            })()
                          : null}
                        {(() => {
                          const focusedWorker = resolveTaskWorkerInfo(focusedTask);
                          if (!focusedWorker) return null;
                          const label = focusedWorker.title ?? <T>Worker Thread</T>;
                          if (
                            focusedWorker.isRemoteWorker &&
                            !focusedWorker.hasLiveShell &&
                            onSelectThread
                          ) {
                            return (
                              <div className="flex items-center gap-1.5">
                                <Button
                                  size="micro"
                                  variant="outline"
                                  onClick={() => onSelectThread(focusedWorker.ref)}
                                >
                                  <ExternalLinkIcon />
                                  {label}
                                </Button>
                                {focusedWorker.machineLabel ? (
                                  <Badge variant="outline" size="sm">
                                    {focusedWorker.machineLabel}
                                  </Badge>
                                ) : null}
                              </div>
                            );
                          }
                          return (
                            <div className="flex items-center gap-1.5">
                              <Button
                                size="micro"
                                variant="outline"
                                render={
                                  <Link
                                    to="/$environmentId/$threadId"
                                    params={{
                                      environmentId: focusedWorker.targetEnvId,
                                      threadId: focusedWorker.threadId,
                                    }}
                                  />
                                }
                              >
                                <ExternalLinkIcon />
                                {label}
                              </Button>
                              {focusedWorker.machineLabel ? (
                                <Badge variant="outline" size="sm">
                                  {focusedWorker.machineLabel}
                                </Badge>
                              ) : null}
                            </div>
                          );
                        })()}
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                      <span className="text-xs text-muted-foreground">
                        <T>
                          Updated <Var>{focusedTaskUpdatedLabel}</Var>
                        </T>
                      </span>
                      {renderTaskActions(focusedTask)}
                    </div>

                    <div data-task-detail-posts="" className="flex min-w-0 flex-col gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="text-xs font-semibold text-foreground">
                            <T>
                              Related posts (<Var>{taskDetailPosts.length}</Var>)
                            </T>
                          </span>
                        </div>
                        {taskPostsTotalCount !== null &&
                        taskDetailPosts.length < taskPostsTotalCount ? (
                          <span className="text-xs text-muted-foreground">
                            {gt`Showing ${{ shown: taskDetailPosts.length }} of ${{ total: taskPostsTotalCount }}`}
                          </span>
                        ) : null}
                      </div>

                      {scopedHistoryError !== null ? (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                        >
                          <span className="min-w-0 flex-1 wrap-anywhere">{scopedHistoryError}</span>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => setScopedHistoryRetryNonce((nonce) => nonce + 1)}
                          >
                            <T>Retry</T>
                          </Button>
                        </div>
                      ) : null}

                      {taskDetailPosts.length === 0 ? (
                        scopedHistoryLoading ? (
                          <p className="py-4 text-center text-xs text-muted-foreground">
                            <T>Loading...</T>
                          </p>
                        ) : scopedHistoryError !== null ? null : (
                          <p className="py-4 text-center text-xs text-muted-foreground">
                            <T>No related posts yet.</T>
                          </p>
                        )
                      ) : (
                        <div className="divide-y divide-border/70 border-t border-border/70">
                          {taskDetailPosts.map((post) =>
                            renderPostCard(post, { inTaskDetail: true }),
                          )}
                        </div>
                      )}

                      {loadOlderPostsError !== null ? (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                        >
                          <span className="min-w-0 flex-1 wrap-anywhere">
                            {loadOlderPostsError}
                          </span>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={loadingOlderPosts}
                            onClick={() => void handleLoadOlderPosts()}
                          >
                            <T>Retry</T>
                          </Button>
                        </div>
                      ) : null}

                      {taskPostsHasMore ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          {taskPostsTotalCount !== null ? (
                            <span className="text-xs text-muted-foreground">
                              {gt`Showing ${{ shown: taskDetailPosts.length }} of ${{ total: taskPostsTotalCount }}`}
                            </span>
                          ) : (
                            <span />
                          )}
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={loadingOlderPosts}
                            onClick={() => void handleLoadOlderPosts()}
                          >
                            {loadingOlderPosts ? <T>Loading older…</T> : <T>Load older</T>}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </ScrollArea>

                {renderPostComposer(focusedTask)}
              </div>
            </ResizablePane>
          ) : null}
        </div>
      ) : (
        <div data-board-posts-view="" className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-border px-6 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-semibold text-foreground">
                {activeChannel ? (
                  <T>
                    #<Var>{activeChannel.name}</Var> posts
                  </T>
                ) : (
                  <T>Recent Board Posts</T>
                )}
              </span>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">
              {!boardFilter.hasSearchQuery &&
              channelPostsTotalCount !== null &&
              channelScopedPosts.length < channelPostsTotalCount
                ? gt`Showing ${{ shown: channelScopedPosts.length }} of ${{ total: channelPostsTotalCount }}`
                : gt`${plural(
                    { count: filteredPosts.length },
                    {
                      one: part`${{ count: filteredPosts.length }} post`,
                      other: part`${{ count: filteredPosts.length }} posts`,
                    },
                  )}`}
            </span>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="flex min-w-0 flex-col px-6 py-2">
              {scopedHistoryError !== null ? (
                <div
                  role="alert"
                  className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">{scopedHistoryError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setScopedHistoryRetryNonce((nonce) => nonce + 1)}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
              {filteredPosts.length === 0 ? (
                scopedHistoryLoading ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    <T>Loading...</T>
                  </p>
                ) : scopedHistoryError !== null ? null : (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <p className="text-xs text-muted-foreground">
                      {boardFilter.hasSearchQuery ? (
                        <T>No posts match your search.</T>
                      ) : (
                        <T>No posts yet. Mention @coordinator to wake the project coordinator.</T>
                      )}
                    </p>
                    {hasActivePostFilters ? (
                      <Button size="xs" variant="outline" onClick={handleClearVisibleFilters}>
                        <T>Clear filters</T>
                      </Button>
                    ) : null}
                  </div>
                )
              ) : (
                <div className="divide-y divide-border/70">
                  {filteredPosts.map((post) => renderPostCard(post))}
                </div>
              )}

              {loadOlderPostsError !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">{loadOlderPostsError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loadingOlderPosts}
                    onClick={() => void handleLoadOlderPosts()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}

              {channelPostsHasMore ? (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  {channelPostsTotalCount !== null ? (
                    <span className="text-xs text-muted-foreground">
                      {gt`Showing ${{ shown: channelScopedPosts.length }} of ${{ total: channelPostsTotalCount }}`}
                    </span>
                  ) : (
                    <span />
                  )}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loadingOlderPosts}
                    onClick={() => void handleLoadOlderPosts()}
                  >
                    {loadingOlderPosts ? <T>Loading older…</T> : <T>Load older</T>}
                  </Button>
                </div>
              ) : null}
            </div>
          </ScrollArea>

          {renderPostComposer(null)}
        </div>
      )}

      <ProjectHubBoardGroomingDialog
        environmentId={environmentId}
        projectId={projectId}
        open={groomDialogOpen}
        onOpenChange={handleGroomDialogOpenChange}
        report={groomReport}
        loading={groomLoading}
        error={groomError}
        isStale={groomPreviewStale}
        onRetryPreview={() => void loadGroomPreview()}
      />
    </div>
  );
}
