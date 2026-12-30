import type { ProjectBoardTaskSort } from "@t3tools/client-runtime/project-hub-board-search";
import type {
  ProjectArtifactKind,
  ProjectBoardPostKind,
  ProjectBoardTaskDisplayStatus,
  ProjectOutboxLevel,
} from "@t3tools/contracts/projectHub";
import { msg, type Msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { StatusTone } from "../StatusPill";
import type { ProjectHubMobileTab } from "./projectHubLayout";

export const PROJECT_HUB_MOBILE_TABS: ReadonlyArray<{
  readonly value: ProjectHubMobileTab;
  readonly label: string | Msg;
}> = [
  { value: "inbox", label: msg({ context: "Project Hub tab" })`Inbox` },
  { value: "threads", label: msg({ context: "Project Hub tab" })`Threads` },
  { value: "board", label: msg({ context: "Project Hub tab" })`Board` },
  { value: "memory", label: msg({ context: "Project Hub tab" })`Memory` },
  { value: "artifacts", label: msg({ context: "Project Hub tab" })`Artifacts` },
];

export const BOARD_TASK_STATUS_FILTERS: ReadonlyArray<{
  readonly value: "all" | ProjectBoardTaskDisplayStatus;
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
  { value: "canceled", label: msg({ context: "board task status" })`Canceled` },
];

export const BOARD_TASK_SORT_OPTIONS: ReadonlyArray<{
  readonly value: ProjectBoardTaskSort;
  readonly label: string | Msg;
}> = [
  { value: "priority", label: msg({ context: "board task sort" })`Priority` },
  { value: "updated", label: msg({ context: "board task sort" })`Recently updated` },
  { value: "seq_desc", label: msg({ context: "board task sort" })`Newest` },
  { value: "seq_asc", label: msg({ context: "board task sort" })`Oldest` },
];

const BOARD_TASK_SORT_LABELS: Record<ProjectBoardTaskSort, string | Msg> = {
  priority: msg({ context: "board task sort" })`Priority`,
  updated: msg({ context: "board task sort" })`Recently updated`,
  seq_desc: msg({ context: "board task sort" })`Newest`,
  seq_asc: msg({ context: "board task sort" })`Oldest`,
};

export function boardTaskSortLabel(
  sortBy: ProjectBoardTaskSort,
  resolve: MessageResolver = m,
): string {
  return resolve(BOARD_TASK_SORT_LABELS[sortBy]);
}

export const BOARD_POST_KINDS: ReadonlyArray<{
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

const BOARD_POST_KIND_LABELS: Record<ProjectBoardPostKind, string | Msg> = {
  note: msg({ context: "board post kind" })`Note`,
  status: msg({ context: "board post kind" })`Status`,
  decision: msg({ context: "board post kind" })`Decision`,
  handoff: msg({ context: "board post kind" })`Handoff`,
  question: msg({ context: "board post kind" })`Question`,
  review: msg({ context: "board post kind" })`Review`,
  system_event: msg({ context: "board post kind" })`System event`,
};

export function boardPostKindLabel(
  kind: ProjectBoardPostKind,
  resolve: MessageResolver = m,
): string {
  return resolve(BOARD_POST_KIND_LABELS[kind]);
}

export const ARTIFACT_KIND_FILTERS: ReadonlyArray<{
  readonly value: "all" | ProjectArtifactKind;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "artifact filter" })`All` },
  { value: "canvas", label: msg("Canvas") },
  { value: "markdown", label: msg("Markdown") },
  { value: "json", label: msg("JSON") },
  { value: "html", label: msg("HTML") },
  { value: "code_ref", label: msg("Code Ref") },
  { value: "file_ref", label: msg("File Ref") },
  { value: "image", label: msg("Image") },
];

export function formatHubTimestamp(
  iso: string | null | undefined,
  resolve: MessageResolver = m,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffMs = nowMs - date.getTime();
  const absMs = Math.abs(diffMs);
  const future = diffMs < 0;
  if (absMs < 60_000) {
    return future ? resolve(msg("in <1m")) : resolve(msg("just now"));
  }
  const mins = Math.round(absMs / 60_000);
  if (mins < 60) {
    return future ? resolve(msg`in ${{ mins }}m`) : resolve(msg`${{ mins }}m ago`);
  }
  const hours = Math.round(mins / 60);
  if (hours < 24) {
    return future ? resolve(msg`in ${{ hours }}h`) : resolve(msg`${{ hours }}h ago`);
  }
  const days = Math.round(hours / 24);
  if (days < 14) {
    return future ? resolve(msg`in ${{ days }}d`) : resolve(msg`${{ days }}d ago`);
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

const HABIT_RECONFIRMED_THRESHOLD_MS = 60 * 60_000;
const RELATIVE_TIMESTAMP_MAX_DAYS = 14;

export function formatHubTimestampWithDate(
  iso: string | null | undefined,
  resolve: MessageResolver = m,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const nowYear = new Date(nowMs).getFullYear();
  const shortDate = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== nowYear ? { year: "numeric" } : {}),
  });
  const absMs = Math.abs(nowMs - date.getTime());
  const days = Math.round(Math.round(Math.round(absMs / 60_000) / 60) / 24);
  if (days >= RELATIVE_TIMESTAMP_MAX_DAYS) {
    return shortDate;
  }
  const relative = formatHubTimestamp(iso, resolve, nowMs);
  return relative === shortDate ? shortDate : `${relative} · ${shortDate}`;
}

