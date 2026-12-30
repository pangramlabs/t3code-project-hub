import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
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
  boardTaskLinks,
  countLinkedBoardPostsByTaskId,
  filterBoardLabelFacets,
  filterProjectHubBoard,
  getBoardComposerDraft,
  getBoardComposerDraftKey,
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
  type ProjectHubRemoteThread,
  type ProjectHubSnapshot,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { useThreadShells, useThreadTitlesForProjectRefs } from "../../state/entities";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusPill } from "../StatusPill";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { Menu } from "../ui/Menu";
import { SearchField } from "../ui/SearchField";
import { Sheet } from "../ui/Sheet";
import { ProjectHubBoardGroomingSheet } from "./ProjectHubBoardGroomingSheet";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  clearBoardFilters,
  clearBoardHighlight,
  clearBoardLabelFilters,
  clearBoardTaskFocus,
  clearSubmittedBoardComposer,
  completeBoardPostResolution,
  dismissBoardPostNotice,
  insertBoardComposerCoordinatorMention,
  openBoardTaskDetail,
  retryBoardPostResolution,
  selectBoardChannel,
  setBoardComposerBody,
  setBoardComposerKind,
  setBoardSearchQuery,
  setBoardTaskSort,
  setBoardView,
  toggleBoardLabelFilter,
  type ProjectHubBoardState,
} from "./projectHubLayout";
import {
  PROJECT_HUB_BOARD_HISTORY_LIMIT,
  PROJECT_HUB_BOARD_PAGE_LIMIT,
  accumulateLiveBoardPostsIntoAllPosts,
  accumulateLiveBoardPostsIntoScopedHistory,
  appendScopedBoardHistoryPage,
  buildScopedBoardHistoryRequestKey,
  buildScopedBoardHistoryScopeKey,
  isScopedBoardHistorySettled,
  mergeRefreshedScopedBoardHistory,
  resolveBoardHighlightScrollAction,
  resolveBoardPostById,
  resolveBoardScopedPostsLimit,
  resolveScopedBoardPosts,
  retainScopedBoardHistoryOnScopeChange,
  seedScopedBoardHistoryPosts,
  settleScopedBoardHistoryError,
  type AllBoardPostsHistoryState,
  type ScopedBoardHistoryState,
} from "./projectHubRequestState";
import {
  BOARD_POST_KINDS,
  BOARD_TASK_SORT_OPTIONS,
  BOARD_TASK_STATUS_FILTERS,
  LEASE_EXPIRING_SOON_MS,
  boardPostKindLabel,
  extractMentions,
  formatHubTimestamp,
  getTaskLeaseAlert,
  summarizeTaskDescription,
  taskStatusDotClassName,
  taskStatusTone,
} from "./projectHubUtils";

type BoardFeedItem =
  | { readonly key: "tasks-empty"; readonly kind: "tasks-empty" }
  | {
      readonly key: string;
      readonly kind: "task";
      readonly task: ProjectBoardTask;
      readonly isFirst: boolean;
      readonly isLast: boolean;
    }
  | { readonly key: "posts-header"; readonly kind: "posts-header" }
  | { readonly key: "posts-empty"; readonly kind: "posts-empty" }
  | { readonly key: "posts-footer"; readonly kind: "posts-footer" }
  | { readonly key: string; readonly kind: "post"; readonly post: ProjectBoardPost };

function getNextTaskLeaseDeadlineMs(
  tasks: ReadonlyArray<ProjectBoardTask>,
  nowMs: number,
): number | null {
  let earliest: number | null = null;
  for (const task of tasks) {
    if (task.status !== "claimed" || !task.leaseExpiresAt) continue;
    const expiresAtMs = Date.parse(task.leaseExpiresAt);
    if (!Number.isFinite(expiresAtMs)) continue;
    const expiringSoonAtMs = expiresAtMs - LEASE_EXPIRING_SOON_MS + 1;
    const nextThreshold =
      expiringSoonAtMs > nowMs ? expiringSoonAtMs : expiresAtMs > nowMs ? expiresAtMs : null;
    if (nextThreshold !== null && (earliest === null || nextThreshold < earliest)) {
      earliest = nextThreshold;
    }
  }
  return earliest;
}

