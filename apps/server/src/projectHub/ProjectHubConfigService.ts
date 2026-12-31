import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  computeDndPauseUntilIso,
  DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_PR_STACK_CLI,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  evaluateAttentionSuppression,
  formatProvisionalHabitModelKey,
  isValidIanaTimezone,
  MAX_ATTENTION_WINDOW_MINUTES,
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MAX_PROJECT_HUB_REVIEW_ROUNDS,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT,
  ProjectHubActiveCatchUpBriefReceipt,
  ProjectHubAttentionPolicy,
  ProjectHubHandoffTombstone,
  ProjectHubReviewPolicy,
  resolveSystemIanaTimezone,
  type ProjectHubAcknowledgeVisitResult,
  type ProjectHubAttentionMode,
  type ProjectHubAttentionPolicyPatch,
  type ProjectHubCatchUpBrief,
  type ProjectHubConfig,
  type ProjectHubDreamConfig,
  type ProjectHubDreamConfigPatch,
  type ProjectHubPrStackCli,
  type ProjectHubQuietHours,
  type ProjectHubRemoteThreadRef,
  type ProjectHubReviewPolicyPatch,
  type ProjectHubRotationConfig,
  type ProjectHubSummary,
  type ProjectHubWorkerModelPreferences,
  type ProjectHubWorkerModelPreferencesPatch,
  type ProjectOutboxUrgentAlert,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { modelSelectionsEqual } from "@t3tools/shared/model";

import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
} from "./ProjectHubErrors.ts";
import {
  decodeJson,
  encodeJson,
  isoFromEpochMs,
  normalizeIsoTimestamp,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

export interface ProjectHubChangeSignal {
  readonly projectId: ProjectId;
  readonly area:
    | "config"
    | "memory"
    | "artifacts"
    | "board"
    | "inbox"
    | "timers"
    | "outbox"
    | "dreams"
    | "circuit_breaker"
    | "remote_threads";
}

export const DEFAULT_DEDUPE_WINDOW_MINUTES = 60;

const DEFAULT_QUIET_HOURS: ProjectHubQuietHours = {
  enabled: false,
  startHour: 22,
  endHour: 7,
};

export interface PendingCoordinatorRotationAttempt {
  readonly attemptId: string;
  readonly coordinatorThreadId: ThreadId;
  readonly trigger: "manual" | "max_turns" | "max_age" | "model_change" | "fallback";
  readonly reason: string;
  readonly checkpointRelPath: string;
  readonly handoffPrompt: string;
  readonly requestedAt: string;
  readonly targetRotationCount: number;
  readonly checkpointWritten: boolean;
}

/** The model the Coordinator's current session booted on, recorded when a rotation completes. */
export interface CoordinatorSessionModel {
  /** Null when the session predates recording and its model is unknown. */
  readonly model: ModelSelection | null;
  /** Set while the session runs on the fallback in place of this model. */
  readonly fallbackFor?: ModelSelection | undefined;
  /** Set when Settings Clear (`null`) exited an active fallback so the next rotation boots on the inherited default. */
  readonly exitFallbackToDefault?: true | undefined;
}

/** Monotonic provenance for Coordinator model decisions so older runs or unordered WS callbacks cannot undo newer choices. */
export interface CoordinatorModelSelectionWatermark {
  /** Logical epoch ms of the latest explicit Settings save/clear or composer model sync. */
  readonly updatedAtMs: number;
  /** Epoch ms of the latest explicit Hub Settings save/clear (`coordinatorModelSelection !== undefined`). */
  readonly settingsUpdatedAtMs?: number | undefined;
  /** Highest Orchestrator event sequence applied by a WS composer sync on the current Coordinator thread. */
  readonly eventSequence?: number | undefined;
}

/** The user's answer to a failure alert: boot the next session on the fallback model. */
export interface CoordinatorFallbackRequest {
  readonly runId: string;
  /** The failed run's model; the session returns to it when the Hub sets no model. */
  readonly runModel: ModelSelection;
  readonly reason: string;
}

export interface CoordinatorSessionState {
  readonly session: CoordinatorSessionModel | null;
  readonly fallbackRequest: CoordinatorFallbackRequest | null;
}

interface StoredRotationState extends CoordinatorSessionState {
  readonly config: ProjectHubRotationConfig;
  readonly pendingAttempt: PendingCoordinatorRotationAttempt | null;
  readonly modelWatermark: CoordinatorModelSelectionWatermark | null;
}

const EMPTY_ROTATION_STATE: StoredRotationState = {
  config: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  pendingAttempt: null,
  session: null,
  fallbackRequest: null,
  modelWatermark: null,
};

export const DEFAULT_ATTENTION_POLICY: ProjectHubAttentionPolicy = {
  mode: "balanced",
  digestIntervalMinutes: 60,
  quietHours: DEFAULT_QUIET_HOURS,
  dedupeWindowMinutes: DEFAULT_DEDUPE_WINDOW_MINUTES,
};

const MAX_ALERT_TITLE_PREVIEW_CHARS = 160;
const MAX_URGENT_BODY_PREVIEW_CHARS = 500;
// Hub summaries are resent on every Hub change, so attention previews stay a fixed size per Hub.
// Clients get the exact count beside them and treat older unread rows as hidden, not read.
const MAX_ATTENTION_ALERT_PREVIEWS = 10;

// Counts code points like SQLite's substr, so a cut never leaves half a surrogate pair.
const clipPreview = (text: string, maxChars: number): string => {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text;
};

const VALID_ATTENTION_MODES: ReadonlySet<string> = new Set<ProjectHubAttentionMode>([
  "quiet",
  "balanced",
  "active",
]);

const decodeAttentionPolicyOption = Schema.decodeUnknownOption(ProjectHubAttentionPolicy);
const decodeActiveCatchUpBriefReceiptOption = Schema.decodeUnknownOption(
  ProjectHubActiveCatchUpBriefReceipt,
);

const clampHour = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(23, Math.trunc(value)));
};

const normalizeAttentionMinutes = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < 1) return fallback;
  return Math.min(truncated, MAX_ATTENTION_WINDOW_MINUTES);
};

const normalizeTimezone = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (!isValidIanaTimezone(trimmed)) return undefined;
  return Option.isSome(DateTime.zoneFromString(trimmed)) ? trimmed : undefined;
};

const normalizeQuietHours = (
  raw: unknown,
  fallback: ProjectHubQuietHours | null = DEFAULT_QUIET_HOURS,
): ProjectHubQuietHours | null => {
  if (raw === null) return null;
  if (raw === undefined) return fallback;
  if (typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const record = raw as Record<string, unknown>;
  const fallbackQuietHours = fallback ?? DEFAULT_QUIET_HOURS;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : fallbackQuietHours.enabled;
  let timezone: string | undefined;
  if (
    record.timezone === null ||
    (typeof record.timezone === "string" && record.timezone.trim().length === 0)
  ) {
    timezone = undefined;
  } else if (record.timezone === undefined) {
    timezone = fallbackQuietHours.timezone;
  } else {
    timezone = normalizeTimezone(record.timezone) ?? fallbackQuietHours.timezone;
  }
  return {
    enabled,
    startHour: clampHour(record.startHour, fallbackQuietHours.startHour),
    endHour: clampHour(record.endHour, fallbackQuietHours.endHour),
    ...(timezone === undefined ? {} : { timezone }),
  };
};

const VISIT_WRITE_THROTTLE_MS = 60_000;

export interface UserVisitState {
  readonly config: ProjectHubConfig;
  readonly lastUserVisitAt: string | null;
  readonly activeCatchUpBriefReceipt: ProjectHubActiveCatchUpBriefReceipt | null;
}

const decodeActiveCatchUpBriefReceipt = (
  raw: string | null | undefined,
): ProjectHubActiveCatchUpBriefReceipt | null => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = decodeJson<unknown>(raw);
    const decoded = decodeActiveCatchUpBriefReceiptOption(parsed);
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  }
};

const normalizeAttentionPolicy = (
  raw: unknown,
  fallback: ProjectHubAttentionPolicy = DEFAULT_ATTENTION_POLICY,
): ProjectHubAttentionPolicy => {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const record = raw as Record<string, unknown>;
  const mode: ProjectHubAttentionMode =
    typeof record.mode === "string" && VALID_ATTENTION_MODES.has(record.mode)
      ? (record.mode as ProjectHubAttentionMode)
      : fallback.mode;
  const digestIntervalMinutes = normalizeAttentionMinutes(
    record.digestIntervalMinutes,
    fallback.digestIntervalMinutes,
  );
  const quietHours = normalizeQuietHours(
    record.quietHours,
    fallback.quietHours === undefined ? DEFAULT_QUIET_HOURS : fallback.quietHours,
  );
  const dedupeWindowMinutes = normalizeAttentionMinutes(
    record.dedupeWindowMinutes,
    fallback.dedupeWindowMinutes ?? DEFAULT_DEDUPE_WINDOW_MINUTES,
  );
  const fallbackDndEnabled = fallback.dndEnabled === true;
  const dndEnabled =
    typeof record.dndEnabled === "boolean" ? record.dndEnabled : fallbackDndEnabled;
  const explicitlyEnabledDnd = record.dndEnabled === true && !fallbackDndEnabled;

  let dndPausedUntil: string | null;
  if (record.dndPausedUntil === null) {
    dndPausedUntil = null;
  } else if (typeof record.dndPausedUntil === "string") {
    dndPausedUntil = normalizeIsoTimestamp(record.dndPausedUntil);
  } else if (explicitlyEnabledDnd) {
    dndPausedUntil = null;
  } else {
    dndPausedUntil = normalizeIsoTimestamp(fallback.dndPausedUntil ?? null);
  }

  // Clear stale session pause when neither manual DND nor quiet hours are enabled.
  if (!dndEnabled && quietHours?.enabled !== true) {
    dndPausedUntil = null;
  }

  return {
    mode,
    digestIntervalMinutes,
    quietHours,
    dedupeWindowMinutes,
    ...(dndEnabled ? { dndEnabled: true } : {}),
    ...(dndPausedUntil !== null ? { dndPausedUntil } : {}),
  };
};

export const mergeAttentionPolicy = normalizeAttentionPolicy;

const decodeAttentionPolicy = (raw: string | null | undefined): ProjectHubAttentionPolicy => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return DEFAULT_ATTENTION_POLICY;
  }
  try {
    const parsed = decodeJson<unknown>(raw);
    const decoded = decodeAttentionPolicyOption(parsed);
    if (Option.isSome(decoded)) {
      const value = decoded.value;
      const dndEnabled = value.dndEnabled === true;
      const quietHours = value.quietHours === undefined ? DEFAULT_QUIET_HOURS : value.quietHours;
      const normalizedPausedUntil =
        dndEnabled || quietHours?.enabled === true
          ? normalizeIsoTimestamp(value.dndPausedUntil ?? null)
          : null;
      return {
        mode: value.mode,
        digestIntervalMinutes: value.digestIntervalMinutes,
        quietHours,
        dedupeWindowMinutes: value.dedupeWindowMinutes ?? DEFAULT_DEDUPE_WINDOW_MINUTES,
        ...(dndEnabled ? { dndEnabled: true } : {}),
        ...(normalizedPausedUntil !== null ? { dndPausedUntil: normalizedPausedUntil } : {}),
      };
    }
    return normalizeAttentionPolicy(parsed, DEFAULT_ATTENTION_POLICY);
  } catch {
    return DEFAULT_ATTENTION_POLICY;
  }
};

// Fallback for rows stored without a dream config; Hubs created from now on get NEW_HUB_DREAM_CONFIG.
export const DEFAULT_DREAM_CONFIG: ProjectHubDreamConfig = {
  enabled: false,
  modelSelection: null,
  idleMinutes: 30,
  minEvents: 5,
  lastDreamAt: null,
};

export const NEW_HUB_DREAM_CONFIG: ProjectHubDreamConfig = {
  ...DEFAULT_DREAM_CONFIG,
  enabled: true,
};

// Clients patch the settings; only server code (imports, the dream run) carries the watermark.
export type DreamConfigWrite = ProjectHubDreamConfigPatch & {
  readonly lastDreamAt?: string | null | undefined;
};

