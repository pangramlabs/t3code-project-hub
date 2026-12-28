import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { GuestMessageAttribution } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2Notification,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { resolveUserMessagePresentation } from "./userMessage.ts";

export type CoordinatorThreadViewMode = "all" | "for_me";

export const DEFAULT_COORDINATOR_THREAD_VIEW_MODE: CoordinatorThreadViewMode = "for_me";

export function isCoordinatorThreadViewMode(value: unknown): value is CoordinatorThreadViewMode {
  return value === "all" || value === "for_me";
}

export type CoordinatorInboxEventCategory =
  | "outbox_answer"
  | "user_message"
  | "human_board_mention"
  | "artifact_comment"
  | "task_completed"
  | "task_failed"
  | "task_blocked"
  | "task_ready"
  | "lease_expired"
  | "thread_completed"
  | "thread_failed"
  | "thread_awaiting_input"
  | "timer_fired"
  | "cross_project_message"
  | "dream_completed"
  | "board_mention"
  | "board_comment"
  | "artifact_published"
  | "pr_status_changed"
  | "webhook_received"
  | "manual_wake"
  | "other";

export interface ParsedInboxBatchEvent {
  readonly id: string;
  readonly kind: string;
  readonly category: CoordinatorInboxEventCategory;
  readonly sourceType: string | null;
  readonly isHumanInput: boolean;
  readonly summaryLine: string;
}

export interface CoordinatorInboxKindCount {
  readonly category: CoordinatorInboxEventCategory;
  readonly count: number;
}

export interface ParsedInboxBatchPrompt {
  readonly kind: "inbox_batch";
  readonly eventCount: number;
  readonly omittedCount: number;
  readonly events: ReadonlyArray<ParsedInboxBatchEvent>;
  readonly kindCounts: ReadonlyArray<CoordinatorInboxKindCount>;
  readonly hasHumanInput: boolean;
  readonly summaryLines: ReadonlyArray<string>;
  readonly rawBody: string;
}

export interface ParsedSessionRotationPrompt {
  readonly kind: "session_rotation";
  readonly rotationNumber: number | null;
  readonly trigger: string | null;
  readonly reason: string | null;
  readonly pendingInboxCount: number | null;
  readonly hasHumanInput: false;
  readonly summaryLines: ReadonlyArray<string>;
  readonly rawBody: string;
}

export interface ParsedDelegatedTaskWakeItem {
  readonly id: string;
  readonly summaryLine: string;
}

export interface ParsedDelegatedTaskWakePrompt {
  readonly kind: "delegated_task_wake";
  readonly taskCount: number;
  readonly statuses: ReadonlyArray<string>;
  readonly hasHumanInput: false;
  readonly items: ReadonlyArray<ParsedDelegatedTaskWakeItem>;
  readonly summaryLines: ReadonlyArray<string>;
  readonly rawBody: string;
}

export type ParsedCoordinatorAutomatedPrompt =
  | ParsedInboxBatchPrompt
  | ParsedSessionRotationPrompt
  | ParsedDelegatedTaskWakePrompt;

export interface CoordinatorPromptInput {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
  readonly delegatedCompletion?: unknown;
}

export interface CoordinatorWorkItemLike {
  readonly itemType?: string | undefined;
  readonly label?: string | undefined;
  readonly tone?: string | undefined;
  readonly toolTitle?: string | undefined;
  readonly toolLifecycleStatus?: string | undefined;
  readonly toolData?: unknown;
  readonly structuredPayload?: OrchestrationV2TurnItem | undefined;
  readonly projectedItem?: { readonly item: OrchestrationV2TurnItem } | undefined;
}

export type CoordinatorTurnVisibility = "for_me" | "background";

export type CoordinatorTurnReason =
  | "human_message"
  | "guest_message"
  | "inbox_human_input"
  | "coordinator_notified_user"
  | "sent_user_message"
  | "rendered_html"
  | "active_turn"
  | "steered_for_me_run"
  | "system_notification"
  | "inbox_background"
  | "session_rotation"
  | "delegated_task_wake"
  | "scheduled_automation"
  | "agent_message";

export type CoordinatorBackgroundBreakdownCategory =
  | "task_update"
  | "timer"
  | "peer_message"
  | "board_update"
  | "artifact_update"
  | "dream"
  | "external_event"
  | "session_rotation"
  | "delegated_wake"
  | "automation"
  | "other";

export interface CoordinatorBackgroundBreakdownEntry {
  readonly category: CoordinatorBackgroundBreakdownCategory;
  readonly count: number;
}

export interface CoordinatorTurnClassificationInput {
  /** Stable identifier for the turn (typically the initiating user message or notification ID). */
  readonly id: string;
  readonly createdAt?: string | null | undefined;
  readonly runId?: string | null | undefined;
  /** True when this prompt steered an active run (`steer` or `promoted_queued_to_steer`). */
  readonly isSteer?: boolean | undefined;
  readonly userMessage?: CoordinatorPromptInput | undefined;
  /** Structured delegated-task completion notification that initiated this run. */
  readonly delegatedNotification?: OrchestrationV2Notification | undefined;
  /** Structured non-delegated notification (e.g. PR watch) that initiated this run. */
  readonly notification?: OrchestrationV2Notification | undefined;
  readonly workItems?: ReadonlyArray<CoordinatorWorkItemLike> | undefined;
  /** Entry IDs belonging to this turn (for Thread Find / jump-to-message lookup). */
  readonly entryIds?: ReadonlyArray<string> | undefined;
  /** Keep visible when a turn currently requires human approval or user input. */
  readonly hasPendingUserAction?: boolean | undefined;
  /** Keep visible when a turn explicitly sent a message to the user via `send_to_user`. */
  readonly hasSentUserMessage?: boolean | undefined;
  /** Keep visible when a turn rendered an inline HTML visual via `html_render`. */
  readonly hasRenderedHtml?: boolean | undefined;
  /** Keep visible while this turn or its run is actively streaming/running. */
  readonly isActive?: boolean | undefined;
}

export interface ClassifiedCoordinatorTurn {
  readonly id: string;
  readonly createdAt: string | null;
  readonly visibility: CoordinatorTurnVisibility;
  readonly reason: CoordinatorTurnReason;
  readonly parsedPrompt: ParsedCoordinatorAutomatedPrompt | null;
  readonly notifiedUser: boolean;
  readonly entryIds: ReadonlyArray<string>;
}

export interface CoordinatorBackgroundTurnGroup {
  readonly id: string;
  readonly turnIds: ReadonlyArray<string>;
  readonly entryIds: ReadonlyArray<string>;
  readonly turnCount: number;
  readonly eventCount: number;
  readonly breakdown: ReadonlyArray<CoordinatorBackgroundBreakdownEntry>;
  readonly createdAt: string | null;
}

const INBOX_BATCH_OPEN_TAG = "<project_inbox_batch>";
const INBOX_BATCH_CLOSE_TAG = "</project_inbox_batch>";
const SESSION_ROTATION_OPEN_TAG = "<project_coordinator_session_rotation>";
const SESSION_ROTATION_CLOSE_TAG = "</project_coordinator_session_rotation>";

