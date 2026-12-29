import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectArtifactKind,
  ProjectBoardPostKind,
  ProjectBoardTaskDisplayStatus,
  ProjectDreamRunStatus,
  ProjectHubSummary,
  ProjectHubTimerKind,
  ProjectHubTimerSchedule,
  ProjectInboxEventStatus,
  ProjectOutboxLevel,
} from "@t3tools/contracts/projectHub";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";

export type ProjectHubTab = "inbox" | "threads" | "board" | "memory" | "artifacts" | "automation";

const PROJECT_HUB_TAB_SET: ReadonlySet<string> = new Set<ProjectHubTab>([
  "inbox",
  "threads",
  "board",
  "memory",
  "artifacts",
  "automation",
]);

export function parseProjectHubTab(raw: unknown): ProjectHubTab | undefined {
  if (raw === "overview") return "inbox";
  return typeof raw === "string" && PROJECT_HUB_TAB_SET.has(raw)
    ? (raw as ProjectHubTab)
    : undefined;
}

export type ProjectHubArtifactCollectionFilter = "active" | "shared" | "archived";

export interface ProjectHubTabFocusRequest {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tab: ProjectHubTab;
  readonly artifactCollection?: ProjectHubArtifactCollectionFilter | undefined;
  readonly openSharePopover?: boolean | undefined;
  readonly openNewCanvasDialog?: boolean | undefined;
  readonly seq: number;
}

export const projectHubTabFocusRequestAtom = Atom.make<ProjectHubTabFocusRequest | null>(null).pipe(
  Atom.withLabel("web-project-hub:tab-focus-request"),
);

let nextProjectHubTabFocusSeq = 0;

export function requestProjectHubTabFocus(
  registry: AtomRegistry.AtomRegistry,
  target: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly tab: ProjectHubTab;
    readonly artifactCollection?: ProjectHubArtifactCollectionFilter | undefined;
    readonly openSharePopover?: boolean | undefined;
    readonly openNewCanvasDialog?: boolean | undefined;
  },
): ProjectHubTabFocusRequest {
  const previous = registry.get(projectHubTabFocusRequestAtom);
  nextProjectHubTabFocusSeq = Math.max(nextProjectHubTabFocusSeq, previous?.seq ?? 0) + 1;
  const next: ProjectHubTabFocusRequest = {
    environmentId: target.environmentId,
    projectId: target.projectId,
    tab: target.tab,
    ...(target.artifactCollection !== undefined
      ? { artifactCollection: target.artifactCollection }
      : {}),
    ...(target.openSharePopover !== undefined ? { openSharePopover: target.openSharePopover } : {}),
    ...(target.openNewCanvasDialog !== undefined
      ? { openNewCanvasDialog: target.openNewCanvasDialog }
      : {}),
    seq: nextProjectHubTabFocusSeq,
  };
  registry.set(projectHubTabFocusRequestAtom, next);
  return next;
}

/** Sizing for the resizable list column of the Hub's list | detail tabs. */
export const HUB_LIST_DEFAULT_WIDTH = 288;
export const HUB_LIST_DEFAULT_FRACTION = 0.3;
export const HUB_LIST_MIN_WIDTH = 200;
export const HUB_LIST_MAX_WIDTH = 520;
export const HUB_DETAIL_MIN_WIDTH = 360;

export const PROJECT_HUB_TABS: ReadonlyArray<{
  readonly value: ProjectHubTab;
  readonly label: string | Msg;
}> = [
  { value: "inbox", label: msg({ context: "Project Hub tab" })`Inbox` },
  { value: "threads", label: msg({ context: "Project Hub tab" })`Threads` },
  { value: "board", label: msg({ context: "Project Hub tab" })`Board` },
  { value: "artifacts", label: msg({ context: "Project Hub tab" })`Artifacts` },
  { value: "memory", label: msg({ context: "Project Hub tab" })`Memory` },
  { value: "automation", label: msg({ context: "Project Hub tab" })`Automation` },
];

export function projectHubSummaryKey(environmentId: EnvironmentId, projectId: string): string {
  return `${environmentId}:${projectId}`;
}

