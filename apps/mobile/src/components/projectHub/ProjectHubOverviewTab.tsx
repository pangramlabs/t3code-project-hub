import { useAtomValue } from "@effect/atom-react";
import {
  buildOutboxSnapshotSignature,
  compareOutboxMessagesDesc,
  findReviewCappedTaskForOutboxMessage,
  isLongOutboxBody,
  isProjectHubOutboxFilterTruncated,
  matchesProjectHubOutboxFilter,
  mergePagedOutboxMessages,
  openOutboxQuestions,
  overlayLocalOutboxUpdates,
  PROJECT_HUB_OUTBOX_PAGE_LIMIT,
  refreshPagedOutboxWindow,
  resolveProjectHubOutboxCounts,
  selectInMotionTasks,
  selectNextScheduledTimer,
  selectRecentlyHandledOutbox,
  summarizeOutboxBodyPreview,
  type OutboxCustomReplyDraft,
  type ProjectHubOutboxFilter,
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  boardTaskDisplayStatus,
  computeNextAttentionTransitionMs,
  evaluateAttentionSuppression,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCatchUpBrief,
  type ProjectHubSnapshot,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { Sheet } from "../ui/Sheet";
import { OutboxQuestionChoices, OutboxScrollView } from "./OutboxQuestion";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";
import type { ProjectHubBoardStatusFilter } from "./projectHubLayout";
import { formatHubTimestamp, outboxLevelTone, taskStatusDotClassName } from "./projectHubUtils";

const isSafeHttpUrl = (url: string | null | undefined): url is string => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

const formatPrLinkLabel = (url: string): string => {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return match ? `PR #${match[1]}` : "PR";
};

const EMPTY_OUTBOX_DRAFTS: ReadonlyMap<string, OutboxCustomReplyDraft> = new Map();

export function ProjectHubOverviewTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly project?: EnvironmentProject | null | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly workerThreads?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  readonly activeWorkerCount?: number | undefined;
  readonly paneWidth?: number | undefined;
  readonly largeText?: boolean | undefined;
  readonly catchUpBrief?: ProjectHubCatchUpBrief | null | undefined;
  readonly scrollsToTop?: boolean;
  readonly customDraftsById?: ReadonlyMap<string, OutboxCustomReplyDraft> | undefined;
  readonly retainedDraftMessages?: ReadonlyMap<string, ProjectOutboxMessage> | undefined;
  readonly onCustomDraftChange?:
    | ((
        messageId: string,
        next: OutboxCustomReplyDraft | undefined,
        message?: ProjectOutboxMessage,
      ) => void)
    | undefined;
  readonly onSyncRetainedDraftMessages?:
    | ((messages: ReadonlyArray<ProjectOutboxMessage>) => void)
    | undefined;
  readonly onDismissCatchUpBrief?: (() => void) | undefined;
  readonly onOpenHubSettings?: (() => void) | undefined;
  readonly onOpenProjectSettings?: (() => void) | undefined;
  readonly onOpenThreads?: (() => void) | undefined;
  readonly onOpenBoardStatus?: ((statusFilter: ProjectHubBoardStatusFilter) => void) | undefined;
  readonly onOpenBoardTask?: ((taskId: string) => void) | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { snapshot, environmentId, projectId } = props;
  const config = snapshot.config;
  const serverAttention: ProjectHubAttentionPolicy = config?.attentionPolicy ?? {
    mode: "balanced",
    digestIntervalMinutes: 60,
  };

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canMarkOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxMarkRead.permissionAtom(environmentId),
  );
  const canMarkAllOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxMarkAllRead.permissionAtom(environmentId),
  );
  const canDismissOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(serverEnvironment.projectHubGrantReviewRound.permissionAtom(environmentId)) &&
    snapshot.supportsReviewRoundGrant === true;

  const [savingAttention, setSavingAttention] = useState(false);
  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [localSettingsOpen, setLocalSettingsOpen] = useState(false);
  const [showAllOutbox, setShowAllOutbox] = useState(false);
  const [outboxHistoryRetryNonce, setOutboxHistoryRetryNonce] = useState(0);
  const [pagedOutbox, setPagedOutbox] = useState<{
    readonly scopeKey: string;
    readonly requestKey: string;
    readonly syncedSnapshotSignature: string;
    readonly loadedPages: number;
    readonly messages: ReadonlyArray<ProjectOutboxMessage> | null;
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalCount: number | null;
    readonly error: string | null;
  } | null>(null);
  const [loadingOlderOutbox, setLoadingOlderOutbox] = useState(false);
  const [loadOlderOutboxError, setLoadOlderOutboxError] = useState<string | null>(null);
  const loadOlderOutboxSeqRef = useRef(0);
  const reconcileOutboxSeqRef = useRef(0);
  const outboxMutationSeqRef = useRef(0);
  const localOutboxUpdatesRef = useRef(
    new Map<string, { readonly message: ProjectOutboxMessage; readonly seq: number }>(),
  );
  const activeOutboxScopeRef = useRef<string>("");
  const fetchedOutboxRequestKeyRef = useRef<string | null>(null);
  const reconciledOutboxKeyRef = useRef<string | null>(null);
  const reconciledOutboxSnapshotRef = useRef<ProjectHubSnapshot | null>(null);
  const [busyOutboxId, setBusyOutboxId] = useState<string | null>(null);
  const [busyGrantTaskIds, setBusyGrantTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [expandedOutboxIds, setExpandedOutboxIds] = useState<ReadonlySet<string>>(() => new Set());
  const [readingOutboxId, setReadingOutboxId] = useState<string | null>(null);
  const [localCustomDraftsById, setLocalCustomDraftsById] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());

  const customDraftsById =
    props.onCustomDraftChange !== undefined
      ? (props.customDraftsById ?? EMPTY_OUTBOX_DRAFTS)
      : localCustomDraftsById;

  const setCustomDraft = (
    messageId: string,
    next: OutboxCustomReplyDraft | undefined,
    message?: ProjectOutboxMessage,
  ) => {
    if (props.onCustomDraftChange !== undefined) {
      props.onCustomDraftChange(messageId, next, message);
      return;
    }
    setLocalCustomDraftsById((prev) => {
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
  };

  const syncRetainedDraftMessages = useEffectEvent(
    (messages: ReadonlyArray<ProjectOutboxMessage>) => {
      props.onSyncRetainedDraftMessages?.(messages);
    },
  );

  const retainedDraftMessageIds = new Set<string>();
  for (const [id, draft] of customDraftsById) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedDraftMessageIds.add(id);
    }
  }

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig, {
    reportFailure: false,
  });
  const listOutbox = useAtomCommand(serverEnvironment.projectHubOutboxList, {
    reportFailure: false,
  });
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead, {
    reportFailure: false,
  });
  const markAllOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkAllRead, {
    reportFailure: false,
  });
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss, {
    reportFailure: false,
  });
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
  useEffect(() => {
    const nowMs = Date.now();
    const stateStatus = evaluateAttentionSuppression(
      policyNowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    const liveStatus = evaluateAttentionSuppression(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (
      stateStatus.suppressed !== liveStatus.suppressed ||
      stateStatus.activeReason !== liveStatus.activeReason ||
      stateStatus.paused !== liveStatus.paused ||
      stateStatus.pausedReason !== liveStatus.pausedReason ||
      stateStatus.inQuietHoursWindow !== liveStatus.inQuietHoursWindow
    ) {
      const immediateId = setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );
  const catchUpBrief = props.catchUpBrief ?? null;
  const catchUpBriefHasItems =
    catchUpBrief !== null &&
    (catchUpBrief.completedTasksTotal > 0 ||
      catchUpBrief.blockedOrFailedTasksTotal > 0 ||
      catchUpBrief.unreadOutboxTotal > 0 ||
      catchUpBrief.recentDecisionsAndReviewsTotal > 0 ||
      catchUpBrief.mergedPullRequestsTotal > 0);

  const outboxFilter: ProjectHubOutboxFilter = showAllOutbox ? "all" : "unread";
  const outboxCounts = resolveProjectHubOutboxCounts(snapshot);
  const unreadOutboxCount = outboxCounts.unread;
  const urgentUnreadCount = outboxCounts.urgentUnread;
  const snapshotFilteredOutbox = snapshot.outbox.filter((item) =>
    matchesProjectHubOutboxFilter(item, outboxFilter),
  );
  const outboxScopeKey = JSON.stringify([environmentId, projectId, outboxFilter]);
  const outboxSnapshotSignature = buildOutboxSnapshotSignature(snapshot);
  const outboxSnapshotSignatureRef = useRef(outboxSnapshotSignature);
  const outboxNeedsPagedHistory = isProjectHubOutboxFilterTruncated(snapshot, outboxFilter);
  const activeOutboxRequestKey = outboxNeedsPagedHistory
    ? JSON.stringify([outboxScopeKey, outboxHistoryRetryNonce])
    : null;

  const [trackedOutboxScopeKey, setTrackedOutboxScopeKey] = useState(outboxScopeKey);
  let matchingPagedOutbox =
    pagedOutbox !== null && pagedOutbox.scopeKey === outboxScopeKey ? pagedOutbox : null;
  let mergedPagedOutbox: ReturnType<typeof mergePagedOutboxMessages> | null = null;
  if (trackedOutboxScopeKey !== outboxScopeKey) {
    setTrackedOutboxScopeKey(outboxScopeKey);
    matchingPagedOutbox = null;
    if (pagedOutbox !== null) {
      setPagedOutbox(null);
    }
    if (loadingOlderOutbox) {
      setLoadingOlderOutbox(false);
    }
    if (loadOlderOutboxError !== null) {
      setLoadOlderOutboxError(null);
    }
  } else if (activeOutboxRequestKey === null && matchingPagedOutbox !== null) {
    matchingPagedOutbox = null;
    setPagedOutbox(null);
    if (loadingOlderOutbox) {
      setLoadingOlderOutbox(false);
    }
    if (loadOlderOutboxError !== null) {
      setLoadOlderOutboxError(null);
    }
  } else if (matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null) {
    const merged = mergePagedOutboxMessages({
      pagedMessages: matchingPagedOutbox.messages,
      snapshotMessages: snapshot.outbox,
      filter: outboxFilter,
      hasMore: matchingPagedOutbox.hasMore,
    });
    mergedPagedOutbox = merged;
    if (merged.changed) {
      setPagedOutbox({
        ...matchingPagedOutbox,
        messages: merged.messages,
        totalCount:
          matchingPagedOutbox.totalCount === null
            ? null
            : Math.max(
                merged.messages.length,
                matchingPagedOutbox.totalCount + merged.addedCount - merged.removedCount,
              ),
      });
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks the latest Outbox snapshot signature for in-flight initial page fetches without cancelling them.
  useEffect(() => {
    outboxSnapshotSignatureRef.current = outboxSnapshotSignature;
  }, [outboxSnapshotSignature]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidates in-flight Outbox pagination/reconciliation requests on scope change or unmount.
  useEffect(() => {
    activeOutboxScopeRef.current = outboxScopeKey;
    localOutboxUpdatesRef.current.clear();
    reconciledOutboxKeyRef.current = null;
    reconciledOutboxSnapshotRef.current = null;
    return () => {
      loadOlderOutboxSeqRef.current += 1;
      reconcileOutboxSeqRef.current += 1;
    };
  }, [outboxScopeKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches the first cursor-paginated Outbox page once per truncated scope/retry key when server outboxCounts exceed the bounded snapshot slice.
  useEffect(() => {
    if (activeOutboxRequestKey === null) {
      fetchedOutboxRequestKeyRef.current = null;
      return;
    }
    if (fetchedOutboxRequestKeyRef.current === activeOutboxRequestKey) return;
    fetchedOutboxRequestKeyRef.current = activeOutboxRequestKey;
    let cancelled = false;
    let settled = false;
    const scopeKey = outboxScopeKey;
    const requestKey = activeOutboxRequestKey;
    const snapshotSigAtStart = outboxSnapshotSignatureRef.current;
    const mutationSeqAtStart = outboxMutationSeqRef.current;

    void (async () => {
      const result = await listOutbox({
        environmentId,
        input: {
          projectId,
          ...(outboxFilter === "unread" ? { unreadOnly: true } : {}),
          limit: PROJECT_HUB_OUTBOX_PAGE_LIMIT,
        },
      });
      if (cancelled) return;
      settled = true;
      if (result._tag === "Success") {
        const newerLocalUpdates: Array<ProjectOutboxMessage> = [];
        for (const [id, entry] of localOutboxUpdatesRef.current) {
          if (entry.seq > mutationSeqAtStart) {
            newerLocalUpdates.push(entry.message);
          } else {
            localOutboxUpdatesRef.current.delete(id);
          }
        }
        const overlaid = overlayLocalOutboxUpdates({
          messages: result.value.messages,
          localUpdates: newerLocalUpdates,
          filter: outboxFilter,
        });
        syncRetainedDraftMessages(overlaid.messages);
        setPagedOutbox({
          scopeKey,
          requestKey,
          syncedSnapshotSignature: snapshotSigAtStart,
          loadedPages: 1,
          messages: overlaid.messages,
          nextCursor: result.value.nextCursor,
          hasMore: result.value.hasMore,
          totalCount: Math.max(
            overlaid.messages.length,
            result.value.totalCount - overlaid.removedCount,
          ),
          error: null,
        });
      } else {
        setPagedOutbox({
          scopeKey,
          requestKey,
          syncedSnapshotSignature: snapshotSigAtStart,
          loadedPages: 0,
          messages: null,
          nextCursor: null,
          hasMore: false,
          totalCount: null,
          error: formatEnvironmentQueryError(result.cause, resolveMessage),
        });
      }
    })();

    return () => {
      cancelled = true;
      if (!settled && fetchedOutboxRequestKeyRef.current === requestKey) {
        fetchedOutboxRequestKeyRef.current = null;
      }
    };
  }, [
    resolveMessage,
    listOutbox,
    environmentId,
    projectId,
    outboxFilter,
    outboxScopeKey,
    activeOutboxRequestKey,
  ]);

  const outboxLoadedCount = mergedPagedOutbox?.messages.length ?? 0;
  const outboxLoadedPages = matchingPagedOutbox?.loadedPages ?? 1;
  const needsOutboxReconcile =
    activeOutboxRequestKey !== null &&
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.requestKey === activeOutboxRequestKey &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.syncedSnapshotSignature !== outboxSnapshotSignature &&
    !loadingOlderOutbox;
  const activeOutboxReconcileKey = needsOutboxReconcile
    ? JSON.stringify([activeOutboxRequestKey, outboxSnapshotSignature])
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconciles loaded paged Outbox rows with the server whenever Outbox snapshot counts/rows change so cross-device updates outside the bounded snapshot window never stay stale.
  useEffect(() => {
    if (activeOutboxReconcileKey === null || activeOutboxRequestKey === null) {
      return;
    }
    if (
      reconciledOutboxKeyRef.current === activeOutboxReconcileKey &&
      reconciledOutboxSnapshotRef.current === snapshot
    ) {
      return;
    }
    reconciledOutboxKeyRef.current = activeOutboxReconcileKey;
    reconciledOutboxSnapshotRef.current = snapshot;
    const seq = reconcileOutboxSeqRef.current + 1;
    reconcileOutboxSeqRef.current = seq;
    let cancelled = false;
    let settled = false;
    const scopeKey = outboxScopeKey;
    const requestKey = activeOutboxRequestKey;
    const targetSnapshotSignature = outboxSnapshotSignature;
    const reconcileKey = activeOutboxReconcileKey;
    const mutationSeqAtStart = outboxMutationSeqRef.current;

    void (async () => {
      const refreshed = await refreshPagedOutboxWindow({
        loadedCount: outboxLoadedCount,
        loadedPages: outboxLoadedPages,
        fetchPage: ({ cursor, limit }) =>
          listOutbox({
            environmentId,
            input: {
              projectId,
              ...(outboxFilter === "unread" ? { unreadOnly: true } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              limit,
            },
          }),
        isCancelled: () =>
          cancelled ||
          reconcileOutboxSeqRef.current !== seq ||
          activeOutboxScopeRef.current !== scopeKey,
      });
      if (
        refreshed._tag === "Cancelled" ||
        cancelled ||
        reconcileOutboxSeqRef.current !== seq ||
        activeOutboxScopeRef.current !== scopeKey
      ) {
        return;
      }
      settled = true;
      if (refreshed._tag === "Success") {
        const newerLocalUpdates: Array<ProjectOutboxMessage> = [];
        for (const [id, entry] of localOutboxUpdatesRef.current) {
          if (entry.seq > mutationSeqAtStart) {
            newerLocalUpdates.push(entry.message);
          } else {
            localOutboxUpdatesRef.current.delete(id);
          }
        }
        const overlaid = overlayLocalOutboxUpdates({
          messages: refreshed.messages,
          localUpdates: newerLocalUpdates,
          filter: outboxFilter,
        });
        syncRetainedDraftMessages(overlaid.messages);
        setPagedOutbox((prev) => {
          if (prev === null || prev.scopeKey !== scopeKey || prev.requestKey !== requestKey) {
            return prev;
          }
          return {
            ...prev,
            syncedSnapshotSignature: targetSnapshotSignature,
            loadedPages: Math.max(1, refreshed.pagesFetched),
            messages: overlaid.messages,
            nextCursor: refreshed.nextCursor,
            hasMore: refreshed.hasMore,
            totalCount: Math.max(
              overlaid.messages.length,
              refreshed.totalCount - overlaid.removedCount,
            ),
            error: null,
          };
        });
      }
    })();

    return () => {
      cancelled = true;
      if (!settled && reconciledOutboxKeyRef.current === reconcileKey) {
        reconciledOutboxKeyRef.current = null;
        reconciledOutboxSnapshotRef.current = null;
      }
    };
  }, [
    listOutbox,
    environmentId,
    projectId,
    outboxFilter,
    outboxScopeKey,
    activeOutboxRequestKey,
    outboxSnapshotSignature,
    activeOutboxReconcileKey,
    outboxLoadedCount,
    outboxLoadedPages,
    snapshot,
  ]);

  const baseVisibleOutbox =
    mergedPagedOutbox !== null ? mergedPagedOutbox.messages : snapshotFilteredOutbox;
  // Unanswered decisions (even if marked read) and active custom-reply drafts (including older
  // paged rows) stay visible in Inbox so split mode and tab switches never drop them.
  const requiredOutboxPool: ReadonlyArray<ProjectOutboxMessage> = (() => {
    if (!props.retainedDraftMessages || props.retainedDraftMessages.size === 0) {
      return snapshot.outbox;
    }
    const snapshotIds = new Set(snapshot.outbox.map((item) => item.id));
    const extras: ProjectOutboxMessage[] = [];
    for (const id of retainedDraftMessageIds) {
      if (snapshotIds.has(id)) continue;
      const retained = props.retainedDraftMessages.get(id);
      if (retained !== undefined) extras.push(retained);
    }
    return extras.length > 0 ? [...snapshot.outbox, ...extras] : snapshot.outbox;
  })();
  const requiredOpenQuestions = openOutboxQuestions(requiredOutboxPool, retainedDraftMessageIds);
  const retainedDraftItems =
    retainedDraftMessageIds.size > 0
      ? requiredOutboxPool.filter((item) => retainedDraftMessageIds.has(item.id))
      : [];
  const visibleOutbox = (() => {
    if (requiredOpenQuestions.length === 0 && retainedDraftItems.length === 0) {
      return baseVisibleOutbox;
    }
    const byId = new Map<string, ProjectOutboxMessage>();
    for (const item of baseVisibleOutbox) {
      byId.set(item.id, item);
    }
    let added = false;
    for (const question of [...requiredOpenQuestions, ...retainedDraftItems]) {
      if (!byId.has(question.id)) {
        byId.set(question.id, question);
        added = true;
      }
    }
    return added ? [...byId.values()].sort(compareOutboxMessagesDesc) : baseVisibleOutbox;
  })();
  const outboxNextCursor =
    matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null
      ? matchingPagedOutbox.nextCursor
      : null;
  const outboxHasMore =
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.hasMore &&
    outboxNextCursor !== null;
  const outboxTotalCount = showAllOutbox
    ? snapshot.outboxCounts !== undefined
      ? Math.max(visibleOutbox.length, outboxCounts.total)
      : matchingPagedOutbox?.totalCount != null
        ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
        : visibleOutbox.length
    : snapshot.outboxCounts !== undefined
      ? Math.max(visibleOutbox.length, outboxCounts.unread)
      : matchingPagedOutbox?.totalCount != null
        ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
        : visibleOutbox.length;
  const outboxHistoryError =
    activeOutboxRequestKey !== null &&
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.requestKey === activeOutboxRequestKey
      ? matchingPagedOutbox.error
      : null;
  const outboxHistoryLoading =
    activeOutboxRequestKey !== null &&
    (matchingPagedOutbox === null || matchingPagedOutbox.requestKey !== activeOutboxRequestKey);
  const isNarrowInboxHeader =
    (props.paneWidth !== undefined && props.paneWidth < 380) || props.largeText === true;
  const showCaughtUpPulse =
    !showAllOutbox &&
    visibleOutbox.length === 0 &&
    !outboxHistoryLoading &&
    outboxHistoryError === null;
  const inMotionTasks = showCaughtUpPulse ? selectInMotionTasks(snapshot.tasks) : [];
  const nextScheduledTimer = showCaughtUpPulse ? selectNextScheduledTimer(snapshot.timers) : null;
  const recentlyHandledOutbox = showCaughtUpPulse
    ? selectRecentlyHandledOutbox(snapshot.outbox)
    : [];
  const hasInMotionSection = inMotionTasks.length > 0 || nextScheduledTimer !== null;

  const openHubSettings = () => {
    if (props.onOpenHubSettings) {
      props.onOpenHubSettings();
    } else {
      setLocalSettingsOpen(true);
    }
  };

  const handleSaveAttentionPolicy = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
  ): Promise<boolean> => {
    if (!config || !canUpdateConfig) return false;
    setSavingAttention(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        attentionPolicy: policyPatch,
      },
    });
    setSavingAttention(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to update attention policy`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
      return false;
    }
    return true;
  };

  const handleResumeSuppression = async () => {
    if (!config) return;
    await handleSaveAttentionPolicy({ dndPausedUntil: null });
  };

  const applyOutboxMessageUpdate = (updated: ProjectOutboxMessage) => {
    outboxMutationSeqRef.current += 1;
    localOutboxUpdatesRef.current.set(updated.id, {
      message: updated,
      seq: outboxMutationSeqRef.current,
    });
    syncRetainedDraftMessages([updated]);
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== outboxScopeKey || prev.messages === null) return prev;
      const keepUpdated =
        matchesProjectHubOutboxFilter(updated, outboxFilter) ||
        retainedDraftMessageIds.has(updated.id) ||
        openOutboxQuestions([updated], retainedDraftMessageIds).length > 0;
      const nextMessages = keepUpdated
        ? prev.messages.map((item) => (item.id === updated.id ? updated : item))
        : prev.messages.filter((item) => item.id !== updated.id);
      const removed = nextMessages.length < prev.messages.length ? 1 : 0;
      return {
        ...prev,
        messages: nextMessages,
        totalCount:
          prev.totalCount === null
            ? null
            : Math.max(nextMessages.length, prev.totalCount - removed),
      };
    });
  };

  const handleLoadOlderOutbox = async () => {
    if (outboxNextCursor === null || loadingOlderOutbox) return;
    const seq = loadOlderOutboxSeqRef.current + 1;
    loadOlderOutboxSeqRef.current = seq;
    reconcileOutboxSeqRef.current += 1;
    reconciledOutboxKeyRef.current = null;
    reconciledOutboxSnapshotRef.current = null;
    const targetScopeKey = outboxScopeKey;
    const targetFilter = outboxFilter;

    setLoadingOlderOutbox(true);
    setLoadOlderOutboxError(null);
    const result = await listOutbox({
      environmentId,
      input: {
        projectId,
        ...(targetFilter === "unread" ? { unreadOnly: true } : {}),
        cursor: outboxNextCursor,
        limit: PROJECT_HUB_OUTBOX_PAGE_LIMIT,
      },
    });
    if (loadOlderOutboxSeqRef.current !== seq) return;
    setLoadingOlderOutbox(false);
    if (result._tag !== "Success") {
      setLoadOlderOutboxError(formatEnvironmentQueryError(result.cause, resolveMessage));
      return;
    }
    syncRetainedDraftMessages(result.value.messages);
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== targetScopeKey) return prev;
      const byId = new Map<string, ProjectOutboxMessage>();
      for (const item of prev.messages ?? []) {
        byId.set(item.id, item);
      }
      for (const item of result.value.messages) {
        if (!byId.has(item.id)) {
          byId.set(item.id, item);
        }
      }
      const nextMessages = [...byId.values()].sort(compareOutboxMessagesDesc);
      return {
        ...prev,
        loadedPages: prev.loadedPages + 1,
        messages: nextMessages,
        nextCursor: result.value.nextCursor,
        hasMore: result.value.hasMore,
        totalCount: Math.max(nextMessages.length, result.value.totalCount),
        error: null,
      };
    });
  };

  const handleMarkRead = async (messageId: string) => {
    if (!canMarkOutbox) return;
    setBusyOutboxId(messageId);
    const result = await markOutboxRead({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
    } else {
      Dialog.alert(
        gt`Could not mark message as read`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleMarkAllRead = async () => {
    if (!canMarkAllOutbox || markingAllRead || unreadOutboxCount === 0) return;
    setMarkingAllRead(true);
    const result = await markAllOutboxRead({
      environmentId,
      input: { projectId },
    });
    setMarkingAllRead(false);
    if (result._tag === "Success") {
      const readAt = new Date().toISOString();
      outboxMutationSeqRef.current += 1;
      const mutationSeq = outboxMutationSeqRef.current;
      const updatedItems: ProjectOutboxMessage[] = [];
      for (const item of visibleOutbox) {
        if (item.status === "delivered" && item.level !== "silent") {
          const updated = { ...item, status: "read" as const, readAt };
          localOutboxUpdatesRef.current.set(item.id, {
            message: updated,
            seq: mutationSeq,
          });
          updatedItems.push(updated);
        }
      }
      if (updatedItems.length > 0) {
        syncRetainedDraftMessages(updatedItems);
      }
      setPagedOutbox((prev) => {
        if (prev === null || prev.scopeKey !== outboxScopeKey || prev.messages === null) {
          return prev;
        }
        if (outboxFilter === "unread") {
          const kept = prev.messages
            .map((item) =>
              item.status === "delivered" && item.level !== "silent"
                ? { ...item, status: "read" as const, readAt }
                : item,
            )
            .filter(
              (item) =>
                retainedDraftMessageIds.has(item.id) ||
                openOutboxQuestions([item], retainedDraftMessageIds).length > 0,
            );
          return {
            ...prev,
            messages: kept,
            nextCursor: null,
            hasMore: false,
            totalCount: kept.length,
          };
        }
        return {
          ...prev,
          messages: prev.messages.map((item) =>
            item.status === "delivered" && item.level !== "silent"
              ? { ...item, status: "read" as const, readAt }
              : item,
          ),
        };
      });
    } else {
      Dialog.alert(
        gt`Could not mark messages as read`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleDismiss = async (messageId: string) => {
    if (!canDismissOutbox) return;
    setBusyOutboxId(messageId);
    const result = await dismissOutbox({
      environmentId,
      input: { projectId, messageId },
    });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
      setCustomDraft(messageId, undefined);
      if (readingOutboxId === messageId) {
        setReadingOutboxId(null);
      }
    } else {
      Dialog.alert(
        gt`Could not dismiss message`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleGrantReviewRound = async (taskId: string) => {
    if (!canGrantReviewRound || busyGrantTaskIds.has(taskId)) return;
    setBusyGrantTaskIds((prev) => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
    const result = await grantReviewRound({
      environmentId,
      input: { projectId, taskId, rounds: 1 },
    }).finally(() => {
      setBusyGrantTaskIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    });
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Failed to grant review round`,
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const renderGrantReviewRoundChip = (message: ProjectOutboxMessage) => {
    if (!canGrantReviewRound) return null;
    const cappedTask = findReviewCappedTaskForOutboxMessage(message, snapshot);
    if (cappedTask === null) return null;
    const isGranting = busyGrantTaskIds.has(cappedTask.task.id);
    return (
      <Chip
        label={
          isGranting
            ? gt`Granting…`
            : gt({ context: "grant extra review round on outbox card" })`+1 review round`
        }
        icon="plus"
        size="small"
        disabled={isGranting}
        onPress={() => void handleGrantReviewRound(cappedTask.task.id)}
      />
    );
  };

  const toggleOutboxExpanded = (messageId: string) => {
    setExpandedOutboxIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const readingOutboxMessage =
    readingOutboxId === null
      ? null
      : (visibleOutbox.find((item) => item.id === readingOutboxId) ??
        snapshot.outbox.find((item) => item.id === readingOutboxId) ??
        null);

  return (
    <OutboxScrollView
      enabled={customDraftsById.size > 0 && readingOutboxMessage === null}
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-3 py-4 pb-10"
      scrollsToTop={props.scrollsToTop ?? true}
    >
      {catchUpBrief !== null ? (
        <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <SymbolView name="moon" size={16} tintColorClassName="accent-foreground" />
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                <T>Catch-Up Brief</T>
              </Text>
            </View>
            {suppression.paused ? (
              <StatusPill
                label={gt`Paused for session`}
                pillClassName="bg-update"
                textClassName="text-update-foreground"
                size="compact"
              />
            ) : null}
          </View>

          <Text textRole="caption" className="text-foreground-muted">
            <T>
              Activity since <Var>{formatHubTimestamp(catchUpBrief.since, resolveMessage)}</Var>
            </T>
          </Text>

          {!catchUpBriefHasItems ? (
            <Text textRole="footnote" className="text-foreground-muted">
              <T>All quiet since your last visit.</T>
            </Text>
          ) : (
            <View className="gap-2">
              {catchUpBrief.completedTasksTotal > 0 ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Completed tasks (<Var>{catchUpBrief.completedTasksTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.completedTasks.slice(0, 3).map((task) => (
                    <View key={task.id} className="flex-row flex-wrap items-center gap-1.5">
                      <Text textRole="caption" className="text-foreground-muted">
                        #{task.seq} {task.title}
                      </Text>
                      {isSafeHttpUrl(task.linkedPrUrl) ? (
                        <Pressable
                          accessibilityRole="link"
                          onPress={() => void tryOpenWebLink(task.linkedPrUrl!, "pull-request")}
                        >
                          <Text textRole="caption" className="font-t3-medium text-primary-text">
                            {formatPrLinkLabel(task.linkedPrUrl)}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.blockedOrFailedTasksTotal > 0 ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text textRole="caption" className="font-t3-semibold text-danger-foreground">
                    <T>
                      Blocked & failed (<Var>{catchUpBrief.blockedOrFailedTasksTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.blockedOrFailedTasks.slice(0, 3).map((task) => (
                    <Text key={task.id} textRole="caption" className="text-foreground-muted">
                      #{task.seq} {task.title}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.unreadOutboxTotal > 0 ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Unread outbox (<Var>{catchUpBrief.unreadOutboxTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.unreadOutbox.slice(0, 3).map((item) => (
                    <Text key={item.id} textRole="caption" className="text-foreground-muted">
                      {item.title}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.recentDecisionsAndReviewsTotal > 0 ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Decisions & reviews (<Var>{catchUpBrief.recentDecisionsAndReviewsTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.recentDecisionsAndReviews.slice(0, 3).map((post) => (
                    <Text
                      key={post.id}
                      textRole="caption"
                      numberOfLines={2}
                      className="text-foreground-muted"
                    >
                      {post.authorLabel}: {post.body}
                    </Text>
                  ))}
                </View>
              ) : null}

              {catchUpBrief.mergedPullRequestsTotal > 0 ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  <Text textRole="caption" className="font-t3-semibold text-foreground">
                    <T>
                      Merged PRs (<Var>{catchUpBrief.mergedPullRequestsTotal}</Var>)
                    </T>
                  </Text>
                  {catchUpBrief.mergedPullRequests.slice(0, 3).map((pr) => {
                    const prHeading =
                      pr.number !== null && pr.title
                        ? `#${pr.number} ${pr.title}`
                        : (pr.title ?? (pr.number !== null ? `#${pr.number}` : pr.prKey));
                    return isSafeHttpUrl(pr.url) ? (
                      <Pressable
                        key={pr.id}
                        accessibilityRole="link"
                        onPress={() => void tryOpenWebLink(pr.url!, "pull-request")}
                      >
                        <Text textRole="caption" numberOfLines={2} className="text-primary-text">
                          {prHeading}
                        </Text>
                      </Pressable>
                    ) : (
                      <Text
                        key={pr.id}
                        textRole="caption"
                        numberOfLines={2}
                        className="text-foreground-muted"
                      >
                        {prHeading}
                      </Text>
                    );
                  })}
                </View>
              ) : null}
            </View>
          )}

          <View className="flex-row flex-wrap items-center gap-2">
            {suppression.paused && canUpdateConfig ? (
              <Chip
                label={
                  suppression.pausedReason === "quiet_hours"
                    ? gt`Re-enable Quiet Hours`
                    : gt`Re-enable DND`
                }
                icon="moon"
                size="small"
                disabled={savingAttention}
                onPress={() => void handleResumeSuppression()}
              />
            ) : null}
            {props.onDismissCatchUpBrief ? (
              <Chip
                label={gt`Dismiss`}
                icon="xmark"
                size="small"
                onPress={props.onDismissCatchUpBrief}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {(suppression.suppressed || suppression.paused) && catchUpBrief === null ? (
        <View className="gap-2.5 rounded-2xl border border-warning bg-warning/10 p-3.5">
          <View className="flex-row items-center gap-2">
            <StatusPill
              label={
                suppression.paused
                  ? gt`Paused for session`
                  : suppression.activeReason === "quiet_hours"
                    ? gt`Quiet hours`
                    : gt`DND active`
              }
              pillClassName={suppression.paused ? "bg-update" : "bg-warning"}
              textClassName={
                suppression.paused ? "text-update-foreground" : "text-warning-foreground"
              }
              size="compact"
            />
            <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
              {suppression.paused ? (
                <T>Alerts resumed for this session.</T>
              ) : (
                <T>Non-urgent coordinator alerts are deferred.</T>
              )}
            </Text>
          </View>
          <View className="flex-row flex-wrap items-center gap-2">
            {suppression.paused && canUpdateConfig ? (
              <Chip
                label={
                  suppression.pausedReason === "quiet_hours"
                    ? gt`Re-enable Quiet Hours`
                    : gt`Re-enable DND`
                }
                icon="moon"
                size="small"
                disabled={savingAttention}
                onPress={() => void handleResumeSuppression()}
              />
            ) : null}
            <Chip label={gt`Configure`} icon="gearshape" size="small" onPress={openHubSettings} />
          </View>
        </View>
      ) : null}

      <View className="gap-2.5">
        <View className="gap-2 px-1">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <Text
                textRole="footnote"
                numberOfLines={1}
                className="font-t3-semibold text-foreground"
              >
                <T context="Project Hub Inbox heading">Inbox</T>
              </Text>
              {unreadOutboxCount > 0 ? (
                <View
                  className={
                    urgentUnreadCount > 0
                      ? "shrink-0 rounded-full bg-danger px-2 py-0.5"
                      : "shrink-0 rounded-full bg-warning px-2 py-0.5"
                  }
                >
                  <Text
                    textRole="micro"
                    className={
                      urgentUnreadCount > 0
                        ? "font-t3-bold text-danger-foreground"
                        : "font-t3-bold text-warning-foreground"
                    }
                  >
                    {unreadOutboxCount}
                  </Text>
                </View>
              ) : null}
            </View>
            <View className="shrink-0 flex-row flex-nowrap items-center gap-1.5">
              {unreadOutboxCount > 0 && canMarkAllOutbox && !isNarrowInboxHeader ? (
                <Chip
                  label={gt`Mark all read`}
                  icon="checkmark.circle"
                  size="small"
                  disabled={markingAllRead}
                  onPress={() => void handleMarkAllRead()}
                />
              ) : null}
              <Chip
                label={gt`Unread`}
                size="small"
                selected={!showAllOutbox}
                onPress={() => setShowAllOutbox(false)}
              />
              <Chip
                label={gt({ context: "outbox filter" })`All`}
                size="small"
                selected={showAllOutbox}
                onPress={() => setShowAllOutbox(true)}
              />
            </View>
          </View>
          {unreadOutboxCount > 0 && canMarkAllOutbox && isNarrowInboxHeader ? (
            <View className="flex-row items-center justify-end">
              <Chip
                label={gt`Mark all read`}
                icon="checkmark.circle"
                size="small"
                disabled={markingAllRead}
                onPress={() => void handleMarkAllRead()}
              />
            </View>
          ) : null}
        </View>

        {outboxHistoryError !== null ? (
          <View className="flex-row items-center justify-between gap-2 border-y border-border-subtle px-1 py-2.5">
            <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
              {outboxHistoryError}
            </Text>
            <Chip
              label={gt`Retry`}
              icon="arrow.clockwise"
              size="small"
              onPress={() => setOutboxHistoryRetryNonce((nonce) => nonce + 1)}
            />
          </View>
        ) : null}

        {visibleOutbox.length === 0 ? (
          showCaughtUpPulse ? (
            <View className="gap-4">
              <View className="flex-row items-center gap-2 border-y border-border-subtle px-1 py-2.5">
                <SymbolView
                  name="checkmark.circle"
                  size={15}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>All caught up</T>
                </Text>
              </View>

              {hasInMotionSection ? (
                <View className="gap-1.5">
                  <Text
                    textRole="caption"
                    className="px-1 font-t3-semibold uppercase tracking-wide text-foreground-muted"
                  >
                    <T>In motion</T>
                  </Text>
                  <View className="border-t border-border-subtle">
                    {inMotionTasks.map((task) => {
                      const displayStatus = boardTaskDisplayStatus(task);
                      const isInReview = displayStatus === "in_review";
                      const canNavigateBoard =
                        props.onOpenBoardTask !== undefined ||
                        props.onOpenBoardStatus !== undefined;
                      return (
                        <Pressable
                          key={task.id}
                          accessibilityRole="button"
                          accessibilityLabel={
                            isInReview
                              ? gt`Open task in review: ${{ title: task.title }}`
                              : gt`Open task in progress: ${{ title: task.title }}`
                          }
                          disabled={!canNavigateBoard}
                          onPress={() => {
                            if (props.onOpenBoardTask) {
                              props.onOpenBoardTask(task.id);
                            } else {
                              props.onOpenBoardStatus?.(isInReview ? "in_review" : "claimed");
                            }
                          }}
                          className="flex-row items-center gap-2 border-b border-border-subtle px-1 py-2.5 active:bg-subtle/50"
                        >
                          <View
                            className={`size-1.5 shrink-0 rounded-full ${taskStatusDotClassName(displayStatus)}`}
                          />
                          <Text
                            textRole="footnote"
                            numberOfLines={1}
                            className="min-w-0 flex-1 text-foreground"
                          >
                            {task.title}
                          </Text>
                          <Text
                            textRole="caption"
                            className={
                              isInReview
                                ? "shrink-0 font-t3-medium text-warning-foreground"
                                : "shrink-0 text-foreground-muted"
                            }
                          >
                            {isInReview ? (
                              <T context="board task status">In review</T>
                            ) : (
                              <T context="inbox pulse task status">In progress</T>
                            )}
                          </Text>
                          {canNavigateBoard ? (
                            <SymbolView
                              name="chevron.right"
                              size={11}
                              tintColorClassName="accent-chevron"
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}

                    {nextScheduledTimer !== null ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Open scheduled automations: ${{ title: nextScheduledTimer.title }}`}
                        onPress={openHubSettings}
                        className="flex-row items-center gap-2 border-b border-border-subtle px-1 py-2.5 active:bg-subtle/50"
                      >
                        <SymbolView
                          name="clock"
                          size={13}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text
                          textRole="footnote"
                          numberOfLines={1}
                          className="min-w-0 flex-1 text-foreground"
                        >
                          {nextScheduledTimer.title}
                        </Text>
                        <Text textRole="caption" className="shrink-0 text-foreground-muted">
                          {formatHubTimestamp(nextScheduledTimer.nextFireAt, resolveMessage)}
                        </Text>
                        <SymbolView
                          name="chevron.right"
                          size={11}
                          tintColorClassName="accent-chevron"
                        />
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ) : null}

              {recentlyHandledOutbox.length > 0 ? (
                <View className="gap-1.5">
                  <View className="flex-row items-center justify-between gap-2 px-1">
                    <Text
                      textRole="caption"
                      className="font-t3-semibold uppercase tracking-wide text-foreground-muted"
                    >
                      <T>Recently handled</T>
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={8}
                      onPress={() => setShowAllOutbox(true)}
                      className="active:opacity-70"
                    >
                      <Text textRole="caption" className="font-t3-medium text-primary-text">
                        <T>View all</T>
                      </Text>
                    </Pressable>
                  </View>
                  <View className="border-t border-border-subtle">
                    {recentlyHandledOutbox.map((item) => {
                      const isExpanded = expandedOutboxIds.has(item.id);
                      const trimmedBody = item.body.trim();
                      const isLongBody = isLongOutboxBody(trimmedBody);
                      const bodyPreview =
                        item.answer == null && trimmedBody.length > 0
                          ? summarizeOutboxBodyPreview(trimmedBody)
                          : "";
                      const handledAt = item.answer?.answeredAt ?? item.readAt ?? item.createdAt;
                      return (
                        <View key={item.id} className="border-b border-border-subtle px-1 py-2.5">
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: isExpanded }}
                            accessibilityLabel={item.title}
                            onPress={() => toggleOutboxExpanded(item.id)}
                            className="gap-1 active:opacity-70"
                          >
                            <View className="flex-row items-center justify-between gap-2">
                              <Text
                                textRole="footnote"
                                numberOfLines={1}
                                className="min-w-0 flex-1 font-t3-medium text-foreground-secondary"
                              >
                                {item.title}
                              </Text>
                              <Text textRole="caption" className="shrink-0 text-foreground-muted">
                                {formatHubTimestamp(handledAt, resolveMessage)}
                              </Text>
                            </View>
                            {!isExpanded && item.answer != null ? (
                              <View className="flex-row items-center gap-1">
                                <SymbolView
                                  name="checkmark"
                                  size={11}
                                  tintColorClassName="accent-foreground-muted"
                                />
                                <Text
                                  textRole="caption"
                                  numberOfLines={1}
                                  className="min-w-0 flex-1 text-foreground-muted"
                                >
                                  {item.answer.label}
                                </Text>
                              </View>
                            ) : !isExpanded && bodyPreview.length > 0 ? (
                              <Text
                                textRole="caption"
                                numberOfLines={1}
                                className="text-foreground-muted"
                              >
                                {bodyPreview}
                              </Text>
                            ) : null}
                          </Pressable>

                          {isExpanded ? (
                            <View className="mt-2 gap-2">
                              {trimmedBody.length > 0 ? (
                                <ProjectHubMarkdown
                                  environmentId={environmentId}
                                  markdown={item.body}
                                  compact
                                  onOpenThreadLink={props.onOpenThread}
                                />
                              ) : null}
                              <OutboxQuestionChoices
                                environmentId={environmentId}
                                message={item}
                                supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                                supportsOptionlessReply={
                                  snapshot.supportsOutboxOptionlessReply === true
                                }
                                customReplyDraft={customDraftsById.get(item.id)}
                                onCustomReplyDraftChange={(next) =>
                                  setCustomDraft(item.id, next, item)
                                }
                                onAnswered={applyOutboxMessageUpdate}
                              />
                              {isLongBody ||
                              item.relatedArtifactId ||
                              (item.relatedTaskId &&
                                (props.onOpenBoardTask || props.onOpenBoardStatus)) ||
                              (canGrantReviewRound &&
                                findReviewCappedTaskForOutboxMessage(item, snapshot) !== null) ? (
                                <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                                  {renderGrantReviewRoundChip(item)}
                                  {isLongBody ? (
                                    <Chip
                                      label={gt`Read full brief`}
                                      icon="arrow.up.left.and.arrow.down.right"
                                      size="small"
                                      onPress={() => setReadingOutboxId(item.id)}
                                    />
                                  ) : null}
                                  {item.relatedArtifactId ? (
                                    <Chip
                                      label={gt`Open artifact`}
                                      icon="cube"
                                      size="small"
                                      onPress={() => props.onOpenArtifact(item.relatedArtifactId!)}
                                    />
                                  ) : null}
                                  {item.relatedTaskId &&
                                  (props.onOpenBoardTask || props.onOpenBoardStatus) ? (
                                    <Chip
                                      label={gt`Open board`}
                                      icon="square.split.2x1"
                                      size="small"
                                      onPress={() => {
                                        if (props.onOpenBoardTask) {
                                          props.onOpenBoardTask(item.relatedTaskId!);
                                        } else {
                                          props.onOpenBoardStatus?.("all");
                                        }
                                      }}
                                    />
                                  ) : null}
                                </View>
                              ) : null}
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </View>
          ) : outboxHistoryLoading ? (
            <View className="flex-row items-center gap-2 border-t border-border-subtle px-1 py-3">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Loading…</T>
              </Text>
            </View>
          ) : outboxHistoryError === null ? (
            <View className="flex-row items-center justify-center gap-2 border-t border-border-subtle px-2 py-6">
              <SymbolView
                name="checkmark.circle"
                size={15}
                tintColorClassName="accent-foreground-muted"
              />
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No outbox messages yet.</T>
              </Text>
            </View>
          ) : null
        ) : (
          <View className="border-t border-border-subtle">
            {visibleOutbox.map((item) => {
              const isUnread = item.status === "pending" || item.status === "delivered";
              const busy = busyOutboxId === item.id || markingAllRead;
              const trimmedBody = item.body.trim();
              const isLongBody = isLongOutboxBody(trimmedBody);
              const isExpanded = expandedOutboxIds.has(item.id);
              const showSeverityPill = item.level === "urgent" || item.level === "attention";
              return (
                <View key={item.id} className="gap-2 border-b border-border-subtle px-1 py-3.5">
                  <View className="flex-row items-start justify-between gap-2">
                    <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                      {isUnread ? (
                        <View
                          className={
                            item.level === "urgent"
                              ? "size-1.5 shrink-0 rounded-full bg-danger"
                              : "size-1.5 shrink-0 rounded-full bg-primary"
                          }
                        />
                      ) : null}
                      {isLongBody ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Read full brief: ${{ title: item.title }}`}
                          onPress={() => setReadingOutboxId(item.id)}
                          className="shrink active:opacity-70"
                        >
                          <Text textRole="footnote" className="font-t3-semibold text-foreground">
                            {item.title}
                          </Text>
                        </Pressable>
                      ) : (
                        <Text textRole="footnote" className="font-t3-semibold text-foreground">
                          {item.title}
                        </Text>
                      )}
                      {showSeverityPill ? (
                        <StatusPill
                          {...outboxLevelTone(item.level, resolveMessage)}
                          size="compact"
                        />
                      ) : null}
                    </View>
                    <View className="shrink-0 flex-row items-center gap-1.5">
                      <Text textRole="caption" className="text-foreground-muted">
                        {formatHubTimestamp(item.createdAt, resolveMessage)}
                      </Text>
                      {!isUnread ? (
                        <Text textRole="caption" className="text-foreground-muted">
                          {item.status === "read" ? gt`Read` : gt`Dismissed`}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  {trimmedBody.length > 0 ? (
                    <View className="gap-2">
                      <View
                        className={
                          isLongBody && !isExpanded ? "max-h-40 overflow-hidden" : undefined
                        }
                      >
                        <ProjectHubMarkdown
                          environmentId={environmentId}
                          markdown={item.body}
                          compact
                          onOpenThreadLink={props.onOpenThread}
                        />
                      </View>
                      {isLongBody ? (
                        <View className="flex-row flex-wrap items-center gap-2">
                          <Chip
                            label={isExpanded ? gt`Show less` : gt`Read more`}
                            icon={isExpanded ? "chevron.up" : "chevron.down"}
                            size="small"
                            onPress={() => toggleOutboxExpanded(item.id)}
                          />
                          <Chip
                            label={gt`Read full brief`}
                            icon="arrow.up.left.and.arrow.down.right"
                            size="small"
                            onPress={() => setReadingOutboxId(item.id)}
                          />
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  <OutboxQuestionChoices
                    environmentId={environmentId}
                    message={item}
                    supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                    supportsOptionlessReply={snapshot.supportsOutboxOptionlessReply === true}
                    customReplyDraft={customDraftsById.get(item.id)}
                    onCustomReplyDraftChange={(next) => setCustomDraft(item.id, next, item)}
                    onAnswered={applyOutboxMessageUpdate}
                  />

                  <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                    {renderGrantReviewRoundChip(item)}
                    {item.relatedArtifactId ? (
                      <Chip
                        label={gt`Open artifact`}
                        icon="cube"
                        size="small"
                        onPress={() => props.onOpenArtifact(item.relatedArtifactId!)}
                      />
                    ) : null}
                    {item.relatedTaskId && props.onOpenBoardStatus ? (
                      <Chip
                        label={gt`Open board`}
                        icon="square.split.2x1"
                        size="small"
                        onPress={() => props.onOpenBoardStatus?.("all")}
                      />
                    ) : null}
                    {isUnread && canMarkOutbox ? (
                      <Chip
                        label={gt`Mark read`}
                        icon="checkmark.circle"
                        size="small"
                        disabled={busy}
                        onPress={() => void handleMarkRead(item.id)}
                      />
                    ) : null}
                    {item.status !== "dismissed" && canDismissOutbox ? (
                      <Chip
                        label={gt`Dismiss`}
                        icon="xmark"
                        size="small"
                        disabled={busy}
                        onPress={() => void handleDismiss(item.id)}
                      />
                    ) : null}
                  </View>
                </View>
              );
            })}

            {loadOlderOutboxError !== null ? (
              <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-1 py-2.5">
                <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
                  {loadOlderOutboxError}
                </Text>
                <Chip
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  size="small"
                  disabled={loadingOlderOutbox}
                  onPress={() => void handleLoadOlderOutbox()}
                />
              </View>
            ) : null}

            {outboxHasMore || outboxTotalCount > visibleOutbox.length ? (
              <View className="flex-row items-center justify-between gap-2 px-1 pt-3">
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Showing ${{ shown: visibleOutbox.length }} of ${{ total: outboxTotalCount }}`}
                </Text>
                {outboxHasMore ? (
                  <Button
                    label={loadingOlderOutbox ? gt`Loading older…` : gt`Load older`}
                    size="compact"
                    disabled={loadingOlderOutbox}
                    loading={loadingOlderOutbox}
                    onPress={() => void handleLoadOlderOutbox()}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </View>

      {props.onOpenHubSettings === undefined ? (
        <ProjectHubSettingsSheet
          open={localSettingsOpen}
          onClose={() => setLocalSettingsOpen(false)}
          environmentId={environmentId}
          projectId={projectId}
          project={props.project}
          snapshot={snapshot}
          onOpenThread={props.onOpenThread}
          onOpenProjectSettings={props.onOpenProjectSettings}
        />
      ) : null}

      {readingOutboxMessage !== null ? (
        <Sheet
          title={readingOutboxMessage.title}
          dismissDisabled={busyOutboxId === readingOutboxMessage.id}
          onClose={() => setReadingOutboxId(null)}
        >
          <OutboxScrollView
            followEndOnShrink={customDraftsById.get(readingOutboxMessage.id)?.open === true}
            className="flex-1 bg-sheet"
            contentContainerClassName="gap-4 px-4 py-4 pb-12"
            contentInsetAdjustmentBehavior="automatic"
          >
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <View className="flex-row flex-wrap items-center gap-1.5">
                <StatusPill
                  {...outboxLevelTone(readingOutboxMessage.level, resolveMessage)}
                  size="compact"
                />
                <Text textRole="caption" className="text-foreground-muted">
                  {formatHubTimestamp(readingOutboxMessage.createdAt, resolveMessage)}
                </Text>
              </View>
              {readingOutboxMessage.status !== "pending" &&
              readingOutboxMessage.status !== "delivered" ? (
                <Text textRole="caption" className="text-foreground-muted">
                  {readingOutboxMessage.status === "read" ? gt`Read` : gt`Dismissed`}
                </Text>
              ) : null}
            </View>

            {readingOutboxMessage.body.trim().length > 0 ? (
              <ProjectHubMarkdown
                environmentId={environmentId}
                markdown={readingOutboxMessage.body}
                onOpenThreadLink={(threadId) => {
                  setReadingOutboxId(null);
                  props.onOpenThread(threadId);
                }}
              />
            ) : null}

            <OutboxQuestionChoices
              environmentId={environmentId}
              message={readingOutboxMessage}
              supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
              supportsOptionlessReply={snapshot.supportsOutboxOptionlessReply === true}
              customReplyDraft={customDraftsById.get(readingOutboxMessage.id)}
              onCustomReplyDraftChange={(next) =>
                setCustomDraft(readingOutboxMessage.id, next, readingOutboxMessage)
              }
              onAnswered={applyOutboxMessageUpdate}
            />

            <View className="flex-row flex-wrap items-center gap-2 pt-1">
              {renderGrantReviewRoundChip(readingOutboxMessage)}
              {readingOutboxMessage.relatedArtifactId ? (
                <Chip
                  label={gt`Open artifact`}
                  icon="cube"
                  size="small"
                  onPress={() => {
                    const artifactId = readingOutboxMessage.relatedArtifactId!;
                    setReadingOutboxId(null);
                    props.onOpenArtifact(artifactId);
                  }}
                />
              ) : null}
              {(readingOutboxMessage.status === "pending" ||
                readingOutboxMessage.status === "delivered") &&
              canMarkOutbox ? (
                <Chip
                  label={gt`Mark read`}
                  icon="checkmark.circle"
                  size="small"
                  disabled={busyOutboxId === readingOutboxMessage.id}
                  onPress={() => void handleMarkRead(readingOutboxMessage.id)}
                />
              ) : null}
              {readingOutboxMessage.status !== "dismissed" && canDismissOutbox ? (
                <Chip
                  label={gt`Dismiss`}
                  icon="xmark"
                  size="small"
                  disabled={busyOutboxId === readingOutboxMessage.id}
                  onPress={() => void handleDismiss(readingOutboxMessage.id)}
                />
              ) : null}
            </View>
          </OutboxScrollView>
        </Sheet>
      ) : null}
    </OutboxScrollView>
  );
}