const INBOX_HEADER_COUNT_RE = /You have (\d+) coalesced project events?/i;
const INBOX_EVENT_LINE_RE = /^- \[([a-z0-9_]+)\]\s+\(([^)]*)\):\s*(.*)$/i;
const INBOX_OMITTED_LINE_RE = /^- \.\.\.\s+\((\d+) more lower-priority events? omitted/i;
const OUTBOX_ANSWER_CHOSE_RE =
  /Outbox answer for messageId=[^:]+:\s*the user (?:chose|picked)\s+(?:Other \(custom reply\):\s*("(?:\\.|[^"\\])*")|("(?:\\.|[^"\\])*")(?:\s*\(optionId=[^)]+\))?)(?:[.,]|$)(?:[\s\S]*?\bQuestion:\s*("(?:\\.|[^"\\])*"))?/i;
const CROSS_PROJECT_SUBJECT_RE = /^subject=("(?:\\.|[^"\\])*")\s*\|\s*(.*)$/;

const ROTATION_HEADER_RE = /rotation #(\d+),\s*trigger:\s*([^,)]+),\s*reason:\s*([^)]+)\)/i;
const ROTATION_PENDING_INBOX_RE = /(\d+) pending inbox events? remain queued/i;

const DELEGATED_TASK_STRUCTURED_LINE_RE =
  /^Delegated task\s+([A-Za-z0-9][A-Za-z0-9:._-]*)(?:\s+\((.+)\))?(?:\s+in child thread\s+[^\s)]+)?\s+(?:\[(completed|failed|cancelled|interrupted)\]|(reached a terminal state))(?::|\.\s+Use task_status with taskId\s+\S+\s+to read the result\.)$/i;
const DELEGATED_TASK_TERMINAL_LINE_RE =
  /^Delegated tasks?\s+(.+?)\s+reached (?:a )?terminal states?\./i;
const DELEGATED_TASK_QUESTION_LINE_RE =
  /^Delegated task\s+([A-Za-z0-9][A-Za-z0-9:._-]*)\s+(?:asked a question|is blocked on a question)/i;

const MAX_SUMMARY_LINE_CHARS = 120;

const KNOWN_INBOX_CATEGORIES: ReadonlySet<CoordinatorInboxEventCategory> = new Set([
  "outbox_answer",
  "user_message",
  "human_board_mention",
  "artifact_comment",
  "task_completed",
  "task_failed",
  "task_blocked",
  "task_ready",
  "lease_expired",
  "thread_completed",
  "thread_failed",
  "thread_awaiting_input",
  "timer_fired",
  "cross_project_message",
  "dream_completed",
  "board_mention",
  "board_comment",
  "artifact_published",
  "pr_status_changed",
  "webhook_received",
  "manual_wake",
  "other",
]);

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function tryParseJsonObject(raw: string): Readonly<Record<string, unknown>> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function tryParseJsonStringLiteral(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function readStringField(
  record: Readonly<Record<string, unknown>> | null,
  keys: ReadonlyArray<string>,
): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const cleaned = collapseWhitespace(value);
      if (cleaned.length > 0) return cleaned;
    }
  }
  return null;
}

function readIntegerField(
  record: Readonly<Record<string, unknown>> | null,
  keys: ReadonlyArray<string>,
): number | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return null;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clipText(value: string, maxChars = MAX_SUMMARY_LINE_CHARS): string {
  const normalized = collapseWhitespace(value);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function parseMetaKeyValues(meta: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const re = /([a-zA-Z0-9_]+)=("(?:\\.|[^"\\])*"|[^,]+)/g;
  for (const match of meta.matchAll(re)) {
    const key = match[1];
    const rawValue = match[2]?.trim();
    if (!key || !rawValue) continue;
    const decoded = rawValue.startsWith('"')
      ? (tryParseJsonStringLiteral(rawValue) ?? rawValue)
      : rawValue;
    map.set(key, decoded);
  }
  return map;
}

function extractSourceType(metaMap: ReadonlyMap<string, string>): string | null {
  const rawSource = metaMap.get("source");
  if (!rawSource) return null;
  const colonIdx = rawSource.indexOf(":");
  const sourceType = colonIdx >= 0 ? rawSource.slice(0, colonIdx) : rawSource;
  return sourceType.trim().toLowerCase() || null;
}

function hasClosedTagEnvelope(raw: string, openTag: string, closeTag: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length >= openTag.length + closeTag.length &&
    trimmed.startsWith(openTag) &&
    trimmed.endsWith(closeTag)
  );
}

function hasServerAutomatedProvenance(input: CoordinatorPromptInput): boolean {
  if (input.context?.guest !== undefined) return false;
  if (input.createdBy === "system") {
    return input.creationSource === undefined || input.creationSource === "server";
  }
  if (input.createdBy === "agent") {
    return input.creationSource === "server";
  }
  return false;
}

function unwrapTaggedBody(raw: string, openTag: string, closeTag: string): string {
  const trimmed = raw.trim();
  const afterOpen = trimmed.startsWith(openTag) ? trimmed.slice(openTag.length) : trimmed;
  const closeIdx = afterOpen.lastIndexOf(closeTag);
  return (closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen).trim();
}

function parseInboxEventLine(
  ordinal: number,
  kindRaw: string,
  metaRaw: string,
  bodyRaw: string,
): ParsedInboxBatchEvent {
  const kind = kindRaw.toLowerCase();
  const metaMap = parseMetaKeyValues(metaRaw);
  const sourceType = extractSourceType(metaMap);
  const payload = tryParseJsonObject(bodyRaw);
  const artifactComment = asRecord(payload?.artifactComment);
  const authorKind =
    readStringField(payload, ["authorKind"]) ??
    (/"authorKind"\s*:\s*"user"/i.test(bodyRaw) ? "user" : null);

  const isOutboxAnswer =
    kind === "user_message" && /^Outbox answer for messageId=/i.test(bodyRaw.trim());
  const isHumanBoardPost =
    (kind === "board_mention" || kind === "board_comment") && authorKind === "user";
  const isHumanInput =
    sourceType === "user" || kind === "user_message" || kind === "manual_wake" || isHumanBoardPost;

  let category: CoordinatorInboxEventCategory;
  if (isOutboxAnswer) {
    category = "outbox_answer";
  } else if (artifactComment !== null || /"artifactComment"\s*:/i.test(bodyRaw)) {
    category = "artifact_comment";
  } else if (isHumanBoardPost) {
    category = "human_board_mention";
  } else if (KNOWN_INBOX_CATEGORIES.has(kind as CoordinatorInboxEventCategory)) {
    category = kind as CoordinatorInboxEventCategory;
  } else {
    category = "other";
  }

  const summaryLine = buildInboxEventSummaryLine({
    kind,
    category,
    metaMap,
    payload,
    artifactComment,
    bodyRaw,
  });

  return {
    id: `inbox-event:${ordinal}:${kind}`,
    kind,
    category,
    sourceType,
    isHumanInput,
    summaryLine,
  };
}

