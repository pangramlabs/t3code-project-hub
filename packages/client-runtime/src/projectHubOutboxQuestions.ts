import {
  boardTaskDisplayStatus,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectBoardTask,
  type ProjectHubSnapshot,
  type ProjectHubTimer,
  type ProjectOutboxAnswer,
  type ProjectOutboxCounts,
  type ProjectOutboxMessage,
  type ProjectOutboxOption,
} from "@t3tools/contracts/projectHub";
import * as Cause from "effect/Cause";

export interface OutboxQuestionChoice extends ProjectOutboxOption {
  readonly selected: boolean;
}

export interface OutboxCustomReplyDraft {
  readonly open: boolean;
  readonly text: string;
  readonly expectedRevision: number | undefined;
}

const LONG_OUTBOX_BODY_CHARS = 280;
const LONG_OUTBOX_BODY_NEWLINES = 5;
const LONG_BANNER_BODY_CHARS = 180;
const LONG_BANNER_BODY_NEWLINES = 3;

function exceedsTextThreshold(text: string, maxChars: number, maxNewlines: number): boolean {
  const trimmed = text.trim();
  if (trimmed.length > maxChars) return true;
  let newlineCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) {
      newlineCount += 1;
      if (newlineCount >= maxNewlines) return true;
    }
  }
  return false;
}

/** Whether an Outbox body in Overview is long enough to offer inline expand and a full reader. */
export function isLongOutboxBody(body: string): boolean {
  return exceedsTextThreshold(body, LONG_OUTBOX_BODY_CHARS, LONG_OUTBOX_BODY_NEWLINES);
}

/** Whether a question body inside the compact Coordinator banner should offer a "Read more" toggle. */
export function isLongCoordinatorQuestionBody(body: string): boolean {
  return exceedsTextThreshold(body, LONG_BANNER_BODY_CHARS, LONG_BANNER_BODY_NEWLINES);
}

/** Whether the stored answer is a free-form "Other" reply rather than one of the canned options. */
export function isCustomOutboxAnswer(
  answer: Pick<ProjectOutboxAnswer, "optionId" | "isCustom"> | null | undefined,
): boolean {
  if (answer == null) return false;
  if (answer.isCustom !== undefined) return answer.isCustom;
  return answer.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID;
}

/** Answer revision for optimistic concurrency (0 when unanswered; undefined on older hosts once answered). */
export function outboxMessageAnswerRevision(
  message: Pick<ProjectOutboxMessage, "answer" | "answerRevision">,
): number | undefined {
  if (message.answerRevision !== undefined) return message.answerRevision;
  return message.answer == null ? 0 : undefined;
}

/** Extracts `"conflict"` or `"not_found"` when an outbox answer fails because the question changed concurrently. */
export function outboxAnswerStaleCode(
  cause: Cause.Cause<unknown>,
): "conflict" | "not_found" | null {
  const error = Cause.squash(cause);
  if (error === null || typeof error !== "object") return null;
  const candidate = error as { readonly _tag?: unknown; readonly code?: unknown };
  if (
    candidate._tag === "ProjectHubRequestError" &&
    (candidate.code === "conflict" || candidate.code === "not_found")
  ) {
    return candidate.code;
  }
  return null;
}

/** The message's one-tap choices with the current answer marked, or none for a plain notice. */
export function outboxQuestionChoices(
  message: Pick<ProjectOutboxMessage, "options" | "answer">,
): ReadonlyArray<OutboxQuestionChoice> {
  const answerId = isCustomOutboxAnswer(message.answer) ? null : (message.answer?.optionId ?? null);
  return (message.options ?? []).map((option) => ({
    ...option,
    selected: option.id === answerId,
  }));
}

function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Chronological UTC epoch descending with binary `id DESC` tie-breaker, matching server SQL. */
export function compareOutboxMessagesDesc(
  left: Pick<ProjectOutboxMessage, "createdAt" | "id">,
  right: Pick<ProjectOutboxMessage, "createdAt" | "id">,
): number {
  const leftMs = parseTimestampMs(left.createdAt);
  const rightMs = parseTimestampMs(right.createdAt);
  if (leftMs !== null && rightMs !== null) {
    if (leftMs !== rightMs) return rightMs - leftMs;
  } else if (leftMs !== null) {
    return -1;
  } else if (rightMs !== null) {
    return 1;
  }
  if (left.id === right.id) return 0;
  return right.id > left.id ? 1 : -1;
}