// Preserve the server-owned monotonic lastDreamAt watermark across concurrent config saves.
export const mergeDreamConfig = (
  existing: ProjectHubDreamConfig | undefined,
  patch: DreamConfigWrite | undefined,
): ProjectHubDreamConfig => {
  const base = existing ?? DEFAULT_DREAM_CONFIG;
  if (patch === undefined) {
    return base;
  }
  const incoming: ProjectHubDreamConfig = {
    enabled: patch.enabled ?? base.enabled,
    modelSelection: patch.modelSelection !== undefined ? patch.modelSelection : base.modelSelection,
    idleMinutes: patch.idleMinutes ?? base.idleMinutes,
    minEvents: patch.minEvents ?? base.minEvents,
    lastDreamAt: patch.lastDreamAt ?? null,
  };
  const existingLast = normalizeIsoTimestamp(existing?.lastDreamAt ?? null);
  const incomingLast = normalizeIsoTimestamp(incoming.lastDreamAt);
  let lastDreamAt: string | null;
  if (existingLast === null) {
    lastDreamAt = incomingLast;
  } else if (incomingLast === null) {
    lastDreamAt = existingLast;
  } else {
    const existingMs = parseIsoEpochMs(existingLast);
    const incomingMs = parseIsoEpochMs(incomingLast);
    lastDreamAt =
      existingMs !== null && (incomingMs === null || existingMs >= incomingMs)
        ? existingLast
        : incomingLast;
  }
  return {
    ...incoming,
    lastDreamAt,
  };
};

export const DEFAULT_WORKER_MODEL_PREFERENCES: ProjectHubWorkerModelPreferences = {
  implementation: null,
  review: null,
};

export const DEFAULT_ROTATION_CONFIG: ProjectHubRotationConfig =
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG;

export const DEFAULT_REVIEW_POLICY: ProjectHubReviewPolicy = DEFAULT_PROJECT_HUB_REVIEW_POLICY;

export const DEFAULT_INBOX_COALESCE_MS = 5_000;

export const normalizeMaxWakesPerHour = (
  value: unknown,
  fallback: number = DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(
    MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
    Math.min(MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR, Math.trunc(value)),
  );
};

interface HubProjectRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly goal: string;
  readonly coordinator_thread_id: string | null;
  readonly coordinator_model_json: string | null;
  readonly worker_model_preferences_json: string | null;
  readonly attention_policy_json: string;
  readonly dream_config_json: string;
  readonly rotation_config_json?: string | null;
  readonly review_policy_json?: string | null;
  readonly allow_cross_project_messages?: number | null;
  readonly max_wakes_per_hour?: number | null;
  readonly pr_stack_cli?: string | null;
  readonly last_user_visit_at?: string | null;
  readonly active_catch_up_brief_json?: string | null;
  readonly handoff_tombstone_json?: string | null;
  readonly inbox_coalesce_ms: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface HubSummaryRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly handoff_tombstone_json?: string | null;
  readonly goal: string;
  readonly coordinator_thread_id: string | null;
  readonly unread_outbox_count: number;
  readonly urgent_unread_count: number;
  readonly attention_unread_count: number;
  readonly ready_task_count: number;
  readonly claimed_task_count: number;
  readonly blocked_task_count: number;
  readonly pending_inbox_count: number;
}

const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);
const decodeReviewPolicyOption = Schema.decodeUnknownOption(ProjectHubReviewPolicy);
const decodeHandoffTombstoneOption = Schema.decodeUnknownOption(ProjectHubHandoffTombstone);
const isProjectHubConflictError = Schema.is(ProjectHubConflictError);
const isProjectHubNotEnabledError = Schema.is(ProjectHubNotEnabledError);
const isProjectHubNotFoundError = Schema.is(ProjectHubNotFoundError);
const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

export const decodeHandoffTombstone = (
  raw: string | null | undefined,
): ProjectHubHandoffTombstone | null => {
  if (raw == null || raw.trim().length === 0) return null;
  try {
    return Option.getOrNull(decodeHandoffTombstoneOption(decodeJson<unknown>(raw)));
  } catch {
    return null;
  }
};

/**
 * Enabling a handed-off Hub would leave two servers coordinating one project, so it needs
 * confirmMovedTo to name the tombstone's destination.
 */
export const assertHandoffReenableConfirmed = (input: {
  readonly projectId: ProjectId;
  readonly tombstone: ProjectHubHandoffTombstone | null | undefined;
  readonly confirmMovedTo: string | undefined;
}): Effect.Effect<void, ProjectHubConflictError> => {
  const { tombstone } = input;
  if (tombstone == null || input.confirmMovedTo?.trim() === tombstone.movedTo) {
    return Effect.void;
  }
  return Effect.fail(
    new ProjectHubConflictError({
      entity: "ProjectHubConfig",
      id: input.projectId,
      reason: `this Project Hub moved to environment '${tombstone.movedTo}' at ${tombstone.movedAt}. Re-enabling it here runs a second Hub for the same project; disable the Hub on '${tombstone.movedTo}' first, then pass confirmMovedTo "${tombstone.movedTo}" to re-enable it here.`,
    }),
  );
};

const normalizeReviewMaxRounds = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < 1) return fallback;
  return Math.min(truncated, MAX_PROJECT_HUB_REVIEW_ROUNDS);
};

const normalizeReviewPolicy = (
  raw: unknown,
  fallback: ProjectHubReviewPolicy = DEFAULT_REVIEW_POLICY,
): ProjectHubReviewPolicy => {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const record = raw as Record<string, unknown>;
  return {
    maxRounds: normalizeReviewMaxRounds(record.maxRounds, fallback.maxRounds),
    escalateUnresolvedP1:
      typeof record.escalateUnresolvedP1 === "boolean"
        ? record.escalateUnresolvedP1
        : fallback.escalateUnresolvedP1,
  };
};

// Store the human-only opt-in alongside review policy, outside its patch and export schemas.
function decodeVoicePolicy(raw: string | null | undefined) {
  try {
    const policy = raw ? decodeJson<Record<string, unknown>>(raw) : null;
    const limit = (value: unknown, fallback: number) =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
    return {
      voiceAutoRun: policy?.voiceAutoRun === true,
      voiceCallMinutes: limit(policy?.voiceCallMinutes, 10),
      voiceCallUsd: limit(policy?.voiceCallUsd, 1),
    };
  } catch {
    return { voiceAutoRun: false, voiceCallMinutes: 10, voiceCallUsd: 1 };
  }
}

export const decodeReviewPolicy = (raw: string | null | undefined): ProjectHubReviewPolicy => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return DEFAULT_REVIEW_POLICY;
  }
  try {
    const parsed = decodeJson<unknown>(raw);
    const decoded = decodeReviewPolicyOption(parsed);
    if (Option.isSome(decoded)) {
      return decoded.value;
    }
    return normalizeReviewPolicy(parsed, DEFAULT_REVIEW_POLICY);
  } catch {
    return DEFAULT_REVIEW_POLICY;
  }
};

const mergeReviewPolicy = (
  existing: ProjectHubReviewPolicy,
  patch: ProjectHubReviewPolicyPatch | undefined,
): ProjectHubReviewPolicy => {
  if (patch === undefined) return existing;
  return normalizeReviewPolicy(
    {
      maxRounds: patch.maxRounds ?? existing.maxRounds,
      escalateUnresolvedP1: patch.escalateUnresolvedP1 ?? existing.escalateUnresolvedP1,
    },
    existing,
  );
};

const decodeStoredModelSelection = (value: unknown): ModelSelection | null => {
  if (value === null || value === undefined) return null;
  const decoded = decodeModelSelectionOption(value);
  return Option.isSome(decoded) ? decoded.value : null;
};

const decodeWorkerModelPreferences = (
  raw: string | null | undefined,
): ProjectHubWorkerModelPreferences => {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return DEFAULT_WORKER_MODEL_PREFERENCES;
  }
  try {
    const parsed = decodeJson<Record<string, unknown> | null>(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_WORKER_MODEL_PREFERENCES;
    }
    return {
      implementation: decodeStoredModelSelection(parsed.implementation),
      review: decodeStoredModelSelection(parsed.review),
    };
  } catch {
    return DEFAULT_WORKER_MODEL_PREFERENCES;
  }
};

const mergeWorkerModelPreferences = (
  existing: ProjectHubWorkerModelPreferences,
  patch: ProjectHubWorkerModelPreferencesPatch | undefined,
): ProjectHubWorkerModelPreferences => {
  if (patch === undefined) return existing;
  return {
    implementation:
      patch.implementation !== undefined ? patch.implementation : existing.implementation,
    review: patch.review !== undefined ? patch.review : existing.review,
  };
};