function buildInboxEventSummaryLine(input: {
  readonly kind: string;
  readonly category: CoordinatorInboxEventCategory;
  readonly metaMap: ReadonlyMap<string, string>;
  readonly payload: Readonly<Record<string, unknown>> | null;
  readonly artifactComment: Readonly<Record<string, unknown>> | null;
  readonly bodyRaw: string;
}): string {
  const { category, metaMap, payload, artifactComment, bodyRaw } = input;

  if (category === "outbox_answer") {
    const match = OUTBOX_ANSWER_CHOSE_RE.exec(bodyRaw);
    if (match) {
      const rawChoice = match[1] ?? match[2] ?? "";
      const decodedChoice = tryParseJsonStringLiteral(rawChoice) ?? rawChoice;
      const question = match[3] ? tryParseJsonStringLiteral(match[3]) : null;
      if (question && decodedChoice) {
        return clipText(`${decodedChoice} · ${question}`);
      }
      if (decodedChoice) {
        return clipText(decodedChoice);
      }
    }
    return clipText(bodyRaw);
  }

  if (category === "cross_project_message") {
    const fromProject = metaMap.get("fromProjectTitle") ?? metaMap.get("fromProjectId") ?? null;
    const subjectMatch = CROSS_PROJECT_SUBJECT_RE.exec(bodyRaw.trim());
    const subject = subjectMatch?.[1] ? tryParseJsonStringLiteral(subjectMatch[1]) : null;
    const rest = subjectMatch?.[2]?.trim() ?? bodyRaw.trim();
    const bodyText =
      readStringField(payload, ["subject", "body", "prompt", "message"]) ??
      (rest.startsWith("{") ? null : rest);
    const detail = subject ?? bodyText;
    if (fromProject && detail) return clipText(`${fromProject}: ${detail}`);
    if (fromProject) return clipText(fromProject);
    if (detail) return clipText(detail);
    return "";
  }

  if (category === "artifact_comment") {
    const slug = readStringField(artifactComment ?? payload, [
      "artifactSlug",
      "slug",
      "artifactTitle",
      "title",
    ]);
    const body = readStringField(payload, ["body", "comment", "text", "message"]);
    if (slug && body) return clipText(`${slug}: ${body}`);
    if (body) return clipText(body);
    if (slug) return clipText(slug);
    return "";
  }

  if (
    category === "task_completed" ||
    category === "task_failed" ||
    category === "task_blocked" ||
    category === "task_ready" ||
    category === "lease_expired"
  ) {
    const seq = readIntegerField(payload, ["seq", "taskSeq"]);
    const title = readStringField(payload, ["title", "taskTitle", "resultSummary", "summary"]);
    if (seq !== null && title) return clipText(`#${seq} ${title}`);
    if (seq !== null) return `#${seq}`;
    if (title) return clipText(title);
    return "";
  }

  if (category === "thread_awaiting_input") {
    const title = readStringField(payload, ["threadTitle", "title"]);
    const summary = readStringField(payload, ["summary"]);
    if (title && summary) return clipText(`${title}: ${summary}`);
    if (title) return clipText(title);
    if (summary) return clipText(summary);
    return "";
  }

  if (category === "timer_fired") {
    const title = readStringField(payload, ["title", "name", "label", "prompt", "reason"]);
    return title ? clipText(title) : "";
  }

  if (category === "dream_completed") {
    const summary = readStringField(payload, ["summary", "title", "reason", "status"]);
    return summary ? clipText(summary) : "";
  }

  if (
    category === "board_mention" ||
    category === "board_comment" ||
    category === "human_board_mention"
  ) {
    const author = readStringField(payload, ["authorLabel", "author"]);
    const body = readStringField(payload, ["body", "text", "message", "summary", "title"]);
    if (author && body) return clipText(`${author}: ${body}`);
    if (body) return clipText(body);
    if (author) return clipText(author);
    return "";
  }

  const generic = readStringField(payload, [
    "body",
    "message",
    "text",
    "prompt",
    "title",
    "summary",
    "reason",
    "resultSummary",
    "subject",
    "artifactSlug",
    "slug",
  ]);
  if (generic) return clipText(generic);
  if (!bodyRaw.trim().startsWith("{")) {
    return clipText(bodyRaw);
  }
  return "";
}