export function ProjectHubBoardTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly boardState: ProjectHubBoardState;
  readonly scrollsToTop?: boolean;
  readonly onBoardStateChange: Dispatch<SetStateAction<ProjectHubBoardState>>;
  readonly onSelectThread: (ref: ScopedThreadRef) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const insets = useSafeAreaInsets();
  const { environmentId, projectId, snapshot, boardState, onBoardStateChange } = props;
  const {
    boardView,
    selectedChannelId,
    statusFilter,
    searchQuery,
    selectedLabels,
    sortBy,
    focusedTaskId,
    highlightedPostId,
    highlightNonce,
    pendingPostResolutionId,
    pinnedPost,
    postLookupNotice,
    composerDrafts,
  } = boardState;

  const [searchOpen, setSearchOpen] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);

  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [postingDraftKeys, setPostingDraftKeys] = useState<ReadonlyArray<string>>([]);
  const [labelPickerQuery, setLabelPickerQuery] = useState("");
  const [groomSheetOpen, setGroomSheetOpen] = useState(false);
  const [groomReport, setGroomReport] = useState<ProjectBoardGroomingReport | null>(null);
  const [groomReportFingerprint, setGroomReportFingerprint] = useState<string | null>(null);
  const [groomLoading, setGroomLoading] = useState(false);
  const [groomError, setGroomError] = useState<string | null>(null);
  const groomPreviewSeqRef = useRef(0);
  const [leaseNowMs, setLeaseNowMs] = useState(() => Date.now());

  const [scopedFetchNonce, setScopedFetchNonce] = useState(0);
  const [scopedState, setScopedState] = useState<ScopedBoardHistoryState | null>(null);
  const [allPostsState, setAllPostsState] = useState<AllBoardPostsHistoryState | null>(null);
  const [loadingOlderPosts, setLoadingOlderPosts] = useState(false);
  const [loadOlderPostsError, setLoadOlderPostsError] = useState<string | null>(null);
  const loadOlderPostsSeqRef = useRef(0);
  const activeBoardScopeRef = useRef<string>("");

  const searchInputRef = useRef<TextInputInstance>(null);
  const labelSearchInputRef = useRef<TextInputInstance>(null);
  const listRef = useRef<LegendListRef>(null);
  const taskDetailListRef = useRef<LegendListRef>(null);
  const scrolledPostRef = useRef<{
    readonly postId: string;
    readonly highlightNonce: number;
  } | null>(null);

  const workerThreadTitles = useThreadTitlesForProjectRefs([
    scopeProjectRef(environmentId, projectId),
  ]);
  const hasRemoteTaskWorkers = snapshot.tasks.some(
    (task) =>
      task.claimedByThreadId !== null &&
      task.targetEnvironmentId != null &&
      task.targetEnvironmentId !== environmentId,
  );
  const allThreads = useThreadShells();
  const connectedShellsByKey = hasRemoteTaskWorkers
    ? indexThreadShellsByScopedKey(allThreads)
    : null;
  const environmentIdentities = useAtomValue(environmentIdentitiesAtom);
  const environmentLabelById = new Map(
    environmentIdentities.map((env) => [env.environmentId, env.label] as const),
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
      isRemoteWorker,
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
        merged.set(info.ref.threadId, info.title);
      }
    }
    return merged;
  })();

  const canOperateTasks = useAtomValue(
    serverEnvironment.projectHubBoardCompleteTask.permissionAtom(environmentId),
  );
  const canUpdateTasks = useAtomValue(
    serverEnvironment.projectHubBoardUpdateTask.permissionAtom(environmentId),
  );
  const canPost = useAtomValue(serverEnvironment.projectHubBoardPost.permissionAtom(environmentId));
  const canGroomBoard = useAtomValue(
    serverEnvironment.projectHubBoardGroomApply.permissionAtom(environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(serverEnvironment.projectHubGrantReviewRound.permissionAtom(environmentId)) &&
    snapshot.supportsReviewRoundGrant === true;
  const baseMaxReviewRounds =
    snapshot.config?.reviewPolicy.maxRounds ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds;
  const groomSuggestionCount = resolveBoardGroomingBadgeCount(snapshot);
  const boardTasksFingerprint = computeBoardGroomingTasksFingerprint(snapshot.tasks);
  const groomPreviewStale =
    groomSheetOpen &&
    groomReport !== null &&
    groomReportFingerprint !== null &&
    boardTasksFingerprint !== groomReportFingerprint;

  const completeTask = useAtomCommand(serverEnvironment.projectHubBoardCompleteTask, {
    reportFailure: false,
  });
  const failTask = useAtomCommand(serverEnvironment.projectHubBoardFailTask, {
    reportFailure: false,
  });
  const releaseLease = useAtomCommand(serverEnvironment.projectHubBoardReleaseLease, {
    reportFailure: false,
  });
  const updateTask = useAtomCommand(serverEnvironment.projectHubBoardUpdateTask, {
    reportFailure: false,
  });
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound, {
    reportFailure: false,
  });
  const createPost = useAtomCommand(serverEnvironment.projectHubBoardPost, {
    reportFailure: false,
  });
  const previewGrooming = useAtomCommand(serverEnvironment.projectHubBoardGroomPreview, {
    reportFailure: false,
  });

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

  const handleOpenGroomSheet = () => {
    setGroomSheetOpen(true);
    void loadGroomPreview();
  };

  const handleCloseGroomSheet = () => {
    setGroomSheetOpen(false);
    groomPreviewSeqRef.current += 1;
    setGroomLoading(false);
    setGroomReport(null);
    setGroomReportFingerprint(null);
    setGroomError(null);
  };

  const activeChannel =
    selectedChannelId === null
      ? null
      : (snapshot.channels.find((channel) => channel.id === selectedChannelId) ?? null);
  const defaultChannel =
    activeChannel ??
    snapshot.channels.find((channel) => channel.name === "general") ??
    snapshot.channels[0] ??
    null;

  const taskById = new Map<string, ProjectBoardTask>();
  for (const task of snapshot.tasks) {
    taskById.set(task.id, task);
  }
  const channelById = new Map(snapshot.channels.map((channel) => [channel.id, channel]));

  const channelTasks =
    activeChannel === null
      ? snapshot.tasks
      : snapshot.tasks.filter((task) => task.channelId === activeChannel.id);

  const focusedTask =
    boardView === "tasks" && focusedTaskId ? (taskById.get(focusedTaskId) ?? null) : null;
  const scopedTaskId = focusedTask?.id ?? null;
  const scopedTaskSeq = focusedTask?.seq ?? null;
  const scopedChannelId =
    scopedTaskId !== null ? null : boardView === "posts" ? (activeChannel?.id ?? null) : null;
  const scopedScopeKey = buildScopedBoardHistoryScopeKey({
    environmentId,
    projectId,
    channelId: scopedChannelId,
    taskId: scopedTaskId,
  });
  const allPostsScopeKey = JSON.stringify([environmentId, projectId, "all"]);
  const activeHistoryRequestKey = buildScopedBoardHistoryRequestKey({
    environmentId,
    projectId,
    channelId: scopedChannelId,
    taskId: scopedTaskId,
    snapshotRevision: snapshot.revision,
    fetchNonce: scopedFetchNonce,
  });

  const [trackedScopeKey, setTrackedScopeKey] = useState<string | null>(scopedScopeKey);
  const [trackedAllPostsScopeKey, setTrackedAllPostsScopeKey] = useState<string>(allPostsScopeKey);
  if (trackedScopeKey !== scopedScopeKey) {
    setTrackedScopeKey(scopedScopeKey);
    const retainedScopedState = retainScopedBoardHistoryOnScopeChange(scopedState, scopedScopeKey);
    if (retainedScopedState !== scopedState) {
      setScopedState(retainedScopedState);
    }
    if (loadingOlderPosts) {
      setLoadingOlderPosts(false);
    }
    if (loadOlderPostsError !== null) {
      setLoadOlderPostsError(null);
    }
  } else if (scopedScopeKey !== null) {
    const accumulatedScoped = accumulateLiveBoardPostsIntoScopedHistory(scopedState, {
      scopeKey: scopedScopeKey,
      snapshotPosts: snapshot.recentPosts,
      channelId: scopedChannelId,
      taskId: scopedTaskId,
      taskSeq: scopedTaskSeq,
    });
    if (accumulatedScoped !== scopedState) {
      setScopedState(accumulatedScoped);
    }
  }
  if (trackedAllPostsScopeKey !== allPostsScopeKey) {
    setTrackedAllPostsScopeKey(allPostsScopeKey);
    if (allPostsState !== null) {
      setAllPostsState(null);
    }
    if (loadingOlderPosts) {
      setLoadingOlderPosts(false);
    }
    if (loadOlderPostsError !== null) {
      setLoadOlderPostsError(null);
    }
  } else {
    const accumulatedAllPosts = accumulateLiveBoardPostsIntoAllPosts(allPostsState, {
      scopeKey: allPostsScopeKey,
      snapshotPosts: snapshot.recentPosts,
      snapshotNextCursor: snapshot.recentPostsNextCursor,
      snapshotTotalCount: snapshot.recentPostsTotalCount,
    });
    if (accumulatedAllPosts !== allPostsState) {
      setAllPostsState(accumulatedAllPosts);
    }
  }

  const scopedPostsLimit = resolveBoardScopedPostsLimit(snapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances lease clock at the next expiring/expired claimed task boundary without polling
  useEffect(() => {
    const nowMs = Math.max(leaseNowMs, Date.now());
    const nextDeadlineMs = getNextTaskLeaseDeadlineMs(snapshot.tasks, nowMs);
    if (nextDeadlineMs === null) return;
    const remainingMs = nextDeadlineMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = setTimeout(
      () => {
        setLeaseNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => clearTimeout(timeoutId);
  }, [snapshot.tasks, leaseNowMs]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidates in-flight Load older board post requests on scope change or unmount.
  useEffect(() => {
    activeBoardScopeRef.current = scopedScopeKey ?? allPostsScopeKey;
    return () => {
      loadOlderPostsSeqRef.current += 1;
    };
  }, [scopedScopeKey, allPostsScopeKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches channel/task-scoped board post history beyond the snapshot's latest 100 posts.
  useEffect(() => {
    if (activeHistoryRequestKey === null || scopedScopeKey === null) return;
    let cancelled = false;
    const requestKey = activeHistoryRequestKey;
    const scopeKey = scopedScopeKey;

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
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        const nextCursor = result.value.nextCursor ?? null;
        const hasMore = result.value.hasMore ?? nextCursor !== null;
        const totalCount = result.value.totalCount ?? null;
        setScopedState((prev) =>
          mergeRefreshedScopedBoardHistory(prev, {
            requestKey,
            scopeKey,
            posts: result.value.posts,
            nextCursor,
            hasMore,
            totalCount,
            channelId: scopedChannelId,
            taskId: scopedTaskId,
            taskSeq: scopedTaskSeq,
          }),
        );
      } else {
        setScopedState(
          settleScopedBoardHistoryError({
            requestKey,
            scopeKey,
            error: formatEnvironmentQueryError(result.cause, resolveMessage),
          }),
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    resolveMessage,
    registry,
    environmentId,
    projectId,
    scopedChannelId,
    scopedTaskId,
    scopedTaskSeq,
    scopedScopeKey,
    scopedPostsLimit,
    activeHistoryRequestKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolves an actively pending deep-linked postId across project/channel history, selecting its channel when unscoped.
  useEffect(() => {
    if (pendingPostResolutionId === null) return;
    const targetPostId = pendingPostResolutionId;
    const targetHighlightNonce = highlightNonce;
    let cancelled = false;

    void (async () => {
      const resolved = await resolveBoardPostById({
        postId: targetPostId,
        snapshotPosts: snapshot.recentPosts,
        channelIds: snapshot.channels.map((channel) => channel.id),
        limit: PROJECT_HUB_BOARD_HISTORY_LIMIT,
        listPosts: async (query) => {
          const result = await runAtomCommand(
            registry,
            serverEnvironment.projectHubBoardListPosts,
            {
              environmentId,
              input: {
                projectId,
                ...(query.postId !== undefined ? { postId: query.postId } : {}),
                ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
                limit: query.limit,
              },
            },
            { reportFailure: false },
          );
          return result._tag === "Success" ? result.value.posts : null;
        },
      });
      if (cancelled) return;

      if (resolved.status === "found") {
        const targetPost = resolved.post;
        const targetScopeKey = buildScopedBoardHistoryScopeKey({
          environmentId,
          projectId,
          channelId: targetPost.channelId,
          taskId: null,
        });
        if (
          resolved.channelPosts !== null &&
          targetScopeKey !== null &&
          scopedTaskId === null &&
          (selectedChannelId === null || selectedChannelId === targetPost.channelId)
        ) {
          const seededPosts = resolved.channelPosts;
          setScopedState((prev) =>
            seedScopedBoardHistoryPosts(prev, {
              scopeKey: targetScopeKey,
              activeHistoryRequestKey,
              posts: seededPosts,
            }),
          );
        }
        onBoardStateChange((prev) =>
          completeBoardPostResolution(
            prev,
            targetPostId,
            { status: "found", post: targetPost },
            targetHighlightNonce,
          ),
        );
        return;
      }

      onBoardStateChange((prev) =>
        completeBoardPostResolution(
          prev,
          targetPostId,
          { status: resolved.status },
          targetHighlightNonce,
        ),
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [
    registry,
    environmentId,
    projectId,
    pendingPostResolutionId,
    highlightNonce,
    selectedChannelId,
    scopedTaskId,
    activeHistoryRequestKey,
    snapshot.recentPosts,
    snapshot.channels,
    onBoardStateChange,
  ]);

  const matchingScopedState =
    scopedScopeKey !== null && scopedState?.scopeKey === scopedScopeKey ? scopedState : null;
  const scopedHistorySettled = isScopedBoardHistorySettled({
    activeHistoryRequestKey,
    settledHistoryRequestKey: matchingScopedState?.requestKey ?? null,
  });
  const scopedPosts = matchingScopedState?.posts ?? null;
  const scopedPostsError =
    scopedHistorySettled && matchingScopedState !== null ? matchingScopedState.error : null;
  const loadingScopedPosts = !scopedHistorySettled;
  const pinnedResolvedPost =
    highlightedPostId !== null && pinnedPost?.id === highlightedPostId ? pinnedPost : null;
  const missingPostNotice =
    highlightedPostId !== null && pendingPostResolutionId === null ? postLookupNotice : null;

  const matchingAllPostsState =
    allPostsState !== null && allPostsState.scopeKey === allPostsScopeKey ? allPostsState : null;

  const channelScopedPosts = resolveScopedBoardPosts({
    snapshotPosts: snapshot.recentPosts,
    scopedPosts:
      boardView === "posts"
        ? activeChannel !== null
          ? scopedPosts
          : (matchingAllPostsState?.posts ?? null)
        : null,
    pinnedPost: boardView === "posts" ? pinnedResolvedPost : null,
    channelId: activeChannel?.id ?? null,
    taskId: null,
  });

  const taskDetailPosts =
    focusedTask !== null
      ? resolveScopedBoardPosts({
          snapshotPosts: snapshot.recentPosts,
          scopedPosts,
          pinnedPost: pinnedResolvedPost,
          channelId: null,
          taskId: focusedTask.id,
          taskSeq: focusedTask.seq,
        })
      : [];

  const activePostsNextCursor =
    focusedTask !== null
      ? (matchingScopedState?.nextCursor ?? null)
      : boardView === "posts"
        ? activeChannel !== null
          ? (matchingScopedState?.nextCursor ?? null)
          : matchingAllPostsState !== null
            ? matchingAllPostsState.nextCursor
            : (snapshot.recentPostsNextCursor ?? null)
        : null;
  const activePostsHasMore =
    activePostsNextCursor !== null &&
    (focusedTask !== null || activeChannel !== null
      ? (matchingScopedState?.hasMore ?? false)
      : matchingAllPostsState !== null
        ? matchingAllPostsState.hasMore
        : true);
  const activePostsLoadedCount =
    focusedTask !== null ? taskDetailPosts.length : channelScopedPosts.length;
  const activePostsTotalCount =
    focusedTask !== null || activeChannel !== null
      ? matchingScopedState?.totalCount != null
        ? Math.max(activePostsLoadedCount, matchingScopedState.totalCount)
        : null
      : boardView === "posts"
        ? matchingAllPostsState?.totalCount != null
          ? Math.max(
              activePostsLoadedCount,
              snapshot.recentPostsTotalCount !== undefined
                ? Math.max(matchingAllPostsState.totalCount, snapshot.recentPostsTotalCount)
                : matchingAllPostsState.totalCount,
            )
          : snapshot.recentPostsTotalCount !== undefined
            ? Math.max(activePostsLoadedCount, snapshot.recentPostsTotalCount)
            : null
        : null;
  const showPostsFooter = activePostsHasMore || loadOlderPostsError !== null;

  const handleLoadOlderPosts = async () => {
    if (activePostsNextCursor === null || loadingOlderPosts) return;
    const seq = loadOlderPostsSeqRef.current + 1;
    loadOlderPostsSeqRef.current = seq;
    const isTaskScope = focusedTask !== null;
    const targetTaskId = isTaskScope ? focusedTask.id : null;
    const targetTaskSeq = isTaskScope ? focusedTask.seq : null;
    const targetChannelId = isTaskScope ? null : scopedChannelId;
    const targetScopeKey = scopedScopeKey;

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
          cursor: activePostsNextCursor,
          limit: PROJECT_HUB_BOARD_PAGE_LIMIT,
        },
      },
      { reportFailure: false },
    );
    if (loadOlderPostsSeqRef.current !== seq) return;
    setLoadingOlderPosts(false);
    if (result._tag !== "Success") {
      setLoadOlderPostsError(formatEnvironmentQueryError(result.cause, resolveMessage));
      return;
    }

    const nextCursor = result.value.nextCursor ?? null;
    const hasMore = result.value.hasMore ?? nextCursor !== null;
    const totalCount = result.value.totalCount ?? null;
    if ((targetTaskId !== null || targetChannelId !== null) && targetScopeKey !== null) {
      setScopedState((prev) =>
        appendScopedBoardHistoryPage(prev, {
          scopeKey: targetScopeKey,
          posts: result.value.posts,
          nextCursor,
          hasMore,
          totalCount,
          channelId: targetChannelId,
          taskId: targetTaskId,
          taskSeq: targetTaskSeq,
        }),
      );
    } else {
      setAllPostsState((prev) => {
        const basePosts =
          prev !== null && prev.scopeKey === allPostsScopeKey ? prev.posts : snapshot.recentPosts;
        const merged = resolveScopedBoardPosts({
          snapshotPosts: snapshot.recentPosts,
          scopedPosts: [...basePosts, ...result.value.posts],
          channelId: null,
          taskId: null,
        });
        return {
          scopeKey: allPostsScopeKey,
          posts: merged,
          nextCursor,
          hasMore,
          totalCount:
            totalCount !== null
              ? Math.max(merged.length, totalCount)
              : snapshot.recentPostsTotalCount !== undefined
                ? Math.max(merged.length, snapshot.recentPostsTotalCount)
                : null,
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
  const selectedLabelsLower = new Set(
    boardFilter.selectedLabels.map((label) => label.toLowerCase()),
  );
  const labelFacets = boardFilter.availableLabelFacets;
  const visibleLabelFacets = filterBoardLabelFacets(labelFacets, labelPickerQuery);
  const hasActiveTaskFilters = boardFilter.hasActiveTaskFilters;
  const hasActivePostFilters = boardFilter.hasActivePostFilters || activeChannel !== null;
  const hasActiveFilterControls =
    statusFilter !== "all" ||
    selectedLabels.length > 0 ||
    selectedChannelId !== null ||
    sortBy !== "priority";

  const activeComposerDraftKey = getBoardComposerDraftKey({
    focusedTaskId: focusedTask?.id ?? null,
    selectedChannelId: activeChannel?.id ?? null,
  });
  const activeComposerDraft = getBoardComposerDraft(composerDrafts, activeComposerDraftKey);
  const isPostingActiveDraft = postingDraftKeys.includes(activeComposerDraftKey);

  const feedItems: BoardFeedItem[] =
    boardView === "posts"
      ? [
          { key: "posts-header", kind: "posts-header" },
          ...(filteredPosts.length === 0
            ? [{ key: "posts-empty", kind: "posts-empty" } as const]
            : filteredPosts.map((post) => ({
                key: `post:${post.id}`,
                kind: "post" as const,
                post,
              }))),
          ...(showPostsFooter ? [{ key: "posts-footer", kind: "posts-footer" } as const] : []),
        ]
      : filteredTasks.length === 0
        ? [{ key: "tasks-empty", kind: "tasks-empty" }]
        : filteredTasks.map((task, index) => ({
            key: `task:${task.id}`,
            kind: "task" as const,
            task,
            isFirst: index === 0,
            isLast: index === filteredTasks.length - 1,
          }));

  const highlightTarget: "task-sheet" | "posts-feed" | null =
    focusedTask !== null ? "task-sheet" : boardView === "posts" ? "posts-feed" : null;
  const activeHighlightedPostId = highlightTarget !== null ? highlightedPostId : null;
  const highlightedIndex =
    activeHighlightedPostId === null
      ? -1
      : highlightTarget === "task-sheet"
        ? taskDetailPosts.findIndex((post) => post.id === activeHighlightedPostId)
        : feedItems.findIndex(
            (item) => item.kind === "post" && item.post.id === activeHighlightedPostId,
          );

  const syncHighlightedPostScroll = useEffectEvent(
    (input: {
      readonly highlightTarget: "task-sheet" | "posts-feed" | null;
      readonly highlightedPostId: string | null;
      readonly highlightNonce: number;
      readonly pendingPostResolutionId: string | null;
      readonly scopedHistorySettled: boolean;
      readonly highlightedIndex: number;
    }) => {
      const decision = resolveBoardHighlightScrollAction({
        highlightedPostId: input.highlightedPostId,
        highlightNonce: input.highlightNonce,
        pendingPostResolutionId: input.pendingPostResolutionId,
        scopedHistorySettled: input.scopedHistorySettled,
        highlightedIndex: input.highlightedIndex,
        lastScrolledPostId: scrolledPostRef.current?.postId ?? null,
        lastScrolledHighlightNonce: scrolledPostRef.current?.highlightNonce ?? null,
      });
      if (decision.action === "reset") {
        scrolledPostRef.current = null;
        return;
      }
      if (decision.action !== "scroll") {
        return;
      }
      const targetList =
        input.highlightTarget === "task-sheet" ? taskDetailListRef.current : listRef.current;
      if (!targetList) {
        return;
      }
      scrolledPostRef.current = { postId: decision.postId, highlightNonce: input.highlightNonce };
      targetList.scrollToIndex({
        index: decision.index,
        animated: true,
        viewPosition: 0.25,
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scrolls the active virtualized board or task-detail list to a deep-linked post once resolution and scoped history settle.
  useEffect(() => {
    syncHighlightedPostScroll({
      highlightTarget,
      highlightedPostId: activeHighlightedPostId,
      highlightNonce,
      pendingPostResolutionId,
      scopedHistorySettled,
      highlightedIndex,
    });
  }, [
    highlightTarget,
    activeHighlightedPostId,
    highlightNonce,
    pendingPostResolutionId,
    scopedHistorySettled,
    highlightedIndex,
  ]);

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
            : action === "reopen"
              ? await updateTask({ environmentId, input: { projectId, taskId, status: "ready" } })
              : await updateTask({
                  environmentId,
                  input: { projectId, taskId, status: "canceled" },
                });
    setBusyTaskId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Task update failed`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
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
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to grant review round`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleInsertCoordinatorMention = () => {
    onBoardStateChange((prev) =>
      insertBoardComposerCoordinatorMention(prev, activeComposerDraftKey),
    );
  };

  const handlePostSubmit = async () => {
    const submittedDraftKey = activeComposerDraftKey;
    const submittedDraft = activeComposerDraft;
    const trimmed = submittedDraft.body.trim();
    if (!trimmed || postingDraftKeys.includes(submittedDraftKey)) return;
    const mentions = extractMentions(trimmed);
    const targetTask = focusedTask;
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
        kind: submittedDraft.kind,
        body: trimmed,
        ...(mentions.length > 0 ? { mentions } : {}),
      },
    });
    setPostingDraftKeys((prev) => prev.filter((key) => key !== submittedDraftKey));
    if (result._tag === "Success") {
      onBoardStateChange((prev) =>
        clearSubmittedBoardComposer(prev, submittedDraftKey, submittedDraft),
      );
    } else {
      Dialog.alert(
        gt`Failed to post message`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const renderPostCard = (post: ProjectBoardPost, inTaskSheet: boolean) => {
    const postChannel = channelById.get(post.channelId);
    const postTask = post.taskId ? taskById.get(post.taskId) : null;
    const isHighlighted = highlightedPostId === post.id;
    return (
      <View
        key={post.id}
        className={
          isHighlighted
            ? "mb-2.5 gap-2 rounded-2xl border border-primary bg-card p-3.5"
            : "mb-2.5 gap-2 rounded-2xl border border-border-subtle bg-card p-3.5"
        }
      >
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Text textRole="label" className="font-t3-semibold text-foreground">
              {post.authorLabel}
            </Text>
            {post.kind !== "note" && post.kind !== "system_event" ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text textRole="micro" className="text-foreground-muted">
                  {boardPostKindLabel(post.kind, resolveMessage)}
                </Text>
              </View>
            ) : null}
            {postChannel && (!activeChannel || inTaskSheet) ? (
              <Text textRole="caption" className="text-foreground-muted">
                #{postChannel.name}
              </Text>
            ) : null}
            {postTask && !inTaskSheet ? (
              <Chip
                label={`#${postTask.seq}`}
                size="small"
                accessibilityLabel={gt`Open task #${{ seq: postTask.seq }}`}
                onPress={() => onBoardStateChange((prev) => openBoardTaskDetail(prev, postTask.id))}
              />
            ) : null}
          </View>
          <Text textRole="caption" className="text-foreground-muted">
            {formatHubTimestamp(post.createdAt, resolveMessage, leaseNowMs)}
          </Text>
        </View>

        <ProjectHubMarkdown
          environmentId={environmentId}
          markdown={post.body}
          compact
          onOpenThreadLink={(threadId) => {
            if (inTaskSheet) {
              onBoardStateChange(clearBoardTaskFocus);
            }
            props.onSelectThread(scopeThreadRef(environmentId, threadId));
          }}
        />

        {post.authorThreadId || post.artifactIds.length > 0 ? (
          <View className="flex-row flex-wrap gap-1.5 pt-0.5">
            {post.authorThreadId ? (
              <Chip
                label={gt`View thread`}
                icon="bubble.left"
                size="small"
                onPress={() => {
                  if (inTaskSheet) {
                    onBoardStateChange(clearBoardTaskFocus);
                  }
                  props.onSelectThread(scopeThreadRef(environmentId, post.authorThreadId!));
                }}
              />
            ) : null}
            {post.artifactIds.map((artifactId) => (
              <Chip
                key={artifactId}
                label={gt`Artifact`}
                icon="cube"
                size="small"
                onPress={() => {
                  if (inTaskSheet) {
                    onBoardStateChange(clearBoardTaskFocus);
                  }
                  props.onOpenArtifact(artifactId);
                }}
              />
            ))}
          </View>
        ) : null}
      </View>
    );
  };

  const renderPostComposer = (inTaskSheet: boolean) => (
    <View
      className="gap-2 border-t border-border-subtle bg-card px-4 pt-2.5"
      style={{ paddingBottom: Math.max(12, insets.bottom) }}
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text textRole="caption" className="font-t3-semibold text-foreground">
          {inTaskSheet && focusedTask ? (
            <T>
              Reply on #<Var>{focusedTask.seq}</Var>
            </T>
          ) : (
            <T>
              Post to #<Var>{defaultChannel?.name ?? "general"}</Var>
            </T>
          )}
        </Text>
        <Chip
          label="@coordinator"
          icon="robot"
          size="small"
          onPress={handleInsertCoordinatorMention}
        />
      </View>

      <ScrollView
        horizontal
        scrollsToTop={false}
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-1.5"
      >
        {BOARD_POST_KINDS.map((kind) => (
          <Chip
            key={kind.value}
            label={resolveMessage(kind.label)}
            size="small"
            selected={activeComposerDraft.kind === kind.value}
            onPress={() =>
              onBoardStateChange((prev) =>
                setBoardComposerKind(
                  prev,
                  kind.value as ProjectBoardPostKind,
                  activeComposerDraftKey,
                ),
              )
            }
          />
        ))}
      </ScrollView>

      <View className="flex-row items-end gap-2">
        <AppTextInput
          accessibilityLabel={gt`Board post message`}
          multiline
          numberOfLines={2}
          value={activeComposerDraft.body}
          onChangeText={(value) =>
            onBoardStateChange((prev) => setBoardComposerBody(prev, value, activeComposerDraftKey))
          }
          placeholder={gt`Write a Markdown note… Mention @coordinator to wake it.`}
          textAlignVertical="top"
          className="max-h-28 min-h-11 min-w-0 flex-1 py-2"
        />
        <Button
          label={isPostingActiveDraft ? gt`Posting…` : gt`Post`}
          icon="arrow.up.circle"
          tone="primary"
          size="compact"
          disabled={isPostingActiveDraft || activeComposerDraft.body.trim().length === 0}
          loading={isPostingActiveDraft}
          onPress={() => void handlePostSubmit()}
        />
      </View>
    </View>
  );

  const renderTaskListRow = (task: ProjectBoardTask, isFirst: boolean, isLast: boolean) => {
    const displayStatus = boardTaskDisplayStatus(task);
    const statusTone = taskStatusTone(displayStatus, resolveMessage);
    const effectiveReviewCap = baseMaxReviewRounds + (task.reviewBonusRounds ?? 0);
    const linkedCount = linkedPostCountByTaskId.get(task.id) ?? 0;
    const leaseAlert =
      task.status === "claimed" ? getTaskLeaseAlert(task.leaseExpiresAt, leaseNowMs) : null;

    const metaParts: string[] = [`#${task.seq}`, statusTone.label];
    if (task.priority <= 1) {
      metaParts.push(gt`P${{ priority: task.priority }}`);
    }
    if (task.reviewRound > 0) {
      metaParts.push(
        gt({
          context: "board task review round",
        })`Round ${{ round: task.reviewRound }}/${{ max: effectiveReviewCap }}`,
      );
    }

    const descriptionSummary = summarizeTaskDescription(task.description);
    const workerInfo = resolveTaskWorkerInfo(task);
    const fallbackSummaryParts: string[] = [];
    if (descriptionSummary.length === 0) {
      if (workerInfo?.title) {
        fallbackSummaryParts.push(workerInfo.title);
      }
      if (task.dependsOn.length > 0) {
        const firstDep = taskById.get(task.dependsOn[0]!);
        if (firstDep) {
          fallbackSummaryParts.push(gt`Waiting on #${{ seq: firstDep.seq }}`);
        }
      }
      if (task.labels.length > 0) {
        fallbackSummaryParts.push(task.labels.slice(0, 3).join(", "));
      }
    }
    const summaryLine =
      descriptionSummary.length > 0 ? descriptionSummary : fallbackSummaryParts.join(" · ");

    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open task #${{ seq: task.seq }}: ${{ title: task.title }}`}
        onPress={() => onBoardStateChange((prev) => openBoardTaskDetail(prev, task.id))}
        className={`gap-1 border-x border-border-subtle bg-card px-3.5 py-3 active:bg-subtle/60 ${
          isFirst ? "rounded-t-2xl border-t" : "border-t border-border-subtle"
        } ${isLast ? "rounded-b-2xl border-b" : ""}`}
      >
        <View className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <View
              className={`size-2 shrink-0 rounded-full ${taskStatusDotClassName(displayStatus)}`}
            />
            <Text
              textRole="caption"
              numberOfLines={1}
              className={
                displayStatus === "blocked" || displayStatus === "failed"
                  ? "min-w-0 shrink text-danger-foreground"
                  : "min-w-0 shrink text-foreground-muted"
              }
            >
              {metaParts.join(" · ")}
            </Text>
            {workerInfo?.machineLabel ? (
              <View className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5">
                <Text
                  textRole="micro"
                  numberOfLines={1}
                  className="font-t3-medium text-foreground-muted"
                >
                  {workerInfo.machineLabel}
                </Text>
              </View>
            ) : null}
            {leaseAlert !== null ? (
              <Text
                textRole="micro"
                numberOfLines={1}
                className={
                  leaseAlert === "expired"
                    ? "shrink-0 font-t3-semibold text-danger-foreground"
                    : "shrink-0 font-t3-semibold text-warning-foreground"
                }
              >
                {leaseAlert === "expired"
                  ? gt`Lease expired`
                  : gt`Expiring ${{ time: formatHubTimestamp(task.leaseExpiresAt, resolveMessage, leaseNowMs) }}`}
              </Text>
            ) : null}
          </View>
          <View className="shrink-0 flex-row items-center gap-1.5">
            {linkedCount > 0 ? (
              <View className="flex-row items-center gap-0.5">
                <SymbolView
                  name="bubble.left"
                  size={10}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text textRole="micro" className="text-foreground-muted">
                  {linkedCount}
                </Text>
              </View>
            ) : null}
            <Text textRole="micro" className="text-foreground-muted">
              {formatHubTimestamp(task.updatedAt, resolveMessage, leaseNowMs)}
            </Text>
            <SymbolView name="chevron.right" size={11} tintColorClassName="accent-chevron" />
          </View>
        </View>

        <Text textRole="footnote" numberOfLines={2} className="font-t3-semibold text-foreground">
          {task.title}
        </Text>

        {summaryLine.length > 0 ? (
          <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
            {summaryLine}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const renderTaskDetailSheet = (task: ProjectBoardTask) => {
    const isBusy = busyTaskId === task.id;
    const isTerminal =
      task.status === "completed" || task.status === "failed" || task.status === "canceled";
    const canCompleteOrFail = canOperateTasks && !isTerminal;
    const inReview = task.review !== undefined;
    const { branch, pr } = boardTaskLinks(task);
    const shortReviewHeadSha = task.review?.headSha?.trim().slice(0, 7) || null;
    const canRelease = canOperateTasks && task.status === "claimed" && !inReview;
    const canCancel = canUpdateTasks && !isTerminal;
    const canReopen = canUpdateTasks && (isTerminal || inReview);
    const effectiveReviewCap = baseMaxReviewRounds + (task.reviewBonusRounds ?? 0);
    const canGrantExtraRound = canGrantReviewRound && task.reviewRound >= effectiveReviewCap;
    const leaseAlert =
      task.status === "claimed" ? getTaskLeaseAlert(task.leaseExpiresAt, leaseNowMs) : null;

    const taskDetailHeader = (
      <View className="mb-2 gap-4">
        <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <View className="flex-row flex-wrap items-center gap-1.5">
              <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                #{task.seq}
              </Text>
              <StatusPill
                {...taskStatusTone(boardTaskDisplayStatus(task), resolveMessage)}
                size="compact"
              />
              {task.reviewRound > 0 ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt({
                      context: "board task review round",
                    })`Round ${{ round: task.reviewRound }}/${{ max: effectiveReviewCap }}`}
                  </Text>
                </View>
              ) : null}
              {shortReviewHeadSha !== null ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-mono text-foreground-muted">
                    {shortReviewHeadSha}
                  </Text>
                </View>
              ) : null}
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                  {gt`P${{ priority: task.priority }}`}
                </Text>
              </View>
              {leaseAlert !== null ? (
                <StatusPill
                  label={
                    leaseAlert === "expired"
                      ? gt`Lease expired`
                      : gt`Expiring ${{ time: formatHubTimestamp(task.leaseExpiresAt, resolveMessage, leaseNowMs) }}`
                  }
                  pillClassName={leaseAlert === "expired" ? "bg-danger" : "bg-warning"}
                  textClassName={
                    leaseAlert === "expired" ? "text-danger-foreground" : "text-warning-foreground"
                  }
                  size="compact"
                />
              ) : null}
            </View>
            <Text textRole="caption" className="text-foreground-muted">
              {formatHubTimestamp(task.updatedAt, resolveMessage, leaseNowMs)}
            </Text>
          </View>

          <Text textRole="body" className="font-t3-semibold text-foreground">
            {task.title}
          </Text>

          {branch || pr ? (
            <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
              {branch ? (
                <Text textRole="caption" selectable className="font-mono text-foreground-muted">
                  {branch}
                </Text>
              ) : null}
              {pr ? (
                <Pressable
                  accessibilityRole="link"
                  hitSlop={8}
                  onPress={() => void tryOpenWebLink(pr.href, "pull-request")}
                >
                  <Text textRole="caption" className="font-t3-medium text-primary-text">
                    {pr.label}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {task.description.trim().length > 0 ? (
            <ProjectHubMarkdown
              environmentId={environmentId}
              markdown={task.description}
              onOpenThreadLink={(threadId) => {
                onBoardStateChange(clearBoardTaskFocus);
                props.onSelectThread(scopeThreadRef(environmentId, threadId));
              }}
            />
          ) : null}

          {task.resultSummary && task.resultSummary.trim().length > 0 ? (
            <View className="gap-1 rounded-xl bg-subtle p-2.5">
              <Text textRole="caption" className="font-t3-semibold text-foreground">
                <T>Result</T>
              </Text>
              <ProjectHubMarkdown
                environmentId={environmentId}
                markdown={task.resultSummary}
                compact
                onOpenThreadLink={(threadId) => {
                  onBoardStateChange(clearBoardTaskFocus);
                  props.onSelectThread(scopeThreadRef(environmentId, threadId));
                }}
              />
            </View>
          ) : null}

          {task.labels.length > 0 || task.dependsOn.length > 0 ? (
            <View className="flex-row flex-wrap gap-1.5">
              {task.dependsOn.map((depId) => {
                const depTask = taskById.get(depId);
                const depLabel = depTask
                  ? `#${depTask.seq} (${taskStatusTone(boardTaskDisplayStatus(depTask), resolveMessage).label})`
                  : depId.slice(0, 8);
                return (
                  <View
                    key={depId}
                    className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5"
                  >
                    <SymbolView
                      name="link"
                      size={11}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text textRole="micro" className="text-foreground-muted">
                      {depLabel}
                    </Text>
                  </View>
                );
              })}
              {task.labels.map((label) => {
                const isSelectedLabel = selectedLabelsLower.has(label.toLowerCase());
                return (
                  <Pressable
                    key={label}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelectedLabel }}
                    accessibilityLabel={gt`Filter by label ${{ label }}`}
                    onPress={() =>
                      onBoardStateChange((prev) => toggleBoardLabelFilter(prev, label))
                    }
                    className={
                      isSelectedLabel
                        ? "flex-row items-center gap-1 rounded-full bg-primary px-2 py-0.5"
                        : "flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5"
                    }
                  >
                    <SymbolView
                      name="tag"
                      size={11}
                      tintColorClassName={
                        isSelectedLabel ? "accent-primary-foreground" : "accent-foreground-muted"
                      }
                    />
                    <Text
                      textRole="micro"
                      className={
                        isSelectedLabel ? "text-primary-foreground" : "text-foreground-muted"
                      }
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <View className="flex-row flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
            {canGrantExtraRound ? (
              <Chip
                label={gt({ context: "grant extra review round button" })`+1 round`}
                icon="plus"
                size="small"
                disabled={isBusy}
                onPress={() => void handleGrantReviewRound(task)}
              />
            ) : null}
            {(() => {
              const workerInfo = resolveTaskWorkerInfo(task);
              if (!workerInfo) return null;
              return (
                <View className="flex-row items-center gap-1.5">
                  <Chip
                    label={workerInfo.title ?? gt`Open worker thread`}
                    icon="robot"
                    size="small"
                    selected
                    onPress={() => {
                      onBoardStateChange(clearBoardTaskFocus);
                      props.onSelectThread(workerInfo.ref);
                    }}
                  />
                  {workerInfo.machineLabel ? (
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text textRole="micro" className="font-t3-medium text-foreground-muted">
                        {workerInfo.machineLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            })()}
            {task.resultArtifactIds.map((artifactId) => (
              <Chip
                key={artifactId}
                label={gt`Artifact`}
                icon="cube"
                size="small"
                onPress={() => {
                  onBoardStateChange(clearBoardTaskFocus);
                  props.onOpenArtifact(artifactId);
                }}
              />
            ))}
            {canCompleteOrFail ? (
              <>
                <Chip
                  label={inReview ? gt`Mark landed` : gt`Complete`}
                  icon={inReview ? PullRequestGlyph.merged : "checkmark.circle"}
                  size="small"
                  disabled={isBusy}
                  onPress={() => void handleTaskAction(task, "complete")}
                />
                <Chip
                  label={gt`Fail`}
                  icon="xmark.circle.fill"
                  size="small"
                  disabled={isBusy}
                  onPress={() => void handleTaskAction(task, "fail")}
                />
              </>
            ) : null}
            {canRelease ? (
              <Chip
                label={gt`Unassign`}
                icon="arrow.uturn.backward"
                size="small"
                disabled={isBusy}
                onPress={() => void handleTaskAction(task, "release")}
              />
            ) : null}
            {canCancel ? (
              <Chip
                label={gt({ context: "cancel board task" })`Cancel`}
                icon="xmark"
                size="small"
                disabled={isBusy}
                onPress={() => void handleTaskAction(task, "cancel")}
              />
            ) : null}
            {canReopen ? (
              <Chip
                label={gt({ context: "reopen board task" })`Reopen`}
                icon="arrow.uturn.backward"
                size="small"
                disabled={isBusy}
                onPress={() => void handleTaskAction(task, "reopen")}
              />
            ) : null}
          </View>
        </View>

        <View className="gap-2">
          <View className="flex-row items-center justify-between gap-2 px-1">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              <T>
                Related posts (<Var>{taskDetailPosts.length}</Var>)
              </T>
            </Text>
            <View className="flex-row items-center gap-1.5">
              {activePostsTotalCount !== null && activePostsLoadedCount < activePostsTotalCount ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Showing ${{ shown: activePostsLoadedCount }} of ${{ total: activePostsTotalCount }}`}
                </Text>
              ) : null}
              {loadingScopedPosts || pendingPostResolutionId !== null ? (
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              ) : null}
              {highlightedPostId !== null && missingPostNotice === null ? (
                <Chip
                  label={gt`Clear highlight`}
                  icon="xmark"
                  size="small"
                  onPress={() => onBoardStateChange(clearBoardHighlight)}
                />
              ) : null}
            </View>
          </View>

          {missingPostNotice !== null ? (
            <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
              <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
                {missingPostNotice === "not_found"
                  ? gt`Linked post could not be found.`
                  : gt`Could not load linked post.`}
              </Text>
              <View className="flex-row items-center gap-1.5">
                {missingPostNotice === "error" ? (
                  <Chip
                    label={gt`Retry`}
                    icon="arrow.clockwise"
                    size="small"
                    onPress={() => onBoardStateChange(retryBoardPostResolution)}
                  />
                ) : null}
                <Chip
                  label={gt`Dismiss`}
                  icon="xmark"
                  size="small"
                  onPress={() => onBoardStateChange(dismissBoardPostNotice)}
                />
              </View>
            </View>
          ) : null}

          {scopedPostsError ? (
            <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
              <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                {scopedPostsError}
              </Text>
              <Chip
                label={gt`Retry`}
                icon="arrow.clockwise"
                size="small"
                onPress={() => {
                  scrolledPostRef.current = null;
                  setScopedFetchNonce((prev) => prev + 1);
                }}
              />
            </View>
          ) : null}
        </View>
      </View>
    );

    const taskDetailEmpty = (
      <View className="rounded-2xl border border-border-subtle bg-card p-4">
        <Text textRole="footnote" className="text-foreground-muted">
          {canPost ? (
            <T>No related posts yet. Reply below to link a note to this task.</T>
          ) : (
            <T>No related posts yet.</T>
          )}
        </Text>
      </View>
    );

    const taskDetailFooter =
      loadOlderPostsError !== null || activePostsHasMore ? (
        <View className="gap-2 pt-1">
          {loadOlderPostsError !== null ? (
            <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
              <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                {loadOlderPostsError}
              </Text>
              <Chip
                label={gt`Retry`}
                icon="arrow.clockwise"
                size="small"
                disabled={loadingOlderPosts}
                onPress={() => void handleLoadOlderPosts()}
              />
            </View>
          ) : null}

          {activePostsHasMore ? (
            <View className="flex-row items-center justify-between gap-2 px-1">
              {activePostsTotalCount !== null ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Showing ${{ shown: activePostsLoadedCount }} of ${{ total: activePostsTotalCount }}`}
                </Text>
              ) : (
                <View />
              )}
              <Button
                label={loadingOlderPosts ? gt`Loading older…` : gt`Load older`}
                size="compact"
                disabled={loadingOlderPosts}
                loading={loadingOlderPosts}
                onPress={() => void handleLoadOlderPosts()}
              />
            </View>
          ) : null}
        </View>
      ) : undefined;

    return (
      <Sheet
        title={gt`Task #${{ seq: task.seq }}`}
        dismissDisabled={isBusy || isPostingActiveDraft}
        onClose={() => onBoardStateChange(clearBoardTaskFocus)}
      >
        <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1 bg-sheet">
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; the sheet keeps its own header handling. */}
          <LegendList
            ref={taskDetailListRef}
            testID="task-detail-list"
            className="flex-1 bg-sheet"
            data={taskDetailPosts}
            extraData={`${snapshot.revision}:${task.id}:${highlightedPostId ?? ""}:${highlightNonce}:${pendingPostResolutionId ?? ""}:${pinnedResolvedPost?.id ?? ""}:${missingPostNotice ?? ""}:${leaseNowMs}:${loadingScopedPosts}:${scopedPostsError ?? ""}:${activePostsHasMore}:${activePostsTotalCount ?? ""}:${loadingOlderPosts}:${loadOlderPostsError ?? ""}:${busyTaskId ?? ""}:${canOperateTasks}:${canUpdateTasks}:${canPost}:${canGrantReviewRound}:${selectedLabels.join(",")}`}
            keyExtractor={(post) => post.id}
            renderItem={({ item }) => renderPostCard(item, true)}
            estimatedItemSize={120}
            nestedScrollEnabled
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 16,
              paddingBottom: canPost ? 16 : Math.max(32, insets.bottom + 16),
            }}
            ListHeaderComponent={taskDetailHeader}
            ListEmptyComponent={taskDetailEmpty}
            ListFooterComponent={taskDetailFooter}
          />

          {canPost ? renderPostComposer(true) : null}
        </KeyboardAvoidingView>
      </Sheet>
    );
  };

  const renderFeedItem = ({ item }: { readonly item: BoardFeedItem }) => {
    switch (item.kind) {
      case "tasks-empty":
        return (
          <View className="items-start gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {boardFilter.hasSearchQuery ? (
                <T>No tasks match your search.</T>
              ) : hasActiveTaskFilters ? (
                <T>No tasks match the current channel and status filter.</T>
              ) : (
                <T>No tasks in this channel yet.</T>
              )}
            </Text>
            {hasActiveTaskFilters ? (
              <Chip
                label={gt`Clear filters`}
                icon="xmark"
                size="small"
                onPress={() => onBoardStateChange(clearBoardFilters)}
              />
            ) : null}
          </View>
        );

      case "task":
        return renderTaskListRow(item.task, item.isFirst, item.isLast);

      case "posts-header": {
        const postCount = filteredPosts.length;
        return (
          <View className="mb-2.5 gap-2">
            {hasActivePostFilters ? (
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                {boardFilter.hasSearchQuery ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Showing <Var>{boardFilter.matchedPostCount}</Var> of{" "}
                      <Var>{boardFilter.totalPostCount}</Var> posts
                    </T>
                  </Text>
                ) : (
                  <View />
                )}
                <Chip
                  label={gt`Clear filters`}
                  icon="xmark"
                  size="small"
                  onPress={() => onBoardStateChange(clearBoardFilters)}
                />
              </View>
            ) : null}

            <View className="flex-row items-center justify-between gap-2">
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                {activeChannel ? (
                  <T>
                    #<Var>{activeChannel.name}</Var> posts (<Var>{postCount}</Var>)
                  </T>
                ) : (
                  <T>
                    Recent posts (<Var>{postCount}</Var>)
                  </T>
                )}
              </Text>
              <View className="flex-row items-center gap-1.5">
                {activePostsTotalCount !== null &&
                activePostsLoadedCount < activePostsTotalCount ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt`Showing ${{ shown: activePostsLoadedCount }} of ${{ total: activePostsTotalCount }}`}
                  </Text>
                ) : null}
                {loadingScopedPosts || pendingPostResolutionId !== null ? (
                  <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
                ) : null}
                {highlightedPostId !== null && missingPostNotice === null ? (
                  <Chip
                    label={gt`Clear highlight`}
                    icon="xmark"
                    size="small"
                    onPress={() => onBoardStateChange(clearBoardHighlight)}
                  />
                ) : null}
              </View>
            </View>
            {missingPostNotice !== null ? (
              <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
                <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
                  {missingPostNotice === "not_found"
                    ? gt`Linked post could not be found.`
                    : gt`Could not load linked post.`}
                </Text>
                <View className="flex-row items-center gap-1.5">
                  {missingPostNotice === "error" ? (
                    <Chip
                      label={gt`Retry`}
                      icon="arrow.clockwise"
                      size="small"
                      onPress={() => onBoardStateChange(retryBoardPostResolution)}
                    />
                  ) : null}
                  <Chip
                    label={gt`Dismiss`}
                    icon="xmark"
                    size="small"
                    onPress={() => onBoardStateChange(dismissBoardPostNotice)}
                  />
                </View>
              </View>
            ) : null}
            {scopedPostsError ? (
              <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
                <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                  {scopedPostsError}
                </Text>
                <Chip
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  size="small"
                  onPress={() => {
                    scrolledPostRef.current = null;
                    setScopedFetchNonce((prev) => prev + 1);
                  }}
                />
              </View>
            ) : null}
          </View>
        );
      }

      case "posts-empty":
        return (
          <View className="items-start gap-2.5 rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {boardFilter.hasSearchQuery ? (
                <T>No posts match your search.</T>
              ) : canPost ? (
                <T>No posts here yet. Mention @coordinator below to wake the coordinator.</T>
              ) : (
                <T>No posts here yet.</T>
              )}
            </Text>
            {hasActivePostFilters ? (
              <Chip
                label={gt`Clear filters`}
                icon="xmark"
                size="small"
                onPress={() => onBoardStateChange(clearBoardFilters)}
              />
            ) : null}
          </View>
        );

      case "posts-footer":
        return (
          <View className="gap-2 pt-1">
            {loadOlderPostsError !== null ? (
              <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border-subtle bg-card p-3">
                <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                  {loadOlderPostsError}
                </Text>
                <Chip
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  size="small"
                  disabled={loadingOlderPosts}
                  onPress={() => void handleLoadOlderPosts()}
                />
              </View>
            ) : null}
            {activePostsHasMore ? (
              <View className="flex-row items-center justify-between gap-2 px-1">
                {activePostsTotalCount !== null ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt`Showing ${{ shown: activePostsLoadedCount }} of ${{ total: activePostsTotalCount }}`}
                  </Text>
                ) : (
                  <View />
                )}
                <Button
                  label={loadingOlderPosts ? gt`Loading older…` : gt`Load older`}
                  size="compact"
                  disabled={loadingOlderPosts}
                  loading={loadingOlderPosts}
                  onPress={() => void handleLoadOlderPosts()}
                />
              </View>
            ) : null}
          </View>
        );

      case "post":
        return renderPostCard(item.post, false);
    }
  };

  const showPostsComposer = canPost && boardView === "posts";

  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1 bg-screen">
      <View className="flex-row items-center gap-2 border-b border-border-subtle bg-screen px-3 py-1.5">
        <ScrollView
          horizontal
          scrollsToTop={false}
          showsHorizontalScrollIndicator={false}
          className="min-w-0 flex-1"
          contentContainerClassName="flex-row items-center gap-1.5"
        >
          <Chip
            label={gt`Tasks (${{ count: boardFilter.matchedTaskCount }})`}
            size="small"
            selected={boardView === "tasks"}
            onPress={() => onBoardStateChange((prev) => setBoardView(prev, "tasks"))}
          />
          <Chip
            label={
              activeChannel === null && pinnedResolvedPost === null
                ? gt`Posts (${{ count: boardFilter.matchedPostCount }})`
                : gt({ context: "board view tab" })`Posts`
            }
            size="small"
            selected={boardView === "posts"}
            onPress={() => onBoardStateChange((prev) => setBoardView(prev, "posts"))}
          />
          {snapshot.channels.length > 0 ? (
            <Menu
              title={gt`Channel`}
              actions={[
                {
                  id: "__all__",
                  title: gt`All channels`,
                  state: selectedChannelId === null ? ("on" as const) : ("off" as const),
                },
                ...snapshot.channels.map((channel) => ({
                  id: channel.id,
                  title: `#${channel.name}`,
                  state: selectedChannelId === channel.id ? ("on" as const) : ("off" as const),
                })),
              ]}
              onPressAction={({ nativeEvent }) => {
                const nextId = nativeEvent.event === "__all__" ? null : nativeEvent.event;
                onBoardStateChange((prev) => selectBoardChannel(prev, nextId));
              }}
            >
              <Pressable accessibilityRole="button" accessibilityLabel={gt`Channel`} hitSlop={6}>
                <Chip
                  label={activeChannel ? `#${activeChannel.name}` : gt`All channels`}
                  trailingIcon="chevron.down"
                  size="small"
                  selected={selectedChannelId !== null}
                />
              </Pressable>
            </Menu>
          ) : null}
          {boardView === "tasks" && statusFilter !== "all" ? (
            <Chip
              label={taskStatusTone(statusFilter, resolveMessage).label}
              trailingIcon="xmark"
              size="small"
              selected
              accessibilityLabel={gt`Clear status filter`}
              onPress={() => onBoardStateChange((prev) => ({ ...prev, statusFilter: "all" }))}
            />
          ) : null}
          {boardView === "tasks" && boardFilter.selectedLabels.length > 0 ? (
            <Chip
              label={gt`Labels (${{ count: boardFilter.selectedLabels.length }})`}
              icon="tag"
              trailingIcon="xmark"
              size="small"
              selected
              accessibilityLabel={gt`Clear labels`}
              onPress={() => onBoardStateChange(clearBoardLabelFilters)}
            />
          ) : null}
          {!searchOpen && boardFilter.hasSearchQuery ? (
            <Chip
              label={`"${searchQuery.trim()}"`}
              icon="magnifyingglass"
              trailingIcon="xmark"
              size="small"
              selected
              accessibilityLabel={gt`Clear board search`}
              onPress={() => onBoardStateChange((prev) => setBoardSearchQuery(prev, ""))}
            />
          ) : null}
          {boardView === "tasks" && canGroomBoard && groomSuggestionCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Groom Board (${{ count: groomSuggestionCount }})`}
              hitSlop={6}
              onPress={handleOpenGroomSheet}
              className="shrink-0 px-1.5 py-1 active:opacity-70"
            >
              <Text textRole="caption" className="font-t3-semibold text-primary-text">
                {gt`Groom (${{ count: groomSuggestionCount }})`}
              </Text>
            </Pressable>
          ) : null}
        </ScrollView>

        <View className="shrink-0 flex-row items-center gap-1 border-l border-border-subtle pl-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: searchOpen || boardFilter.hasSearchQuery }}
            accessibilityLabel={searchOpen ? gt`Close search` : gt`Search board tasks and posts`}
            hitSlop={6}
            onPress={() => setSearchOpen((open) => !open)}
            className={
              searchOpen || boardFilter.hasSearchQuery
                ? "size-8 items-center justify-center rounded-full bg-primary/15 active:opacity-70"
                : "size-8 items-center justify-center rounded-full active:opacity-70"
            }
          >
            <SymbolView
              name="magnifyingglass"
              size={15}
              tintColorClassName={
                searchOpen || boardFilter.hasSearchQuery
                  ? "accent-primary-text"
                  : "accent-foreground-muted"
              }
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: hasActiveFilterControls || filterSheetOpen }}
            accessibilityLabel={gt`Filter and sort tasks`}
            hitSlop={6}
            onPress={() => setFilterSheetOpen(true)}
            className={
              hasActiveFilterControls || filterSheetOpen
                ? "size-8 items-center justify-center rounded-full bg-primary/15 active:opacity-70"
                : "size-8 items-center justify-center rounded-full active:opacity-70"
            }
          >
            <SymbolView
              name={
                hasActiveFilterControls
                  ? "line.3.horizontal.decrease.circle.fill"
                  : "slider.horizontal.3"
              }
              size={15}
              tintColorClassName={
                hasActiveFilterControls || filterSheetOpen
                  ? "accent-primary-text"
                  : "accent-foreground-muted"
              }
            />
          </Pressable>
        </View>
      </View>

      {searchOpen ? (
        <View className="flex-row items-center gap-2 border-b border-border-subtle bg-screen px-3 py-2">
          <View className="min-w-0 flex-1">
            <SearchField
              inputRef={searchInputRef}
              autoFocus
              accessibilityLabel={gt`Search board tasks and posts`}
              clearAccessibilityLabel={gt`Clear board search`}
              placeholder={gt`Search tasks or posts...`}
              value={searchQuery}
              onChangeText={(value) =>
                onBoardStateChange((prev) => setBoardSearchQuery(prev, value))
              }
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close search`}
            hitSlop={6}
            onPress={() => setSearchOpen(false)}
            className="px-1 py-1 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              <T>Cancel</T>
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Project Hub pads its body below the outer navigation bar and switches compact panes without unmounting, so the Board list must not claim the screen's native header scroll slot. */}
      <LegendList
        ref={listRef}
        className="flex-1"
        data={feedItems}
        extraData={`${snapshot.revision}:${boardView}:${sortBy}:${statusFilter}:${searchQuery}:${selectedLabels.join(",")}:${boardFilter.matchedTaskCount}:${boardFilter.matchedPostCount}:${highlightedPostId ?? ""}:${highlightNonce}:${pendingPostResolutionId ?? ""}:${pinnedResolvedPost?.id ?? ""}:${missingPostNotice ?? ""}:${leaseNowMs}:${loadingScopedPosts}:${scopedPostsError ?? ""}:${activePostsHasMore}:${activePostsTotalCount ?? ""}:${loadingOlderPosts}:${loadOlderPostsError ?? ""}:${canOperateTasks}:${canUpdateTasks}:${canPost}`}
        keyExtractor={(item) => item.key}
        renderItem={renderFeedItem}
        scrollsToTop={props.scrollsToTop ?? true}
        estimatedItemSize={76}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 12,
          paddingTop: 10,
          paddingBottom: showPostsComposer ? 16 : Math.max(24, insets.bottom + 12),
        }}
      />

      {showPostsComposer ? renderPostComposer(false) : null}

      {focusedTask !== null ? renderTaskDetailSheet(focusedTask) : null}

      {filterSheetOpen ? (
        <Sheet
          title={gt`Filter & sort`}
          onClose={() => {
            setFilterSheetOpen(false);
            setLabelPickerQuery("");
          }}
        >
          <ScrollView
            className="flex-1 bg-sheet"
            contentContainerClassName="gap-5 px-4 py-4 pb-12"
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
          >
            <View className="gap-2">
              <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                <T>Status</T>
              </Text>
              <View className="flex-row flex-wrap gap-1.5 rounded-2xl border border-border-subtle bg-card p-3">
                {BOARD_TASK_STATUS_FILTERS.map((filter) => (
                  <Chip
                    key={filter.value}
                    label={`${resolveMessage(filter.label)} (${boardFilter.statusCounts[filter.value]})`}
                    size="small"
                    selected={statusFilter === filter.value}
                    onPress={() =>
                      onBoardStateChange((prev) => ({
                        ...prev,
                        boardView: "tasks",
                        statusFilter: filter.value,
                      }))
                    }
                  />
                ))}
              </View>
            </View>

            <View className="gap-2">
              <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                <T>Sort by</T>
              </Text>
              <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                {BOARD_TASK_SORT_OPTIONS.map((option, index) => {
                  const isSelected = sortBy === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: isSelected }}
                      accessibilityLabel={resolveMessage(option.label)}
                      onPress={() =>
                        onBoardStateChange((prev) =>
                          setBoardTaskSort(prev, option.value as ProjectBoardTaskSort),
                        )
                      }
                      className={
                        index > 0
                          ? "flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3 active:bg-subtle/60"
                          : "flex-row items-center justify-between gap-3 px-4 py-3 active:bg-subtle/60"
                      }
                    >
                      <Text
                        textRole="footnote"
                        className={
                          isSelected
                            ? "font-t3-semibold text-foreground"
                            : "font-t3-medium text-foreground"
                        }
                      >
                        {resolveMessage(option.label)}
                      </Text>
                      {isSelected ? (
                        <SymbolView
                          name="checkmark"
                          size={15}
                          tintColorClassName="accent-primary-text"
                        />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {snapshot.channels.length > 0 ? (
              <View className="gap-2">
                <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
                  <T>Channel</T>
                </Text>
                <View className="flex-row flex-wrap gap-1.5 rounded-2xl border border-border-subtle bg-card p-3">
                  <Chip
                    label={gt`All channels`}
                    size="small"
                    selected={selectedChannelId === null}
                    onPress={() => onBoardStateChange((prev) => selectBoardChannel(prev, null))}
                  />
                  {snapshot.channels.map((channel) => (
                    <Chip
                      key={channel.id}
                      label={`#${channel.name}`}
                      size="small"
                      selected={selectedChannelId === channel.id}
                      onPress={() =>
                        onBoardStateChange((prev) => selectBoardChannel(prev, channel.id))
                      }
                    />
                  ))}
                </View>
              </View>
            ) : null}

            {labelFacets.length > 0 ? (
              <View className="gap-2">
                <View className="flex-row items-center justify-between gap-2 px-2">
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    <T>Filter labels</T>
                  </Text>
                  {boardFilter.selectedLabels.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Clear labels`}
                      onPress={() => onBoardStateChange(clearBoardLabelFilters)}
                      className="active:opacity-70"
                    >
                      <Text textRole="caption" className="font-t3-medium text-primary-text">
                        <T>Clear</T>
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <SearchField
                  inputRef={labelSearchInputRef}
                  autoFocus={false}
                  accessibilityLabel={gt`Filter labels`}
                  clearAccessibilityLabel={gt`Clear label search`}
                  placeholder={gt`Filter labels…`}
                  value={labelPickerQuery}
                  onChangeText={setLabelPickerQuery}
                />

                <View className="overflow-hidden rounded-2xl border border-border-subtle bg-card">
                  {visibleLabelFacets.length === 0 ? (
                    <View className="items-center py-6">
                      <Text textRole="footnote" className="text-foreground-muted">
                        <T>No labels match.</T>
                      </Text>
                    </View>
                  ) : (
                    visibleLabelFacets.map((facet, index) => {
                      const isSelected = selectedLabelsLower.has(facet.label.toLowerCase());
                      return (
                        <Pressable
                          key={facet.label}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: isSelected }}
                          accessibilityLabel={gt`${{ label: facet.label }} (${{ count: facet.count }})`}
                          onPress={() =>
                            onBoardStateChange((prev) => toggleBoardLabelFilter(prev, facet.label))
                          }
                          className={
                            index > 0
                              ? "flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3 active:bg-subtle/60"
                              : "flex-row items-center justify-between gap-3 px-4 py-3 active:bg-subtle/60"
                          }
                        >
                          <View className="min-w-0 flex-1 flex-row items-center gap-2">
                            <SymbolView
                              name={isSelected ? "checkmark" : "tag"}
                              size={14}
                              tintColorClassName={
                                isSelected ? "accent-primary-text" : "accent-foreground-muted"
                              }
                            />
                            <Text
                              textRole="footnote"
                              numberOfLines={1}
                              className={
                                isSelected
                                  ? "min-w-0 flex-1 font-t3-semibold text-foreground"
                                  : "min-w-0 flex-1 text-foreground"
                              }
                            >
                              {facet.label}
                            </Text>
                          </View>
                          <Text textRole="caption" className="text-foreground-muted">
                            {facet.count}
                          </Text>
                        </Pressable>
                      );
                    })
                  )}
                </View>
              </View>
            ) : null}

            <View className="flex-row items-center justify-end gap-2 pt-1">
              {hasActiveFilterControls || boardFilter.hasSearchQuery ? (
                <Button
                  label={gt`Clear filters`}
                  tone="secondary"
                  size="compact"
                  onPress={() => {
                    onBoardStateChange((prev) => ({
                      ...clearBoardFilters(prev),
                      selectedChannelId: null,
                      sortBy: "priority",
                    }));
                  }}
                />
              ) : null}
              <Button
                label={gt({ context: "close label picker" })`Done`}
                tone="primary"
                size="compact"
                onPress={() => {
                  setFilterSheetOpen(false);
                  setLabelPickerQuery("");
                }}
              />
            </View>
          </ScrollView>
        </Sheet>
      ) : null}

      <ProjectHubBoardGroomingSheet
        environmentId={environmentId}
        projectId={projectId}
        visible={groomSheetOpen}
        onClose={handleCloseGroomSheet}
        report={groomReport}
        loading={groomLoading}
        error={groomError}
        isStale={groomPreviewStale}
        onRetryPreview={() => void loadGroomPreview()}
      />
    </KeyboardAvoidingView>
  );
}
