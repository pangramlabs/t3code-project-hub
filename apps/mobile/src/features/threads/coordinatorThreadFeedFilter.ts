import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import {
  classifyCoordinatorTurns,
  collapseCoordinatorBackgroundRows,
  extractCoordinatorBackgroundGroups,
  findCoordinatorBackgroundGroupIdForEntry,
  parseCoordinatorAutomatedPrompt,
  type ClassifiedCoordinatorTurn,
  type CoordinatorThreadViewMode,
  type CoordinatorTurnClassificationInput,
  type CoordinatorWorkItemLike,
} from "@t3tools/client-runtime/project-hub-coordinator-thread";

import {
  feedEntryHistoryEndOrdinal,
  LIVE_ACTIVITY_ROW_ID,
  type ThreadFeedEntry,
  type ThreadFeedMessage,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { CoordinatorBackgroundGroupFeedEntry, ThreadFeedRow } from "./pending-thread-feed";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function mobileFeedEntryRunId(entry: ThreadFeedEntry): RunId | null {
  if (entry.type === "message") return entry.message.runId;
  if ("runId" in entry) return entry.runId ?? null;
  return null;
}

function mobileMessageIsSteer(message: ThreadFeedMessage): boolean {
  return message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer";
}

function notificationFromFeedEntry(entry: ThreadFeedRow): OrchestrationV2Notification | null {
  if (entry.type !== "activity-group") return null;
  for (const activity of entry.activities) {
    const item = activity.projectedItem.item;
    if (item.type === "notification") {
      return item;
    }
  }
  return null;
}

export function coordinatorAutomatedPromptRowIdForMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
  messageId: string | null | undefined,
): string | null {
  if (!messageId) return null;
  const entry = feed.find(
    (candidate) =>
      candidate.type === "message" &&
      candidate.message.role === "user" &&
      candidate.message.id === messageId,
  );
  if (entry?.type !== "message" || entry.message.attachments.length > 0) {
    return null;
  }
  return parseCoordinatorAutomatedPrompt(entry.message) !== null
    ? `coordinator-prompt:${entry.message.id}`
    : null;
}

export function classifyMobileFeedCoordinatorTurns(
  feed: ReadonlyArray<ThreadFeedEntry>,
  options?: {
    readonly unsettledRunId?: RunId | null;
    readonly runlessWorkActive?: boolean;
  },
): ReadonlyArray<ClassifiedCoordinatorTurn> {
  const unsettledRunId = options?.unsettledRunId ?? null;
  const runlessWorkActive = options?.runlessWorkActive === true;
  const inputs: Array<{
    id: string;
    createdAt: string | null;
    runId: RunId | null;
    runIds: Set<RunId>;
    isSteer: boolean;
    userMessage?: ThreadFeedMessage | undefined;
    delegatedNotification?: OrchestrationV2Notification | undefined;
    notification?: OrchestrationV2Notification | undefined;
    workItems: Array<CoordinatorWorkItemLike>;
    entryIds: Array<string>;
    hasPendingUserAction: boolean;
    hasSentUserMessage: boolean;
    hasRenderedHtml: boolean;
    hasStreamingMessage: boolean;
    hasInProgressActivity: boolean;
  }> = [];
  let current: (typeof inputs)[number] | null = null;

  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      const runIds = new Set<RunId>();
      if (entry.message.runId !== null) runIds.add(entry.message.runId);
      current = {
        id: entry.message.id,
        createdAt: entry.createdAt,
        runId: entry.message.runId,
        runIds,
        isSteer: mobileMessageIsSteer(entry.message),
        userMessage: entry.message,
        workItems: [],
        entryIds: [entry.id, entry.message.id],
        hasPendingUserAction: false,
        hasSentUserMessage: false,
        hasRenderedHtml: false,
        hasStreamingMessage: false,
        hasInProgressActivity: false,
      };
      inputs.push(current);
      continue;
    }
    const notification = notificationFromFeedEntry(entry);
    if (notification !== null && entry.type === "activity-group") {
      const entryRunId = entry.runId ?? null;
      const runIds = new Set<RunId>();
      if (entryRunId !== null) runIds.add(entryRunId);
      const entryIds = [entry.id];
      const workItems: Array<CoordinatorWorkItemLike> = [];
      let hasInProgressActivity = false;
      for (const activity of entry.activities) {
        if (activity.id !== entry.id) entryIds.push(activity.id);
        if (activity.live === true || activity.lifecycleStatus === "inProgress") {
          hasInProgressActivity = true;
        }
        if (activity.projectedItem.item.type !== "notification") {
          workItems.push({
            ...activity.workEntry,
            toolLifecycleStatus:
              activity.workEntry.toolLifecycleStatus ??
              (activity.status === "failure" ? "failed" : activity.lifecycleStatus),
            projectedItem: activity.projectedItem,
          });
        }
      }
      current = {
        id: entry.id,
        createdAt: entry.createdAt,
        runId: entryRunId,
        runIds,
        isSteer: false,
        ...(notification.source.kind === "delegated_task"
          ? { delegatedNotification: notification }
          : { notification }),
        workItems,
        entryIds,
        hasPendingUserAction: false,
        hasSentUserMessage: false,
        hasRenderedHtml: false,
        hasStreamingMessage: false,
        hasInProgressActivity,
      };
      inputs.push(current);
      continue;
    }
    if (current === null) continue;
    current.entryIds.push(entry.id);
    const entryRunId = mobileFeedEntryRunId(entry);
    if (entryRunId !== null) {
      current.runIds.add(entryRunId);
      if (current.runId === null) current.runId = entryRunId;
    }
    if (entry.type === "message") {
      if (entry.message.id !== entry.id) current.entryIds.push(entry.message.id);
      if (entry.message.streaming) {
        current.hasStreamingMessage = true;
      }
    } else if (entry.type === "sent-message") {
      current.hasSentUserMessage = true;
    } else if (entry.type === "html-render") {
      current.hasRenderedHtml = true;
    } else if (entry.type === "activity-group") {
      for (const activity of entry.activities) {
        if (activity.live === true || activity.lifecycleStatus === "inProgress") {
          current.hasInProgressActivity = true;
        }
        current.workItems.push({
          ...activity.workEntry,
          toolLifecycleStatus:
            activity.workEntry.toolLifecycleStatus ??
            (activity.status === "failure" ? "failed" : activity.lifecycleStatus),
          projectedItem: activity.projectedItem,
        });
      }
    }
  }

  let anyTurnMatchedActive = false;
  const classificationInputs: Array<CoordinatorTurnClassificationInput> = inputs.map((turn) => {
    const isActive =
      turn.hasStreamingMessage ||
      (unsettledRunId !== null && turn.runIds.has(unsettledRunId)) ||
      ((unsettledRunId !== null || runlessWorkActive) && turn.hasInProgressActivity);
    if (isActive) anyTurnMatchedActive = true;
    return {
      id: turn.id,
      createdAt: turn.createdAt,
      runId: turn.runId,
      isSteer: turn.isSteer,
      userMessage: turn.userMessage,
      delegatedNotification: turn.delegatedNotification,
      notification: turn.notification,
      workItems: turn.workItems,
      entryIds: turn.entryIds,
      hasPendingUserAction: turn.hasPendingUserAction,
      hasSentUserMessage: turn.hasSentUserMessage,
      hasRenderedHtml: turn.hasRenderedHtml,
      isActive,
    };
  });

  if (
    !anyTurnMatchedActive &&
    (runlessWorkActive || unsettledRunId !== null) &&
    inputs.length > 0
  ) {
    const lastIndex = inputs.length - 1;
    const lastTurn = inputs[lastIndex]!;
    if (runlessWorkActive || lastTurn.runIds.size === 0) {
      classificationInputs[lastIndex] = {
        ...classificationInputs[lastIndex]!,
        isActive: true,
      };
    }
  }

  return classifyCoordinatorTurns(classificationInputs);
}