function parseInboxBatchPrompt(rawBody: string): ParsedInboxBatchPrompt {
  const inner = unwrapTaggedBody(rawBody, INBOX_BATCH_OPEN_TAG, INBOX_BATCH_CLOSE_TAG);
  const lines = inner.split(/\r?\n/);

  let headerCount: number | null = null;
  let omittedCount = 0;
  const events: Array<ParsedInboxBatchEvent> = [];

  for (const line of lines) {
    const headerMatch = INBOX_HEADER_COUNT_RE.exec(line);
    if (headerMatch?.[1] && headerCount === null) {
      headerCount = Number.parseInt(headerMatch[1], 10);
      continue;
    }
    const omittedMatch = INBOX_OMITTED_LINE_RE.exec(line);
    if (omittedMatch?.[1]) {
      omittedCount += Number.parseInt(omittedMatch[1], 10);
      continue;
    }
    const eventMatch = INBOX_EVENT_LINE_RE.exec(line);
    if (eventMatch?.[1]) {
      events.push(
        parseInboxEventLine(
          events.length + 1,
          eventMatch[1],
          eventMatch[2] ?? "",
          eventMatch[3] ?? "",
        ),
      );
    }
  }

  const countsByCategory = new Map<CoordinatorInboxEventCategory, number>();
  for (const event of events) {
    countsByCategory.set(event.category, (countsByCategory.get(event.category) ?? 0) + 1);
  }

  const humanCategories = new Set<CoordinatorInboxEventCategory>([
    "outbox_answer",
    "user_message",
    "human_board_mention",
    "manual_wake",
  ]);
  const kindCounts: Array<CoordinatorInboxKindCount> = [...countsByCategory.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((left, right) => {
      const leftHuman = humanCategories.has(left.category) ? 0 : 1;
      const rightHuman = humanCategories.has(right.category) ? 0 : 1;
      if (leftHuman !== rightHuman) return leftHuman - rightHuman;
      return right.count - left.count;
    });

  const parsedTotal = events.length + omittedCount;
  const eventCount = Math.max(parsedTotal, headerCount ?? 0, events.length > 0 ? events.length : 1);
  const hasHumanInput = events.some((event) => event.isHumanInput);
  const summaryLines = events.map((event) => event.summaryLine).filter((line) => line.length > 0);

  return {
    kind: "inbox_batch",
    eventCount,
    omittedCount,
    events,
    kindCounts,
    hasHumanInput,
    summaryLines,
    rawBody,
  };
}

function parseSessionRotationPrompt(rawBody: string): ParsedSessionRotationPrompt {
  const inner = unwrapTaggedBody(rawBody, SESSION_ROTATION_OPEN_TAG, SESSION_ROTATION_CLOSE_TAG);
  const headerMatch = ROTATION_HEADER_RE.exec(inner);
  const rotationNumber = headerMatch?.[1] ? Number.parseInt(headerMatch[1], 10) : null;
  const trigger = headerMatch?.[2] ? collapseWhitespace(headerMatch[2]) : null;
  const reason = headerMatch?.[3] ? collapseWhitespace(headerMatch[3]) : null;
  const pendingMatch = ROTATION_PENDING_INBOX_RE.exec(inner);
  const pendingInboxCount = pendingMatch?.[1] ? Number.parseInt(pendingMatch[1], 10) : null;

  const summaryLines: Array<string> = [];
  if (reason) summaryLines.push(clipText(reason));

  return {
    kind: "session_rotation",
    rotationNumber,
    trigger,
    reason,
    pendingInboxCount,
    hasHumanInput: false,
    summaryLines,
    rawBody,
  };
}

function parseDelegatedTaskWakePrompt(
  input: CoordinatorPromptInput,
  hasServerProvenance: boolean,
): ParsedDelegatedTaskWakePrompt | null {
  const isAutomatedByMetadata =
    input.delegatedCompletion !== undefined &&
    input.delegatedCompletion !== null &&
    input.createdBy !== "user";
  if (!hasServerProvenance && !isAutomatedByMetadata) {
    return null;
  }

  const trimmed = input.text.trim();
  if (!/^Delegated tasks?\b/i.test(trimmed)) {
    return null;
  }

  const lines = trimmed.split(/\r?\n/);
  const items: Array<ParsedDelegatedTaskWakeItem> = [];
  const summaryLines: Array<string> = [];
  const statuses: Array<string> = [];
  const seenTaskIds = new Set<string>();
  let structuredMatches = 0;
  let openFence: { readonly char: string; readonly length: number } | null = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const markerChar = marker[0]!;
      if (openFence === null) {
        if (markerChar !== "`" || !rest.includes("`")) {
          openFence = { char: markerChar, length: marker.length };
          continue;
        }
      } else if (
        markerChar === openFence.char &&
        marker.length >= openFence.length &&
        rest.trim().length === 0
      ) {
        openFence = null;
        continue;
      }
    }
    if (openFence !== null) continue;
    // Server joins delegated task blocks with `\n\n` at column 0; ignore quoted/indented body lines.
    const atBlockBoundary = lineIndex === 0 || lines[lineIndex - 1]!.trim().length === 0;
    if (!atBlockBoundary) continue;
    const lineCandidate = rawLine.trimEnd();
    const structured = DELEGATED_TASK_STRUCTURED_LINE_RE.exec(lineCandidate);
    if (structured) {
      const taskId = structured[1] ?? "";
      if (taskId.length > 0 && seenTaskIds.has(taskId)) continue;
      if (taskId.length > 0) seenTaskIds.add(taskId);
      structuredMatches += 1;
      const title = structured[2]?.trim() ?? "";
      const status = structured[3]?.toLowerCase() ?? "terminal";
      statuses.push(status);
      const label = title || taskId;
      const summaryLine = structured[3]
        ? clipText(`${label} [${status}]`)
        : clipText(`${label} reached a terminal state`);
      summaryLines.push(summaryLine);
      items.push({ id: `wake:${structuredMatches}:${taskId || label}`, summaryLine });
      continue;
    }
    const terminal = DELEGATED_TASK_TERMINAL_LINE_RE.exec(lineCandidate);
    if (terminal) {
      const taskIds = (terminal[1] ?? "")
        .split(",")
        .map((partId) => partId.trim())
        .filter((partId) => partId.length > 0);
      const count = Math.max(1, taskIds.length);
      structuredMatches += count;
      for (let idx = 0; idx < count; idx += 1) {
        statuses.push("terminal");
      }
      const summaryLine = clipText(lineCandidate);
      summaryLines.push(summaryLine);
      items.push({ id: `wake:${structuredMatches}:terminal`, summaryLine });
      continue;
    }
    const question = DELEGATED_TASK_QUESTION_LINE_RE.exec(lineCandidate);
    if (question) {
      const taskId = question[1] ?? "";
      if (taskId.length > 0 && seenTaskIds.has(taskId)) continue;
      if (taskId.length > 0) seenTaskIds.add(taskId);
      structuredMatches += 1;
      statuses.push("question");
      const summaryLine = clipText(lineCandidate);
      summaryLines.push(summaryLine);
      items.push({ id: `wake:${structuredMatches}:${taskId || "question"}`, summaryLine });
    }
  }

  if (structuredMatches === 0 && !isAutomatedByMetadata) {
    return null;
  }

  if (summaryLines.length === 0) {
    const firstLine = lines[0]?.trim();
    if (firstLine) {
      const summaryLine = clipText(firstLine);
      summaryLines.push(summaryLine);
      items.push({ id: "wake:1:fallback", summaryLine });
    }
  }

  return {
    kind: "delegated_task_wake",
    taskCount: Math.max(1, structuredMatches),
    statuses,
    hasHumanInput: false,
    items,
    summaryLines,
    rawBody: input.text,
  };
}

/** Parses a structured delegated-task completion notification into a wake prompt summary. */
export function parseDelegatedTaskNotification(
  notification: OrchestrationV2Notification,
): ParsedDelegatedTaskWakePrompt | null {
  if (notification.source.kind !== "delegated_task") return null;
  const taskIds = notification.source.taskIds;
  const taskCount = Math.max(1, taskIds.length);
  const summaryLine = clipText(notification.summary);
  const summaryLines = summaryLine.length > 0 ? [summaryLine] : [];
  const statuses = Array.from({ length: taskCount }, () => notification.outcome);
  const items: Array<ParsedDelegatedTaskWakeItem> =
    taskIds.length > 0
      ? taskIds.map((taskId, index) => ({
          id: `wake:${index + 1}:${taskId}`,
          summaryLine: summaryLine || taskId,
        }))
      : summaryLine.length > 0
        ? [{ id: "wake:1:delegated_task", summaryLine }]
        : [];
  return {
    kind: "delegated_task_wake",
    taskCount,
    statuses,
    hasHumanInput: false,
    items,
    summaryLines,
    rawBody: notification.detail?.trim() || notification.summary,
  };
}

/** Parses automated Project Hub Coordinator prompts (`<project_inbox_batch>`, session rotation, delegated wakes). */
export function parseCoordinatorAutomatedPrompt(
  input: CoordinatorPromptInput,
): ParsedCoordinatorAutomatedPrompt | null {
  if (input.role !== "user") return null;
  if ((input.attachments?.length ?? 0) > 0) return null;
  const presentation = resolveUserMessagePresentation(input);
  if (presentation.attribution === "guest") return null;

  const serverProvenance = hasServerAutomatedProvenance(input);
  if (
    serverProvenance &&
    hasClosedTagEnvelope(input.text, INBOX_BATCH_OPEN_TAG, INBOX_BATCH_CLOSE_TAG)
  ) {
    return parseInboxBatchPrompt(input.text);
  }

  if (
    serverProvenance &&
    hasClosedTagEnvelope(input.text, SESSION_ROTATION_OPEN_TAG, SESSION_ROTATION_CLOSE_TAG)
  ) {
    return parseSessionRotationPrompt(input.text);
  }

  return parseDelegatedTaskWakePrompt(input, serverProvenance);
}

function normalizeToolBaseName(rawName: string): string {
  const trimmed = rawName.trim().toLowerCase();
  const mcpMatch = /^mcp__[^_].*?__(.+)$/.exec(trimmed);
  if (mcpMatch?.[1]) return mcpMatch[1];
  const sepIdx = Math.max(
    trimmed.lastIndexOf("."),
    trimmed.lastIndexOf(":"),
    trimmed.lastIndexOf("/"),
  );
  const afterSep = sepIdx >= 0 ? trimmed.slice(sepIdx + 1) : trimmed;
  if (afterSep === "project_hub" || afterSep === "tool_call" || afterSep === "html_render") {
    return afterSep;
  }
  if (afterSep.endsWith("_project_hub")) return "project_hub";
  if (afterSep.endsWith("_tool_call")) return "tool_call";
  if (afterSep.endsWith("_html_render")) return "html_render";
  return afterSep;
}

function parseToolInputRecord(input: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof input === "string") {
    return tryParseJsonObject(input);
  }
  return asRecord(input);
}

