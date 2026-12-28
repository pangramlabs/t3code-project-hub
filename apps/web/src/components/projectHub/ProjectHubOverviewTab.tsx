import { useAtomValue } from "@effect/atom-react";
import {
  acknowledgeProjectHubVisit,
  dismissProjectHubCatchUpBrief,
  getProjectHubCatchUpState,
  subscribeProjectHubCatchUp,
} from "@t3tools/client-runtime/project-hub-catch-up";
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
} from "@t3tools/client-runtime/project-hub-outbox-questions";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  boardTaskDisplayStatus,
  computeNextAttentionTransitionMs,
  evaluateAttentionSuppression,
  type ProjectBoardTaskDisplayStatus,
  type ProjectHubAttentionPolicy,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCatchUpBrief,
  type ProjectHubSnapshot,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BellIcon,
  BellOffIcon,
  CheckCheckIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  KanbanIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PlusIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { OutboxQuestionChoices } from "./OutboxQuestion";
import { ProjectHubSettingsSheet } from "./ProjectHubSettingsSheet";
import { DEFAULT_ATTENTION_POLICY, formatCoordinatorModelLabel } from "./projectHubAutomationLogic";
import {
  boardPostKindLabel,
  formatHubTimestamp,
  outboxLevelBadgeVariant,
  outboxLevelLabel,
  type ProjectHubTab,
} from "./projectHubUtils";

const OUTBOX_MARKDOWN_COMPACT_CLASS =
  "project-hub-board-markdown max-w-full text-xs leading-relaxed text-muted-foreground";
const OUTBOX_MARKDOWN_READER_CLASS = "max-w-full text-sm leading-relaxed text-foreground";

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatPrLinkLabel(url: string): string {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return match ? `PR #${match[1]}` : "PR";
}

type OutboxFilter = "unread" | "urgent" | "all";

function updateRetainedDraftMessages(
  prev: ReadonlyMap<string, ProjectOutboxMessage>,
  messages: ReadonlyArray<ProjectOutboxMessage>,
): ReadonlyMap<string, ProjectOutboxMessage> {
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
}

function mergeRetainedOpenOutboxQuestions(
  baseVisibleOutbox: ReadonlyArray<ProjectOutboxMessage>,
  snapshotOutbox: ReadonlyArray<ProjectOutboxMessage>,
  retainedDraftMessages: ReadonlyMap<string, ProjectOutboxMessage>,
  retainedDraftMessageIds: ReadonlySet<string>,
): ReadonlyArray<ProjectOutboxMessage> {
  let requiredOutboxPool: ReadonlyArray<ProjectOutboxMessage> = snapshotOutbox;
  if (retainedDraftMessages.size > 0 && retainedDraftMessageIds.size > 0) {
    const snapshotIds = new Set(snapshotOutbox.map((item) => item.id));
    const extras: ProjectOutboxMessage[] = [];
    for (const id of retainedDraftMessageIds) {
      if (snapshotIds.has(id)) continue;
      const retained = retainedDraftMessages.get(id);
      if (retained !== undefined) extras.push(retained);
    }
    if (extras.length > 0) {
      requiredOutboxPool = [...snapshotOutbox, ...extras];
    }
  }
  const requiredOpenQuestions = openOutboxQuestions(requiredOutboxPool, retainedDraftMessageIds);
  const retainedDraftItems =
    retainedDraftMessageIds.size > 0
      ? requiredOutboxPool.filter((item) => retainedDraftMessageIds.has(item.id))
      : [];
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
}