export function findMobileCoordinatorBackgroundGroupIdForMessage(
  feed: ReadonlyArray<ThreadFeedEntry>,
  messageId: string | null | undefined,
  options?: {
    readonly unsettledRunId?: RunId | null;
    readonly runlessWorkActive?: boolean;
  },
): string | null {
  if (!messageId) return null;
  const turns = classifyMobileFeedCoordinatorTurns(feed, options);
  const groups = extractCoordinatorBackgroundGroups(turns);
  return findCoordinatorBackgroundGroupIdForEntry(groups, messageId);
}

export function applyCoordinatorFilterToThreadFeed(input: {
  readonly rawFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly presentedFeed: ReadonlyArray<ThreadFeedRow>;
  readonly viewMode: CoordinatorThreadViewMode | undefined;
  readonly expandedGroupIds: ReadonlySet<string>;
  readonly unsettledRunId?: RunId | null;
  readonly runlessWorkActive?: boolean;
}): ReadonlyArray<ThreadFeedRow> {
  if (input.viewMode !== "for_me") {
    return input.presentedFeed;
  }

  const turns = classifyMobileFeedCoordinatorTurns(input.rawFeed, {
    unsettledRunId: input.unsettledRunId,
    runlessWorkActive: input.runlessWorkActive,
  });
  return collapseCoordinatorBackgroundRows<ThreadFeedRow, CoordinatorBackgroundGroupFeedEntry>({
    rows: input.presentedFeed,
    turns,
    expandedGroupIds: input.expandedGroupIds ?? EMPTY_STRING_SET,
    getAnchorTurnId: (row) =>
      row.type === "message" && row.message.role === "user"
        ? row.message.id
        : notificationFromFeedEntry(row) !== null
          ? row.id
          : null,
    isTrailingPinnedRow: (row) =>
      row.type === "guest-pending" ||
      row.type === "pending-fold" ||
      row.id === LIVE_ACTIVITY_ROW_ID ||
      (row.type === "run-fold" && row.workingSince !== undefined),
    createGroupRow: ({ group, expanded, memberRows }) => {
      const historyEndOrdinal = memberRows
        .map((row) =>
          row.type === "guest-pending" ||
          row.type === "pending-fold" ||
          row.type === "coordinator-background-group"
            ? undefined
            : feedEntryHistoryEndOrdinal(row),
        )
        .findLast((ordinal) => ordinal !== undefined);
      return {
        type: "coordinator-background-group",
        id: group.id,
        groupId: group.id,
        createdAt: group.createdAt ?? "",
        turnCount: group.turnCount,
        eventCount: group.eventCount,
        breakdown: group.breakdown,
        expanded,
        memberTurnIds: group.turnIds,
        ...(historyEndOrdinal === undefined ? {} : { historyEndOrdinal }),
      };
    },
  });
}