function isProjectHubNotifyUserCall(toolName: string | null | undefined, input: unknown): boolean {
  if (!toolName) return false;
  const baseName = normalizeToolBaseName(toolName);
  const record = parseToolInputRecord(input);
  if (!record) return false;

  if (baseName === "project_hub") {
    const directAction = record.action;
    if (directAction === "notify_user") return true;
    const nestedArgs = parseToolInputRecord(record.arguments ?? record.args ?? record.input);
    return nestedArgs?.action === "notify_user";
  }

  if (baseName === "tool_call") {
    const wrappedName = typeof record.name === "string" ? record.name : null;
    if (!wrappedName || normalizeToolBaseName(wrappedName) !== "project_hub") return false;
    const wrappedArgs = parseToolInputRecord(record.arguments ?? record.args ?? record.input);
    return wrappedArgs?.action === "notify_user";
  }

  return false;
}

function isHtmlRenderToolCall(toolName: string | null | undefined, input: unknown): boolean {
  if (!toolName) return false;
  const baseName = normalizeToolBaseName(toolName);
  if (baseName === "html_render") return true;
  if (baseName === "tool_call") {
    const record = parseToolInputRecord(input);
    const wrappedName = typeof record?.name === "string" ? record.name : null;
    return wrappedName !== null && normalizeToolBaseName(wrappedName) === "html_render";
  }
  return false;
}

function isHtmlRenderOrWrapperTool(toolName: string | null | undefined, input: unknown): boolean {
  if (!toolName) return false;
  if (isHtmlRenderToolCall(toolName, input)) return true;
  const baseName = normalizeToolBaseName(toolName);
  return baseName === "tool_call" || baseName === "execute";
}

function outputIndicatesToolError(output: unknown, toolName: string | null | undefined): boolean {
  if (output === undefined || output === null) return false;
  const compact = compactDynamicToolOutput(output, toolName);
  if (compact?.isError === true) return true;
  const record = asRecord(output);
  if (record !== null) {
    if (
      record.isError === true ||
      record.is_error === true ||
      record._tag === "OrchestratorMcpFailure" ||
      record.error != null
    ) {
      return true;
    }
  }
  return false;
}

function toolOutputHasHtmlRender(output: unknown, toolName: string | null | undefined): boolean {
  if (output === undefined || output === null) return false;
  if (outputIndicatesToolError(output, toolName)) return false;
  const compact = compactDynamicToolOutput(output, toolName);
  return compact !== undefined && !compact.isError && compact.htmlRender !== undefined;
}

function toolOutputNotifiesUser(output: unknown, toolName: string | null | undefined): boolean {
  if (output === undefined || output === null) return false;
  const compact = compactDynamicToolOutput(output, toolName);
  return compact !== undefined && !compact.isError && compact.outboxMessage !== undefined;
}

/**
 * Returns true if a work-log item successfully rendered an inline HTML visual (`html_render`)
 * for the user. Failed, cancelled, or in-progress calls return false.
 */
export function workItemRendersHtml(item: CoordinatorWorkItemLike): boolean {
  if (item.tone === "error") return false;
  if (item.toolLifecycleStatus !== undefined && item.toolLifecycleStatus !== "completed") {
    return false;
  }

  const payload = item.structuredPayload ?? item.projectedItem?.item;
  if (payload !== undefined) {
    if (payload.type !== "dynamic_tool") return false;
    if (payload.status !== undefined && payload.status !== "completed") return false;
    if (outputIndicatesToolError(payload.output, payload.toolName)) return false;
    if (payload.output !== undefined && payload.output !== null) {
      return (
        isHtmlRenderOrWrapperTool(payload.toolName, payload.input) &&
        toolOutputHasHtmlRender(payload.output, payload.toolName)
      );
    }
    return (
      isHtmlRenderToolCall(payload.toolName, payload.input) &&
      (payload.status === "completed" || item.toolLifecycleStatus === "completed")
    );
  }

  const data = asRecord(item.toolData);
  if (data === null) return false;
  if (data.isError === true || data.is_error === true || data.error != null) return false;
  const dataStatus = typeof data.status === "string" ? data.status.toLowerCase() : undefined;
  if (
    dataStatus !== undefined &&
    dataStatus !== "completed" &&
    dataStatus !== "succeeded" &&
    dataStatus !== "success"
  ) {
    return false;
  }
  const dataToolName =
    typeof data.server === "string" && typeof data.tool === "string"
      ? `${data.server}.${data.tool}`
      : typeof data.toolName === "string"
        ? data.toolName
        : (item.toolTitle ?? item.label);
  const dataInput = data.arguments ?? data.input ?? data.rawInput;
  const dataOutput = data.output ?? data.rawOutput ?? data.result;
  if (outputIndicatesToolError(dataOutput, dataToolName)) return false;
  if (dataOutput !== undefined && dataOutput !== null) {
    return (
      isHtmlRenderOrWrapperTool(dataToolName, dataInput) &&
      toolOutputHasHtmlRender(dataOutput, dataToolName)
    );
  }
  return (
    isHtmlRenderToolCall(dataToolName, dataInput) &&
    (item.toolLifecycleStatus === "completed" ||
      dataStatus === "completed" ||
      dataStatus === "succeeded" ||
      dataStatus === "success")
  );
}

/**
 * Returns true if a work-log item explicitly communicated with or requested input from the user
 * (for example, `project_hub` with `action: "notify_user"` or an approval / user-input prompt).
 */
export function workItemNotifiesUser(item: CoordinatorWorkItemLike): boolean {
  const payload = item.structuredPayload ?? item.projectedItem?.item;
  if (payload !== undefined) {
    if (payload.type === "user_input_request" || payload.type === "approval_request") {
      return true;
    }
    if (payload.type === "dynamic_tool") {
      if (
        isProjectHubNotifyUserCall(payload.toolName, payload.input) ||
        toolOutputNotifiesUser(payload.output, payload.toolName)
      ) {
        return true;
      }
    }
  }

  if (item.itemType === "user_input_request" || item.itemType === "approval_request") {
    return true;
  }

  const data = asRecord(item.toolData);
  const dataToolName =
    typeof data?.server === "string" && typeof data.tool === "string"
      ? `${data.server}.${data.tool}`
      : typeof data?.toolName === "string"
        ? data.toolName
        : (item.toolTitle ?? item.label);
  const dataInput = data?.arguments ?? data?.input ?? data?.rawInput;
  const dataOutput = data?.output ?? data?.rawOutput ?? data?.result;
  if (
    isProjectHubNotifyUserCall(dataToolName, dataInput) ||
    toolOutputNotifiesUser(dataOutput, dataToolName)
  ) {
    return true;
  }

  return false;
}

