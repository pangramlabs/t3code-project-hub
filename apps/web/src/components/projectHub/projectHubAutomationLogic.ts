import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  type ProjectDreamRunRevision,
  type ProjectHubAttentionPolicy,
  type ProjectHubCircuitBreakerState,
  type ProjectHubQuietHours,
  type ProjectHubSnapshot,
  type ProjectInboxStatusCounts,
  type ProjectMemoryRevision,
} from "@t3tools/contracts/projectHub";

export interface MemoryDiffLine {
  readonly id: string;
  readonly kind: "context" | "added" | "removed";
  readonly text: string;
}

export type DreamRevisionDiffResolution =
  | { readonly status: "ready"; readonly lines: ReadonlyArray<MemoryDiffLine> }
  | {
      readonly status: "unavailable";
      readonly reason: "missing_history" | "missing_after" | "missing_before";
    };

const STRICT_POSITIVE_INT_PATTERN = /^\d+$/;
const FIXED_TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isValidTimeOfDay = (raw: string): boolean =>
  FIXED_TIME_OF_DAY_PATTERN.test(raw.trim());

const MAX_LCS_CELLS = 160_000;

function splitLines(content: string): ReadonlyArray<string> {
  if (content.length === 0) return [];
  return content.replace(/\r\n/g, "\n").split("\n");
}

export function computeMemoryLineDiff(
  beforeContent: string | null,
  afterContent: string,
): ReadonlyArray<MemoryDiffLine> {
  const afterLines = splitLines(afterContent);
  if (beforeContent === null) {
    return afterLines.map((text, lineNumber) => ({
      id: `a:${lineNumber + 1}`,
      kind: "added",
      text,
    }));
  }

  const beforeLines = splitLines(beforeContent);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);

  const output: Array<MemoryDiffLine> = [];
  let seq = 0;
  const pushLine = (kind: MemoryDiffLine["kind"], text: string) => {
    seq += 1;
    output.push({ id: `${kind[0]}:${seq}`, kind, text });
  };

  for (let i = 0; i < prefix; i += 1) {
    pushLine("context", beforeLines[i]!);
  }

  if (midBefore.length === 0 && midAfter.length === 0) {
    for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
      pushLine("context", beforeLines[i]!);
    }
    return output;
  }

  if (midBefore.length * midAfter.length > MAX_LCS_CELLS) {
    for (const line of midBefore) {
      pushLine("removed", line);
    }
    for (const line of midAfter) {
      pushLine("added", line);
    }
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const width = cols + 1;
    const dp = new Int32Array((rows + 1) * width);

    for (let r = rows - 1; r >= 0; r -= 1) {
      for (let c = cols - 1; c >= 0; c -= 1) {
        if (midBefore[r] === midAfter[c]) {
          dp[r * width + c] = (dp[(r + 1) * width + (c + 1)] ?? 0) + 1;
        } else {
          const down = dp[(r + 1) * width + c] ?? 0;
          const right = dp[r * width + (c + 1)] ?? 0;
          dp[r * width + c] = down >= right ? down : right;
        }
      }
    }

    let r = 0;
    let c = 0;
    while (r < rows && c < cols) {
      if (midBefore[r] === midAfter[c]) {
        pushLine("context", midBefore[r]!);
        r += 1;
        c += 1;
      } else if ((dp[(r + 1) * width + c] ?? 0) >= (dp[r * width + (c + 1)] ?? 0)) {
        pushLine("removed", midBefore[r]!);
        r += 1;
      } else {
        pushLine("added", midAfter[c]!);
        c += 1;
      }
    }
    while (r < rows) {
      pushLine("removed", midBefore[r]!);
      r += 1;
    }
    while (c < cols) {
      pushLine("added", midAfter[c]!);
      c += 1;
    }
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    pushLine("context", beforeLines[i]!);
  }
  return output;
}

export function findRevisionContent(
  revisions: ReadonlyArray<ProjectMemoryRevision>,
  targetRevision: number | null,
  targetRevisionId?: string | null,
): string | null {
  if (targetRevisionId) {
    const byId = revisions.find((rev) => rev.id === targetRevisionId);
    return byId !== undefined ? byId.content : null;
  }
  if (targetRevision === null) return null;
  const byNumber = revisions.find((rev) => rev.revision === targetRevision);
  return byNumber !== undefined ? byNumber.content : null;
}

export function resolveDreamRevisionDiff(
  history: ReadonlyArray<ProjectMemoryRevision> | undefined,
  revision: Pick<
    ProjectDreamRunRevision,
    "beforeRevision" | "beforeRevisionId" | "afterRevision" | "revisionId"
  >,
): DreamRevisionDiffResolution {
  if (history === undefined) {
    return { status: "unavailable", reason: "missing_history" };
  }
  const afterContent = findRevisionContent(history, revision.afterRevision, revision.revisionId);
  if (afterContent === null) {
    return { status: "unavailable", reason: "missing_after" };
  }
  if (revision.beforeRevision === null) {
    return {
      status: "ready",
      lines: computeMemoryLineDiff(null, afterContent),
    };
  }
  const beforeContent = findRevisionContent(
    history,
    revision.beforeRevision,
    revision.beforeRevisionId,
  );
  if (beforeContent === null) {
    return { status: "unavailable", reason: "missing_before" };
  }
  return {
    status: "ready",
    lines: computeMemoryLineDiff(beforeContent, afterContent),
  };
}