interface HubAlertOutboxRow {
  readonly seq: number;
  readonly id: string;
  readonly project_id: string;
  readonly level: "attention" | "urgent";
  readonly title: string;
  readonly body: string;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

const decodePendingRotationAttempt = (raw: unknown): PendingCoordinatorRotationAttempt | null => {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const attemptId =
    typeof candidate.attemptId === "string" && candidate.attemptId.trim().length > 0
      ? candidate.attemptId.trim()
      : null;
  const coordinatorThreadId =
    typeof candidate.coordinatorThreadId === "string" &&
    candidate.coordinatorThreadId.trim().length > 0
      ? (candidate.coordinatorThreadId.trim() as ThreadId)
      : null;
  const trigger =
    candidate.trigger === "manual" ||
    candidate.trigger === "max_turns" ||
    candidate.trigger === "max_age" ||
    candidate.trigger === "model_change" ||
    candidate.trigger === "fallback"
      ? candidate.trigger
      : null;
  const reason = typeof candidate.reason === "string" ? candidate.reason : null;
  const checkpointRelPath =
    typeof candidate.checkpointRelPath === "string" && candidate.checkpointRelPath.trim().length > 0
      ? candidate.checkpointRelPath.trim()
      : null;
  const handoffPrompt =
    typeof candidate.handoffPrompt === "string" ? candidate.handoffPrompt : null;
  const requestedAt = normalizeIsoTimestamp(candidate.requestedAt);
  const targetRotationCount =
    typeof candidate.targetRotationCount === "number" &&
    Number.isFinite(candidate.targetRotationCount) &&
    candidate.targetRotationCount >= 1
      ? Math.floor(candidate.targetRotationCount)
      : null;
  const checkpointWritten =
    typeof candidate.checkpointWritten === "boolean" ? candidate.checkpointWritten : false;

  if (
    attemptId === null ||
    coordinatorThreadId === null ||
    trigger === null ||
    reason === null ||
    checkpointRelPath === null ||
    handoffPrompt === null ||
    requestedAt === null ||
    targetRotationCount === null
  ) {
    return null;
  }

  return {
    attemptId,
    coordinatorThreadId,
    trigger,
    reason,
    checkpointRelPath,
    handoffPrompt,
    requestedAt,
    targetRotationCount,
    checkpointWritten,
  };
};

const normalizeRotationConfig = (config: ProjectHubRotationConfig): ProjectHubRotationConfig => ({
  enabled: config.enabled,
  maxTurnsBeforeRotate:
    Number.isFinite(config.maxTurnsBeforeRotate) && config.maxTurnsBeforeRotate >= 1
      ? Math.floor(config.maxTurnsBeforeRotate)
      : DEFAULT_ROTATION_CONFIG.maxTurnsBeforeRotate,
  maxHoursBeforeRotate:
    Number.isFinite(config.maxHoursBeforeRotate) && config.maxHoursBeforeRotate >= 1
      ? Math.floor(config.maxHoursBeforeRotate)
      : DEFAULT_ROTATION_CONFIG.maxHoursBeforeRotate,
  lastRotatedAt: normalizeIsoTimestamp(config.lastRotatedAt),
  rotationCount:
    Number.isFinite(config.rotationCount) && config.rotationCount >= 0
      ? Math.floor(config.rotationCount)
      : DEFAULT_ROTATION_CONFIG.rotationCount,
});

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const decodeSessionModel = (raw: unknown): CoordinatorSessionModel | null => {
  const candidate = asRecord(raw);
  if (candidate === null) return null;
  const fallbackFor = decodeStoredModelSelection(candidate.fallbackFor);
  const exitFallbackToDefault = candidate.exitFallbackToDefault === true ? true : undefined;
  return {
    model: decodeStoredModelSelection(candidate.model),
    ...(fallbackFor === null ? {} : { fallbackFor }),
    ...(exitFallbackToDefault === undefined ? {} : { exitFallbackToDefault }),
  };
};

const decodeModelWatermark = (raw: unknown): CoordinatorModelSelectionWatermark | null => {
  const candidate = asRecord(raw);
  if (candidate === null) return null;
  if (typeof candidate.updatedAtMs !== "number" || !Number.isFinite(candidate.updatedAtMs)) {
    return null;
  }
  const settingsUpdatedAtMs =
    typeof candidate.settingsUpdatedAtMs === "number" &&
    Number.isFinite(candidate.settingsUpdatedAtMs)
      ? Math.trunc(candidate.settingsUpdatedAtMs)
      : undefined;
  const eventSequence =
    typeof candidate.eventSequence === "number" &&
    Number.isFinite(candidate.eventSequence) &&
    candidate.eventSequence >= 0
      ? Math.trunc(candidate.eventSequence)
      : undefined;
  return {
    updatedAtMs: Math.trunc(candidate.updatedAtMs),
    ...(settingsUpdatedAtMs === undefined ? {} : { settingsUpdatedAtMs }),
    ...(eventSequence === undefined ? {} : { eventSequence }),
  };
};

const decodeFallbackRequest = (raw: unknown): CoordinatorFallbackRequest | null => {
  const candidate = asRecord(raw);
  const runModel = decodeStoredModelSelection(candidate?.runModel);
  if (
    candidate === null ||
    runModel === null ||
    typeof candidate.runId !== "string" ||
    typeof candidate.reason !== "string"
  ) {
    return null;
  }
  return { runId: candidate.runId, runModel, reason: candidate.reason };
};

const decodeStoredRotationState = (raw: string | null | undefined): StoredRotationState => {
  if (raw == null || raw.trim().length === 0) {
    return EMPTY_ROTATION_STATE;
  }
  try {
    const parsed = decodeJson<Record<string, unknown> | null>(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_ROTATION_STATE;
    }
    return {
      config: {
        enabled:
          typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_ROTATION_CONFIG.enabled,
        maxTurnsBeforeRotate:
          typeof parsed.maxTurnsBeforeRotate === "number" &&
          Number.isFinite(parsed.maxTurnsBeforeRotate) &&
          parsed.maxTurnsBeforeRotate >= 1
            ? Math.floor(parsed.maxTurnsBeforeRotate)
            : DEFAULT_ROTATION_CONFIG.maxTurnsBeforeRotate,
        maxHoursBeforeRotate:
          typeof parsed.maxHoursBeforeRotate === "number" &&
          Number.isFinite(parsed.maxHoursBeforeRotate) &&
          parsed.maxHoursBeforeRotate >= 1
            ? Math.floor(parsed.maxHoursBeforeRotate)
            : DEFAULT_ROTATION_CONFIG.maxHoursBeforeRotate,
        lastRotatedAt: normalizeIsoTimestamp(parsed.lastRotatedAt),
        rotationCount:
          typeof parsed.rotationCount === "number" &&
          Number.isFinite(parsed.rotationCount) &&
          parsed.rotationCount >= 0
            ? Math.floor(parsed.rotationCount)
            : DEFAULT_ROTATION_CONFIG.rotationCount,
      },
      pendingAttempt: decodePendingRotationAttempt(parsed.pendingAttempt),
      session: decodeSessionModel(parsed.session),
      fallbackRequest: decodeFallbackRequest(parsed.fallbackRequest),
      modelWatermark: decodeModelWatermark(parsed.modelWatermark),
    };
  } catch {
    return EMPTY_ROTATION_STATE;
  }
};

const encodeStoredRotationState = (state: StoredRotationState): string =>
  encodeJson({
    ...state.config,
    ...(state.pendingAttempt === null ? {} : { pendingAttempt: state.pendingAttempt }),
    ...(state.session === null ? {} : { session: state.session }),
    ...(state.fallbackRequest === null ? {} : { fallbackRequest: state.fallbackRequest }),
    ...(state.modelWatermark === null ? {} : { modelWatermark: state.modelWatermark }),
  });

const normalizePrStackCli = (value: unknown): ProjectHubPrStackCli =>
  value === "graphite" ? "graphite" : DEFAULT_PROJECT_HUB_PR_STACK_CLI;

const decodeRow = (row: HubProjectRow): ProjectHubConfig => ({
  projectId: row.project_id as ProjectId,
  enabled: row.enabled === 1,
  handoffTombstone: decodeHandoffTombstone(row.handoff_tombstone_json),
  goal: row.goal,
  coordinatorThreadId: row.coordinator_thread_id as ThreadId | null,
  coordinatorModelSelection:
    row.coordinator_model_json === null
      ? null
      : decodeJson<ModelSelection>(row.coordinator_model_json),
  workerModelPreferences: decodeWorkerModelPreferences(row.worker_model_preferences_json),
  attentionPolicy: decodeAttentionPolicy(row.attention_policy_json),
  dreamConfig: decodeJson<ProjectHubDreamConfig>(row.dream_config_json),
  rotationConfig: decodeStoredRotationState(row.rotation_config_json).config,
  ...decodeVoicePolicy(row.review_policy_json),
  reviewPolicy: decodeReviewPolicy(row.review_policy_json),
  allowCrossProjectMessages:
    row.allow_cross_project_messages === undefined || row.allow_cross_project_messages === null
      ? DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES
      : row.allow_cross_project_messages !== 0,
  maxWakesPerHour: normalizeMaxWakesPerHour(
    row.max_wakes_per_hour === undefined || row.max_wakes_per_hour === null
      ? undefined
      : Number(row.max_wakes_per_hour),
    DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  ),
  prStackCli: normalizePrStackCli(row.pr_stack_cli),
  inboxCoalesceMs: Number(row.inbox_coalesce_ms),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class ProjectHubConfigService extends Context.Service<
  ProjectHubConfigService,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig | null, ProjectHubStorageError>;
    readonly isEnabled: (projectId: ProjectId) => Effect.Effect<boolean, ProjectHubStorageError>;
    readonly isEnabledSync: (projectId: ProjectId) => boolean;
    readonly getHubExposureStateSync: (
      projectId: ProjectId,
    ) => "unconfigured" | "enabled" | "disabled";
    readonly findEnabledProjectByCoordinatorThreadSync: (threadId: ThreadId) => ProjectId | null;
    readonly refreshProjectCache: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig | null, ProjectHubStorageError>;
    readonly getMaxWakesPerHourSync: (projectId: ProjectId) => number;
    readonly listEnabledProjectIds: () => Effect.Effect<
      ReadonlyArray<ProjectId>,
      ProjectHubStorageError
    >;
    readonly listEnabledConfigs: () => Effect.Effect<
      ReadonlyArray<ProjectHubConfig>,
      ProjectHubStorageError
    >;
    readonly upsert: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly goal?: string | undefined;
      readonly coordinatorThreadId?: ThreadId | null | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubAttentionPolicyPatch | undefined;
      readonly dreamConfig?: DreamConfigWrite | undefined;
      readonly rotationConfig?: ProjectHubRotationConfig | undefined;
      readonly voiceAutoRun?: boolean | undefined;
      readonly voiceCallMinutes?: number | undefined;
      readonly voiceCallUsd?: number | undefined;
      readonly reviewPolicy?: ProjectHubReviewPolicyPatch | undefined;
      readonly allowCrossProjectMessages?: boolean | undefined;
      readonly maxWakesPerHour?: number | undefined;
      readonly prStackCli?: ProjectHubPrStackCli | undefined;
      readonly inboxCoalesceMs?: number | undefined;
      readonly confirmMovedTo?: string | undefined;
    }) => Effect.Effect<ProjectHubConfig, ProjectHubConflictError | ProjectHubStorageError>;
    readonly updateExisting: (input: {
      readonly projectId: ProjectId;
      readonly enabled?: boolean | undefined;
      readonly goal?: string | undefined;
      readonly coordinatorThreadId?: ThreadId | null | undefined;
      readonly coordinatorModelSelection?: ModelSelection | null | undefined;
      readonly workerModelPreferences?: ProjectHubWorkerModelPreferencesPatch | undefined;
      readonly attentionPolicy?: ProjectHubAttentionPolicyPatch | undefined;
      readonly dreamConfig?: DreamConfigWrite | undefined;
      readonly rotationConfig?: ProjectHubRotationConfig | undefined;
      readonly voiceAutoRun?: boolean | undefined;
      readonly voiceCallMinutes?: number | undefined;
      readonly voiceCallUsd?: number | undefined;
      readonly reviewPolicy?: ProjectHubReviewPolicyPatch | undefined;
      readonly allowCrossProjectMessages?: boolean | undefined;
      readonly maxWakesPerHour?: number | undefined;
      readonly prStackCli?: ProjectHubPrStackCli | undefined;
      readonly inboxCoalesceMs?: number | undefined;
      readonly confirmMovedTo?: string | undefined;
    }) => Effect.Effect<
      ProjectHubConfig,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    /**
     * Disables the Hub and records where it moved (`export --handoff`). Repeating it for the same
     * destination keeps the first tombstone; a different destination is a conflict.
     */
    readonly markHandedOff: (input: {
      readonly projectId: ProjectId;
      readonly movedTo: string;
    }) => Effect.Effect<
      ProjectHubConfig,
      ProjectHubNotFoundError | ProjectHubConflictError | ProjectHubStorageError
    >;
    /** Whether `threadId` is the Coordinator of a Hub that is persisted as disabled. */
    readonly isDisabledHubCoordinator: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, ProjectHubStorageError>;
    /** Distinguishes reversible disable from permanent handoff for a Hub Coordinator thread. */
    readonly getCoordinatorHubDisableState: (
      threadId: ThreadId,
    ) => Effect.Effect<"enabled" | "disabled" | "handed_off", ProjectHubStorageError>;
    /** Coordinator threads belonging to reversibly disabled (not handed-off) Hubs. */
    readonly listPausedCoordinatorThreads: () => Effect.Effect<
      ReadonlyArray<ThreadId>,
      ProjectHubStorageError
    >;
    /** Serializes Hub lifecycle transitions, inbox drains, rotations, and Coordinator dispatches per project. */
    readonly withProjectLock: <A, E, R>(
      projectId: ProjectId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Serializes a Coordinator-targeted operation against Hub lifecycle changes under the project lock. */
    readonly withCoordinatorLifecycleGuard: <A, E, R>(
      threadId: ThreadId,
      run: (state: "enabled" | "disabled" | "handed_off") => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ProjectHubStorageError, R>;
    /** Monotonic counter incremented synchronously on every Hub lifecycle config mutation. */
    readonly getLifecycleVersionSync: () => number;
    readonly getPendingRotationAttempt: (
      projectId: ProjectId,
    ) => Effect.Effect<PendingCoordinatorRotationAttempt | null, ProjectHubStorageError>;
    readonly getCoordinatorSessionState: (
      projectId: ProjectId,
    ) => Effect.Effect<CoordinatorSessionState, ProjectHubStorageError>;
    /** Replaces the fallback request in one transaction; false when the Coordinator changed. */
    readonly updateFallbackRequest: (input: {
      readonly projectId: ProjectId;
      readonly expectedCoordinatorThreadId: ThreadId;
      readonly update: (
        current: CoordinatorFallbackRequest | null,
      ) => CoordinatorFallbackRequest | null;
    }) => Effect.Effect<boolean, ProjectHubNotFoundError | ProjectHubStorageError>;
    /** Records a manual composer model switch on the Coordinator thread without triggering a rotation. */
    readonly syncCoordinatorModelFromComposer: (input: {
      readonly projectId: ProjectId;
      readonly expectedCoordinatorThreadId: ThreadId;
      readonly modelSelection: ModelSelection;
      readonly runRequestedAtMs?: number | undefined;
      readonly eventSequence?: number | undefined;
      readonly occurredAtMs?: number | undefined;
    }) => Effect.Effect<
      { readonly updated: boolean; readonly config: ProjectHubConfig | null },
      ProjectHubStorageError
    >;
    readonly savePendingRotationAttempt: (input: {
      readonly projectId: ProjectId;
      readonly expectedCoordinatorThreadId: ThreadId;
      readonly attempt: PendingCoordinatorRotationAttempt;
    }) => Effect.Effect<
      | { readonly applied: true; readonly attempt: PendingCoordinatorRotationAttempt }
      | { readonly applied: false },
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly clearPendingRotationAttempt: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly expectedCoordinatorThreadId: ThreadId | null;
    }) => Effect.Effect<boolean, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly completeRotationAttempt: (input: {
      readonly projectId: ProjectId;
      readonly expectedCoordinatorThreadId: ThreadId;
      readonly attemptId: string;
      readonly rotatedAt: string;
      readonly rotationCount: number;
      /** What the new session booted on, when known. */
      readonly session?: CoordinatorSessionModel | undefined;
      readonly clearFallbackRequest?: boolean | undefined;
    }) => Effect.Effect<
      { readonly applied: true; readonly config: ProjectHubConfig } | { readonly applied: false },
      ProjectHubNotFoundError | ProjectHubStorageError
    >;
    readonly setDreamLastRunAt: (
      projectId: ProjectId,
      lastDreamAt: string,
    ) => Effect.Effect<ProjectHubConfig, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly inspectUserVisitState: (
      projectId: ProjectId,
    ) => Effect.Effect<
      UserVisitState,
      ProjectHubNotFoundError | ProjectHubNotEnabledError | ProjectHubStorageError
    >;
    readonly commitUserVisitPause: (input: {
      readonly projectId: ProjectId;
      readonly visitAt: string;
      readonly serverTimeZone?: string | undefined;
      readonly receipt: ProjectHubActiveCatchUpBriefReceipt;
    }) => Effect.Effect<
      ProjectHubAcknowledgeVisitResult,
      ProjectHubNotFoundError | ProjectHubNotEnabledError | ProjectHubStorageError
    >;
    readonly recordNonSuppressedUserVisit: (
      projectId: ProjectId,
      visitAt: string,
      serverTimeZone?: string | undefined,
    ) => Effect.Effect<
      ProjectHubAcknowledgeVisitResult,
      ProjectHubNotFoundError | ProjectHubNotEnabledError | ProjectHubStorageError
    >;
    readonly dismissActiveCatchUpBrief: (
      projectId: ProjectId,
      serverTimeZone?: string | undefined,
    ) => Effect.Effect<
      ProjectHubAcknowledgeVisitResult,
      ProjectHubNotFoundError | ProjectHubNotEnabledError | ProjectHubStorageError
    >;
    readonly resumeAttentionSuppression: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectHubConfig, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly listSummaries: () => Effect.Effect<
      ReadonlyArray<ProjectHubSummary>,
      ProjectHubStorageError
    >;
    readonly notifyChange: (signal: ProjectHubChangeSignal) => Effect.Effect<void>;
    readonly changes: Stream.Stream<ProjectHubChangeSignal>;
  }