export const projectHubSummariesAcrossAtom = Atom.family((environmentIdsKey: string) => {
  const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
  const sources = environmentIds.map((environmentId) => ({
    environmentId,
    atom: serverEnvironment.projectHubSummariesLive({ environmentId, input: {} }),
  }));
  return Atom.make((get): ReadonlyMap<string, ProjectHubSummary> => {
    const map = new Map<string, ProjectHubSummary>();
    for (const { environmentId, atom } of sources) {
      const value = AsyncResult.getOrElse(get(atom), () => null);
      if (value === null) continue;
      for (const summary of value.summaries) {
        map.set(projectHubSummaryKey(environmentId, summary.projectId), summary);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`web-project-hub:summaries-across:${environmentIdsKey}`));
});

const EMPTY_ENV_ID_SET: ReadonlySet<EnvironmentId> = new Set();
const EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM = Atom.make(EMPTY_ENV_ID_SET).pipe(
  Atom.withLabel("web-project-hub:enable-permitted-empty"),
);

export const projectHubEnablePermittedEnvironmentsAtom = Atom.family(
  (environmentIdsKey: string) => {
    const environmentIds = JSON.parse(environmentIdsKey) as EnvironmentId[];
    if (environmentIds.length === 0) {
      return EMPTY_PROJECT_HUB_ENABLE_PERMITTED_ATOM;
    }
    const sources = environmentIds.map((environmentId) => ({
      environmentId,
      atom: serverEnvironment.projectHubEnable.permissionAtom(environmentId),
    }));
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      const permitted = new Set<EnvironmentId>();
      for (const { environmentId, atom } of sources) {
        if (get(atom)) {
          permitted.add(environmentId);
        }
      }
      return permitted;
    }).pipe(Atom.withLabel(`web-project-hub:enable-permitted:${environmentIdsKey}`));
  },
);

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

export function formatHubExactTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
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

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function formatTimerSchedule(
  schedule: ProjectHubTimerSchedule,
  resolve: MessageResolver = m,
): string {
  switch (schedule.type) {
    case "once":
      return resolve(msg`Once (${{ when: formatHubTimestamp(schedule.runAt, resolve) }})`);
    case "interval": {
      const mins = Math.round(schedule.everyMs / 60_000);
      if (mins < 60) return resolve(msg`Every ${{ mins }}m`);
      const hours = Math.round((mins / 60) * 10) / 10;
      return resolve(msg`Every ${{ hours }}h`);
    }
    case "fixed_time":
      return schedule.timezone
        ? resolve(
            msg`Daily at ${{ time: schedule.timeOfDay }} (${{ timezone: schedule.timezone }})`,
          )
        : resolve(msg`Daily at ${{ time: schedule.timeOfDay }}`);
  }
}

export function parseCsvTokens(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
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

export function outboxLevelBadgeVariant(
  level: ProjectOutboxLevel,
): "destructive" | "warning" | "info" | "secondary" {
  switch (level) {
    case "urgent":
      return "destructive";
    case "attention":
      return "warning";
    case "digest":
      return "info";
    case "silent":
      return "secondary";
  }
}

const OUTBOX_LEVEL_LABELS: Record<ProjectOutboxLevel, string | Msg> = {
  urgent: msg({ context: "outbox severity" })`Urgent`,
  attention: msg({ context: "outbox severity" })`Action needed`,
  digest: msg({ context: "outbox severity" })`Digest`,
  silent: msg({ context: "outbox severity" })`Silent`,
};

export function outboxLevelLabel(level: ProjectOutboxLevel, resolve: MessageResolver = m): string {
  return resolve(OUTBOX_LEVEL_LABELS[level]);
}

const TIMER_KIND_LABELS: Record<ProjectHubTimerKind, string | Msg> = {
  fixed_time: msg({ context: "hub timer kind" })`Daily`,
  interval: msg({ context: "hub timer kind" })`Repeating`,
  followup: msg({ context: "hub timer kind" })`One-time`,
  dream: msg({ context: "hub timer kind" })`Dream`,
};

export function timerKindLabel(kind: ProjectHubTimerKind, resolve: MessageResolver = m): string {
  return resolve(TIMER_KIND_LABELS[kind]);
}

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

export function taskStatusBadgeVariant(
  status: ProjectBoardTaskDisplayStatus,
): "info" | "warning" | "secondary" | "error" | "success" | "destructive" | "outline" {
  switch (status) {
    case "ready":
      return "info";
    case "claimed":
      return "warning";
    case "waiting":
      return "secondary";
    case "blocked":
      return "error";
    case "in_review":
      return "warning";
    case "completed":
      return "success";
    case "failed":
      return "destructive";
    case "canceled":
      return "outline";
  }
}

export function inboxStatusBadgeVariant(
  status: ProjectInboxEventStatus,
): "warning" | "info" | "success" | "error" | "secondary" {
  switch (status) {
    case "pending":
      return "warning";
    case "processing":
      return "info";
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "superseded":
      return "secondary";
  }
}

export function dreamRunStatusBadgeVariant(
  status: ProjectDreamRunStatus,
): "secondary" | "info" | "success" | "destructive" | "warning" {
  switch (status) {
    case "queued":
      return "secondary";
    case "running":
      return "info";
    case "completed":
      return "success";
    case "partial":
      return "warning";
    case "failed":
      return "destructive";
    case "reverted":
      return "secondary";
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

export function slugifyTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