/** Questions still waiting on the user, plus any with an active draft being edited, newest first. */
export function openOutboxQuestions(
  outbox: ReadonlyArray<ProjectOutboxMessage>,
  retainedMessageIds?: ReadonlySet<string>,
): ReadonlyArray<ProjectOutboxMessage> {
  return outbox
    .filter(
      (message) =>
        (message.options?.length ?? 0) > 0 &&
        ((message.answer == null &&
          message.status !== "dismissed" &&
          message.status !== "suppressed") ||
          retainedMessageIds?.has(message.id) === true),
    )
    .sort(compareOutboxMessagesDesc);
}

export const PROJECT_HUB_OUTBOX_PAGE_LIMIT = 50;
const PROJECT_HUB_OUTBOX_MAX_PAGE_LIMIT = 200;
const MAX_OUTBOX_REFRESH_PAGES = 20;

export type ProjectHubOutboxFilter = "unread" | "urgent" | "all";

export function matchesProjectHubOutboxFilter(
  message: Pick<ProjectOutboxMessage, "level" | "status">,
  filter: ProjectHubOutboxFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "urgent") {
    return (
      message.level === "urgent" &&
      message.status !== "suppressed" &&
      message.status !== "dismissed"
    );
  }
  return message.status === "delivered" && message.level !== "silent";
}

/** Resolves authoritative server outbox counts, falling back to `snapshot.outbox` on older hosts. */
export function resolveProjectHubOutboxCounts(
  snapshot: Pick<ProjectHubSnapshot, "outbox" | "outboxCounts">,
): ProjectOutboxCounts {
  if (snapshot.outboxCounts !== undefined) {
    return snapshot.outboxCounts;
  }
  let unread = 0;
  let urgentUnread = 0;
  let pending = 0;
  let delivered = 0;
  let read = 0;
  let dismissed = 0;
  let suppressed = 0;
  for (const item of snapshot.outbox) {
    switch (item.status) {
      case "pending":
        pending += 1;
        break;
      case "delivered":
        delivered += 1;
        if (item.level !== "silent") {
          unread += 1;
        }
        if (item.level === "urgent") {
          urgentUnread += 1;
        }
        break;
      case "read":
        read += 1;
        break;
      case "dismissed":
        dismissed += 1;
        break;
      case "suppressed":
        suppressed += 1;
        break;
    }
  }
  return {
    total: snapshot.outbox.length,
    unread,
    urgentUnread,
    pending,
    delivered,
    read,
    dismissed,
    suppressed,
  };
}

/** Whether the active Outbox filter has server rows beyond the bounded `snapshot.outbox` slice. */
export function isProjectHubOutboxFilterTruncated(
  snapshot: Pick<ProjectHubSnapshot, "outbox" | "outboxCounts">,
  filter: ProjectHubOutboxFilter,
): boolean {
  if (snapshot.outboxCounts === undefined) {
    return false;
  }
  if (filter === "unread") {
    const snapshotUnread = snapshot.outbox.filter((item) =>
      matchesProjectHubOutboxFilter(item, "unread"),
    ).length;
    return snapshot.outboxCounts.unread > snapshotUnread;
  }
  return snapshot.outboxCounts.total > snapshot.outbox.length;
}

/** Deterministic fingerprint of Outbox counts and snapshot rows to trigger reconciliation only on Outbox changes. */
export function buildOutboxSnapshotSignature(
  snapshot: Pick<ProjectHubSnapshot, "outbox" | "outboxCounts">,
): string {
  const counts = snapshot.outboxCounts;
  const countsPart =
    counts === undefined
      ? "none"
      : `${counts.total}:${counts.unread}:${counts.urgentUnread}:${counts.pending}:${counts.delivered}:${counts.read}:${counts.dismissed}:${counts.suppressed}`;
  const itemsPart = snapshot.outbox
    .map(
      (item) =>
        `${item.id}|${item.status}|${item.level}|${item.readAt ?? ""}|${item.deliveredAt ?? ""}|${item.answerRevision ?? ""}|${item.answer?.optionId ?? ""}|${item.answer?.answeredAt ?? ""}`,
    )
    .join(";");
  return `${countsPart}#${itemsPart}`;
}