/** Classifies a single Coordinator thread turn into `for_me` (user-facing) or `background`. */
export function classifyCoordinatorTurn(
  input: CoordinatorTurnClassificationInput,
): ClassifiedCoordinatorTurn {
  const presentation =
    input.userMessage !== undefined ? resolveUserMessagePresentation(input.userMessage) : null;
  const parsedPrompt =
    input.delegatedNotification !== undefined
      ? parseDelegatedTaskNotification(input.delegatedNotification)
      : input.userMessage !== undefined
        ? parseCoordinatorAutomatedPrompt(input.userMessage)
        : null;
  const notifiedUser =
    input.hasPendingUserAction === true || (input.workItems?.some(workItemNotifiesUser) ?? false);
  const sentUserMessage = input.hasSentUserMessage === true;
  const renderedHtml =
    input.hasRenderedHtml === true || (input.workItems?.some(workItemRendersHtml) ?? false);
  const isActive = input.isActive === true;
  const entryIds = input.entryIds ?? [input.id];
  const createdAt = input.createdAt ?? null;

  if (parsedPrompt !== null) {
    if (parsedPrompt.kind === "inbox_batch") {
      if (parsedPrompt.hasHumanInput) {
        return {
          id: input.id,
          createdAt,
          visibility: "for_me",
          reason: "inbox_human_input",
          parsedPrompt,
          notifiedUser,
          entryIds,
        };
      }
      if (notifiedUser) {
        return {
          id: input.id,
          createdAt,
          visibility: "for_me",
          reason: "coordinator_notified_user",
          parsedPrompt,
          notifiedUser,
          entryIds,
        };
      }
      if (sentUserMessage) {
        return {
          id: input.id,
          createdAt,
          visibility: "for_me",
          reason: "sent_user_message",
          parsedPrompt,
          notifiedUser,
          entryIds,
        };
      }
      if (renderedHtml) {
        return {
          id: input.id,
          createdAt,
          visibility: "for_me",
          reason: "rendered_html",
          parsedPrompt,
          notifiedUser,
          entryIds,
        };
      }
      if (isActive) {
        return {
          id: input.id,
          createdAt,
          visibility: "for_me",
          reason: "active_turn",
          parsedPrompt,
          notifiedUser,
          entryIds,
        };
      }
      return {
        id: input.id,
        createdAt,
        visibility: "background",
        reason: "inbox_background",
        parsedPrompt,
        notifiedUser,
        entryIds,
      };
    }

    if (notifiedUser) {
      return {
        id: input.id,
        createdAt,
        visibility: "for_me",
        reason: "coordinator_notified_user",
        parsedPrompt,
        notifiedUser,
        entryIds,
      };
    }

    if (sentUserMessage) {
      return {
        id: input.id,
        createdAt,
        visibility: "for_me",
        reason: "sent_user_message",
        parsedPrompt,
        notifiedUser,
        entryIds,
      };
    }

    if (renderedHtml) {
      return {
        id: input.id,
        createdAt,
        visibility: "for_me",
        reason: "rendered_html",
        parsedPrompt,
        notifiedUser,
        entryIds,
      };
    }

    if (isActive) {
      return {
        id: input.id,
        createdAt,
        visibility: "for_me",
        reason: "active_turn",
        parsedPrompt,
        notifiedUser,
        entryIds,
      };
    }

    return {
      id: input.id,
      createdAt,
      visibility: "background",
      reason: parsedPrompt.kind === "session_rotation" ? "session_rotation" : "delegated_task_wake",
      parsedPrompt,
      notifiedUser,
      entryIds,
    };
  }

  if (presentation === null) {
    if (input.notification !== undefined && input.notification.source.kind !== "delegated_task") {
      return {
        id: input.id,
        createdAt,
        visibility: "for_me",
        reason: "system_notification",
        parsedPrompt: null,
        notifiedUser,
        entryIds,
      };
    }
    return {
      id: input.id,
      createdAt,
      visibility:
        notifiedUser || sentUserMessage || renderedHtml || isActive ? "for_me" : "background",
      reason: notifiedUser
        ? "coordinator_notified_user"
        : sentUserMessage
          ? "sent_user_message"
          : renderedHtml
            ? "rendered_html"
            : isActive
              ? "active_turn"
              : "agent_message",
      parsedPrompt: null,
      notifiedUser,
      entryIds,
    };
  }

  if (presentation.attribution === "automation") {
    return {
      id: input.id,
      createdAt,
      visibility:
        notifiedUser || sentUserMessage || renderedHtml || isActive ? "for_me" : "background",
      reason: notifiedUser
        ? "coordinator_notified_user"
        : sentUserMessage
          ? "sent_user_message"
          : renderedHtml
            ? "rendered_html"
            : isActive
              ? "active_turn"
              : "scheduled_automation",
      parsedPrompt: null,
      notifiedUser,
      entryIds,
    };
  }

  if (
    presentation.attribution === "agent" ||
    presentation.attribution === "t3code" ||
    (input.userMessage !== undefined && hasServerAutomatedProvenance(input.userMessage))
  ) {
    return {
      id: input.id,
      createdAt,
      visibility:
        notifiedUser || sentUserMessage || renderedHtml || isActive ? "for_me" : "background",
      reason: notifiedUser
        ? "coordinator_notified_user"
        : sentUserMessage
          ? "sent_user_message"
          : renderedHtml
            ? "rendered_html"
            : isActive
              ? "active_turn"
              : "agent_message",
      parsedPrompt: null,
      notifiedUser,
      entryIds,
    };
  }

  return {
    id: input.id,
    createdAt,
    visibility: "for_me",
    reason: presentation.attribution === "guest" ? "guest_message" : "human_message",
    parsedPrompt: null,
    notifiedUser,
    entryIds,
  };
}

export function classifyCoordinatorTurns(
  turns: ReadonlyArray<CoordinatorTurnClassificationInput>,
): ReadonlyArray<ClassifiedCoordinatorTurn> {
  const classified = turns.map(classifyCoordinatorTurn);
  const forMeRunIds = new Set<string>();
  const results: Array<ClassifiedCoordinatorTurn> = [];

  for (let index = 0; index < turns.length; index += 1) {
    const input = turns[index]!;
    let turn = classified[index]!;
    const runId = input.runId ?? null;
    const previous = results[index - 1];
    const previousRunId = index > 0 ? (turns[index - 1]?.runId ?? null) : null;

    // Keep steered automated prompts (e.g. a quiet inbox batch steered mid-turn) inside a
    // user-facing run visible so they never steal and collapse the assistant's reply to the user.
    const inheritsForMe =
      turn.visibility === "background" &&
      ((runId !== null && forMeRunIds.has(runId)) ||
        (input.isSteer === true &&
          previous !== undefined &&
          previous.visibility === "for_me" &&
          previous.reason !== "active_turn" &&
          (runId === null || previousRunId === null || runId === previousRunId)));

    if (inheritsForMe) {
      turn = {
        ...turn,
        visibility: "for_me",
        reason: "steered_for_me_run",
      };
    }

    if (runId !== null && turn.visibility === "for_me" && turn.reason !== "active_turn") {
      forMeRunIds.add(runId);
    }

    results.push(turn);
  }

  return results;
}

function inboxCategoryToBreakdownCategory(
  category: CoordinatorInboxEventCategory,
): CoordinatorBackgroundBreakdownCategory {
  switch (category) {
    case "task_completed":
    case "task_failed":
    case "task_blocked":
    case "task_ready":
    case "lease_expired":
    case "thread_completed":
    case "thread_failed":
    case "thread_awaiting_input":
      return "task_update";
    case "timer_fired":
      return "timer";
    case "cross_project_message":
      return "peer_message";
    case "board_mention":
    case "board_comment":
    case "human_board_mention":
      return "board_update";
    case "artifact_published":
    case "artifact_comment":
      return "artifact_update";
    case "dream_completed":
      return "dream";
    case "pr_status_changed":
    case "webhook_received":
      return "external_event";
    default:
      return "other";
  }
}

export function coordinatorBackgroundGroupId(anchorTurnId: string): string {
  return `coordinator-bg-group:${anchorTurnId}`;
}