export function formatCoordinatorModelLabel(
  coordinatorModelSelection: ModelSelection,
  providerEntries?: ReadonlyArray<{
    readonly instanceId: string;
    readonly displayName?: string | undefined;
    readonly driverKind?: string | undefined;
  }>,
): string {
  const entry = providerEntries?.find(
    (candidate) => candidate.instanceId === coordinatorModelSelection.instanceId,
  );
  const providerLabel =
    entry?.displayName ?? entry?.driverKind ?? coordinatorModelSelection.instanceId;
  return `${providerLabel}/${coordinatorModelSelection.model}`;
}

export function isCircuitBreakerActivelyTripped(
  breaker: ProjectHubCircuitBreakerState,
  nowMs: number = Date.now(),
): boolean {
  if (!breaker.tripped) return false;
  if (breaker.cooldownUntil === null) return true;
  const cooldownMs = Date.parse(breaker.cooldownUntil);
  if (!Number.isFinite(cooldownMs)) return true;
  return cooldownMs > nowMs;
}

export interface CircuitBreakerAutoResumeEta {
  readonly remainingLabel: string;
  readonly exactTimeLabel: string;
}

export function formatCircuitBreakerRemainingDuration(remainingMs: number): string {
  const clampedMs = Math.max(1_000, remainingMs);
  const totalSeconds = Math.ceil(clampedMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.ceil(clampedMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes === 0 ? `${totalHours}h` : `${totalHours}h ${remMinutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
}

export function formatCircuitBreakerAutoResumeEta(
  cooldownUntil: string | null,
  nowMs: number = Date.now(),
): CircuitBreakerAutoResumeEta | null {
  if (cooldownUntil === null) return null;
  const cooldownMs = Date.parse(cooldownUntil);
  if (!Number.isFinite(cooldownMs) || cooldownMs <= nowMs) return null;
  const remainingMs = cooldownMs - nowMs;
  const date = new Date(cooldownMs);
  const exactTimeLabel =
    remainingMs < 24 * 60 * 60_000
      ? date.toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : date.toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
  return {
    remainingLabel: formatCircuitBreakerRemainingDuration(remainingMs),
    exactTimeLabel,
  };
}

export function parseMaxWakesPerHourDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_INT_PATTERN.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR ||
    parsed > MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR
  ) {
    return null;
  }
  return parsed;
}

export function isQuietHoursRangeValid(
  enabled: boolean,
  startHour: number,
  endHour: number,
): boolean {
  if (!enabled) return true;
  return startHour !== endHour;
}

export function resolveInboxStatusCounts(
  snapshot: Pick<ProjectHubSnapshot, "recentInbox" | "inboxCounts">,
): ProjectInboxStatusCounts {
  if (snapshot.inboxCounts !== undefined) {
    return snapshot.inboxCounts;
  }
  const counts = {
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    superseded: 0,
  };
  for (const event of snapshot.recentInbox) {
    counts[event.status] += 1;
  }
  return counts;
}

export function totalInboxCount(counts: ProjectInboxStatusCounts): number {
  return counts.pending + counts.processing + counts.completed + counts.failed + counts.superseded;
}

export function formatHourLabel(hour: number): string {
  const clamped = Math.max(0, Math.min(23, Math.trunc(hour)));
  return `${String(clamped).padStart(2, "0")}:00`;
}

export const DEFAULT_ATTENTION_POLICY: ProjectHubAttentionPolicy = {
  mode: "balanced",
  digestIntervalMinutes: 60,
  dedupeWindowMinutes: 60,
  quietHours: {
    enabled: false,
    startHour: 22,
    endHour: 7,
  },
};

export function serializeAttentionPolicy(policy: ProjectHubAttentionPolicy): string {
  return JSON.stringify({
    mode: policy.mode,
    digestIntervalMinutes: policy.digestIntervalMinutes,
    dedupeWindowMinutes: policy.dedupeWindowMinutes ?? 60,
    dndEnabled: policy.dndEnabled === true,
    dndPausedUntil: policy.dndPausedUntil ?? "",
    quietHours: policy.quietHours
      ? {
          enabled: policy.quietHours.enabled,
          startHour: policy.quietHours.startHour,
          endHour: policy.quietHours.endHour,
          timezone: policy.quietHours.timezone ?? "",
        }
      : { enabled: false, startHour: 22, endHour: 7, timezone: "" },
  });
}

export function formatQuietHoursWindow(quietHours: ProjectHubQuietHours): string {
  const base = `${formatHourLabel(quietHours.startHour)}–${formatHourLabel(quietHours.endHour)}`;
  const tz = quietHours.timezone?.trim();
  return tz && tz.length > 0 ? `${base} (${tz})` : base;
}

export function formatInboxPayloadPreview(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}