function outboxMessagesShallowEqual(
  left: ProjectOutboxMessage,
  right: ProjectOutboxMessage,
): boolean {
  if (left === right) return true;
  return (
    left.id === right.id &&
    left.status === right.status &&
    left.level === right.level &&
    left.title === right.title &&
    left.body === right.body &&
    left.createdAt === right.createdAt &&
    left.deliveredAt === right.deliveredAt &&
    left.readAt === right.readAt &&
    left.answerRevision === right.answerRevision &&
    left.answer?.optionId === right.answer?.optionId &&
    left.answer?.label === right.answer?.label &&
    left.answer?.answeredAt === right.answer?.answeredAt
  );
}

/**
 * Merges live `snapshot.outbox` updates into a cursor-paged Outbox list without pulling older
 * out-of-window rows from `listForSnapshot`'s priority unions into an earlier page.
 */
export function mergePagedOutboxMessages(input: {
  readonly pagedMessages: ReadonlyArray<ProjectOutboxMessage>;
  readonly snapshotMessages: ReadonlyArray<ProjectOutboxMessage>;
  readonly filter: ProjectHubOutboxFilter;
  readonly hasMore: boolean;
}): {
  readonly messages: ReadonlyArray<ProjectOutboxMessage>;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly changed: boolean;
} {
  const snapshotById = new Map(input.snapshotMessages.map((item) => [item.id, item]));
  const byId = new Map<string, ProjectOutboxMessage>();
  let removedCount = 0;
  let oldestLoaded: ProjectOutboxMessage | null = null;

  for (const item of input.pagedMessages) {
    if (oldestLoaded === null || compareOutboxMessagesDesc(item, oldestLoaded) > 0) {
      oldestLoaded = item;
    }
    const latest = snapshotById.get(item.id) ?? item;
    if (matchesProjectHubOutboxFilter(latest, input.filter)) {
      byId.set(latest.id, latest);
    } else {
      removedCount += 1;
    }
  }

  let addedCount = 0;
  for (const snapItem of input.snapshotMessages) {
    if (byId.has(snapItem.id)) continue;
    if (!matchesProjectHubOutboxFilter(snapItem, input.filter)) continue;
    if (
      input.hasMore &&
      oldestLoaded !== null &&
      compareOutboxMessagesDesc(snapItem, oldestLoaded) > 0
    ) {
      continue;
    }
    byId.set(snapItem.id, snapItem);
    addedCount += 1;
  }

  const messages = [...byId.values()].sort(compareOutboxMessagesDesc);
  const changed =
    messages.length !== input.pagedMessages.length ||
    messages.some((item, index) => {
      const prev = input.pagedMessages[index];
      return prev === undefined || !outboxMessagesShallowEqual(item, prev);
    });

  return { messages, addedCount, removedCount, changed };
}

/** Overlays newer local confirmed updates onto a refreshed paged Outbox list. */
export function overlayLocalOutboxUpdates(input: {
  readonly messages: ReadonlyArray<ProjectOutboxMessage>;
  readonly localUpdates: ReadonlyArray<ProjectOutboxMessage>;
  readonly filter: ProjectHubOutboxFilter;
}): {
  readonly messages: ReadonlyArray<ProjectOutboxMessage>;
  readonly removedCount: number;
} {
  if (input.localUpdates.length === 0) {
    return { messages: input.messages, removedCount: 0 };
  }
  const byId = new Map<string, ProjectOutboxMessage>(input.messages.map((item) => [item.id, item]));
  let removedCount = 0;
  for (const updated of input.localUpdates) {
    if (matchesProjectHubOutboxFilter(updated, input.filter)) {
      if (byId.has(updated.id)) {
        byId.set(updated.id, updated);
      }
    } else if (byId.delete(updated.id)) {
      removedCount += 1;
    }
  }
  return {
    messages: [...byId.values()].sort(compareOutboxMessagesDesc),
    removedCount,
  };
}