export function isCoordinatorBackgroundGroupExpanded(
  group: Pick<CoordinatorBackgroundTurnGroup, "id" | "turnIds">,
  expandedGroupIds: ReadonlySet<string>,
): boolean {
  if (expandedGroupIds.has(group.id)) return true;
  return group.turnIds.some((turnId) => expandedGroupIds.has(coordinatorBackgroundGroupId(turnId)));
}

export function toggleCoordinatorBackgroundGroupExpansion(
  existing: ReadonlySet<string>,
  groupId: string,
  turnIds?: ReadonlyArray<string>,
): Set<string> {
  const next = new Set(existing);
  const keys =
    turnIds && turnIds.length > 0
      ? [groupId, ...turnIds.map(coordinatorBackgroundGroupId)]
      : [groupId];
  if (keys.some((key) => next.has(key))) {
    for (const key of keys) next.delete(key);
  } else {
    next.add(groupId);
  }
  return next;
}

function buildBackgroundGroup(
  turns: ReadonlyArray<ClassifiedCoordinatorTurn>,
): CoordinatorBackgroundTurnGroup {
  const firstTurn = turns[0]!;
  const lastTurn = turns[turns.length - 1]!;
  const counts = new Map<CoordinatorBackgroundBreakdownCategory, number>();
  let eventCount = 0;

  const addCount = (category: CoordinatorBackgroundBreakdownCategory, delta: number) => {
    if (delta <= 0) return;
    counts.set(category, (counts.get(category) ?? 0) + delta);
  };

  for (const turn of turns) {
    if (turn.parsedPrompt?.kind === "inbox_batch") {
      eventCount += turn.parsedPrompt.eventCount;
      if (turn.parsedPrompt.kindCounts.length > 0) {
        for (const item of turn.parsedPrompt.kindCounts) {
          addCount(inboxCategoryToBreakdownCategory(item.category), item.count);
        }
        if (turn.parsedPrompt.omittedCount > 0) {
          addCount("other", turn.parsedPrompt.omittedCount);
        }
      } else {
        addCount("other", turn.parsedPrompt.eventCount);
      }
    } else if (turn.parsedPrompt?.kind === "session_rotation") {
      eventCount += 1;
      addCount("session_rotation", 1);
    } else if (turn.parsedPrompt?.kind === "delegated_task_wake") {
      eventCount += turn.parsedPrompt.taskCount;
      addCount("delegated_wake", turn.parsedPrompt.taskCount);
    } else if (turn.reason === "scheduled_automation") {
      eventCount += 1;
      addCount("automation", 1);
    } else {
      eventCount += 1;
      addCount("other", 1);
    }
  }

  const breakdown: Array<CoordinatorBackgroundBreakdownEntry> = [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((left, right) => right.count - left.count);

  return {
    // Anchor to the newest turn so prepending older history preserves the row key and open state.
    id: coordinatorBackgroundGroupId(lastTurn.id),
    turnIds: turns.map((turn) => turn.id),
    entryIds: turns.flatMap((turn) => turn.entryIds),
    turnCount: turns.length,
    eventCount,
    breakdown,
    createdAt: firstTurn.createdAt,
  };
}

export type CoordinatorFilteredSegment =
  | { readonly kind: "turn"; readonly turn: ClassifiedCoordinatorTurn }
  | { readonly kind: "background_group"; readonly group: CoordinatorBackgroundTurnGroup };

/**
 * Groups consecutive `background` turns into deterministic collapsible runs for `For me` mode.
 */
export function groupCoordinatorTurnsForFilter(
  turns: ReadonlyArray<ClassifiedCoordinatorTurn>,
): ReadonlyArray<CoordinatorFilteredSegment> {
  const segments: Array<CoordinatorFilteredSegment> = [];
  let pendingBackground: Array<ClassifiedCoordinatorTurn> = [];

  const flushBackground = () => {
    if (pendingBackground.length === 0) return;
    segments.push({
      kind: "background_group",
      group: buildBackgroundGroup(pendingBackground),
    });
    pendingBackground = [];
  };

  for (const turn of turns) {
    if (turn.visibility === "background") {
      pendingBackground.push(turn);
    } else {
      flushBackground();
      segments.push({ kind: "turn", turn });
    }
  }
  flushBackground();

  return segments;
}

export function extractCoordinatorBackgroundGroups(
  turns: ReadonlyArray<ClassifiedCoordinatorTurn>,
): ReadonlyArray<CoordinatorBackgroundTurnGroup> {
  return groupCoordinatorTurnsForFilter(turns).flatMap((segment) =>
    segment.kind === "background_group" ? [segment.group] : [],
  );
}

/** Finds the collapsed background group ID containing a given entry ID (for find / jump reveal). */
export function findCoordinatorBackgroundGroupIdForEntry(
  groups: ReadonlyArray<CoordinatorBackgroundTurnGroup>,
  entryId: string | null | undefined,
): string | null {
  if (!entryId) return null;
  for (const group of groups) {
    if (group.entryIds.includes(entryId) || group.turnIds.includes(entryId)) {
      return group.id;
    }
  }
  return null;
}

/**
 * Applies `For me` collapsing to a flat chronological list of timeline/feed rows on web or mobile.
 * Consecutive background turns become a single group pill row; expanding a group keeps the pill
 * header above the revealed turns so the user can collapse it back in place.
 */
export function collapseCoordinatorBackgroundRows<Row, GroupRow>(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly turns: ReadonlyArray<ClassifiedCoordinatorTurn>;
  readonly expandedGroupIds: ReadonlySet<string>;
  readonly getAnchorTurnId: (row: Row) => string | null;
  readonly isTrailingPinnedRow?: ((row: Row) => boolean) | undefined;
  readonly createGroupRow: (params: {
    readonly group: CoordinatorBackgroundTurnGroup;
    readonly expanded: boolean;
    readonly memberRows: ReadonlyArray<Row>;
  }) => GroupRow;
}): Array<Row | GroupRow> {
  const groups = extractCoordinatorBackgroundGroups(input.turns);
  if (groups.length === 0) {
    return [...input.rows];
  }

  const turnById = new Map(input.turns.map((turn) => [turn.id, turn]));
  const groupByTurnId = new Map<string, CoordinatorBackgroundTurnGroup>();
  for (const group of groups) {
    for (const turnId of group.turnIds) {
      groupByTurnId.set(turnId, group);
    }
  }

  const output: Array<Row | GroupRow> = [];
  let activeGroup: CoordinatorBackgroundTurnGroup | null = null;
  let activeGroupRows: Array<Row> = [];

  const flushActiveGroup = () => {
    if (activeGroup === null) return;
    const expanded = isCoordinatorBackgroundGroupExpanded(activeGroup, input.expandedGroupIds);
    output.push(
      input.createGroupRow({
        group: activeGroup,
        expanded,
        memberRows: activeGroupRows,
      }),
    );
    if (expanded) {
      output.push(...activeGroupRows);
    }
    activeGroup = null;
    activeGroupRows = [];
  };

  for (const row of input.rows) {
    if (input.isTrailingPinnedRow?.(row) === true) {
      flushActiveGroup();
      output.push(row);
      continue;
    }

    const anchorTurnId = input.getAnchorTurnId(row);
    if (anchorTurnId !== null && turnById.has(anchorTurnId)) {
      const nextGroup = groupByTurnId.get(anchorTurnId) ?? null;
      if (nextGroup === null) {
        flushActiveGroup();
        output.push(row);
      } else {
        if (activeGroup !== null && activeGroup.id !== nextGroup.id) {
          flushActiveGroup();
        }
        activeGroup = nextGroup;
        activeGroupRows.push(row);
      }
      continue;
    }

    if (activeGroup !== null) {
      activeGroupRows.push(row);
    } else {
      output.push(row);
    }
  }

  flushActiveGroup();
  return output;
}

