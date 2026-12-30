import { useAtomValue } from "@effect/atom-react";
import {
  scopedHubThreadKey,
  type ProjectHubLaunchTarget,
  type ProjectHubThreadEntry,
} from "@t3tools/client-runtime/project-hub-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectHubSnapshot, ProjectOutboxMessage } from "@t3tools/contracts/projectHub";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  markProjectHubCatchUpBriefAutoFocused,
  subscribeProjectHubCatchUp,
} from "@t3tools/client-runtime/project-hub-catch-up";
import {
  openOutboxQuestions,
  resolveProjectHubOutboxCounts,
  type OutboxCustomReplyDraft,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import { part, plural, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";

import {
  clearVisibleProjectHubPane,
  setVisibleProjectHubPane,
} from "../../features/agent-awareness/notificationScreenState";
import { useSplitPage } from "../../features/layout/useSplitPage";
import { useQuietThreadShell } from "../../state/entities";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCoordinatorThreadViewMode } from "../../state/useCoordinatorThreadViewMode";
import { useProjectHubSplitOrder } from "../../state/useProjectHubSplitOrder";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import * as Dialog from "../ui/Dialog";
import { EmptyState } from "../ui/EmptyState";
import { SegmentedControl } from "../ui/SegmentedControl";
import { CoordinatorOutboxQuestions } from "./OutboxQuestion";
import { CoordinatorThreadViewToggle } from "./CoordinatorThreadViewToggle";
import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";
import { ProjectHubBoardTab } from "./ProjectHubBoardTab";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";
import { ProjectHubOverviewTab } from "./ProjectHubOverviewTab";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";
import { ProjectHubThreadsTab } from "./ProjectHubThreadsTab";
import {
  applyDeepLinkToBoardState,
  applyDeepLinkToViewState,
  buildProjectHubDeepLinkSignature,
  createInitialProjectHubBoardState,
  createInitialProjectHubViewState,
  openArtifactInHub,
  openBoardWithStatusFilter,
  resolveActiveProjectHubThreadRef,
  returnToCoordinatorThread,
  selectCompactPane,
  selectHubScopedThread,
  selectHubTab,
  type ProjectHubBoardState,
  type ProjectHubBoardStatusFilter,
  type ProjectHubCompactPane,
  type ProjectHubDeepLinkParams,
  type ProjectHubMobileTab,
} from "./projectHubLayout";
import { PROJECT_HUB_MOBILE_TABS } from "./projectHubUtils";

function HubUnderlineTabBar(props: {
  readonly options: ReadonlyArray<{
    readonly value: ProjectHubMobileTab;
    readonly label: string;
    readonly badge?: { readonly count: number; readonly urgent: boolean } | undefined;
  }>;
  readonly selected: ProjectHubMobileTab;
  readonly onSelect: (tab: ProjectHubMobileTab) => void;
}) {
  return (
    <ScrollView
      horizontal
      scrollsToTop={false}
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="flex-row items-center gap-4 px-1"
    >
      {props.options.map((option) => {
        const isSelected = option.value === props.selected;
        const badge = option.badge;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={badge ? `${option.label} (${badge.count})` : option.label}
            onPress={() => props.onSelect(option.value)}
            className={
              isSelected
                ? "flex-row items-center gap-1.5 border-b-2 border-foreground pb-2 pt-1.5"
                : "flex-row items-center gap-1.5 border-b-2 border-transparent pb-2 pt-1.5 active:opacity-70"
            }
          >
            <Text
              textRole="footnote"
              numberOfLines={1}
              className={
                isSelected
                  ? "font-t3-semibold text-foreground"
                  : "font-t3-medium text-foreground-muted"
              }
            >
              {option.label}
            </Text>
            {badge ? (
              <View
                className={
                  badge.urgent
                    ? "min-w-[18px] items-center justify-center rounded-full bg-danger px-1.5 py-0.5"
                    : "min-w-[18px] items-center justify-center rounded-full bg-warning px-1.5 py-0.5"
                }
              >
                <Text
                  textRole="micro"
                  className={
                    badge.urgent
                      ? "font-t3-bold text-danger-foreground"
                      : "font-t3-bold text-warning-foreground"
                  }
                >
                  {badge.count}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function ProjectHubThreadPaneHeader(props: {
  readonly hubEnvironmentId: EnvironmentId;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly remoteEntry: Extract<ProjectHubThreadEntry, { kind: "remote" }> | null;
  readonly coordinatorThreadId: ThreadId | null;
  readonly isSplitPane: boolean;
  readonly isWorkerThread: boolean;
  readonly unreadOutboxCount: number;
  readonly onReturnToCoordinator: () => void;
  readonly onOpenFullscreenThread?: (ref: ScopedThreadRef) => void;
  readonly onOpenCall?: () => void;
}) {
  const gt = useGT();
  const [coordinatorViewMode, setCoordinatorViewMode] = useCoordinatorThreadViewMode();
  const activeThreadRef = props.activeThreadRef;
  const isCoordinatorThread =
    !props.isWorkerThread &&
    activeThreadRef !== null &&
    props.coordinatorThreadId !== null &&
    activeThreadRef.environmentId === props.hubEnvironmentId &&
    activeThreadRef.threadId === props.coordinatorThreadId;
  const isWorkerThread = props.isWorkerThread;
  const isRemoteWorker =
    isWorkerThread &&
    activeThreadRef !== null &&
    activeThreadRef.environmentId !== props.hubEnvironmentId;
  const isOfflineRemote = isRemoteWorker && props.remoteEntry?.reachability === "offline";
  const isUnavailableRemote = isRemoteWorker && props.remoteEntry?.reachability === "unavailable";
  const activeShell = useQuietThreadShell(activeThreadRef);
  const coordinatorBackLabel =
    props.unreadOutboxCount > 0
      ? gt({
          context: "back to Coordinator thread with unread count",
        })`Coordinator · ${{ count: props.unreadOutboxCount }}`
      : gt({ context: "back to Coordinator thread" })`Coordinator`;

  const onOpenFullscreenThread = props.onOpenFullscreenThread;
  const onOpenCall = props.onOpenCall;
  const talkButton =
    isCoordinatorThread && onOpenCall ? (
      <Pressable
        testID="project-hub-talk-button"
        accessibilityRole="button"
        accessibilityLabel={gt`Talk to Coordinator`}
        hitSlop={6}
        onPress={onOpenCall}
        className="h-7 shrink-0 flex-row items-center gap-1 rounded-full border border-border-subtle bg-card px-2.5 active:opacity-70"
      >
        <SymbolView name="phone" size={12} tintColorClassName="accent-primary-text" />
        <Text textRole="caption" className="font-t3-semibold text-foreground">
          {gt({ context: "verb, open Coordinator voice call" })`Talk`}
        </Text>
      </Pressable>
    ) : null;
  const expandButton =
    activeThreadRef && onOpenFullscreenThread && !isOfflineRemote && !isUnavailableRemote ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Expand`}
        hitSlop={6}
        onPress={() => onOpenFullscreenThread(activeThreadRef)}
        className="size-7 shrink-0 items-center justify-center rounded-lg active:opacity-70"
      >
        <SymbolView
          name="arrow.up.left.and.arrow.down.right"
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
    ) : null;

  if (isWorkerThread) {
    return (
      <View
        className={
          props.isSplitPane
            ? "flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-3 py-1.5"
            : "flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-3 py-1"
        }
      >
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={coordinatorBackLabel}
            hitSlop={6}
            onPress={props.onReturnToCoordinator}
            className="shrink-0 flex-row items-center gap-1 rounded-full bg-primary px-2.5 py-1 active:opacity-80"
          >
            <SymbolView
              name="chevron.left"
              size={11}
              tintColorClassName="accent-primary-foreground"
            />
            <Text textRole="caption" className="font-t3-semibold text-primary-foreground">
              {coordinatorBackLabel}
            </Text>
          </Pressable>
          <Text
            textRole="label"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground"
          >
            {activeShell?.title ?? (props.remoteEntry?.record.title || gt`Worker thread`)}
          </Text>
          {isRemoteWorker && props.remoteEntry ? (
            <View
              className={
                isOfflineRemote
                  ? "shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5"
                  : "shrink-0 rounded-full bg-subtle px-1.5 py-0.5"
              }
            >
              <Text
                textRole="micro"
                numberOfLines={1}
                className={
                  isOfflineRemote
                    ? "font-t3-medium text-warning-foreground"
                    : "font-t3-medium text-foreground-muted"
                }
              >
                {isOfflineRemote
                  ? gt`${{ machine: props.remoteEntry.environmentLabel }} · Offline`
                  : props.remoteEntry.environmentLabel}
              </Text>
            </View>
          ) : null}
        </View>
        {expandButton}
      </View>
    );
  }

  if (isCoordinatorThread) {
    if (!props.isSplitPane) {
      return (
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-3">
          <CoordinatorThreadViewToggle
            variant="inline"
            mode={coordinatorViewMode}
            onChange={setCoordinatorViewMode}
          />
          {talkButton ? (
            <View className="shrink-0 flex-row items-center gap-1.5">
              {talkButton}
              {expandButton}
            </View>
          ) : (
            expandButton
          )}
        </View>
      );
    }

    return (
      <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-3 pt-1">
        <View className="min-w-0 shrink flex-row items-center gap-1.5 pb-0.5">
          <SymbolView name="robot" size={14} tintColorClassName="accent-foreground-muted" />
          <Text
            textRole="label"
            numberOfLines={1}
            className="min-w-0 shrink font-t3-semibold text-foreground"
          >
            {gt`Coordinator`}
          </Text>
        </View>
        <View className="shrink-0 flex-row items-center gap-2">
          <CoordinatorThreadViewToggle
            variant="inline"
            mode={coordinatorViewMode}
            onChange={setCoordinatorViewMode}
          />
          {talkButton}
          {expandButton}
        </View>
      </View>
    );
  }

  if (!props.isSplitPane) {
    return null;
  }

  return (
    <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-screen px-3 py-2">
      <View className="min-w-0 shrink flex-row items-center gap-1.5">
        <SymbolView name="robot" size={14} tintColorClassName="accent-foreground-muted" />
        <Text
          textRole="label"
          numberOfLines={1}
          className="min-w-0 shrink font-t3-semibold text-foreground"
        >
          {gt`Coordinator`}
        </Text>
      </View>
    </View>
  );
}

export function ProjectHubWorkspace(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null;
  readonly snapshot: ProjectHubSnapshot;
  readonly workerThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly threadEntries?: ReadonlyArray<ProjectHubThreadEntry>;
  readonly activeWorkerCount: number;
  readonly localEnvironmentLabel?: string | undefined;
  readonly remoteLaunchTargets?: ReadonlyArray<ProjectHubLaunchTarget> | undefined;
  readonly onStartLocalThread?: (() => void) | undefined;
  readonly onStartRemoteThread?: ((target: ProjectHubLaunchTarget) => void) | undefined;
  readonly deepLink?: ProjectHubDeepLinkParams | null;
  readonly hubSettingsOpen?: boolean | undefined;
  readonly onHubSettingsOpenChange?: ((open: boolean) => void) | undefined;
  readonly renderThreadPane: (ref: ScopedThreadRef, isVisible: boolean) => ReactNode;
  readonly onOpenFullscreenThread?: (ref: ScopedThreadRef) => void;
  readonly onOpenProjectSettings?: () => void;
  readonly onOpenCall?: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const splitPage = useSplitPage();
  const [splitOrder, setSplitOrder] = useProjectHubSplitOrder();
  const isSplitPane = splitPage.mode === "split";
  const coordinatorOnLeft = splitOrder === "coordinator-left";
  const hubPaneWidth = isSplitPane
    ? ((coordinatorOnLeft ? splitPage.trailingWidth : splitPage.leadingWidth) ??
      splitPage.contentWidth)
    : splitPage.contentWidth;
  const isLargeDynamicType = (splitPage.fontScale ?? 1) >= 1.5;
  const isWideSinglePane = !isSplitPane && splitPage.contentWidth >= 600 && !isLargeDynamicType;

  const currentDeepLinkSig = buildProjectHubDeepLinkSignature(props.deepLink);
  const [syncedDeepLinkSig, setSyncedDeepLinkSig] = useState(currentDeepLinkSig);
  const [viewState, setViewState] = useState(() =>
    createInitialProjectHubViewState({ deepLink: props.deepLink }),
  );
  const [boardState, setBoardState] = useState<ProjectHubBoardState>(() =>
    createInitialProjectHubBoardState(props.deepLink),
  );
  const [creatingCoordinator, setCreatingCoordinator] = useState(false);
  const [localHubSettingsOpen, setLocalHubSettingsOpen] = useState(false);
  const hubSettingsOpen = props.hubSettingsOpen ?? localHubSettingsOpen;
  const setHubSettingsOpen = (open: boolean) => {
    if (props.onHubSettingsOpenChange) {
      props.onHubSettingsOpenChange(open);
    } else {
      setLocalHubSettingsOpen(open);
    }
  };
  const [outboxCustomDrafts, setOutboxCustomDrafts] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());
  const [outboxDraftMessages, setOutboxDraftMessages] = useState<
    ReadonlyMap<string, ProjectOutboxMessage>
  >(() => new Map());

  const handleOutboxCustomDraftChange = (
    messageId: string,
    next: OutboxCustomReplyDraft | undefined,
    message?: ProjectOutboxMessage,
  ) => {
    setOutboxCustomDrafts((prev) => {
      if (next === undefined) {
        if (!prev.has(messageId)) return prev;
        const copy = new Map(prev);
        copy.delete(messageId);
        return copy;
      }
      const copy = new Map(prev);
      copy.set(messageId, next);
      return copy;
    });
    setOutboxDraftMessages((prev) => {
      if (next === undefined) {
        if (!prev.has(messageId)) return prev;
        const copy = new Map(prev);
        copy.delete(messageId);
        return copy;
      }
      if (message === undefined) return prev;
      const copy = new Map(prev);
      copy.set(messageId, message);
      return copy;
    });
  };

  const handleSyncRetainedDraftMessages = (messages: ReadonlyArray<ProjectOutboxMessage>) => {
    setOutboxDraftMessages((prev) => {
      if (prev.size === 0 || messages.length === 0) return prev;
      let changed = false;
      const copy = new Map(prev);
      for (const message of messages) {
        const existing = copy.get(message.id);
        if (existing !== undefined && existing !== message) {
          copy.set(message.id, message);
          changed = true;
        }
      }
      return changed ? copy : prev;
    });
  };

  if (syncedDeepLinkSig !== currentDeepLinkSig) {
    setSyncedDeepLinkSig(currentDeepLinkSig);
    setViewState((prev) => applyDeepLinkToViewState(prev, props.deepLink));
    setBoardState((prev) => applyDeepLinkToBoardState(prev, props.deepLink));
  }

  const canEnable = useAtomValue(
    serverEnvironment.projectHubEnable.permissionAtom(props.environmentId),
  );
  const canAcknowledgeVisit = useAtomValue(
    serverEnvironment.projectHubAcknowledgeVisit.permissionAtom(props.environmentId),
  );
  const enableHub = useAtomCommand(serverEnvironment.projectHubEnable, {
    reportFailure: false,
  });
  const acknowledgeVisit = useAtomCommand(serverEnvironment.projectHubAcknowledgeVisit, {
    reportFailure: false,
  });
  const visitKey = `${props.environmentId}:${props.projectId}`;
  const catchUpState = useSyncExternalStore(
    (listener) => subscribeProjectHubCatchUp(visitKey, listener),
    () => getProjectHubCatchUpState(visitKey),
    () => getProjectHubCatchUpState(visitKey),
  );
  const catchUpBrief = catchUpState.brief;
  const acknowledgedVisitKeyRef = useRef<string | null>(null);

  const [autoFocusedBriefAt, setAutoFocusedBriefAt] = useState<string | null>(
    () => catchUpState.autoFocusedGeneratedAt,
  );
  if (catchUpBrief !== null && autoFocusedBriefAt !== catchUpBrief.generatedAt) {
    setAutoFocusedBriefAt(catchUpBrief.generatedAt);
    if (props.deepLink?.tab === undefined) {
      setViewState((prev) => selectHubTab(prev, "inbox"));
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges Project Hub visit once per project session into shared store so Strict Mode / deep-link changes never drop the brief
  useEffect(() => {
    if (!canAcknowledgeVisit || props.snapshot.config?.enabled !== true) return;
    if (acknowledgedVisitKeyRef.current === visitKey) return;
    acknowledgedVisitKeyRef.current = visitKey;
    void acknowledgeProjectHubVisit(visitKey, async () => {
      const result = await acknowledgeVisit({
        environmentId: props.environmentId,
        input: { projectId: props.projectId },
      });
      if (result._tag !== "Success") {
        if (acknowledgedVisitKeyRef.current === visitKey) {
          acknowledgedVisitKeyRef.current = null;
        }
        return { ok: false };
      }
      return { ok: true, brief: result.value.brief };
    });
  }, [
    acknowledgeVisit,
    canAcknowledgeVisit,
    props.environmentId,
    props.projectId,
    props.snapshot.config?.enabled,
    visitKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the Catch-Up Brief as auto-focused in the shared client store so remounts do not hijack tab navigation
  useEffect(() => {
    if (catchUpBrief === null) return;
    if (catchUpState.autoFocusedGeneratedAt === catchUpBrief.generatedAt) return;
    markProjectHubCatchUpBriefAutoFocused(visitKey, catchUpBrief.generatedAt);
  }, [catchUpBrief, catchUpState.autoFocusedGeneratedAt, visitKey]);

  const handleDismissCatchUpBrief = () => {
    void dismissProjectHubCatchUpBrief(
      visitKey,
      canAcknowledgeVisit
        ? async () => {
            const result = await acknowledgeVisit({
              environmentId: props.environmentId,
              input: { projectId: props.projectId, dismissBrief: true },
            });
            return { ok: result._tag === "Success" };
          }
        : undefined,
    );
  };

  const coordinatorThreadId = props.snapshot.config?.coordinatorThreadId ?? null;
  const inspectedThread =
    viewState.inspectedThread ??
    (viewState.inspectedThreadId !== null
      ? scopeThreadRef(props.environmentId, viewState.inspectedThreadId)
      : null);
  const inspectedThreadKey =
    inspectedThread !== null
      ? scopedHubThreadKey(inspectedThread.environmentId, inspectedThread.threadId)
      : null;
  const isInspectingWorker = inspectedThread !== null;
  const activeThreadRef = resolveActiveProjectHubThreadRef(
    viewState,
    props.environmentId,
    coordinatorThreadId,
  );
  const remoteEntryByKey = new Map<string, Extract<ProjectHubThreadEntry, { kind: "remote" }>>();
  for (const entry of props.threadEntries ?? []) {
    if (entry.kind === "remote") {
      remoteEntryByKey.set(
        scopedHubThreadKey(entry.record.remoteEnvironmentId, entry.record.remoteThreadId),
        entry,
      );
    }
  }
  const activeRemoteEntry =
    activeThreadRef !== null && activeThreadRef.environmentId !== props.environmentId
      ? (remoteEntryByKey.get(
          scopedHubThreadKey(activeThreadRef.environmentId, activeThreadRef.threadId),
        ) ?? null)
      : null;

  const retainedOutboxDraftIds = new Set<string>();
  for (const [id, draft] of outboxCustomDrafts) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedOutboxDraftIds.add(id);
    }
  }
  const outboxWithRetainedDrafts: ReadonlyArray<ProjectOutboxMessage> = (() => {
    if (outboxDraftMessages.size === 0 || retainedOutboxDraftIds.size === 0) {
      return props.snapshot.outbox;
    }
    const snapshotIds = new Set(props.snapshot.outbox.map((item) => item.id));
    const extras: ProjectOutboxMessage[] = [];
    for (const id of retainedOutboxDraftIds) {
      if (snapshotIds.has(id)) continue;
      const retained = outboxDraftMessages.get(id);
      if (retained !== undefined) extras.push(retained);
    }
    return extras.length > 0 ? [...props.snapshot.outbox, ...extras] : props.snapshot.outbox;
  })();
  const outboxCounts = resolveProjectHubOutboxCounts(props.snapshot);
  const unreadOutboxCount = outboxCounts.unread;
  const urgentUnreadCount = outboxCounts.urgentUnread;
  const openOutboxQuestionCount = openOutboxQuestions(
    outboxWithRetainedDrafts,
    retainedOutboxDraftIds,
  ).length;
  const showCoordinatorOutbox = !(isSplitPane && viewState.activeTab === "inbox");

  const handleSelectThread = (ref: ScopedThreadRef) => {
    setViewState((prev) =>
      selectHubScopedThread(prev, ref, props.environmentId, coordinatorThreadId, splitPage.mode),
    );
  };

  const handleSelectLocalThread = (threadId: ThreadId) => {
    handleSelectThread(scopeThreadRef(props.environmentId, threadId));
  };

  const handleJumpToCoordinator = () => {
    setViewState((prev) => returnToCoordinatorThread(prev, splitPage.mode));
  };

  const handleSwapSplitPanes = () => {
    setSplitOrder(coordinatorOnLeft ? "hub-left" : "coordinator-left");
  };

  const handleOpenArtifact = (artifactId: string) => {
    setViewState((prev) => openArtifactInHub(prev, artifactId));
  };

  const handleOpenBoardStatus = (statusFilter: ProjectHubBoardStatusFilter) => {
    setBoardState((prev) => openBoardWithStatusFilter(prev, statusFilter));
    setViewState((prev) => selectHubTab(prev, "board"));
  };

  const handleOpenBoardTask = (taskId: string) => {
    setBoardState((prev) => ({
      ...openBoardWithStatusFilter(prev, "all"),
      focusedTaskId: taskId,
    }));
    setViewState((prev) => selectHubTab(prev, "board"));
  };

  const handleCreateCoordinator = async () => {
    if (!canEnable || creatingCoordinator) return;
    setCreatingCoordinator(true);
    const result = await enableHub({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        createCoordinatorThread: true,
      },
    });
    setCreatingCoordinator(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to create coordinator thread`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const tabOptions = PROJECT_HUB_MOBILE_TABS.map((tab) => ({
    value: tab.value,
    label: resolveMessage(tab.label),
    ...(tab.value === "inbox" && unreadOutboxCount > 0
      ? { badge: { count: unreadOutboxCount, urgent: urgentUnreadCount > 0 } }
      : {}),
  }));

  const compactPaneOptions: ReadonlyArray<{
    readonly value: ProjectHubCompactPane;
    readonly label: string;
  }> = [
    {
      value: "hub",
      label:
        unreadOutboxCount > 0
          ? gt({
              context: "Project Hub compact pane with unread count",
            })`Hub · ${{ count: unreadOutboxCount }}`
          : gt`Hub`,
    },
    {
      value: "thread",
      label:
        viewState.inspectedThreadId !== null
          ? gt`Worker`
          : openOutboxQuestionCount > 0
            ? gt({
                context: "Project Hub compact pane with unread count",
              })`Coordinator · ${{ count: openOutboxQuestionCount }}`
            : gt({ context: "Project Hub compact pane" })`Coordinator`,
    },
  ];

  const showThreadPane = isSplitPane || viewState.compactPane === "thread";
  const showHubPane = isSplitPane || viewState.compactPane === "hub";
  const showCoordinatorThread =
    showThreadPane && !isInspectingWorker && coordinatorThreadId !== null;
  const showWorkerThread = showThreadPane && isInspectingWorker;
  const [hasShownThreadPane, setHasShownThreadPane] = useState(showThreadPane);
  if (showThreadPane && !hasShownThreadPane) {
    setHasShownThreadPane(true);
  }
  const [hasShownCoordinatorThread, setHasShownCoordinatorThread] = useState(showCoordinatorThread);
  if (showCoordinatorThread && !hasShownCoordinatorThread) {
    setHasShownCoordinatorThread(true);
  }
  const [visiblePaneOwner] = useState(() => Symbol("ProjectHubWorkspace"));
  const previousPaneVisibilityRef = useRef({
    hub: showHubPane,
    thread: showThreadPane,
    inspectedThreadKey,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses native keyboard focus whenever a mounted pane hides off-layer or swaps thread so an invisible input cannot retain first responder
  useEffect(() => {
    const previous = previousPaneVisibilityRef.current;
    previousPaneVisibilityRef.current = {
      hub: showHubPane,
      thread: showThreadPane,
      inspectedThreadKey,
    };
    if (
      (previous.hub && !showHubPane) ||
      (previous.thread && !showThreadPane) ||
      (showThreadPane && previous.inspectedThreadKey !== inspectedThreadKey)
    ) {
      Keyboard.dismiss();
    }
  }, [showHubPane, showThreadPane, inspectedThreadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs the active visible Project Hub tab and pane to the external notification handler for foreground suppression.
  useEffect(() => {
    setVisibleProjectHubPane(visiblePaneOwner, {
      environmentId: String(props.environmentId),
      projectId: String(props.projectId),
      tab: viewState.activeTab,
      hubVisible: showHubPane,
    });
  }, [visiblePaneOwner, props.environmentId, props.projectId, viewState.activeTab, showHubPane]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clears visible Project Hub pane state from the external notification handler on workspace unmount.
  useEffect(() => {
    return () => {
      clearVisibleProjectHubPane(visiblePaneOwner);
    };
  }, [visiblePaneOwner]);

  // Keep both pane host slots in a single stable parent tree so fold/unfold resizes and compact
  // pane switches preserve mounted state. Defer the compact thread pane's first mount until shown
  // and hide inactive panes off-layer at full bounds instead of 0x0 so LegendList never
  // bootstraps or collapses rows to height 0 (which re-arms end-following and snaps to bottom).
  const hiddenCompactPaneStyle = {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: 0,
    zIndex: 0,
    overflow: "hidden",
  } as const;

  const threadPaneContent = hasShownThreadPane ? (
    <View className="flex-1 bg-screen">
      <ProjectHubThreadPaneHeader
        hubEnvironmentId={props.environmentId}
        activeThreadRef={activeThreadRef}
        remoteEntry={activeRemoteEntry}
        coordinatorThreadId={coordinatorThreadId}
        isSplitPane={isSplitPane}
        isWorkerThread={isInspectingWorker}
        unreadOutboxCount={openOutboxQuestionCount}
        onReturnToCoordinator={handleJumpToCoordinator}
        onOpenFullscreenThread={props.onOpenFullscreenThread}
        onOpenCall={props.onOpenCall}
      />
      {!isInspectingWorker && coordinatorThreadId !== null ? (
        showCoordinatorOutbox ? (
          <CoordinatorOutboxQuestions
            environmentId={props.environmentId}
            outbox={outboxWithRetainedDrafts}
            snapshot={props.snapshot}
            supportsCustomAnswer={props.snapshot.supportsOutboxCustomAnswer === true}
            supportsOptionlessReply={props.snapshot.supportsOutboxOptionlessReply === true}
            customDraftsById={outboxCustomDrafts}
            onCustomDraftChange={handleOutboxCustomDraftChange}
          />
        ) : openOutboxQuestionCount > 0 ? (
          <View className="flex-row items-center gap-1.5 border-b border-border-subtle bg-card px-3 py-2">
            <SymbolView
              name="questionmark.bubble"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              textRole="caption"
              numberOfLines={1}
              className="min-w-0 flex-1 text-foreground-muted"
            >
              {gt`${plural(
                { count: openOutboxQuestionCount },
                {
                  one: part`${{ count: openOutboxQuestionCount }} decision waiting · answer in Inbox`,
                  other: part`${{ count: openOutboxQuestionCount }} decisions waiting · answer in Inbox`,
                },
              )}`}
              {coordinatorOnLeft ? " →" : " ←"}
            </Text>
          </View>
        ) : null
      ) : null}
      <View className="min-h-0 flex-1 overflow-hidden" style={{ position: "relative" }}>
        {coordinatorThreadId !== null && hasShownCoordinatorThread ? (
          <View
            key={`coordinator:${coordinatorThreadId}`}
            pointerEvents={showCoordinatorThread ? "auto" : "none"}
            accessibilityElementsHidden={!showCoordinatorThread}
            importantForAccessibility={showCoordinatorThread ? "auto" : "no-hide-descendants"}
            style={
              showCoordinatorThread ? { flex: 1, minHeight: 0, zIndex: 1 } : hiddenCompactPaneStyle
            }
          >
            {props.renderThreadPane(
              scopeThreadRef(props.environmentId, coordinatorThreadId),
              showCoordinatorThread,
            )}
          </View>
        ) : null}
        {inspectedThread !== null ? (
          <View
            key={`worker:${inspectedThread.environmentId}:${inspectedThread.threadId}`}
            pointerEvents={showWorkerThread ? "auto" : "none"}
            accessibilityElementsHidden={!showWorkerThread}
            importantForAccessibility={showWorkerThread ? "auto" : "no-hide-descendants"}
            style={{ flex: 1, minHeight: 0, zIndex: 2 }}
          >
            {props.renderThreadPane(inspectedThread, showWorkerThread)}
          </View>
        ) : coordinatorThreadId === null ? (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`No coordinator thread yet`}
              detail={gt`Create a dedicated Coordinator thread to plan tasks, manage memory, and receive automatic worker updates.`}
              action={
                canEnable ? (
                  <Button
                    label={
                      creatingCoordinator
                        ? gt`Creating Coordinator…`
                        : gt`Create Coordinator Thread`
                    }
                    icon="robot"
                    tone="primary"
                    size="compact"
                    loading={creatingCoordinator}
                    disabled={creatingCoordinator}
                    onPress={() => void handleCreateCoordinator()}
                  />
                ) : undefined
              }
            />
          </View>
        ) : null}
      </View>
    </View>
  ) : null;

  const hubPaneContent = (
    <View className="flex-1 bg-screen">
      {isSplitPane ? (
        <View className="flex-row items-center gap-2 border-b border-border-subtle bg-screen px-3 pt-1">
          <View className="min-w-0 flex-1">
            <HubUnderlineTabBar
              options={tabOptions}
              selected={viewState.activeTab}
              onSelect={(tab) => setViewState((prev) => selectHubTab(prev, tab))}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Swap panes`}
            hitSlop={6}
            onPress={handleSwapSplitPanes}
            className="mb-1 size-8 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-card active:opacity-70"
          >
            <SymbolView
              name="arrow.left.arrow.right"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        </View>
      ) : null}
      {viewState.activeTab === "inbox" ? (
        <ProjectHubOverviewTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          project={props.project}
          snapshot={props.snapshot}
          workerThreads={props.workerThreads}
          activeWorkerCount={props.activeWorkerCount}
          paneWidth={hubPaneWidth}
          largeText={isLargeDynamicType}
          catchUpBrief={catchUpBrief}
          scrollsToTop={showHubPane}
          customDraftsById={outboxCustomDrafts}
          retainedDraftMessages={outboxDraftMessages}
          onCustomDraftChange={handleOutboxCustomDraftChange}
          onSyncRetainedDraftMessages={handleSyncRetainedDraftMessages}
          onDismissCatchUpBrief={handleDismissCatchUpBrief}
          onOpenHubSettings={() => setHubSettingsOpen(true)}
          onOpenProjectSettings={props.onOpenProjectSettings}
          onOpenThreads={() => setViewState((prev) => selectHubTab(prev, "threads"))}
          onOpenBoardStatus={handleOpenBoardStatus}
          onOpenBoardTask={handleOpenBoardTask}
          onOpenThread={handleSelectLocalThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "threads" ? (
        <ProjectHubThreadsTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          workerThreads={props.workerThreads ?? []}
          threadEntries={props.threadEntries}
          selectedThreadId={viewState.inspectedThreadId}
          selectedThread={inspectedThread}
          localEnvironmentLabel={props.localEnvironmentLabel}
          remoteLaunchTargets={props.remoteLaunchTargets}
          onStartLocalThread={props.onStartLocalThread}
          onStartRemoteThread={props.onStartRemoteThread}
          scrollsToTop={showHubPane}
          onSelectThread={handleSelectThread}
          onSwitchToOverview={() => setHubSettingsOpen(true)}
        />
      ) : viewState.activeTab === "board" ? (
        <ProjectHubBoardTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          boardState={boardState}
          scrollsToTop={showHubPane}
          onBoardStateChange={setBoardState}
          onSelectThread={handleSelectThread}
          onOpenArtifact={handleOpenArtifact}
        />
      ) : viewState.activeTab === "memory" ? (
        <ProjectHubMemoryTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          scrollsToTop={showHubPane}
          onOpenThread={handleSelectLocalThread}
        />
      ) : (
        <ProjectHubArtifactsTab
          environmentId={props.environmentId}
          projectId={props.projectId}
          snapshot={props.snapshot}
          requestedArtifactId={viewState.requestedArtifactId}
          requestedArtifactNonce={viewState.requestedArtifactNonce}
          scrollsToTop={showHubPane}
          onOpenThread={handleSelectLocalThread}
        />
      )}
    </View>
  );

  return (
    <View className="flex-1 bg-screen">
      {!isSplitPane ? (
        isWideSinglePane ? (
          <View className="flex-row items-center gap-3 border-b border-border-subtle bg-screen px-3 pt-1.5">
            {/* Native iOS UISegmentedControl reports no Yoga intrinsic width; reserve explicit bounds. */}
            <View
              className="shrink-0 pb-1.5"
              style={{
                width: Math.min(240, Math.max(196, Math.round(splitPage.contentWidth * 0.34))),
              }}
            >
              <SegmentedControl<ProjectHubCompactPane>
                options={compactPaneOptions}
                selected={viewState.compactPane}
                onSelect={(pane) => setViewState((prev) => selectCompactPane(prev, pane))}
                size="compact"
                role="tab"
              />
            </View>
            <View className="min-w-0 flex-1">
              <HubUnderlineTabBar
                options={tabOptions}
                selected={viewState.activeTab}
                onSelect={(tab) => setViewState((prev) => selectHubTab(prev, tab))}
              />
            </View>
          </View>
        ) : (
          <View
            className={
              showHubPane || (!isInspectingWorker && coordinatorThreadId === null)
                ? "border-b border-border-subtle bg-screen px-3 pt-1.5"
                : "bg-screen px-3 pt-1.5"
            }
          >
            <View
              className={
                showHubPane || isInspectingWorker || coordinatorThreadId !== null
                  ? "pb-1"
                  : "pb-1.5"
              }
            >
              <SegmentedControl<ProjectHubCompactPane>
                options={compactPaneOptions}
                selected={viewState.compactPane}
                onSelect={(pane) => setViewState((prev) => selectCompactPane(prev, pane))}
                size="compact"
                role="tab"
              />
            </View>
            {showHubPane ? (
              <HubUnderlineTabBar
                options={tabOptions}
                selected={viewState.activeTab}
                onSelect={(tab) => setViewState((prev) => selectHubTab(prev, tab))}
              />
            ) : null}
          </View>
        )
      ) : null}

      <View
        className="flex-1 bg-screen"
        style={{
          position: "relative",
          flexDirection: isSplitPane ? (coordinatorOnLeft ? "row" : "row-reverse") : "column",
          paddingLeft: isSplitPane ? splitPage.horizontalSafeInsetLeft : 0,
          paddingRight: isSplitPane ? splitPage.horizontalSafeInsetRight : 0,
        }}
      >
        <View
          pointerEvents={showThreadPane ? "auto" : "none"}
          accessibilityElementsHidden={!showThreadPane}
          importantForAccessibility={showThreadPane ? "auto" : "no-hide-descendants"}
          style={
            isSplitPane
              ? coordinatorOnLeft
                ? { width: splitPage.leadingWidth ?? undefined, minWidth: 0 }
                : { flex: 1, minWidth: 0 }
              : showThreadPane
                ? { flex: 1, minWidth: 0, zIndex: 1 }
                : hiddenCompactPaneStyle
          }
        >
          {threadPaneContent}
        </View>

        <View
          pointerEvents="none"
          className="items-center justify-center bg-screen"
          style={
            isSplitPane
              ? { width: splitPage.gap }
              : { display: "none", width: 0, height: 0, overflow: "hidden" }
          }
        >
          <View className="w-px flex-1 bg-border-subtle" />
        </View>

        <View
          pointerEvents={showHubPane ? "auto" : "none"}
          accessibilityElementsHidden={!showHubPane}
          importantForAccessibility={showHubPane ? "auto" : "no-hide-descendants"}
          style={
            isSplitPane
              ? coordinatorOnLeft
                ? { flex: 1, minWidth: 0 }
                : { width: splitPage.leadingWidth ?? undefined, minWidth: 0 }
              : showHubPane
                ? { flex: 1, minWidth: 0, zIndex: 1 }
                : hiddenCompactPaneStyle
          }
        >
          {hubPaneContent}
        </View>
      </View>

      <ProjectHubSettingsSheet
        open={hubSettingsOpen}
        onClose={() => setHubSettingsOpen(false)}
        environmentId={props.environmentId}
        projectId={props.projectId}
        project={props.project}
        snapshot={props.snapshot}
        onOpenThread={handleSelectLocalThread}
        onOpenProjectSettings={props.onOpenProjectSettings}
      />
    </View>
  );
}

export function ProjectHubUnsupportedState() {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center bg-screen px-6">
      <EmptyState
        title={gt`Project Hub is not available on this environment`}
        detail={gt`This server does not advertise Project Hub support. Upgrade it to a build with Project Hub enabled to use this workspace.`}
      />
    </View>
  );
}