/** Re-fetches the currently loaded Outbox window from the server so cross-device mutations outside `snapshot.outbox` reconcile cleanly. */
export async function refreshPagedOutboxWindow<TFailure>(input: {
  readonly loadedCount: number;
  readonly loadedPages: number;
  readonly fetchPage: (query: { readonly cursor?: string; readonly limit: number }) => Promise<
    | {
        readonly _tag: "Success";
        readonly value: {
          readonly messages: ReadonlyArray<ProjectOutboxMessage>;
          readonly nextCursor: string | null;
          readonly hasMore: boolean;
          readonly totalCount: number;
        };
      }
    | { readonly _tag: "Failure"; readonly cause: TFailure }
  >;
  readonly isCancelled: () => boolean;
}): Promise<
  | {
      readonly _tag: "Success";
      readonly messages: ReadonlyArray<ProjectOutboxMessage>;
      readonly nextCursor: string | null;
      readonly hasMore: boolean;
      readonly totalCount: number;
      readonly pagesFetched: number;
    }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failure"; readonly cause: TFailure }
> {
  const targetCount = Math.max(PROJECT_HUB_OUTBOX_PAGE_LIMIT, input.loadedCount);
  const maxPages = Math.min(
    MAX_OUTBOX_REFRESH_PAGES,
    Math.max(input.loadedPages, Math.ceil(targetCount / PROJECT_HUB_OUTBOX_MAX_PAGE_LIMIT) + 1),
  );
  const byId = new Map<string, ProjectOutboxMessage>();
  let cursor: string | null = null;
  let hasMore = false;
  let totalCount = 0;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const remaining = Math.max(PROJECT_HUB_OUTBOX_PAGE_LIMIT, targetCount - byId.size);
    const limit = Math.min(PROJECT_HUB_OUTBOX_MAX_PAGE_LIMIT, remaining);
    const result = await input.fetchPage({
      ...(cursor !== null ? { cursor } : {}),
      limit,
    });
    if (input.isCancelled()) {
      return { _tag: "Cancelled" };
    }
    if (result._tag === "Failure") {
      return { _tag: "Failure", cause: result.cause };
    }
    let addedThisPage = 0;
    for (const item of result.value.messages) {
      if (!byId.has(item.id)) {
        addedThisPage += 1;
      }
      byId.set(item.id, item);
    }
    pagesFetched += 1;
    cursor = result.value.nextCursor;
    hasMore = result.value.hasMore;
    totalCount = result.value.totalCount;

    if (!hasMore || cursor === null || byId.size >= input.loadedCount || addedThisPage === 0) {
      break;
    }
  }

  return {
    _tag: "Success",
    messages: [...byId.values()].sort(compareOutboxMessagesDesc),
    nextCursor: cursor,
    hasMore,
    totalCount,
    pagesFetched,
  };
}

const IN_MOTION_TASKS_LIMIT = 5;
const RECENTLY_HANDLED_OUTBOX_LIMIT = 5;

/** Selects active/claimed and in-review Board tasks for the caught-up Inbox pulse, prioritizing in-review then priority. */
export function selectInMotionTasks(
  tasks: ReadonlyArray<ProjectBoardTask>,
  limit: number = IN_MOTION_TASKS_LIMIT,
): ReadonlyArray<ProjectBoardTask> {
  if (limit <= 0) return [];
  return tasks
    .filter((task) => {
      const displayStatus = boardTaskDisplayStatus(task);
      return displayStatus === "in_review" || displayStatus === "claimed";
    })
    .sort((left, right) => {
      const leftInReview = boardTaskDisplayStatus(left) === "in_review" ? 0 : 1;
      const rightInReview = boardTaskDisplayStatus(right) === "in_review" ? 0 : 1;
      if (leftInReview !== rightInReview) return leftInReview - rightInReview;
      if (left.priority !== right.priority) return left.priority - right.priority;
      const leftUpdatedMs = parseTimestampMs(left.updatedAt);
      const rightUpdatedMs = parseTimestampMs(right.updatedAt);
      if (leftUpdatedMs !== null && rightUpdatedMs !== null && leftUpdatedMs !== rightUpdatedMs) {
        return rightUpdatedMs - leftUpdatedMs;
      }
      return left.seq - right.seq;
    })
    .slice(0, limit);
}