function formatInboxEventCategoryCount(
  category: CoordinatorInboxEventCategory,
  count: number,
  resolve: M = mSource,
): string {
  switch (category) {
    case "outbox_answer":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} answer`, other: part`${{ count }} answers` })}`,
      );
    case "user_message":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} message`, other: part`${{ count }} messages` })}`,
      );
    case "human_board_mention":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} mention`, other: part`${{ count }} mentions` })}`,
      );
    case "artifact_comment":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} artifact comment`, other: part`${{ count }} artifact comments` })}`,
      );
    case "task_completed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} task completed`, other: part`${{ count }} tasks completed` })}`,
      );
    case "task_failed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} task failed`, other: part`${{ count }} tasks failed` })}`,
      );
    case "task_blocked":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} task blocked`, other: part`${{ count }} tasks blocked` })}`,
      );
    case "task_ready":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} task ready`, other: part`${{ count }} tasks ready` })}`,
      );
    case "lease_expired":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} lease expired`, other: part`${{ count }} leases expired` })}`,
      );
    case "thread_completed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} thread finished`, other: part`${{ count }} threads finished` })}`,
      );
    case "thread_failed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} thread failed`, other: part`${{ count }} threads failed` })}`,
      );
    case "thread_awaiting_input":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} thread waiting for input`, other: part`${{ count }} threads waiting for input` })}`,
      );
    case "timer_fired":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} timer`, other: part`${{ count }} timers` })}`,
      );
    case "cross_project_message":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} project message`, other: part`${{ count }} project messages` })}`,
      );
    case "dream_completed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} memory dream`, other: part`${{ count }} memory dreams` })}`,
      );
    case "board_mention":
    case "board_comment":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} board post`, other: part`${{ count }} board posts` })}`,
      );
    case "artifact_published":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} artifact`, other: part`${{ count }} artifacts` })}`,
      );
    case "pr_status_changed":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} PR update`, other: part`${{ count }} PR updates` })}`,
      );
    case "webhook_received":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} webhook`, other: part`${{ count }} webhooks` })}`,
      );
    case "manual_wake":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} wake`, other: part`${{ count }} wakes` })}`,
      );
    case "other":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} event`, other: part`${{ count }} events` })}`,
      );
  }
}

function formatCoordinatorBackgroundBreakdownItem(
  entry: CoordinatorBackgroundBreakdownEntry,
  resolve: M = mSource,
): string {
  const { count } = entry;
  switch (entry.category) {
    case "task_update":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} task update`, other: part`${{ count }} task updates` })}`,
      );
    case "timer":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} timer`, other: part`${{ count }} timers` })}`,
      );
    case "peer_message":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} project message`, other: part`${{ count }} project messages` })}`,
      );
    case "board_update":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} board update`, other: part`${{ count }} board updates` })}`,
      );
    case "artifact_update":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} artifact update`, other: part`${{ count }} artifact updates` })}`,
      );
    case "dream":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} memory dream`, other: part`${{ count }} memory dreams` })}`,
      );
    case "external_event":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} external event`, other: part`${{ count }} external events` })}`,
      );
    case "session_rotation":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} session rotation`, other: part`${{ count }} session rotations` })}`,
      );
    case "delegated_wake":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} worker wakeup`, other: part`${{ count }} worker wakeups` })}`,
      );
    case "automation":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} automation`, other: part`${{ count }} automations` })}`,
      );
    case "other":
      return resolve(
        msg`${plural({ count }, { one: part`${{ count }} system event`, other: part`${{ count }} system events` })}`,
      );
  }
}

export function formatCoordinatorBackgroundGroupLabel(
  turnCount: number,
  resolve: M = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: turnCount },
      {
        one: part`${{ count: turnCount }} background update`,
        other: part`${{ count: turnCount }} background updates`,
      },
    )}`,
  );
}

export function formatCoordinatorBackgroundGroupBreakdown(
  breakdown: ReadonlyArray<CoordinatorBackgroundBreakdownEntry>,
  resolve: M = mSource,
): string {
  const nonOther = breakdown.filter((entry) => entry.category !== "other");
  const visible = (nonOther.length > 0 ? nonOther : breakdown).slice(0, 3);
  return visible
    .map((entry) => formatCoordinatorBackgroundBreakdownItem(entry, resolve))
    .join(", ");
}

export function formatCoordinatorPromptCardLabel(
  parsed: ParsedCoordinatorAutomatedPrompt,
  resolve: M = mSource,
): string {
  switch (parsed.kind) {
    case "inbox_batch":
      return resolve(
        msg({ context: "folded Project Hub Coordinator inbox card label" })`Project inbox`,
      );
    case "session_rotation":
      return resolve(
        msg({ context: "folded Project Hub Coordinator rotation card label" })`Session rotation`,
      );
    case "delegated_task_wake":
      return resolve(msg({ context: "folded delegated worker wakeup card label" })`Worker wakeup`);
  }
}

export function formatCoordinatorPromptCardSummary(
  parsed: ParsedCoordinatorAutomatedPrompt,
  resolve: M = mSource,
): string {
  if (parsed.kind === "inbox_batch") {
    if (parsed.events.length === 1 && parsed.omittedCount === 0) {
      const only = parsed.events[0]!;
      const categoryLabel = formatInboxEventCategoryCount(only.category, 1, resolve);
      return only.summaryLine ? `${categoryLabel} · ${only.summaryLine}` : categoryLabel;
    }
    const totalLabel = resolve(
      msg`${plural(
        { count: parsed.eventCount },
        {
          one: part`${{ count: parsed.eventCount }} update`,
          other: part`${{ count: parsed.eventCount }} updates`,
        },
      )}`,
    );
    const kindBreakdown = parsed.kindCounts
      .slice(0, 3)
      .map((item) => formatInboxEventCategoryCount(item.category, item.count, resolve))
      .join(", ");
    if (kindBreakdown) {
      return `${totalLabel} · ${kindBreakdown}`;
    }
    return totalLabel;
  }

  if (parsed.kind === "session_rotation") {
    if (parsed.rotationNumber !== null && parsed.reason) {
      return resolve(
        msg`Rotation #${{ number: parsed.rotationNumber }} · ${{ reason: parsed.reason }}`,
      );
    }
    if (parsed.rotationNumber !== null) {
      return resolve(msg`Rotation #${{ number: parsed.rotationNumber }}`);
    }
    if (parsed.reason) {
      return parsed.reason;
    }
    return resolve(msg("Fresh context boundary"));
  }

  if (parsed.summaryLines.length === 1) {
    return parsed.summaryLines[0]!;
  }
  return resolve(
    msg`${plural(
      { count: parsed.taskCount },
      {
        one: part`${{ count: parsed.taskCount }} delegated task`,
        other: part`${{ count: parsed.taskCount }} delegated tasks`,
      },
    )}`,
  );
}