export function isHabitReconfirmedAfterCreation(
  createdAt: string | null | undefined,
  lastConfirmedAt: string | null | undefined,
): boolean {
  if (!createdAt || !lastConfirmedAt) return false;
  const createdMs = Date.parse(createdAt);
  const confirmedMs = Date.parse(lastConfirmedAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(confirmedMs)) return false;
  return confirmedMs - createdMs >= HABIT_RECONFIRMED_THRESHOLD_MS;
}

export const LEASE_EXPIRING_SOON_MS = 5 * 60_000;

export type TaskLeaseAlert = "expired" | "expiring_soon" | null;

export function getTaskLeaseAlert(
  leaseExpiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): TaskLeaseAlert {
  if (!leaseExpiresAt) return null;
  const expiresAtMs = Date.parse(leaseExpiresAt);
  if (!Number.isFinite(expiresAtMs)) return null;
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return "expired";
  if (remainingMs < LEASE_EXPIRING_SOON_MS) return "expiring_soon";
  return null;
}

export function summarizeTaskDescription(markdown: string): string {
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

export function taskStatusDotClassName(status: ProjectBoardTaskDisplayStatus): string {
  switch (status) {
    case "blocked":
    case "failed":
      return "bg-danger-foreground";
    case "claimed":
    case "in_review":
      return "bg-warning-foreground";
    case "completed":
      return "bg-emerald-500";
    case "ready":
    case "waiting":
    case "canceled":
      return "bg-foreground-muted/40";
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const regex = /@([a-zA-Z0-9_-]+)/g;
  let match = regex.exec(body);
  while (match !== null) {
    if (match[1]) found.add(match[1]);
    match = regex.exec(body);
  }
  return [...found];
}

export function formatJsonContent(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}

export function outboxLevelTone(
  level: ProjectOutboxLevel,
  resolve: MessageResolver = m,
): StatusTone {
  switch (level) {
    case "urgent":
      return {
        label: resolve(msg({ context: "outbox severity" })`Urgent`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "attention":
      return {
        label: resolve(msg({ context: "outbox severity" })`Attention`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "digest":
      return {
        label: resolve(msg({ context: "outbox severity" })`Digest`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "silent":
      return {
        label: resolve(msg({ context: "outbox severity" })`Silent`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

export function taskStatusTone(
  status: ProjectBoardTaskDisplayStatus,
  resolve: MessageResolver = m,
): StatusTone {
  switch (status) {
    case "ready":
      return {
        label: resolve(msg({ context: "board task status" })`Ready`),
        pillClassName: "bg-update",
        textClassName: "text-update-foreground",
      };
    case "claimed":
      return {
        label: resolve(msg({ context: "board task status" })`Claimed`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "waiting":
      return {
        label: resolve(msg({ context: "board task status" })`Waiting`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
    case "blocked":
      return {
        label: resolve(msg({ context: "board task status" })`Blocked`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "in_review":
      return {
        label: resolve(msg({ context: "board task status" })`In review`),
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "completed":
      return {
        label: resolve(msg({ context: "board task status" })`Completed`),
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "failed":
      return {
        label: resolve(msg({ context: "board task status" })`Failed`),
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "canceled":
      return {
        label: resolve(msg({ context: "board task status" })`Canceled`),
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

const ARTIFACT_KIND_LABELS: Record<ProjectArtifactKind, string> = {
  markdown: msg("Markdown"),
  html: msg("HTML"),
  json: msg("JSON"),
  code_ref: msg("Code Ref"),
  image: msg("Image"),
  file_ref: msg("File Ref"),
  canvas: msg("Canvas"),
};

export function artifactKindLabel(kind: ProjectArtifactKind, resolve: MessageResolver = m): string {
  return resolve(ARTIFACT_KIND_LABELS[kind]);
}