/** Picks the soonest enabled scheduled automation with a valid `nextFireAt` timestamp. */
export function selectNextScheduledTimer(
  timers: ReadonlyArray<ProjectHubTimer>,
): ProjectHubTimer | null {
  let best: ProjectHubTimer | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const timer of timers) {
    if (!timer.enabled || !timer.nextFireAt) continue;
    const ms = parseTimestampMs(timer.nextFireAt);
    if (ms === null) continue;
    if (best === null || ms < bestMs || (ms === bestMs && timer.id < best.id)) {
      best = timer;
      bestMs = ms;
    }
  }
  return best;
}

/** Whether an Outbox message belongs in the "Recently handled" list (read or answered, non-silent, not dismissed/suppressed). */
function isRecentlyHandledOutboxMessage(
  message: Pick<ProjectOutboxMessage, "level" | "status" | "options" | "answer">,
): boolean {
  if (message.level === "silent") return false;
  if (message.status === "dismissed" || message.status === "suppressed") return false;
  if (message.answer != null) return true;
  if (message.status === "read") {
    return (message.options?.length ?? 0) === 0;
  }
  return false;
}

/** Selects up to `limit` recently read/answered Outbox messages, newest handled first. */
export function selectRecentlyHandledOutbox(
  outbox: ReadonlyArray<ProjectOutboxMessage>,
  limit: number = RECENTLY_HANDLED_OUTBOX_LIMIT,
): ReadonlyArray<ProjectOutboxMessage> {
  if (limit <= 0) return [];
  return outbox
    .filter((message) => isRecentlyHandledOutboxMessage(message))
    .sort((left, right) => {
      const leftHandledMs = parseTimestampMs(
        left.answer?.answeredAt ?? left.readAt ?? left.createdAt,
      );
      const rightHandledMs = parseTimestampMs(
        right.answer?.answeredAt ?? right.readAt ?? right.createdAt,
      );
      if (leftHandledMs !== null && rightHandledMs !== null && leftHandledMs !== rightHandledMs) {
        return rightHandledMs - leftHandledMs;
      }
      return compareOutboxMessagesDesc(left, right);
    })
    .slice(0, limit);
}

export interface ReviewCappedOutboxTask {
  readonly task: ProjectBoardTask;
  readonly reviewRound: number;
  readonly effectiveCap: number;
}

/**
 * Returns the related non-terminal Board task when an Outbox message points to a task currently
 * at or over its effective review round cap (`maxRounds + reviewBonusRounds`).
 */
export function findReviewCappedTaskForOutboxMessage(
  message: Pick<ProjectOutboxMessage, "relatedTaskId">,
  snapshot: Pick<ProjectHubSnapshot, "tasks" | "config"> | null | undefined,
): ReviewCappedOutboxTask | null {
  if (snapshot == null) return null;
  const relatedTaskId = message.relatedTaskId;
  if (relatedTaskId === null || relatedTaskId.length === 0) return null;
  const task = snapshot.tasks.find((candidate) => candidate.id === relatedTaskId);
  if (task === undefined) return null;
  if (task.status === "completed" || task.status === "canceled" || task.status === "failed") {
    return null;
  }
  const baseMaxRounds =
    snapshot.config?.reviewPolicy.maxRounds ?? DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds;
  const effectiveCap = baseMaxRounds + (task.reviewBonusRounds ?? 0);
  if (task.reviewRound < effectiveCap) return null;
  return {
    task,
    reviewRound: task.reviewRound,
    effectiveCap,
  };
}

/** Extracts a clean single-line plain-text preview from an Outbox markdown body. */
export function summarizeOutboxBodyPreview(markdown: string): string {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)+/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return "";
}