>()("t3/projectHub/ProjectHubConfigService") {}

const make = Effect.gen(function* () {
  const { sql } = yield* ProjectHubDb.ProjectHubDb;
  const hub = yield* PubSub.unbounded<ProjectHubChangeSignal>();
  const writeMutex = Semaphore.makeUnsafe(1);
  const projectLocks = new Map<ProjectId, Semaphore.Semaphore>();
  let lifecycleVersion = 0;

  const getProjectLock = (projectId: ProjectId): Semaphore.Semaphore => {
    let lock = projectLocks.get(projectId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      projectLocks.set(projectId, lock);
    }
    return lock;
  };

  const withProjectLock: ProjectHubConfigService["Service"]["withProjectLock"] = (
    projectId,
    effect,
  ) => getProjectLock(projectId).withPermits(1)(effect);

  const getLifecycleVersionSync: ProjectHubConfigService["Service"]["getLifecycleVersionSync"] =
    () => lifecycleVersion;

  const notifyChange: ProjectHubConfigService["Service"]["notifyChange"] = (signal) =>
    PubSub.publish(hub, signal).pipe(Effect.asVoid);

  const getRow = Effect.fn("ProjectHubConfigService.getRow")(function* (projectId: ProjectId) {
    const rows = yield* sql<HubProjectRow>`
      SELECT * FROM hub_projects WHERE project_id = ${projectId}
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "config.get", cause })),
    );
    return rows[0] ?? null;
  });

  const get: ProjectHubConfigService["Service"]["get"] = Effect.fn("ProjectHubConfigService.get")(
    function* (projectId) {
      const row = yield* getRow(projectId);
      if (row === null) return null;
      const decoded = decodeRow(row);
      maxWakesPerHourByProject.set(projectId, decoded.maxWakesPerHour);
      return decoded;
    },
  );

  const isEnabled: ProjectHubConfigService["Service"]["isEnabled"] = Effect.fn(
    "ProjectHubConfigService.isEnabled",
  )(function* (projectId) {
    const config = yield* get(projectId);
    if (config !== null) {
      configuredProjectIds.add(projectId);
    } else {
      configuredProjectIds.delete(projectId);
    }
    const enabled = config !== null && config.enabled && config.handoffTombstone == null;
    if (enabled) {
      enabledProjectIds.add(projectId);
    } else {
      enabledProjectIds.delete(projectId);
    }
    syncCoordinatorThreadCache(projectId, enabled, config?.coordinatorThreadId ?? null);
    return enabled;
  });

  const listEnabledProjectIds: ProjectHubConfigService["Service"]["listEnabledProjectIds"] =
    Effect.fn("ProjectHubConfigService.listEnabledProjectIds")(function* () {
      const rows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_projects WHERE enabled = 1 ORDER BY created_at ASC
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "config.listEnabled", cause }),
        ),
      );
      return rows.map((row) => row.project_id as ProjectId);
    });

  const listEnabledConfigs: ProjectHubConfigService["Service"]["listEnabledConfigs"] = Effect.fn(
    "ProjectHubConfigService.listEnabledConfigs",
  )(function* () {
    const rows = yield* sql<HubProjectRow>`
      SELECT * FROM hub_projects WHERE enabled = 1 ORDER BY created_at ASC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "config.listEnabledConfigs", cause }),
      ),
    );
    return rows.map(decodeRow);
  });

  const initialRows = yield* sql<{
    readonly project_id: string;
    readonly enabled: number;
    readonly handoff_tombstone_json: string | null;
    readonly coordinator_thread_id: string | null;
    readonly max_wakes_per_hour: number | null;
  }>`
    SELECT project_id, enabled, handoff_tombstone_json, coordinator_thread_id, max_wakes_per_hour FROM hub_projects ORDER BY created_at ASC
  `.pipe(Effect.catchCause(() => Effect.succeed([])));
  const configuredProjectIds = new Set<ProjectId>(
    initialRows.map((row) => row.project_id as ProjectId),
  );
  const enabledProjectIds = new Set<ProjectId>(
    initialRows
      .filter((row) => row.enabled === 1 && row.handoff_tombstone_json === null)
      .map((row) => row.project_id as ProjectId),
  );
  const coordinatorProjectByThreadId = new Map<ThreadId, ProjectId>();
  for (const row of initialRows) {
    if (
      row.enabled === 1 &&
      row.handoff_tombstone_json === null &&
      row.coordinator_thread_id !== null
    ) {
      coordinatorProjectByThreadId.set(
        row.coordinator_thread_id as ThreadId,
        row.project_id as ProjectId,
      );
    }
  }
  const syncCoordinatorThreadCache = (
    projectId: ProjectId,
    enabled: boolean,
    coordinatorThreadId: ThreadId | null,
  ) => {
    for (const [threadId, mappedProjectId] of coordinatorProjectByThreadId) {
      if (mappedProjectId === projectId && (!enabled || threadId !== coordinatorThreadId)) {
        coordinatorProjectByThreadId.delete(threadId);
      }
    }
    if (enabled && coordinatorThreadId !== null) {
      coordinatorProjectByThreadId.set(coordinatorThreadId, projectId);
    }
  };
  const maxWakesPerHourByProject = new Map<ProjectId, number>(
    initialRows.map((row) => [
      row.project_id as ProjectId,
      normalizeMaxWakesPerHour(
        row.max_wakes_per_hour === null ? undefined : Number(row.max_wakes_per_hour),
        DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      ),
    ]),
  );
  const isEnabledSync: ProjectHubConfigService["Service"]["isEnabledSync"] = (projectId) =>
    enabledProjectIds.has(projectId);
  const getHubExposureStateSync: ProjectHubConfigService["Service"]["getHubExposureStateSync"] = (
    projectId,
  ) =>
    enabledProjectIds.has(projectId)
      ? "enabled"
      : configuredProjectIds.has(projectId)
        ? "disabled"
        : "unconfigured";
  const findEnabledProjectByCoordinatorThreadSync: ProjectHubConfigService["Service"]["findEnabledProjectByCoordinatorThreadSync"] =
    (threadId) => coordinatorProjectByThreadId.get(threadId) ?? null;
  const refreshProjectCache: ProjectHubConfigService["Service"]["refreshProjectCache"] = Effect.fn(
    "ProjectHubConfigService.refreshProjectCache",
  )(function* (projectId) {
    const row = yield* getRow(projectId);
    if (row === null) {
      configuredProjectIds.delete(projectId);
      enabledProjectIds.delete(projectId);
      syncCoordinatorThreadCache(projectId, false, null);
      maxWakesPerHourByProject.delete(projectId);
      lifecycleVersion += 1;
      return null;
    }
    const decoded = decodeRow(row);
    configuredProjectIds.add(projectId);
    const enabled = decoded.enabled && decoded.handoffTombstone == null;
    if (enabled) {
      enabledProjectIds.add(projectId);
    } else {
      enabledProjectIds.delete(projectId);
    }
    syncCoordinatorThreadCache(projectId, enabled, decoded.coordinatorThreadId);
    maxWakesPerHourByProject.set(projectId, decoded.maxWakesPerHour);
    lifecycleVersion += 1;
    return decoded;
  });
  const getMaxWakesPerHourSync: ProjectHubConfigService["Service"]["getMaxWakesPerHourSync"] = (
    projectId,
  ) => maxWakesPerHourByProject.get(projectId) ?? DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR;

  const markProvisionalHabitsStaleForModelChangeInTx = Effect.fn(
    "ProjectHubConfigService.markProvisionalHabitsStaleForModelChangeInTx",
  )(function* (
    projectId: ProjectId,
    previousModelSelection: ModelSelection | null | undefined,
    nextModelSelection: ModelSelection | null | undefined,
    now: string,
  ) {
    const previousKey = formatProvisionalHabitModelKey(previousModelSelection);
    const nextKey = formatProvisionalHabitModelKey(nextModelSelection);
    if (previousKey === nextKey) return 0;
    const updated = yield* sql<{ readonly id: string }>`
      UPDATE hub_provisional_habits
      SET status = 'stale',
          stale_reason = 'model_changed',
          updated_at = ${now}
      WHERE project_id = ${projectId}
        AND status = 'active'
        AND source_model_key IS NOT ${nextKey}
      RETURNING id
    `;
    return updated.length;
  });

  const upsertLocked = Effect.fn("ProjectHubConfigService.upsertLocked")(function* (
    input: Parameters<ProjectHubConfigService["Service"]["upsert"]>[0],
    requireExisting: boolean,
  ) {
    const savedResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRow = yield* getRow(input.projectId);
          if (requireExisting && existingRow === null) {
            return yield* new ProjectHubNotFoundError({
              entity: "ProjectHubConfig",
              id: input.projectId,
            });
          }
          const existing = existingRow === null ? null : decodeRow(existingRow);
          const existingRotationState =
            existingRow === null
              ? EMPTY_ROTATION_STATE
              : decodeStoredRotationState(existingRow.rotation_config_json);

          const nowMs = yield* nowEpochMs;
          const now = isoFromEpochMs(nowMs);
          const enabled = input.enabled ?? existing?.enabled ?? true;
          const existingTombstone = existing?.handoffTombstone ?? null;
          if (enabled) {
            yield* assertHandoffReenableConfirmed({
              projectId: input.projectId,
              tombstone: existingTombstone,
              confirmMovedTo: input.confirmMovedTo,
            });
          }
          const handoffTombstone = enabled ? null : existingTombstone;
          const goal = input.goal ?? existing?.goal ?? "";
          const coordinatorThreadId =
            input.coordinatorThreadId !== undefined
              ? input.coordinatorThreadId
              : (existing?.coordinatorThreadId ?? null);
          const coordinatorModelSelection =
            input.coordinatorModelSelection !== undefined
              ? input.coordinatorModelSelection
              : (existing?.coordinatorModelSelection ?? null);
          const workerModelPreferences = mergeWorkerModelPreferences(
            existing?.workerModelPreferences ?? DEFAULT_WORKER_MODEL_PREFERENCES,
            input.workerModelPreferences,
          );
          const workerModelPreferencesJson =
            workerModelPreferences.implementation === null && workerModelPreferences.review === null
              ? null
              : encodeJson(workerModelPreferences);
          const attentionPolicy =
            input.attentionPolicy !== undefined
              ? normalizeAttentionPolicy(
                  input.attentionPolicy,
                  existing?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY,
                )
              : (existing?.attentionPolicy ?? DEFAULT_ATTENTION_POLICY);
          const dreamConfig = mergeDreamConfig(existing?.dreamConfig, input.dreamConfig);
          const rotationConfig =
            input.rotationConfig !== undefined
              ? normalizeRotationConfig(input.rotationConfig)
              : existingRotationState.config;
          const coordinatorChanged =
            existing !== null && existing.coordinatorThreadId !== coordinatorThreadId;
          const nextPendingAttempt =
            coordinatorChanged ||
            (existingRotationState.pendingAttempt !== null &&
              existingRotationState.pendingAttempt.coordinatorThreadId !== coordinatorThreadId)
              ? null
              : existingRotationState.pendingAttempt;
          // A session that predates recording booted on the model it is replacing, or on an unknown
          // one (null) when it inherited the thread's model; either way the new model rotates in.
          const seedsLegacySession =
            !coordinatorChanged &&
            existing?.coordinatorThreadId != null &&
            existingRotationState.session === null &&
            coordinatorModelSelection !== null &&
            (existing.coordinatorModelSelection === null ||
              !modelSelectionsEqual(existing.coordinatorModelSelection, coordinatorModelSelection));
          // Explicitly saving or clearing a Coordinator model exits fallback; clearing to null
          // marks the session to rotate off fallback onto the inherited project default.
          const explicitCoordinatorModelWrite = input.coordinatorModelSelection !== undefined;
          const nextSession: CoordinatorSessionModel | null = coordinatorChanged
            ? null
            : seedsLegacySession
              ? { model: existing.coordinatorModelSelection }
              : explicitCoordinatorModelWrite &&
                  coordinatorModelSelection !== null &&
                  (existingRotationState.session?.fallbackFor !== undefined ||
                    existingRotationState.session?.exitFallbackToDefault === true)
                ? { model: existingRotationState.session.model }
                : explicitCoordinatorModelWrite &&
                    coordinatorModelSelection === null &&
                    existingRotationState.session?.fallbackFor !== undefined
                  ? {
                      model: existingRotationState.session.model,
                      exitFallbackToDefault: true,
                    }
                  : existingRotationState.session;
          const nextModelWatermark: CoordinatorModelSelectionWatermark | null = coordinatorChanged
            ? explicitCoordinatorModelWrite
              ? { updatedAtMs: nowMs, settingsUpdatedAtMs: nowMs }
              : { updatedAtMs: nowMs }
            : explicitCoordinatorModelWrite
              ? {
                  updatedAtMs: Math.max(
                    existingRotationState.modelWatermark?.updatedAtMs ?? 0,
                    nowMs,
                  ),
                  settingsUpdatedAtMs: Math.max(
                    existingRotationState.modelWatermark?.settingsUpdatedAtMs ?? 0,
                    nowMs,
                  ),
                  ...(existingRotationState.modelWatermark?.eventSequence === undefined
                    ? {}
                    : { eventSequence: existingRotationState.modelWatermark.eventSequence }),
                }
              : existingRotationState.modelWatermark;
          const rotationConfigJson = encodeStoredRotationState({
            config: rotationConfig,
            pendingAttempt: nextPendingAttempt,
            session: nextSession,
            fallbackRequest:
              coordinatorChanged || explicitCoordinatorModelWrite
                ? null
                : existingRotationState.fallbackRequest,
            modelWatermark: nextModelWatermark,
          });
          const voiceCallMinutes = input.voiceCallMinutes ?? existing?.voiceCallMinutes ?? 10;
          const voiceCallUsd = input.voiceCallUsd ?? existing?.voiceCallUsd ?? 1;
          const voiceAutoRun = input.voiceAutoRun ?? existing?.voiceAutoRun ?? false;
          const reviewPolicy = mergeReviewPolicy(
            existing?.reviewPolicy ?? DEFAULT_REVIEW_POLICY,
            input.reviewPolicy,
          );
          const allowCrossProjectMessages =
            input.allowCrossProjectMessages ??
            existing?.allowCrossProjectMessages ??
            DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES;
          const maxWakesPerHour =
            input.maxWakesPerHour !== undefined
              ? normalizeMaxWakesPerHour(
                  input.maxWakesPerHour,
                  existing?.maxWakesPerHour ?? DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
                )
              : (existing?.maxWakesPerHour ?? DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR);
          const prStackCli = normalizePrStackCli(
            input.prStackCli ?? existing?.prStackCli ?? DEFAULT_PROJECT_HUB_PR_STACK_CLI,
          );
          const inboxCoalesceMs =
            input.inboxCoalesceMs ?? existing?.inboxCoalesceMs ?? DEFAULT_INBOX_COALESCE_MS;
          const createdAt = existing?.createdAt ?? now;
          const shouldClearActiveCatchUpBrief =
            !enabled ||
            (existing?.attentionPolicy.dndPausedUntil !== undefined &&
              attentionPolicy.dndPausedUntil === undefined);
          const activeCatchUpBriefJson = shouldClearActiveCatchUpBrief
            ? null
            : (existingRow?.active_catch_up_brief_json ?? null);

          yield* sql`
            INSERT INTO hub_projects (
              project_id,
              enabled,
              goal,
              coordinator_thread_id,
              coordinator_model_json,
              worker_model_preferences_json,
              attention_policy_json,
              dream_config_json,
              rotation_config_json,
              review_policy_json,
              allow_cross_project_messages,
              max_wakes_per_hour,
              pr_stack_cli,
              active_catch_up_brief_json,
              handoff_tombstone_json,
              inbox_coalesce_ms,
              created_at,
              updated_at
            ) VALUES (
              ${input.projectId},
              ${enabled ? 1 : 0},
              ${goal},
              ${coordinatorThreadId},
              ${coordinatorModelSelection === null ? null : encodeJson(coordinatorModelSelection)},
              ${workerModelPreferencesJson},
              ${encodeJson(attentionPolicy)},
              ${encodeJson(dreamConfig)},
              ${rotationConfigJson},
              ${encodeJson({ ...reviewPolicy, voiceAutoRun, voiceCallMinutes, voiceCallUsd })},
              ${allowCrossProjectMessages ? 1 : 0},
              ${maxWakesPerHour},
              ${prStackCli},
              ${activeCatchUpBriefJson},
              ${handoffTombstone === null ? null : encodeJson(handoffTombstone)},
              ${inboxCoalesceMs},
              ${createdAt},
              ${now}
            )
            ON CONFLICT(project_id) DO UPDATE SET
              enabled = excluded.enabled,
              goal = excluded.goal,
              coordinator_thread_id = excluded.coordinator_thread_id,
              coordinator_model_json = excluded.coordinator_model_json,
              worker_model_preferences_json = excluded.worker_model_preferences_json,
              attention_policy_json = excluded.attention_policy_json,
              dream_config_json = excluded.dream_config_json,
              rotation_config_json = excluded.rotation_config_json,
              review_policy_json = excluded.review_policy_json,
              allow_cross_project_messages = excluded.allow_cross_project_messages,
              max_wakes_per_hour = excluded.max_wakes_per_hour,
              pr_stack_cli = excluded.pr_stack_cli,
              active_catch_up_brief_json = excluded.active_catch_up_brief_json,
              handoff_tombstone_json = excluded.handoff_tombstone_json,
              inbox_coalesce_ms = excluded.inbox_coalesce_ms,
              updated_at = excluded.updated_at
          `;

          const staleHabitsCount =
            existing !== null && input.coordinatorModelSelection !== undefined
              ? yield* markProvisionalHabitsStaleForModelChangeInTx(
                  input.projectId,
                  existing.coordinatorModelSelection,
                  coordinatorModelSelection,
                  now,
                )
              : 0;

          return {
            saved: {
              projectId: input.projectId,
              enabled,
              handoffTombstone,
              goal,
              coordinatorThreadId,
              coordinatorModelSelection,
              workerModelPreferences,
              attentionPolicy,
              dreamConfig,
              rotationConfig,
              voiceAutoRun,
              voiceCallMinutes,
              voiceCallUsd,
              reviewPolicy,
              allowCrossProjectMessages,
              maxWakesPerHour,
              prStackCli,
              inboxCoalesceMs,
              createdAt,
              updatedAt: now,
            } satisfies ProjectHubConfig,
            staleHabitsCount,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectHubNotFoundError(cause) ||
          isProjectHubConflictError(cause) ||
          isProjectHubStorageError(cause)
            ? cause
            : new ProjectHubStorageError({ operation: "config.upsert", cause }),
        ),
      );

    const { saved, staleHabitsCount } = savedResult;
    configuredProjectIds.add(saved.projectId);
    if (saved.enabled && saved.handoffTombstone === null) {
      enabledProjectIds.add(saved.projectId);
    } else {
      enabledProjectIds.delete(saved.projectId);
    }
    syncCoordinatorThreadCache(
      saved.projectId,
      saved.enabled && saved.handoffTombstone === null,
      saved.coordinatorThreadId,
    );
    maxWakesPerHourByProject.set(saved.projectId, saved.maxWakesPerHour);
    lifecycleVersion += 1;
    yield* notifyChange({ projectId: input.projectId, area: "config" });
    if (staleHabitsCount > 0) {
      yield* notifyChange({ projectId: input.projectId, area: "memory" });
    }
    return saved;
  });

  const upsert: ProjectHubConfigService["Service"]["upsert"] = Effect.fn(
    "ProjectHubConfigService.upsert",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(
      upsertLocked(input, false).pipe(
        Effect.catchTags({
          ProjectHubNotFoundError: (cause) =>
            Effect.fail(new ProjectHubStorageError({ operation: "config.upsert", cause })),
        }),
      ),
    );
  });

  const updateExisting: ProjectHubConfigService["Service"]["updateExisting"] = Effect.fn(
    "ProjectHubConfigService.updateExisting",
  )(function* (input) {
    return yield* writeMutex.withPermits(1)(upsertLocked(input, true));
  });

  const markHandedOff: ProjectHubConfigService["Service"]["markHandedOff"] = Effect.fn(
    "ProjectHubConfigService.markHandedOff",
  )(function* (input) {
    const movedAt = yield* nowIso;
    const movedTo = input.movedTo.trim();
    const saved = yield* writeMutex.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* getRow(input.projectId);
            if (existing === null) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectHubConfig",
                id: input.projectId,
              });
            }
            const current = decodeRow(existing);
            const prior = current.handoffTombstone;
            if (prior != null) {
              if (prior.movedTo === movedTo) return current;
              return yield* new ProjectHubConflictError({
                entity: "ProjectHubConfig",
                id: input.projectId,
                reason: `this Project Hub already moved to environment '${prior.movedTo}' at ${prior.movedAt}. Hand it off from '${prior.movedTo}' instead.`,
              });
            }
            const tombstone: ProjectHubHandoffTombstone = {
              movedTo,
              movedAt,
              wasEnabled: current.enabled,
            };
            yield* sql`
              UPDATE hub_projects
              SET
                enabled = 0,
                handoff_tombstone_json = ${encodeJson(tombstone)},
                active_catch_up_brief_json = NULL,
                updated_at = ${movedAt}
              WHERE project_id = ${input.projectId}
            `;
            const row = yield* getRow(input.projectId);
            return row === null ? current : decodeRow(row);
          }),
        )
        .pipe(
          // WAL with synchronous=NORMAL can lose the last commit on power loss; the caller
          // publishes the bundle next, so checkpoint (which fsyncs) before returning.
          Effect.tap(() =>
            sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(
              Effect.flatMap((rows) =>
                rows[0]?.busy === 0
                  ? Effect.void
                  : Effect.fail(
                      new ProjectHubStorageError({
                        operation: "config.markHandedOff.checkpoint",
                        cause: "database busy",
                      }),
                    ),
              ),
            ),
          ),
          Effect.mapError((cause) =>
            isProjectHubNotFoundError(cause) ||
            isProjectHubConflictError(cause) ||
            isProjectHubStorageError(cause)
              ? cause
              : new ProjectHubStorageError({ operation: "config.markHandedOff", cause }),
          ),
        ),
    );
    configuredProjectIds.add(input.projectId);
    enabledProjectIds.delete(input.projectId);
    syncCoordinatorThreadCache(input.projectId, false, null);
    lifecycleVersion += 1;
    yield* notifyChange({ projectId: input.projectId, area: "config" });
    return saved;
  });

  const getCoordinatorHubDisableState: ProjectHubConfigService["Service"]["getCoordinatorHubDisableState"] =
    Effect.fn("ProjectHubConfigService.getCoordinatorHubDisableState")(function* (threadId) {
      const rows = yield* sql<{ readonly handoff_tombstone_json: string | null }>`
        SELECT handoff_tombstone_json FROM hub_projects
        WHERE coordinator_thread_id = ${threadId} AND enabled = 0
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "config.getCoordinatorHubDisableState",
              cause,
            }),
        ),
      );
      if (rows.length === 0) return "enabled" as const;
      return rows[0]!.handoff_tombstone_json !== null
        ? ("handed_off" as const)
        : ("disabled" as const);
    });

  const isDisabledHubCoordinator: ProjectHubConfigService["Service"]["isDisabledHubCoordinator"] =
    Effect.fn("ProjectHubConfigService.isDisabledHubCoordinator")(function* (threadId) {
      return (yield* getCoordinatorHubDisableState(threadId)) !== "enabled";
    });

  const listPausedCoordinatorThreads: ProjectHubConfigService["Service"]["listPausedCoordinatorThreads"] =
    Effect.fn("ProjectHubConfigService.listPausedCoordinatorThreads")(function* () {
      const rows = yield* sql<{ readonly coordinator_thread_id: string }>`
        SELECT coordinator_thread_id FROM hub_projects
        WHERE enabled = 0
          AND handoff_tombstone_json IS NULL
          AND coordinator_thread_id IS NOT NULL
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "config.listPausedCoordinatorThreads",
              cause,
            }),
        ),
      );
      return rows.map((row) => row.coordinator_thread_id as ThreadId);
    });

  const withCoordinatorLifecycleGuard: ProjectHubConfigService["Service"]["withCoordinatorLifecycleGuard"] =
    Effect.fn("ProjectHubConfigService.withCoordinatorLifecycleGuard")(function* <A, E, R>(
      threadId: ThreadId,
      run: (state: "enabled" | "disabled" | "handed_off") => Effect.Effect<A, E, R>,
    ): Effect.fn.Return<A, E | ProjectHubStorageError, R> {
      const rows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM hub_projects
        WHERE coordinator_thread_id = ${threadId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({
              operation: "config.findCoordinatorProject",
              cause,
            }),
        ),
      );
      const projectId = rows[0]?.project_id as ProjectId | undefined;
      if (projectId === undefined) {
        return yield* run("enabled");
      }
      return yield* withProjectLock(
        projectId,
        getCoordinatorHubDisableState(threadId).pipe(Effect.flatMap(run)),
      );
    });

  const getPendingRotationAttempt: ProjectHubConfigService["Service"]["getPendingRotationAttempt"] =
    Effect.fn("ProjectHubConfigService.getPendingRotationAttempt")(function* (projectId) {
      const row = yield* getRow(projectId);
      if (row === null) return null;
      return decodeStoredRotationState(row.rotation_config_json).pendingAttempt;
    });

  const getCoordinatorSessionState: ProjectHubConfigService["Service"]["getCoordinatorSessionState"] =
    Effect.fn("ProjectHubConfigService.getCoordinatorSessionState")(function* (projectId) {
      const row = yield* getRow(projectId);
      if (row === null) return { session: null, fallbackRequest: null };
      const { session, fallbackRequest } = decodeStoredRotationState(row.rotation_config_json);
      return { session, fallbackRequest };
    });

  const updateFallbackRequest: ProjectHubConfigService["Service"]["updateFallbackRequest"] =
    Effect.fn("ProjectHubConfigService.updateFallbackRequest")(function* (input) {
      const outcome = yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRow = yield* getRow(input.projectId);
              if (existingRow === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: input.projectId,
                });
              }
              if (existingRow.coordinator_thread_id !== input.expectedCoordinatorThreadId) {
                return { applied: false, changed: false };
              }
              const latestState = decodeStoredRotationState(existingRow.rotation_config_json);
              const fallbackRequest = input.update(latestState.fallbackRequest);
              if (fallbackRequest === latestState.fallbackRequest) {
                return { applied: true, changed: false };
              }
              const now = yield* nowIso;
              const encoded = encodeStoredRotationState({ ...latestState, fallbackRequest });
              yield* sql`
                UPDATE hub_projects
                SET rotation_config_json = ${encoded},
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
              `;
              return { applied: true, changed: true };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({ operation: "config.updateFallbackRequest", cause }),
            ),
          ),
      );
      if (outcome.changed) {
        yield* notifyChange({ projectId: input.projectId, area: "config" });
      }
      return outcome.applied;
    });

  const syncCoordinatorModelFromComposer: ProjectHubConfigService["Service"]["syncCoordinatorModelFromComposer"] =
    Effect.fn("ProjectHubConfigService.syncCoordinatorModelFromComposer")(function* (input) {
      const outcome = yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRow = yield* getRow(input.projectId);
              if (
                existingRow === null ||
                existingRow.enabled !== 1 ||
                existingRow.coordinator_thread_id !== input.expectedCoordinatorThreadId
              ) {
                return { updated: false, config: null };
              }
              const existing = decodeRow(existingRow);
              const latestState = decodeStoredRotationState(existingRow.rotation_config_json);
              const watermark = latestState.modelWatermark;
              const nowMs = yield* nowEpochMs;

              if (input.runRequestedAtMs !== undefined) {
                if (watermark !== null) {
                  // Never let a turn requested at or before a newer Settings save/clear or composer pick undo it.
                  if (input.runRequestedAtMs <= watermark.updatedAtMs) {
                    return { updated: false, config: existing };
                  }
                } else {
                  // Legacy rows predate modelWatermark: guard pending Hub Settings model saves.
                  const hasPendingConfigModelChange =
                    existing.coordinatorModelSelection !== null &&
                    latestState.session !== null &&
                    latestState.session.fallbackFor === undefined &&
                    (latestState.session.model === null ||
                      !modelSelectionsEqual(
                        latestState.session.model,
                        existing.coordinatorModelSelection,
                      ));
                  const configUpdatedMs = parseIsoEpochMs(existing.updatedAt);
                  if (
                    hasPendingConfigModelChange &&
                    (configUpdatedMs === null || input.runRequestedAtMs <= configUpdatedMs)
                  ) {
                    return { updated: false, config: existing };
                  }
                }
                // For settled runs, only sync when the run actually switched off the active model,
                // so ordinary user messages sent during a fallback session preserve the primary model.
                const baseline = latestState.session?.model ?? existing.coordinatorModelSelection;
                if (baseline === null || modelSelectionsEqual(baseline, input.modelSelection)) {
                  return { updated: false, config: existing };
                }
              } else {
                if (
                  input.eventSequence !== undefined &&
                  watermark?.eventSequence !== undefined &&
                  input.eventSequence <= watermark.eventSequence
                ) {
                  return { updated: false, config: existing };
                }
                if (
                  input.occurredAtMs !== undefined &&
                  watermark?.settingsUpdatedAtMs !== undefined &&
                  input.occurredAtMs <= watermark.settingsUpdatedAtMs
                ) {
                  return { updated: false, config: existing };
                }
                if (
                  input.occurredAtMs !== undefined &&
                  watermark !== null &&
                  input.occurredAtMs < watermark.updatedAtMs
                ) {
                  return { updated: false, config: existing };
                }
              }

              const decisionMs = input.runRequestedAtMs ?? input.occurredAtMs ?? nowMs;
              const nextUpdatedAtMs = Math.max(watermark?.updatedAtMs ?? 0, decisionMs);
              const nextEventSequence =
                input.eventSequence === undefined
                  ? watermark?.eventSequence
                  : Math.max(watermark?.eventSequence ?? -1, input.eventSequence);
              const nextModelWatermark: CoordinatorModelSelectionWatermark = {
                updatedAtMs: nextUpdatedAtMs,
                ...(watermark?.settingsUpdatedAtMs === undefined
                  ? {}
                  : { settingsUpdatedAtMs: watermark.settingsUpdatedAtMs }),
                ...(nextEventSequence === undefined ? {} : { eventSequence: nextEventSequence }),
              };
              const watermarkAdvanced =
                watermark === null ||
                nextModelWatermark.updatedAtMs !== watermark.updatedAtMs ||
                nextModelWatermark.eventSequence !== watermark.eventSequence;

              const alreadySynced =
                existing.coordinatorModelSelection !== null &&
                modelSelectionsEqual(existing.coordinatorModelSelection, input.modelSelection) &&
                latestState.session?.model != null &&
                modelSelectionsEqual(latestState.session.model, input.modelSelection) &&
                latestState.session.fallbackFor === undefined &&
                latestState.session.exitFallbackToDefault === undefined &&
                latestState.fallbackRequest === null;
              if (alreadySynced) {
                // Still persist watermark advancement so an older out-of-order WS callback cannot revert A -> B -> A.
                if (watermarkAdvanced) {
                  const encodedRotation = encodeStoredRotationState({
                    ...latestState,
                    modelWatermark: nextModelWatermark,
                  });
                  yield* sql`
                    UPDATE hub_projects
                    SET rotation_config_json = ${encodedRotation}
                    WHERE project_id = ${input.projectId}
                      AND enabled = 1
                      AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
                  `;
                }
                return { updated: false, config: existing };
              }

              const now = isoFromEpochMs(nowMs);
              const encodedModel = encodeJson(input.modelSelection);
              const encodedRotation = encodeStoredRotationState({
                ...latestState,
                session: { model: input.modelSelection },
                fallbackRequest: null,
                modelWatermark: nextModelWatermark,
              });
              yield* sql`
                UPDATE hub_projects
                SET coordinator_model_json = ${encodedModel},
                    rotation_config_json = ${encodedRotation},
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND enabled = 1
                  AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
              `;
              const staleHabitsCount = yield* markProvisionalHabitsStaleForModelChangeInTx(
                input.projectId,
                existing.coordinatorModelSelection,
                input.modelSelection,
                now,
              );
              return {
                updated: true,
                staleHabitsCount,
                config: decodeRow({
                  ...existingRow,
                  coordinator_model_json: encodedModel,
                  rotation_config_json: encodedRotation,
                  updated_at: now,
                }),
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.syncCoordinatorModelFromComposer",
                    cause,
                  }),
            ),
          ),
      );
      if (outcome.updated) {
        yield* notifyChange({ projectId: input.projectId, area: "config" });
        if ("staleHabitsCount" in outcome && outcome.staleHabitsCount > 0) {
          yield* notifyChange({ projectId: input.projectId, area: "memory" });
        }
      }
      return { updated: outcome.updated, config: outcome.config };
    });

  const savePendingRotationAttempt: ProjectHubConfigService["Service"]["savePendingRotationAttempt"] =
    Effect.fn("ProjectHubConfigService.savePendingRotationAttempt")(function* (input) {
      return yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRow = yield* getRow(input.projectId);
              if (existingRow === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: input.projectId,
                });
              }
              if (existingRow.coordinator_thread_id !== input.expectedCoordinatorThreadId) {
                return { applied: false as const };
              }
              const latestState = decodeStoredRotationState(existingRow.rotation_config_json);
              const now = yield* nowIso;
              const encoded = encodeStoredRotationState({
                ...latestState,
                pendingAttempt: input.attempt,
              });
              const updatedRows = yield* sql<{ readonly project_id: string }>`
                UPDATE hub_projects
                SET rotation_config_json = ${encoded},
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
                RETURNING project_id
              `;
              if (updatedRows.length === 0) {
                return { applied: false as const };
              }
              return { applied: true as const, attempt: input.attempt };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.savePendingRotationAttempt",
                    cause,
                  }),
            ),
          ),
      );
    });

  const clearPendingRotationAttempt: ProjectHubConfigService["Service"]["clearPendingRotationAttempt"] =
    Effect.fn("ProjectHubConfigService.clearPendingRotationAttempt")(function* (input) {
      return yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRow = yield* getRow(input.projectId);
              if (existingRow === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: input.projectId,
                });
              }
              if (existingRow.coordinator_thread_id !== input.expectedCoordinatorThreadId) {
                return false;
              }
              const latestState = decodeStoredRotationState(existingRow.rotation_config_json);
              if (latestState.pendingAttempt?.attemptId !== input.attemptId) {
                return false;
              }
              const now = yield* nowIso;
              const encoded = encodeStoredRotationState({ ...latestState, pendingAttempt: null });
              const updatedRows =
                input.expectedCoordinatorThreadId === null
                  ? yield* sql<{ readonly project_id: string }>`
                      UPDATE hub_projects
                      SET rotation_config_json = ${encoded},
                          updated_at = ${now}
                      WHERE project_id = ${input.projectId}
                        AND coordinator_thread_id IS NULL
                      RETURNING project_id
                    `
                  : yield* sql<{ readonly project_id: string }>`
                      UPDATE hub_projects
                      SET rotation_config_json = ${encoded},
                          updated_at = ${now}
                      WHERE project_id = ${input.projectId}
                        AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
                      RETURNING project_id
                    `;
              return updatedRows.length > 0;
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.clearPendingRotationAttempt",
                    cause,
                  }),
            ),
          ),
      );
    });

  const completeRotationAttempt: ProjectHubConfigService["Service"]["completeRotationAttempt"] =
    Effect.fn("ProjectHubConfigService.completeRotationAttempt")(function* (input) {
      const outcome = yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existingRow = yield* getRow(input.projectId);
              if (existingRow === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: input.projectId,
                });
              }
              if (existingRow.coordinator_thread_id !== input.expectedCoordinatorThreadId) {
                return { applied: false as const };
              }
              const latestState = decodeStoredRotationState(existingRow.rotation_config_json);
              const now = yield* nowIso;
              const nextRotationConfig: ProjectHubRotationConfig = {
                ...latestState.config,
                lastRotatedAt:
                  normalizeIsoTimestamp(input.rotatedAt) ?? latestState.config.lastRotatedAt,
                rotationCount: Math.max(
                  latestState.config.rotationCount,
                  Math.floor(input.rotationCount),
                ),
              };
              const nextPendingAttempt =
                latestState.pendingAttempt?.attemptId === input.attemptId
                  ? null
                  : latestState.pendingAttempt;
              const encoded = encodeStoredRotationState({
                config: nextRotationConfig,
                pendingAttempt: nextPendingAttempt,
                session: input.session === undefined ? latestState.session : input.session,
                fallbackRequest: input.clearFallbackRequest ? null : latestState.fallbackRequest,
                modelWatermark: latestState.modelWatermark,
              });
              const updatedRows = yield* sql<{ readonly project_id: string }>`
                UPDATE hub_projects
                SET rotation_config_json = ${encoded},
                    updated_at = ${now}
                WHERE project_id = ${input.projectId}
                  AND coordinator_thread_id = ${input.expectedCoordinatorThreadId}
                RETURNING project_id
              `;
              if (updatedRows.length === 0) {
                return { applied: false as const };
              }
              return {
                applied: true as const,
                config: decodeRow({
                  ...existingRow,
                  rotation_config_json: encoded,
                  updated_at: now,
                }),
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.completeRotationAttempt",
                    cause,
                  }),
            ),
          ),
      );

      if (outcome.applied) {
        yield* notifyChange({ projectId: input.projectId, area: "config" });
      }
      return outcome;
    });

  // Atomically advances dreamConfig.lastDreamAt without clobbering concurrent user edits to dreamConfig.
  const setDreamLastRunAt: ProjectHubConfigService["Service"]["setDreamLastRunAt"] = Effect.fn(
    "ProjectHubConfigService.setDreamLastRunAt",
  )(function* (projectId, lastDreamAt) {
    const saved = yield* writeMutex.withPermits(1)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* get(projectId);
            if (existing === null) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectHubConfig",
                id: projectId,
              });
            }
            const existingMs =
              existing.dreamConfig.lastDreamAt === null
                ? null
                : parseIsoEpochMs(existing.dreamConfig.lastDreamAt);
            const candidateMs = parseIsoEpochMs(lastDreamAt);
            const nextLastDreamAt =
              existingMs !== null && candidateMs !== null && existingMs >= candidateMs
                ? existing.dreamConfig.lastDreamAt
                : lastDreamAt;
            const nextDreamConfig: ProjectHubDreamConfig = {
              ...existing.dreamConfig,
              lastDreamAt: nextLastDreamAt,
            };
            const now = yield* nowIso;
            yield* sql`
              UPDATE hub_projects
              SET dream_config_json = ${encodeJson(nextDreamConfig)}, updated_at = ${now}
              WHERE project_id = ${projectId}
            `;
            return {
              ...existing,
              dreamConfig: nextDreamConfig,
              updatedAt: now,
            } satisfies ProjectHubConfig;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
              ? cause
              : new ProjectHubStorageError({ operation: "config.setDreamLastRunAt", cause }),
          ),
        ),
    );
    yield* notifyChange({ projectId, area: "config" });
    return saved;
  });

  const inspectUserVisitState: ProjectHubConfigService["Service"]["inspectUserVisitState"] =
    Effect.fn("ProjectHubConfigService.inspectUserVisitState")(function* (projectId) {
      const row = yield* getRow(projectId);
      if (row === null) {
        return yield* new ProjectHubNotFoundError({
          entity: "ProjectHubConfig",
          id: projectId,
        });
      }
      const config = decodeRow(row);
      if (!config.enabled) {
        return yield* new ProjectHubNotEnabledError({ projectId });
      }
      return {
        config,
        lastUserVisitAt: normalizeIsoTimestamp(row.last_user_visit_at ?? null),
        activeCatchUpBriefReceipt: decodeActiveCatchUpBriefReceipt(row.active_catch_up_brief_json),
      } satisfies UserVisitState;
    });

  const commitUserVisitPause: ProjectHubConfigService["Service"]["commitUserVisitPause"] =
    Effect.fn("ProjectHubConfigService.commitUserVisitPause")(function* (input) {
      const { result, configChanged } = yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* getRow(input.projectId);
              if (row === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: input.projectId,
                });
              }
              const existing = decodeRow(row);
              if (!existing.enabled) {
                return yield* new ProjectHubNotEnabledError({ projectId: input.projectId });
              }

              const visitMs = parseIsoEpochMs(input.visitAt) ?? (yield* nowEpochMs);
              const fallbackTimeZone = input.serverTimeZone ?? resolveSystemIanaTimezone();
              const existingLastVisit = normalizeIsoTimestamp(row.last_user_visit_at ?? null);
              const existingReceipt = decodeActiveCatchUpBriefReceipt(
                row.active_catch_up_brief_json,
              );
              const suppression = evaluateAttentionSuppression(
                visitMs,
                existing.attentionPolicy,
                fallbackTimeZone,
              );

              if (suppression.paused) {
                if (existingReceipt !== null) {
                  return {
                    configChanged: false,
                    result: {
                      wasSuppressed: false,
                      dndPaused: true,
                      pausedUntil: suppression.pausedUntil,
                      lastUserVisitAt: existingLastVisit ?? existingReceipt.brief.generatedAt,
                      previousVisitAt: existingReceipt.previousVisitAt,
                      brief: existingReceipt.brief,
                      config: existing,
                    } satisfies ProjectHubAcknowledgeVisitResult,
                  };
                }
                return {
                  configChanged: false,
                  result: {
                    wasSuppressed: false,
                    dndPaused: true,
                    pausedUntil: suppression.pausedUntil,
                    lastUserVisitAt: existingLastVisit ?? input.visitAt,
                    previousVisitAt: existingLastVisit,
                    brief: null,
                    config: existing,
                  } satisfies ProjectHubAcknowledgeVisitResult,
                };
              }

              if (!suppression.suppressed || suppression.activeReason === null) {
                if (row.active_catch_up_brief_json != null) {
                  yield* sql`
                    UPDATE hub_projects
                    SET active_catch_up_brief_json = NULL,
                        last_user_visit_at = ${input.visitAt}
                    WHERE project_id = ${input.projectId}
                  `;
                } else {
                  yield* sql`
                    UPDATE hub_projects
                    SET last_user_visit_at = ${input.visitAt}
                    WHERE project_id = ${input.projectId}
                  `;
                }
                return {
                  configChanged: false,
                  result: {
                    wasSuppressed: false,
                    dndPaused: false,
                    pausedUntil: null,
                    lastUserVisitAt: input.visitAt,
                    previousVisitAt: existingLastVisit,
                    brief: null,
                    config: existing,
                  } satisfies ProjectHubAcknowledgeVisitResult,
                };
              }

              const resolvedPausedUntil = computeDndPauseUntilIso(
                visitMs,
                existing.attentionPolicy,
                undefined,
                fallbackTimeZone,
              );
              const resolvedBrief: ProjectHubCatchUpBrief =
                input.receipt.brief.triggeredBy === suppression.activeReason &&
                input.receipt.brief.pausedUntil === resolvedPausedUntil
                  ? input.receipt.brief
                  : {
                      ...input.receipt.brief,
                      triggeredBy: suppression.activeReason,
                      pausedUntil: resolvedPausedUntil,
                    };
              const resolvedReceipt: ProjectHubActiveCatchUpBriefReceipt =
                resolvedBrief === input.receipt.brief
                  ? input.receipt
                  : {
                      ...input.receipt,
                      brief: resolvedBrief,
                    };

              const nextPolicy: ProjectHubAttentionPolicy = {
                ...existing.attentionPolicy,
                dndPausedUntil: resolvedPausedUntil,
              };
              const receiptJson = encodeJson(resolvedReceipt);
              yield* sql`
                UPDATE hub_projects
                SET attention_policy_json = ${encodeJson(nextPolicy)},
                    last_user_visit_at = ${input.visitAt},
                    active_catch_up_brief_json = ${receiptJson},
                    updated_at = ${input.visitAt}
                WHERE project_id = ${input.projectId}
              `;
              const updatedConfig: ProjectHubConfig = {
                ...existing,
                attentionPolicy: nextPolicy,
                updatedAt: input.visitAt,
              };
              return {
                configChanged: true,
                result: {
                  wasSuppressed: true,
                  dndPaused: true,
                  pausedUntil: resolvedPausedUntil,
                  lastUserVisitAt: input.visitAt,
                  previousVisitAt: resolvedReceipt.previousVisitAt,
                  brief: resolvedBrief,
                  config: updatedConfig,
                } satisfies ProjectHubAcknowledgeVisitResult,
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) ||
              isProjectHubNotEnabledError(cause) ||
              isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.commitUserVisitPause",
                    cause,
                  }),
            ),
          ),
      );

      if (configChanged) {
        yield* notifyChange({ projectId: input.projectId, area: "config" });
      }
      return result;
    });

  const recordNonSuppressedUserVisit: ProjectHubConfigService["Service"]["recordNonSuppressedUserVisit"] =
    Effect.fn("ProjectHubConfigService.recordNonSuppressedUserVisit")(
      function* (projectId, visitAt, serverTimeZone) {
        return yield* writeMutex.withPermits(1)(
          sql
            .withTransaction(
              Effect.gen(function* () {
                const row = yield* getRow(projectId);
                if (row === null) {
                  return yield* new ProjectHubNotFoundError({
                    entity: "ProjectHubConfig",
                    id: projectId,
                  });
                }
                const existing = decodeRow(row);
                if (!existing.enabled) {
                  return yield* new ProjectHubNotEnabledError({ projectId });
                }

                const nowMs = parseIsoEpochMs(visitAt) ?? (yield* nowEpochMs);
                const fallbackTimeZone = serverTimeZone ?? resolveSystemIanaTimezone();
                const previousVisitAt = normalizeIsoTimestamp(row.last_user_visit_at ?? null);
                const previousVisitMs =
                  previousVisitAt === null ? null : parseIsoEpochMs(previousVisitAt);
                const existingReceipt = decodeActiveCatchUpBriefReceipt(
                  row.active_catch_up_brief_json,
                );
                const suppression = evaluateAttentionSuppression(
                  nowMs,
                  existing.attentionPolicy,
                  fallbackTimeZone,
                );

                if (suppression.paused && existingReceipt !== null) {
                  return {
                    wasSuppressed: false,
                    dndPaused: true,
                    pausedUntil: suppression.pausedUntil,
                    lastUserVisitAt: previousVisitAt ?? existingReceipt.brief.generatedAt,
                    previousVisitAt: existingReceipt.previousVisitAt,
                    brief: existingReceipt.brief,
                    config: existing,
                  } satisfies ProjectHubAcknowledgeVisitResult;
                }

                const clearStaleReceipt =
                  !suppression.paused && row.active_catch_up_brief_json != null;
                const withinThrottle =
                  previousVisitMs !== null &&
                  nowMs >= previousVisitMs &&
                  nowMs - previousVisitMs < VISIT_WRITE_THROTTLE_MS;
                const nextVisitAt =
                  withinThrottle && previousVisitAt !== null ? previousVisitAt : visitAt;

                if (clearStaleReceipt && !withinThrottle) {
                  yield* sql`
                  UPDATE hub_projects
                  SET last_user_visit_at = ${visitAt},
                      active_catch_up_brief_json = NULL
                  WHERE project_id = ${projectId}
                `;
                } else if (clearStaleReceipt) {
                  yield* sql`
                  UPDATE hub_projects
                  SET active_catch_up_brief_json = NULL
                  WHERE project_id = ${projectId}
                `;
                } else if (!withinThrottle) {
                  yield* sql`
                  UPDATE hub_projects
                  SET last_user_visit_at = ${visitAt}
                  WHERE project_id = ${projectId}
                `;
                }

                return {
                  wasSuppressed: false,
                  dndPaused: suppression.paused,
                  pausedUntil: suppression.paused ? suppression.pausedUntil : null,
                  lastUserVisitAt: nextVisitAt,
                  previousVisitAt,
                  brief: null,
                  config: existing,
                } satisfies ProjectHubAcknowledgeVisitResult;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isProjectHubNotFoundError(cause) ||
                isProjectHubNotEnabledError(cause) ||
                isProjectHubStorageError(cause)
                  ? cause
                  : new ProjectHubStorageError({
                      operation: "config.recordNonSuppressedUserVisit",
                      cause,
                    }),
              ),
            ),
        );
      },
    );

  const dismissActiveCatchUpBrief: ProjectHubConfigService["Service"]["dismissActiveCatchUpBrief"] =
    Effect.fn("ProjectHubConfigService.dismissActiveCatchUpBrief")(
      function* (projectId, serverTimeZone) {
        return yield* writeMutex.withPermits(1)(
          sql
            .withTransaction(
              Effect.gen(function* () {
                const row = yield* getRow(projectId);
                if (row === null) {
                  return yield* new ProjectHubNotFoundError({
                    entity: "ProjectHubConfig",
                    id: projectId,
                  });
                }
                const existing = decodeRow(row);
                if (!existing.enabled) {
                  return yield* new ProjectHubNotEnabledError({ projectId });
                }

                if (row.active_catch_up_brief_json != null) {
                  yield* sql`
                    UPDATE hub_projects
                    SET active_catch_up_brief_json = NULL
                    WHERE project_id = ${projectId}
                  `;
                }

                const now = yield* nowIso;
                const nowMs = parseIsoEpochMs(now) ?? (yield* nowEpochMs);
                const fallbackTimeZone = serverTimeZone ?? resolveSystemIanaTimezone();
                const existingLastVisit = normalizeIsoTimestamp(row.last_user_visit_at ?? null);
                const suppression = evaluateAttentionSuppression(
                  nowMs,
                  existing.attentionPolicy,
                  fallbackTimeZone,
                );

                return {
                  wasSuppressed: false,
                  dndPaused: suppression.paused,
                  pausedUntil: suppression.paused ? suppression.pausedUntil : null,
                  lastUserVisitAt: existingLastVisit ?? now,
                  previousVisitAt: existingLastVisit,
                  brief: null,
                  config: existing,
                } satisfies ProjectHubAcknowledgeVisitResult;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isProjectHubNotFoundError(cause) ||
                isProjectHubNotEnabledError(cause) ||
                isProjectHubStorageError(cause)
                  ? cause
                  : new ProjectHubStorageError({
                      operation: "config.dismissActiveCatchUpBrief",
                      cause,
                    }),
              ),
            ),
        );
      },
    );

  const resumeAttentionSuppression: ProjectHubConfigService["Service"]["resumeAttentionSuppression"] =
    Effect.fn("ProjectHubConfigService.resumeAttentionSuppression")(function* (projectId) {
      const { saved, changed } = yield* writeMutex.withPermits(1)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              const row = yield* getRow(projectId);
              if (row === null) {
                return yield* new ProjectHubNotFoundError({
                  entity: "ProjectHubConfig",
                  id: projectId,
                });
              }
              const existing = decodeRow(row);
              if (
                existing.attentionPolicy.dndPausedUntil === undefined &&
                row.active_catch_up_brief_json == null
              ) {
                return { saved: existing, changed: false };
              }
              const nextPolicy = normalizeAttentionPolicy(
                {
                  dndPausedUntil: null,
                },
                existing.attentionPolicy,
              );
              const now = yield* nowIso;
              yield* sql`
                UPDATE hub_projects
                SET attention_policy_json = ${encodeJson(nextPolicy)},
                    active_catch_up_brief_json = NULL,
                    updated_at = ${now}
                WHERE project_id = ${projectId}
              `;
              return {
                saved: {
                  ...existing,
                  attentionPolicy: nextPolicy,
                  updatedAt: now,
                } satisfies ProjectHubConfig,
                changed: true,
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubNotFoundError(cause) || isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({
                    operation: "config.resumeAttentionSuppression",
                    cause,
                  }),
            ),
          ),
      );

      if (changed) {
        yield* notifyChange({ projectId, area: "config" });
      }
      return saved;
    });

  const listSummaries: ProjectHubConfigService["Service"]["listSummaries"] = Effect.fn(
    "ProjectHubConfigService.listSummaries",
  )(function* () {
    const rows = yield* sql<HubSummaryRow>`
      SELECT
        p.*,
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status = 'delivered' AND o.level IN ('digest', 'attention', 'urgent')) AS unread_outbox_count,
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status = 'delivered' AND o.level = 'urgent') AS urgent_unread_count,
        (SELECT COUNT(*) FROM hub_outbox_messages o WHERE o.project_id = p.project_id AND o.status = 'delivered' AND o.level = 'attention') AS attention_unread_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'ready') AS ready_task_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'claimed' AND t.review_json IS NULL) AS claimed_task_count,
        (SELECT COUNT(*) FROM hub_tasks t WHERE t.project_id = p.project_id AND t.status = 'blocked') AS blocked_task_count,
        (SELECT COUNT(*) FROM hub_inbox_events i WHERE i.project_id = p.project_id AND i.status = 'pending') AS pending_inbox_count
      FROM hub_projects p
      ORDER BY p.updated_at DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "config.listSummaries", cause }),
      ),
    );

    const urgentByProject = new Map<string, Array<ProjectOutboxUrgentAlert>>();
    const attentionByProject = new Map<string, Array<ProjectOutboxUrgentAlert>>();
    if (
      rows.some(
        (row) => Number(row.urgent_unread_count) > 0 || Number(row.attention_unread_count) > 0,
      )
    ) {
      const alertRows = yield* sql<HubAlertOutboxRow>`
        SELECT seq, id, project_id, level, title, body, created_at, delivered_at
        FROM (
          SELECT
            rowid AS seq,
            id,
            project_id,
            level,
            substr(title, 1, ${MAX_ALERT_TITLE_PREVIEW_CHARS + 1}) AS title,
            substr(body, 1, ${MAX_URGENT_BODY_PREVIEW_CHARS + 1}) AS body,
            created_at,
            delivered_at,
            ROW_NUMBER() OVER (
              PARTITION BY project_id, level
              ORDER BY COALESCE(delivered_at, created_at) DESC, rowid DESC
            ) AS newest_rank
          FROM hub_outbox_messages
          WHERE status = 'delivered' AND level IN ('attention', 'urgent')
        )
        WHERE level = 'urgent' OR newest_rank <= ${MAX_ATTENTION_ALERT_PREVIEWS}
        ORDER BY COALESCE(delivered_at, created_at) ASC, seq ASC
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "config.listSummaries.urgentOutbox", cause }),
        ),
      );
      for (const alertRow of alertRows) {
        const byProject = alertRow.level === "urgent" ? urgentByProject : attentionByProject;
        const list = byProject.get(alertRow.project_id) ?? [];
        list.push({
          id: alertRow.id,
          seq: Number(alertRow.seq),
          title: clipPreview(alertRow.title, MAX_ALERT_TITLE_PREVIEW_CHARS),
          body: clipPreview(alertRow.body, MAX_URGENT_BODY_PREVIEW_CHARS),
          createdAt: alertRow.created_at,
          deliveredAt: alertRow.delivered_at,
        });
        byProject.set(alertRow.project_id, list);
      }
    }

    const remoteThreadRefsByProject = new Map<string, Array<ProjectHubRemoteThreadRef>>();
    if (rows.some((row) => row.enabled === 1)) {
      const remoteRows = yield* sql<{
        readonly project_id: string;
        readonly remote_environment_id: string;
        readonly remote_thread_id: string;
      }>`
        SELECT project_id, remote_environment_id, remote_thread_id
        FROM (
          SELECT
            rt.project_id,
            rt.remote_environment_id,
            rt.remote_thread_id,
            ROW_NUMBER() OVER (
              PARTITION BY rt.project_id
              ORDER BY (rt.settled_at IS NOT NULL) ASC, rt.updated_at DESC, rt.created_at DESC
            ) AS row_rank
          FROM hub_remote_threads rt
          INNER JOIN hub_projects p ON p.project_id = rt.project_id
          WHERE p.enabled = 1
        )
        WHERE row_rank <= ${PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "config.listSummaries.remoteThreads", cause }),
        ),
      );
      for (const remoteRow of remoteRows) {
        const list = remoteThreadRefsByProject.get(remoteRow.project_id) ?? [];
        list.push({
          remoteEnvironmentId: remoteRow.remote_environment_id as EnvironmentId,
          remoteThreadId: remoteRow.remote_thread_id as ThreadId,
        });
        remoteThreadRefsByProject.set(remoteRow.project_id, list);
      }
    }

    return rows.map((row): ProjectHubSummary => ({
      projectId: row.project_id as ProjectId,
      enabled: row.enabled === 1,
      handoffTombstone: decodeHandoffTombstone(row.handoff_tombstone_json),
      goal: row.goal,
      coordinatorThreadId: row.coordinator_thread_id as ThreadId | null,
      unreadOutboxCount: Number(row.unread_outbox_count),
      urgentUnreadCount: Number(row.urgent_unread_count),
      unreadUrgentOutbox: urgentByProject.get(row.project_id) ?? [],
      attentionUnreadCount: Number(row.attention_unread_count),
      unreadAttentionOutbox: attentionByProject.get(row.project_id) ?? [],
      readyTaskCount: Number(row.ready_task_count),
      claimedTaskCount: Number(row.claimed_task_count),
      blockedTaskCount: Number(row.blocked_task_count),
      pendingInboxCount: Number(row.pending_inbox_count),
      ...(remoteThreadRefsByProject.has(row.project_id)
        ? { remoteThreadRefs: remoteThreadRefsByProject.get(row.project_id) }
        : {}),
    }));
  });

  return ProjectHubConfigService.of({
    get,
    isEnabled,
    isEnabledSync,
    getHubExposureStateSync,
    findEnabledProjectByCoordinatorThreadSync,
    refreshProjectCache,
    getMaxWakesPerHourSync,
    listEnabledProjectIds,
    listEnabledConfigs,
    markHandedOff,
    isDisabledHubCoordinator,
    getCoordinatorHubDisableState,
    listPausedCoordinatorThreads,
    withProjectLock,
    withCoordinatorLifecycleGuard,
    getLifecycleVersionSync,
    upsert,
    updateExisting,
    getPendingRotationAttempt,
    getCoordinatorSessionState,
    updateFallbackRequest,
    syncCoordinatorModelFromComposer,
    savePendingRotationAttempt,
    clearPendingRotationAttempt,
    completeRotationAttempt,
    setDreamLastRunAt,
    inspectUserVisitState,
    commitUserVisitPause,
    recordNonSuppressedUserVisit,
    dismissActiveCatchUpBrief,
    resumeAttentionSuppression,
    listSummaries,
    notifyChange,
    changes: Stream.fromPubSub(hub),
  });
});

export const layer = Layer.effect(ProjectHubConfigService, make);