export function ProjectHubOverviewTab({
  environmentId,
  projectId,
  workspaceRoot,
  snapshot,
  catchUpBrief,
  onDismissCatchUpBrief,
  onNavigateTab,
  onOpenArtifact,
  onOpenSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot?: string | undefined;
  readonly snapshot: ProjectHubSnapshot;
  readonly catchUpBrief?: ProjectHubCatchUpBrief | null | undefined;
  readonly onDismissCatchUpBrief?: (() => void) | undefined;
  readonly onNavigateTab?:
    | ((
        tab: ProjectHubTab,
        options?: {
          readonly boardStatus?: "all" | ProjectBoardTaskDisplayStatus | undefined;
          readonly boardTaskId?: string | undefined;
        },
      ) => void)
    | undefined;
  readonly onOpenArtifact?: ((artifactId: string) => void) | undefined;
  readonly onOpenSettings?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const config = snapshot.config;
  const serverAttention: ProjectHubAttentionPolicy =
    config?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY;

  const canUpdateConfig = useAtomValue(
    serverEnvironment.projectHubUpdateConfig.permissionAtom(environmentId),
  );
  const canAcknowledgeVisit = useAtomValue(
    serverEnvironment.projectHubAcknowledgeVisit.permissionAtom(environmentId),
  );
  const providersByEnvironment = useEnvironmentProviders();
  const rawProviders = providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providers = resolveProvidersForCwd(rawProviders, workspaceRoot ?? null);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const providerEntries = providerInstanceEntriesFor(providers, environmentSettings, projectId);

  const [policyNowMs, setPolicyNowMs] = useState(() => Date.now());
  const [savingAttention, setSavingAttention] = useState(false);
  const [savingCoordinatorModel, setSavingCoordinatorModel] = useState(false);
  const [localSettingsOpen, setLocalSettingsOpen] = useState(false);
  const visitKey = `${environmentId}:${projectId}`;
  const storedCatchUpState = useSyncExternalStore(
    (listener) => subscribeProjectHubCatchUp(visitKey, listener),
    () => getProjectHubCatchUpState(visitKey),
    () => getProjectHubCatchUpState(visitKey),
  );
  const acknowledgedVisitKeyRef = useRef<string | null>(null);
  const outboxSectionRef = useRef<HTMLElement>(null);

  const [outboxFilter, setOutboxFilter] = useState<OutboxFilter>("unread");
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
  const [customDraftsById, setCustomDraftsById] = useState<
    ReadonlyMap<string, OutboxCustomReplyDraft>
  >(() => new Map());
  const [retainedDraftMessages, setRetainedDraftMessages] = useState<
    ReadonlyMap<string, ProjectOutboxMessage>
  >(() => new Map());

  const setCustomDraft = (
    messageId: string,
    next: OutboxCustomReplyDraft | undefined,
    message?: ProjectOutboxMessage,
  ) => {
    setCustomDraftsById((prev) => {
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
    setRetainedDraftMessages((prev) => {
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

  const retainedDraftMessageIds = new Set<string>();
  for (const [id, draft] of customDraftsById) {
    if (draft.open || draft.text.trim().length > 0) {
      retainedDraftMessageIds.add(id);
    }
  }

  const updateConfig = useAtomCommand(serverEnvironment.projectHubUpdateConfig);
  const acknowledgeVisit = useAtomCommand(serverEnvironment.projectHubAcknowledgeVisit, {
    reportFailure: false,
  });
  const listOutbox = useAtomCommand(serverEnvironment.projectHubOutboxList, {
    reportFailure: false,
  });
  const markOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkRead);
  const markAllOutboxRead = useAtomCommand(serverEnvironment.projectHubOutboxMarkAllRead);
  const dismissOutbox = useAtomCommand(serverEnvironment.projectHubOutboxDismiss);
  const grantReviewRound = useAtomCommand(serverEnvironment.projectHubGrantReviewRound, {
    reportFailure: false,
  });
  const canMarkOutboxRead = useAtomValue(
    serverEnvironment.projectHubOutboxMarkRead.permissionAtom(environmentId),
  );
  const canMarkAllOutboxRead = useAtomValue(
    serverEnvironment.projectHubOutboxMarkAllRead.permissionAtom(environmentId),
  );
  const canDismissOutbox = useAtomValue(
    serverEnvironment.projectHubOutboxDismiss.permissionAtom(environmentId),
  );
  const canGrantReviewRound =
    useAtomValue(serverEnvironment.projectHubGrantReviewRound.permissionAtom(environmentId)) &&
    snapshot.supportsReviewRoundGrant === true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one-shot window.setTimeout refreshes live DND / Quiet Hours status at the next quiet-hours boundary or pause expiry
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
      const immediateId = window.setTimeout(() => {
        setPolicyNowMs(Date.now());
      }, 0);
      return () => window.clearTimeout(immediateId);
    }
    const nextTransitionMs = computeNextAttentionTransitionMs(
      nowMs,
      serverAttention,
      snapshot.serverTimeZone,
    );
    if (nextTransitionMs === null) return;
    const remainingMs = nextTransitionMs - nowMs;
    if (remainingMs > 2_147_483_647) return;
    const timeoutId = window.setTimeout(
      () => {
        setPolicyNowMs(Date.now());
      },
      Math.max(0, remainingMs) + 50,
    );
    return () => window.clearTimeout(timeoutId);
  }, [policyNowMs, serverAttention, snapshot.serverTimeZone]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acknowledges standalone Inbox visit once per project session into shared store when not controlled by ProjectHubPage
  useEffect(() => {
    if (catchUpBrief !== undefined) return;
    if (!canAcknowledgeVisit || config === null || !config.enabled) return;
    if (acknowledgedVisitKeyRef.current === visitKey) return;
    acknowledgedVisitKeyRef.current = visitKey;
    void acknowledgeProjectHubVisit(visitKey, async () => {
      const result = await acknowledgeVisit({
        environmentId,
        input: { projectId },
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
    catchUpBrief,
    config,
    environmentId,
    projectId,
    visitKey,
  ]);

  const activeCatchUpBrief = catchUpBrief !== undefined ? catchUpBrief : storedCatchUpState.brief;
  const suppression = evaluateAttentionSuppression(
    policyNowMs,
    serverAttention,
    snapshot.serverTimeZone,
  );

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
          ...(outboxFilter === "urgent" ? { urgentOnly: true } : {}),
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
        setRetainedDraftMessages((prev) => updateRetainedDraftMessages(prev, overlaid.messages));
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
              ...(outboxFilter === "urgent" ? { urgentOnly: true } : {}),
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
        setRetainedDraftMessages((prev) => updateRetainedDraftMessages(prev, overlaid.messages));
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
  // Unanswered decisions (even if marked read) and active custom-reply drafts stay visible in
  // Inbox "unread" view so wide split layout (where CoordinatorOutboxQuestions is hidden) never drops them.
  const visibleOutbox =
    outboxFilter === "unread"
      ? mergeRetainedOpenOutboxQuestions(
          baseVisibleOutbox,
          snapshot.outbox,
          retainedDraftMessages,
          retainedDraftMessageIds,
        )
      : baseVisibleOutbox;
  const outboxNextCursor =
    matchingPagedOutbox !== null && matchingPagedOutbox.messages !== null
      ? matchingPagedOutbox.nextCursor
      : null;
  const outboxHasMore =
    matchingPagedOutbox !== null &&
    matchingPagedOutbox.messages !== null &&
    matchingPagedOutbox.hasMore &&
    outboxNextCursor !== null;
  const outboxTotalCount =
    outboxFilter === "all"
      ? snapshot.outboxCounts !== undefined
        ? Math.max(visibleOutbox.length, outboxCounts.total)
        : matchingPagedOutbox?.totalCount != null
          ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
          : visibleOutbox.length
      : outboxFilter === "unread"
        ? snapshot.outboxCounts !== undefined
          ? Math.max(visibleOutbox.length, outboxCounts.unread)
          : matchingPagedOutbox?.totalCount != null
            ? Math.max(visibleOutbox.length, matchingPagedOutbox.totalCount)
            : visibleOutbox.length
        : matchingPagedOutbox?.totalCount != null
          ? Math.max(
              visibleOutbox.length,
              matchingPagedOutbox.totalCount +
                (mergedPagedOutbox?.addedCount ?? 0) -
                (mergedPagedOutbox?.removedCount ?? 0),
            )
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
  const showCaughtUpPulse =
    outboxFilter === "unread" &&
    visibleOutbox.length === 0 &&
    !outboxHistoryLoading &&
    outboxHistoryError === null;
  const inMotionTasks = showCaughtUpPulse ? selectInMotionTasks(snapshot.tasks) : [];
  const nextScheduledTimer = showCaughtUpPulse ? selectNextScheduledTimer(snapshot.timers) : null;
  const recentlyHandledOutbox = showCaughtUpPulse
    ? selectRecentlyHandledOutbox(snapshot.outbox)
    : [];
  const hasInMotionSection = inMotionTasks.length > 0 || nextScheduledTimer !== null;

  const openSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      setLocalSettingsOpen(true);
    }
  };

  const saveAttentionPolicyPatch = async (
    policyPatch: ProjectHubAttentionPolicyPatch,
    successTitle: string,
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: successTitle,
      });
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt`Failed to update attention policy`,
      description: formatEnvironmentQueryError(result.cause, resolveMessage),
    });
    return false;
  };

  const handleResumeSuppression = async () => {
    if (!config || !canUpdateConfig) return;
    await saveAttentionPolicyPatch(
      { dndPausedUntil: null },
      suppression.pausedReason === "quiet_hours"
        ? gt`Quiet hours re-enabled`
        : gt`Do Not Disturb re-enabled`,
    );
  };

  const handleDismissCatchUpBrief = () => {
    if (onDismissCatchUpBrief) {
      onDismissCatchUpBrief();
    } else {
      void dismissProjectHubCatchUpBrief(
        visitKey,
        canAcknowledgeVisit
          ? async () => {
              const result = await acknowledgeVisit({
                environmentId,
                input: { projectId, dismissBrief: true },
              });
              return { ok: result._tag === "Success" };
            }
          : undefined,
      );
    }
  };

  const handleCoordinatorModelChange = async (
    nextSelection: ModelSelection | null,
    options?: { readonly mode?: "return_primary" | "cancel_fallback" },
  ) => {
    if (!config || !canUpdateConfig) return;
    setSavingCoordinatorModel(true);
    const result = await updateConfig({
      environmentId,
      input: {
        projectId,
        coordinatorModelSelection: nextSelection,
      },
    });
    setSavingCoordinatorModel(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          options?.mode === "return_primary"
            ? gt`Returning Coordinator to primary model`
            : options?.mode === "cancel_fallback"
              ? gt`Pending fallback switch canceled`
              : nextSelection === null
                ? gt`Coordinator model reset to default`
                : gt`Coordinator model updated`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to update coordinator model`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const applyOutboxMessageUpdate = (updated: ProjectOutboxMessage) => {
    outboxMutationSeqRef.current += 1;
    localOutboxUpdatesRef.current.set(updated.id, {
      message: updated,
      seq: outboxMutationSeqRef.current,
    });
    setRetainedDraftMessages((prev) => updateRetainedDraftMessages(prev, [updated]));
    setPagedOutbox((prev) => {
      if (prev === null || prev.scopeKey !== outboxScopeKey || prev.messages === null) return prev;
      const keepUpdated =
        matchesProjectHubOutboxFilter(updated, outboxFilter) ||
        (outboxFilter === "unread" &&
          (retainedDraftMessageIds.has(updated.id) ||
            openOutboxQuestions([updated], retainedDraftMessageIds).length > 0));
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
        ...(targetFilter === "urgent" ? { urgentOnly: true } : {}),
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
    setRetainedDraftMessages((prev) => updateRetainedDraftMessages(prev, result.value.messages));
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
    if (!canMarkOutboxRead) return;
    setBusyOutboxId(messageId);
    const result = await markOutboxRead({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
    }
  };

  const handleMarkAllRead = async () => {
    if (!canMarkAllOutboxRead || markingAllRead || unreadOutboxCount === 0) return;
    setMarkingAllRead(true);
    const result = await markAllOutboxRead({ environmentId, input: { projectId } });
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
        setRetainedDraftMessages((prev) => updateRetainedDraftMessages(prev, updatedItems));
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
    }
  };

  const handleDismiss = async (messageId: string) => {
    if (!canDismissOutbox) return;
    setBusyOutboxId(messageId);
    const result = await dismissOutbox({ environmentId, input: { projectId, messageId } });
    setBusyOutboxId(null);
    if (result._tag === "Success") {
      applyOutboxMessageUpdate(result.value);
      setCustomDraft(messageId, undefined);
      if (readingOutboxId === messageId) {
        setReadingOutboxId(null);
      }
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
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Granted +1 review round`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to grant review round`,
        description: formatEnvironmentQueryError(result.cause, resolveMessage),
      });
    }
  };

  const renderGrantReviewRoundButton = (message: ProjectOutboxMessage) => {
    if (!canGrantReviewRound) return null;
    const cappedTask = findReviewCappedTaskForOutboxMessage(message, snapshot);
    if (cappedTask === null) return null;
    const isGranting = busyGrantTaskIds.has(cappedTask.task.id);
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={isGranting}
        onClick={() => void handleGrantReviewRound(cappedTask.task.id)}
      >
        <PlusIcon />
        {isGranting ? (
          <T>Granting…</T>
        ) : (
          <T context="grant extra review round on outbox card">+1 review round</T>
        )}
      </Button>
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

  const catchUpBriefHasItems =
    activeCatchUpBrief !== null &&
    (activeCatchUpBrief.completedTasksTotal > 0 ||
      activeCatchUpBrief.blockedOrFailedTasksTotal > 0 ||
      activeCatchUpBrief.unreadOutboxTotal > 0 ||
      activeCatchUpBrief.recentDecisionsAndReviewsTotal > 0 ||
      activeCatchUpBrief.mergedPullRequestsTotal > 0);

  const coordinatorModelSelection = config?.coordinatorModelSelection ?? null;
  const coordinatorSession = snapshot.coordinatorSession ?? null;
  const coordinatorActiveModel = coordinatorSession?.activeModel ?? null;
  const coordinatorFallbackFor = coordinatorSession?.fallbackFor ?? null;
  const isCoordinatorOnFallback = coordinatorFallbackFor !== null;
  const isCoordinatorFallbackPending =
    !isCoordinatorOnFallback && coordinatorSession?.fallbackPending === true;
  const coordinatorControlsDisabled = savingCoordinatorModel || config === null || !canUpdateConfig;
  const coordinatorActiveLabel = coordinatorActiveModel
    ? formatCoordinatorModelLabel(coordinatorActiveModel, providerEntries)
    : null;
  const coordinatorPrimaryTarget = coordinatorModelSelection ?? coordinatorFallbackFor;
  const coordinatorPrimaryLabel = coordinatorPrimaryTarget
    ? formatCoordinatorModelLabel(coordinatorPrimaryTarget, providerEntries)
    : null;

  const renderCoordinatorFallbackBanner = () => {
    if (isCoordinatorOnFallback) {
      return (
        <div
          data-coordinator-fallback-banner="active"
          className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="warning" size="sm">
                  <T>On fallback</T>
                </Badge>
              </div>
              <p className="text-xs text-foreground">
                {coordinatorActiveLabel && coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on fallback model <Var>{coordinatorActiveLabel}</Var> instead
                    of <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : coordinatorPrimaryLabel ? (
                  <T>
                    Currently running on a fallback model instead of{" "}
                    <Var>{coordinatorPrimaryLabel}</Var>.
                  </T>
                ) : (
                  <T>Currently running on a fallback model.</T>
                )}
              </p>
            </div>
          </div>
          {canUpdateConfig && coordinatorPrimaryTarget !== null ? (
            <Button
              size="xs"
              variant="outline"
              disabled={coordinatorControlsDisabled}
              onClick={() =>
                void handleCoordinatorModelChange(coordinatorPrimaryTarget, {
                  mode: "return_primary",
                })
              }
            >
              <RotateCcwIcon />
              <T>Return to primary</T>
            </Button>
          ) : null}
        </div>
      );
    }
    if (isCoordinatorFallbackPending) {
      return (
        <div
          data-coordinator-fallback-banner="pending"
          className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="info" size="sm">
                <T>Fallback pending</T>
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                A switch to the fallback model is queued and will take effect once the current turn
                finishes.
              </T>
            </p>
          </div>
          {canUpdateConfig ? (
            <Button
              size="xs"
              variant="outline"
              disabled={coordinatorControlsDisabled}
              onClick={() =>
                void handleCoordinatorModelChange(coordinatorModelSelection, {
                  mode: "cancel_fallback",
                })
              }
            >
              <XIcon />
              <T>Cancel fallback</T>
            </Button>
          ) : null}
        </div>
      );
    }
    return null;
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-5">
        {activeCatchUpBrief !== null ? (
          <section
            aria-label={gt`Catch-Up Brief`}
            data-overview-section="catch-up-brief"
            className="flex flex-col gap-3 rounded-lg border border-border bg-card/60 p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ClockIcon className="size-4 text-primary" />
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Catch-Up Brief</T>
                  </h2>
                  {suppression.paused ? (
                    <Badge variant="info" size="sm">
                      {activeCatchUpBrief.triggeredBy === "quiet_hours" ? (
                        <T>Quiet hours paused for this session</T>
                      ) : activeCatchUpBrief.triggeredBy === "both" ? (
                        <T>DND & quiet hours paused for this session</T>
                      ) : (
                        <T>DND paused for this session</T>
                      )}
                    </Badge>
                  ) : suppression.suppressed ? (
                    <Badge variant="warning" size="sm">
                      {suppression.activeReason === "quiet_hours" ? (
                        <T>Quiet hours re-enabled</T>
                      ) : (
                        <T>DND re-enabled</T>
                      )}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {suppression.paused && suppression.pausedUntil ? (
                    <T>
                      Activity since{" "}
                      <Var>{formatHubTimestamp(activeCatchUpBrief.since, resolveMessage)}</Var> ·
                      alerts active until{" "}
                      <Var>{formatHubTimestamp(suppression.pausedUntil, resolveMessage)}</Var>.
                    </T>
                  ) : (
                    <T>
                      Activity since{" "}
                      <Var>{formatHubTimestamp(activeCatchUpBrief.since, resolveMessage)}</Var>.
                    </T>
                  )}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {suppression.paused && canUpdateConfig ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={savingAttention || config === null}
                    onClick={() => void handleResumeSuppression()}
                  >
                    <BellOffIcon />
                    {suppression.pausedReason === "quiet_hours" ? (
                      <T>Re-enable Quiet Hours</T>
                    ) : (
                      <T>Re-enable DND</T>
                    )}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={handleDismissCatchUpBrief}
                  aria-label={gt`Dismiss catch-up brief`}
                >
                  <XIcon />
                  <T>Dismiss</T>
                </Button>
              </div>
            </div>

            {!catchUpBriefHasItems ? (
              <p className="border-t border-border/70 pt-2.5 text-xs text-muted-foreground">
                <T>All quiet since your last visit. No new task, outbox, or board updates.</T>
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-4 border-t border-border/70 pt-3 md:grid-cols-2">
                {activeCatchUpBrief.completedTasksTotal > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <CheckCircle2Icon className="size-3.5 text-muted-foreground" />
                        <T>Completed Tasks</T>
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {activeCatchUpBrief.completedTasksTotal}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.completedTasks.map((task) => (
                        <div key={task.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{task.seq} {task.title}
                            </span>
                            {isSafeHttpUrl(task.linkedPrUrl) ? (
                              <a
                                href={task.linkedPrUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-primary hover:underline"
                              >
                                {formatPrLinkLabel(task.linkedPrUrl)}
                                <ExternalLinkIcon className="size-3" />
                              </a>
                            ) : null}
                          </div>
                          {task.resultSummary ? (
                            <span className="line-clamp-2 text-muted-foreground">
                              {task.resultSummary}
                            </span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.completedTasksTotal >
                      activeCatchUpBrief.completedTasks.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.completedTasksTotal -
                                activeCatchUpBrief.completedTasks.length}
                            </Var>{" "}
                            more completed
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.blockedOrFailedTasksTotal > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <AlertTriangleIcon className="size-3.5 text-destructive-foreground" />
                        <T>Blocked & Failed Tasks</T>
                      </span>
                      <Badge variant="destructive" size="sm">
                        {activeCatchUpBrief.blockedOrFailedTasksTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.blockedOrFailedTasks.map((task) => (
                        <div key={task.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{task.seq} {task.title}
                            </span>
                            <Badge
                              variant={task.status === "failed" ? "destructive" : "warning"}
                              size="sm"
                            >
                              {task.status}
                            </Badge>
                          </div>
                          {task.resultSummary ? (
                            <span className="line-clamp-2 text-muted-foreground">
                              {task.resultSummary}
                            </span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.blockedOrFailedTasksTotal >
                      activeCatchUpBrief.blockedOrFailedTasks.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.blockedOrFailedTasksTotal -
                                activeCatchUpBrief.blockedOrFailedTasks.length}
                            </Var>{" "}
                            more needing attention
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.unreadOutboxTotal > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <BellIcon className="size-3.5 text-muted-foreground" />
                        <T>Unread Outbox & Digests</T>
                      </span>
                      <Badge variant="warning" size="sm">
                        {activeCatchUpBrief.unreadOutboxTotal}
                      </Badge>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.unreadOutbox.map((item) => (
                        <div key={item.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={outboxLevelBadgeVariant(item.level)} size="sm">
                              {outboxLevelLabel(item.level, resolveMessage)}
                            </Badge>
                            <span className="font-medium text-foreground">{item.title}</span>
                          </div>
                          {item.body ? (
                            <span className="line-clamp-2 text-muted-foreground">{item.body}</span>
                          ) : null}
                        </div>
                      ))}
                      {activeCatchUpBrief.unreadOutboxTotal >
                      activeCatchUpBrief.unreadOutbox.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.unreadOutboxTotal -
                                activeCatchUpBrief.unreadOutbox.length}
                            </Var>{" "}
                            more unread alerts
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.recentDecisionsAndReviewsTotal > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <MessageSquareIcon className="size-3.5 text-muted-foreground" />
                        <T>Recent Decisions & Reviews</T>
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {activeCatchUpBrief.recentDecisionsAndReviewsTotal}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.recentDecisionsAndReviews.map((post) => (
                        <div key={post.id} className="flex flex-col gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" size="sm">
                              {boardPostKindLabel(post.kind, resolveMessage)}
                            </Badge>
                            <span className="font-medium text-foreground">{post.authorLabel}</span>
                          </div>
                          <span className="line-clamp-2 text-muted-foreground">{post.body}</span>
                        </div>
                      ))}
                      {activeCatchUpBrief.recentDecisionsAndReviewsTotal >
                      activeCatchUpBrief.recentDecisionsAndReviews.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.recentDecisionsAndReviewsTotal -
                                activeCatchUpBrief.recentDecisionsAndReviews.length}
                            </Var>{" "}
                            more posts
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {activeCatchUpBrief.mergedPullRequestsTotal > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <PullRequestGlyph.merged className="size-3.5 text-muted-foreground" />
                        <T>Merged Pull Requests</T>
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {activeCatchUpBrief.mergedPullRequestsTotal}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {activeCatchUpBrief.mergedPullRequests.map((pr) => {
                        const prHeading =
                          pr.number !== null && pr.title
                            ? `#${pr.number} ${pr.title}`
                            : (pr.title ?? (pr.number !== null ? `#${pr.number}` : pr.prKey));
                        const metaParts = [
                          pr.baseBranch ? `→ ${pr.baseBranch}` : null,
                          pr.mergedBy ? `@${pr.mergedBy}` : null,
                        ].filter((part): part is string => part !== null);
                        return (
                          <div key={pr.id} className="flex flex-col gap-0.5 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {isSafeHttpUrl(pr.url) ? (
                                <a
                                  href={pr.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                                >
                                  <span>{prHeading}</span>
                                  <ExternalLinkIcon className="size-3 shrink-0" />
                                </a>
                              ) : (
                                <span className="font-medium text-foreground">{prHeading}</span>
                              )}
                            </div>
                            {metaParts.length > 0 ? (
                              <span className="text-muted-foreground">{metaParts.join(" · ")}</span>
                            ) : null}
                          </div>
                        );
                      })}
                      {activeCatchUpBrief.mergedPullRequestsTotal >
                      activeCatchUpBrief.mergedPullRequests.length ? (
                        <span className="text-xs text-muted-foreground">
                          <T>
                            +
                            <Var>
                              {activeCatchUpBrief.mergedPullRequestsTotal -
                                activeCatchUpBrief.mergedPullRequests.length}
                            </Var>{" "}
                            more merged
                          </T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </section>
        ) : null}

        {renderCoordinatorFallbackBanner()}

        {(suppression.suppressed || suppression.paused) && activeCatchUpBrief === null ? (
          <div
            role="status"
            data-overview-banner="attention-suppression"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/8 px-3.5 py-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <BellOffIcon className="size-3.5 shrink-0 text-warning-foreground" />
              {suppression.paused ? (
                <>
                  <Badge variant="info" size="sm">
                    <T>Paused for session</T>
                  </Badge>
                  {suppression.pausedUntil ? (
                    <span className="text-muted-foreground">
                      <T>
                        Paused until{" "}
                        <Var>{formatHubTimestamp(suppression.pausedUntil, resolveMessage)}</Var> for
                        this session.
                      </T>
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  <Badge variant="warning" size="sm">
                    {suppression.activeReason === "quiet_hours" ? (
                      <T>Quiet hours active</T>
                    ) : (
                      <T>DND active</T>
                    )}
                  </Badge>
                  <span className="text-muted-foreground">
                    <T>Non-urgent coordinator alerts are currently suppressed.</T>
                  </span>
                </>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {suppression.paused && canUpdateConfig ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={savingAttention || config === null}
                  onClick={() => void handleResumeSuppression()}
                >
                  {suppression.pausedReason === "quiet_hours" ? (
                    <T>Re-enable Quiet Hours</T>
                  ) : (
                    <T>Re-enable DND</T>
                  )}
                </Button>
              ) : null}
              <Button size="xs" variant="ghost" onClick={openSettings}>
                <T>Configure</T>
              </Button>
            </div>
          </div>
        ) : null}

        <section
          ref={outboxSectionRef}
          aria-label={gt`Outbox Notifications`}
          data-overview-section="outbox"
          className="flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                <T context="Project Hub Inbox heading">Inbox</T>
              </h2>
              {urgentUnreadCount > 0 ? (
                <Badge variant="destructive" size="sm">
                  <T>
                    <Var>{urgentUnreadCount}</Var> urgent
                  </T>
                </Badge>
              ) : null}
              {unreadOutboxCount > 0 ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  <T>
                    <Var>{unreadOutboxCount}</Var> unread
                  </T>
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {unreadOutboxCount > 0 && canMarkAllOutboxRead ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={markingAllRead}
                  onClick={() => void handleMarkAllRead()}
                >
                  <CheckCheckIcon />
                  <T>Mark all read</T>
                </Button>
              ) : null}
              <ToggleGroup
                value={[outboxFilter]}
                onValueChange={(next) => {
                  const picked = next[0];
                  if (picked === "unread" || picked === "urgent" || picked === "all") {
                    setOutboxFilter(picked);
                  }
                }}
                aria-label={gt`Filter outbox notifications`}
              >
                <Toggle value="unread">
                  <T>Unread</T>
                </Toggle>
                <Toggle value="urgent">
                  <T>Urgent</T>
                </Toggle>
                <Toggle value="all">
                  <T>
                    All (<Var>{outboxCounts.total}</Var>)
                  </T>
                </Toggle>
              </ToggleGroup>
            </div>
          </div>

          {outboxHistoryError !== null ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <span className="min-w-0 flex-1 wrap-anywhere">{outboxHistoryError}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setOutboxHistoryRetryNonce((nonce) => nonce + 1)}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}

          {visibleOutbox.length === 0 ? (
            showCaughtUpPulse ? (
              <div data-inbox-caught-up-pulse="" className="flex flex-col gap-5">
                <div className="flex items-center gap-2 border-y border-border/70 py-2.5 text-xs text-muted-foreground">
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>
                    <T>All caught up</T>
                  </span>
                </div>

                {hasInMotionSection ? (
                  <div data-inbox-pulse-section="in-motion" className="flex flex-col gap-1.5">
                    <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>In motion</T>
                    </h3>
                    <div className="divide-y divide-border/70 border-y border-border/70">
                      {inMotionTasks.map((task) => {
                        const displayStatus = boardTaskDisplayStatus(task);
                        const isInReview = displayStatus === "in_review";
                        return (
                          <button
                            key={task.id}
                            type="button"
                            data-inbox-pulse-task-id={task.id}
                            disabled={onNavigateTab === undefined}
                            onClick={() =>
                              onNavigateTab?.("board", {
                                boardStatus: "all",
                                boardTaskId: task.id,
                              })
                            }
                            className="flex w-full items-center gap-2.5 py-2.5 text-left transition-colors hover:bg-accent/40 disabled:cursor-default disabled:hover:bg-transparent"
                          >
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full bg-warning-foreground/80"
                            />
                            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                              {task.title}
                            </span>
                            <span
                              className={cn(
                                "shrink-0 text-xs",
                                isInReview
                                  ? "font-medium text-warning-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {isInReview ? (
                                <T context="board task status">In review</T>
                              ) : (
                                <T context="inbox pulse task status">In progress</T>
                              )}
                            </span>
                            {onNavigateTab ? (
                              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                            ) : null}
                          </button>
                        );
                      })}

                      {nextScheduledTimer !== null ? (
                        <button
                          type="button"
                          data-inbox-pulse-timer-id={nextScheduledTimer.id}
                          disabled={onNavigateTab === undefined}
                          onClick={() => onNavigateTab?.("automation")}
                          className="flex w-full items-center gap-2.5 py-2.5 text-left transition-colors hover:bg-accent/40 disabled:cursor-default disabled:hover:bg-transparent"
                        >
                          <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                            {nextScheduledTimer.title}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                            {formatHubTimestamp(nextScheduledTimer.nextFireAt, resolveMessage)}
                          </span>
                          {onNavigateTab ? (
                            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                          ) : null}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {recentlyHandledOutbox.length > 0 ? (
                  <div
                    data-inbox-pulse-section="recently-handled"
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                        <T>Recently handled</T>
                      </h3>
                      <Button size="xs" variant="ghost" onClick={() => setOutboxFilter("all")}>
                        <T>View all</T>
                      </Button>
                    </div>
                    <div className="divide-y divide-border/70 border-y border-border/70">
                      {recentlyHandledOutbox.map((message) => {
                        const isExpanded = expandedOutboxIds.has(message.id);
                        const trimmedBody = message.body.trim();
                        const isLongBody = isLongOutboxBody(trimmedBody);
                        const bodyPreview =
                          message.answer == null && trimmedBody.length > 0
                            ? summarizeOutboxBodyPreview(trimmedBody)
                            : "";
                        const handledAt =
                          message.answer?.answeredAt ?? message.readAt ?? message.createdAt;
                        return (
                          <div
                            key={message.id}
                            data-inbox-pulse-handled-id={message.id}
                            className="flex flex-col py-2.5"
                          >
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              onClick={() => toggleOutboxExpanded(message.id)}
                              className="flex w-full flex-col gap-0.5 text-left transition-colors hover:opacity-80"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
                                  {message.title}
                                </span>
                                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                  {formatHubTimestamp(handledAt, resolveMessage)}
                                </span>
                              </div>
                              {!isExpanded && message.answer != null ? (
                                <span className="inline-flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground/80">
                                  <CheckIcon className="size-3 shrink-0" />
                                  <span className="truncate">{message.answer.label}</span>
                                </span>
                              ) : !isExpanded && bodyPreview.length > 0 ? (
                                <span className="truncate text-xs text-muted-foreground/80">
                                  {bodyPreview}
                                </span>
                              ) : null}
                            </button>

                            {isExpanded ? (
                              <div className="mt-2.5 flex min-w-0 flex-col gap-2">
                                {trimmedBody.length > 0 ? (
                                  <div className="min-w-0 overflow-hidden">
                                    <ChatMarkdown
                                      text={message.body}
                                      cwd={workspaceRoot}
                                      environmentId={environmentId}
                                      lineBreaks
                                      headingLevelOffset={3}
                                      className={OUTBOX_MARKDOWN_COMPACT_CLASS}
                                    />
                                  </div>
                                ) : null}
                                <OutboxQuestionChoices
                                  environmentId={environmentId}
                                  message={message}
                                  supportsCustomAnswer={
                                    snapshot.supportsOutboxCustomAnswer === true
                                  }
                                  supportsOptionlessReply={
                                    snapshot.supportsOutboxOptionlessReply === true
                                  }
                                  customReplyDraft={customDraftsById.get(message.id)}
                                  onCustomReplyDraftChange={(next) =>
                                    setCustomDraft(message.id, next, message)
                                  }
                                  onAnswered={applyOutboxMessageUpdate}
                                />
                                {isLongBody ||
                                (message.relatedArtifactId && onOpenArtifact) ||
                                (message.relatedTaskId && onNavigateTab) ||
                                (canGrantReviewRound &&
                                  findReviewCappedTaskForOutboxMessage(message, snapshot) !==
                                    null) ? (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {renderGrantReviewRoundButton(message)}
                                    {isLongBody ? (
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => setReadingOutboxId(message.id)}
                                      >
                                        <Maximize2Icon />
                                        <T>Read full brief</T>
                                      </Button>
                                    ) : null}
                                    {message.relatedTaskId && onNavigateTab ? (
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        onClick={() =>
                                          onNavigateTab("board", {
                                            boardStatus: "all",
                                            boardTaskId: message.relatedTaskId!,
                                          })
                                        }
                                      >
                                        <KanbanIcon />
                                        <T>Open board</T>
                                      </Button>
                                    ) : null}
                                    {message.relatedArtifactId && onOpenArtifact ? (
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => onOpenArtifact(message.relatedArtifactId!)}
                                      >
                                        <FileCode2Icon />
                                        <T>Open artifact</T>
                                      </Button>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : outboxHistoryLoading ? (
              <p className="border-t border-border py-3 text-xs text-muted-foreground">
                <T>Loading…</T>
              </p>
            ) : outboxHistoryError === null ? (
              <p className="border-t border-border py-6 text-center text-xs text-muted-foreground">
                {outboxFilter === "all" ? (
                  <T>No outbox notifications yet.</T>
                ) : (
                  <T>No urgent alerts.</T>
                )}
              </p>
            ) : null
          ) : (
            <div className="flex flex-col border-t border-border">
              <div className="divide-y divide-border/70">
                {visibleOutbox.map((message) => {
                  const isUnread = message.status === "pending" || message.status === "delivered";
                  const isBusy = busyOutboxId === message.id || markingAllRead;
                  const trimmedBody = message.body.trim();
                  const isLongBody = isLongOutboxBody(trimmedBody);
                  const isExpanded = expandedOutboxIds.has(message.id);
                  const showSeverityBadge =
                    message.level === "urgent" || message.level === "attention";
                  return (
                    <div
                      key={message.id}
                      data-outbox-message-id={message.id}
                      className="flex flex-col gap-2 py-3.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                          {isUnread ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                message.level === "urgent"
                                  ? "bg-destructive-foreground"
                                  : "bg-primary",
                              )}
                            />
                          ) : null}
                          <span className="text-sm font-medium text-foreground">
                            {message.title}
                          </span>
                          {showSeverityBadge ? (
                            <Badge variant={outboxLevelBadgeVariant(message.level)} size="sm">
                              {outboxLevelLabel(message.level, resolveMessage)}
                            </Badge>
                          ) : null}
                          {message.status === "pending" && message.deliverAfter ? (
                            <Badge variant="outline" size="sm">
                              <T>Deferred</T>
                            </Badge>
                          ) : message.status === "suppressed" ? (
                            <Badge variant="outline" size="sm">
                              <T>Suppressed</T>
                            </Badge>
                          ) : message.status === "dismissed" ? (
                            <Badge variant="outline" size="sm">
                              <T>Dismissed</T>
                            </Badge>
                          ) : null}
                          {message.status === "pending" && message.deliverAfter ? (
                            <span className="text-xs text-muted-foreground">
                              {gt`Deferred until ${{ when: formatHubTimestamp(message.deliverAfter, resolveMessage) }}`}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {formatHubTimestamp(message.createdAt, resolveMessage)}
                          </span>
                          {isUnread && canMarkOutboxRead ? (
                            <Button
                              size="micro"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleMarkRead(message.id)}
                            >
                              <CheckIcon />
                              <T>Mark Read</T>
                            </Button>
                          ) : null}
                          {message.status !== "dismissed" && canDismissOutbox ? (
                            <Button
                              size="micro"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleDismiss(message.id)}
                            >
                              <XIcon />
                              <T>Dismiss</T>
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {trimmedBody.length > 0 ? (
                        <div className={cn("flex min-w-0 flex-col gap-1.5", isUnread && "ps-3.5")}>
                          <div
                            className={
                              isLongBody && !isExpanded
                                ? "relative max-h-36 min-w-0 overflow-hidden"
                                : "min-w-0 overflow-hidden"
                            }
                          >
                            <ChatMarkdown
                              text={message.body}
                              cwd={workspaceRoot}
                              environmentId={environmentId}
                              lineBreaks
                              headingLevelOffset={3}
                              className={OUTBOX_MARKDOWN_COMPACT_CLASS}
                            />
                            {isLongBody && !isExpanded ? (
                              <div
                                aria-hidden
                                className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent"
                              />
                            ) : null}
                          </div>
                          {isLongBody ? (
                            <div className="flex flex-wrap items-center gap-1">
                              <Button
                                size="xs"
                                variant="ghost"
                                aria-expanded={isExpanded}
                                onClick={() => toggleOutboxExpanded(message.id)}
                              >
                                {isExpanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
                                {isExpanded ? <T>Show less</T> : <T>Read more</T>}
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => setReadingOutboxId(message.id)}
                              >
                                <Maximize2Icon />
                                <T>Read full brief</T>
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      <div className={cn("empty:hidden", isUnread && "ps-3.5")}>
                        <OutboxQuestionChoices
                          environmentId={environmentId}
                          message={message}
                          supportsCustomAnswer={snapshot.supportsOutboxCustomAnswer === true}
                          supportsOptionlessReply={snapshot.supportsOutboxOptionlessReply === true}
                          customReplyDraft={customDraftsById.get(message.id)}
                          onCustomReplyDraftChange={(next) =>
                            setCustomDraft(message.id, next, message)
                          }
                          onAnswered={applyOutboxMessageUpdate}
                        />
                      </div>

                      {(message.relatedArtifactId && onOpenArtifact) ||
                      (message.relatedTaskId && onNavigateTab) ||
                      (canGrantReviewRound &&
                        findReviewCappedTaskForOutboxMessage(message, snapshot) !== null) ? (
                        <div
                          className={cn(
                            "flex flex-wrap items-center gap-1.5",
                            isUnread && "ps-3.5",
                          )}
                        >
                          {renderGrantReviewRoundButton(message)}
                          {message.relatedTaskId && onNavigateTab ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => onNavigateTab("board")}
                            >
                              <KanbanIcon />
                              <T>Open board</T>
                            </Button>
                          ) : null}
                          {message.relatedArtifactId && onOpenArtifact ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => onOpenArtifact(message.relatedArtifactId!)}
                            >
                              <FileCode2Icon />
                              <T>Open artifact</T>
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {loadOlderOutboxError !== null ? (
                <div
                  role="alert"
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">{loadOlderOutboxError}</span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loadingOlderOutbox}
                    onClick={() => void handleLoadOlderOutbox()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}

              {outboxHasMore || outboxTotalCount > visibleOutbox.length ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {gt`Showing ${{ shown: visibleOutbox.length }} of ${{ total: outboxTotalCount }}`}
                  </span>
                  {outboxHasMore ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={loadingOlderOutbox}
                      onClick={() => void handleLoadOlderOutbox()}
                    >
                      {loadingOlderOutbox ? <T>Loading older…</T> : <T>Load older</T>}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      {onOpenSettings === undefined ? (
        <ProjectHubSettingsSheet
          open={localSettingsOpen}
          onOpenChange={setLocalSettingsOpen}
          environmentId={environmentId}
          projectId={projectId}
          workspaceRoot={workspaceRoot}
          snapshot={snapshot}
          onNavigateTab={onNavigateTab}
        />
      ) : null}

      <Dialog
        open={readingOutboxMessage !== null}
        onOpenChange={(open) => {
          if (!open) setReadingOutboxId(null);
        }}
      >
        <DialogPopup className="sm:max-w-3xl">
          {readingOutboxMessage !== null ? (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2 pe-8">
                  <Badge variant={outboxLevelBadgeVariant(readingOutboxMessage.level)} size="sm">
                    {outboxLevelLabel(readingOutboxMessage.level, resolveMessage)}
                  </Badge>
                  {readingOutboxMessage.status === "pending" &&
                  readingOutboxMessage.deliverAfter ? (
                    <Badge variant="outline" size="sm">
                      <T>Deferred</T>
                    </Badge>
                  ) : readingOutboxMessage.status === "suppressed" ? (
                    <Badge variant="outline" size="sm">
                      <T>Suppressed</T>
                    </Badge>
                  ) : readingOutboxMessage.status === "dismissed" ? (
                    <Badge variant="outline" size="sm">
                      <T>Dismissed</T>
                    </Badge>
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    {formatHubTimestamp(readingOutboxMessage.createdAt, resolveMessage)}
                  </span>
                </div>
                <DialogTitle>{readingOutboxMessage.title}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                {readingOutboxMessage.body.trim().length > 0 ? (
                  <ChatMarkdown
                    text={readingOutboxMessage.body}
                    cwd={workspaceRoot}
                    environmentId={environmentId}
                    lineBreaks
                    className={OUTBOX_MARKDOWN_READER_CLASS}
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
              </DialogPanel>
              <DialogFooter>
                {renderGrantReviewRoundButton(readingOutboxMessage)}
                {readingOutboxMessage.relatedArtifactId && onOpenArtifact ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const artifactId = readingOutboxMessage.relatedArtifactId!;
                      setReadingOutboxId(null);
                      onOpenArtifact(artifactId);
                    }}
                  >
                    <FileCode2Icon />
                    <T>Open artifact</T>
                  </Button>
                ) : null}
                {(readingOutboxMessage.status === "pending" ||
                  readingOutboxMessage.status === "delivered") &&
                canMarkOutboxRead ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyOutboxId === readingOutboxMessage.id}
                    onClick={() => void handleMarkRead(readingOutboxMessage.id)}
                  >
                    <CheckIcon />
                    <T>Mark Read</T>
                  </Button>
                ) : null}
                {readingOutboxMessage.status !== "dismissed" && canDismissOutbox ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyOutboxId === readingOutboxMessage.id}
                    onClick={() => void handleDismiss(readingOutboxMessage.id)}
                  >
                    <XIcon />
                    <T>Dismiss</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="secondary" onClick={() => setReadingOutboxId(null)}>
                  <T>Close</T>
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </ScrollArea>
  );
}
