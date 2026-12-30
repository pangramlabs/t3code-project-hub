import {
  ChatAttachmentId as FeedbackAttachmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "./chatAttachment.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestReviewDecision,
} from "./pullRequest.ts";
import { CloudSpeechSynthesisProvider } from "./readAloud.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";
import { CloudSpeechModelId, CloudSpeechProvider } from "./speech.ts";

export const MAX_ATTENTION_WINDOW_MINUTES = 10_080;
export const MAX_CROSS_PROJECT_HOP_COUNT = 2;
export const DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES = true;
export const DEFAULT_PROJECT_BOARD_LEASE_MS = 25 * 60_000;
export const DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR = 50;
export const MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR = 5;
export const MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR = 200;
/** Where "Switch to fallback model" boots the Coordinator when the project sets no fallback model. */
export const DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "medium" }],
};
/**
 * Models a new Hub starts with, each applied only when its provider instance and model are ready.
 * The Dream model stays null so it follows the Coordinator.
 */
export const DEFAULT_PROJECT_HUB_MODEL_DEFAULTS = {
  coordinator: DEFAULT_PROJECT_HUB_COORDINATOR_FALLBACK_MODEL,
  implementation: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  review: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
} as const satisfies Record<"coordinator" | "implementation" | "review", ModelSelection>;
export const DEFAULT_CATCHUP_WINDOW_MS = 12 * 60 * 60 * 1000;

const DEFAULT_DND_PAUSE_MS = 4 * 60 * 60 * 1000;

const QUIET_HOURS_STEP_MS = 15 * 60_000;
// 50 hours covers extreme DST spring-forward schedules (e.g., 03->02 skips an entire 02:xx day, spanning 46 hours).
const QUIET_HOURS_MAX_STEPS = 50 * 4;

export const ProjectHubMaxWakesPerHour = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
    maximum: MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  }),
);
export type ProjectHubMaxWakesPerHour = typeof ProjectHubMaxWakesPerHour.Type;

export const ProjectHubAttentionMode = Schema.Literals(["quiet", "balanced", "active"]);
export type ProjectHubAttentionMode = typeof ProjectHubAttentionMode.Type;

export const ProjectHubPrStackCli = Schema.Literals(["default", "graphite"]);
export type ProjectHubPrStackCli = typeof ProjectHubPrStackCli.Type;
export const DEFAULT_PROJECT_HUB_PR_STACK_CLI: ProjectHubPrStackCli = "default";

export const ProjectHubAttentionMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_ATTENTION_WINDOW_MINUTES }),
);
export type ProjectHubAttentionMinutes = typeof ProjectHubAttentionMinutes.Type;

export const ProjectHubQuietHoursHour = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 23 }),
);
export type ProjectHubQuietHoursHour = typeof ProjectHubQuietHoursHour.Type;

export function isValidIanaTimezone(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  try {
    return (
      Intl.DateTimeFormat(undefined, { timeZone: trimmed }).resolvedOptions().timeZone.length > 0
    );
  } catch {
    return false;
  }
}

const isIanaTimezone = Schema.makeFilter(isValidIanaTimezone, {
  expected: "a valid IANA timezone identifier",
});

export const ProjectHubIanaTimezone = TrimmedNonEmptyString.check(isIanaTimezone);
export type ProjectHubIanaTimezone = typeof ProjectHubIanaTimezone.Type;

export function resolveSystemIanaTimezone(): string | undefined {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    if (
      resolved &&
      isValidIanaTimezone(resolved) &&
      Option.isSome(DateTime.zoneFromString(resolved))
    ) {
      return resolved;
    }
  } catch {
    // Fall back to undefined when host Intl timezone is unavailable.
  }
  return undefined;
}

export const ProjectHubQuietHours = Schema.Struct({
  enabled: Schema.Boolean,
  startHour: ProjectHubQuietHoursHour,
  endHour: ProjectHubQuietHoursHour,
  timezone: Schema.optional(ProjectHubIanaTimezone),
});
export type ProjectHubQuietHours = typeof ProjectHubQuietHours.Type;

export const ProjectHubQuietHoursPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  startHour: Schema.optional(ProjectHubQuietHoursHour),
  endHour: Schema.optional(ProjectHubQuietHoursHour),
  timezone: Schema.optional(Schema.NullOr(ProjectHubIanaTimezone)),
});
export type ProjectHubQuietHoursPatch = typeof ProjectHubQuietHoursPatch.Type;

export function buildQuietHoursPatch(input: {
  readonly baseline: ProjectHubQuietHours | null | undefined;
  readonly enabled: boolean;
  readonly startHour: number;
  readonly endHour: number;
  readonly timezoneDraft: string;
}): ProjectHubQuietHoursPatch | null {
  const trimmedTimezone = input.timezoneDraft.trim();
  if (trimmedTimezone.length > 0 && !isValidIanaTimezone(trimmedTimezone)) {
    return null;
  }
  if (input.enabled && input.startHour === input.endHour) {
    return null;
  }

  const baselineEnabled = input.baseline?.enabled ?? false;
  const baselineStartHour = input.baseline?.startHour ?? 22;
  const baselineEndHour = input.baseline?.endHour ?? 7;
  const baselineTimezone = input.baseline?.timezone ?? "";

  const patch: {
    enabled?: boolean;
    startHour?: number;
    endHour?: number;
    timezone?: string | null;
  } = {};

  if (input.enabled !== baselineEnabled) {
    patch.enabled = input.enabled;
  }
  if (input.startHour !== baselineStartHour) {
    patch.startHour = input.startHour;
  }
  if (input.endHour !== baselineEndHour) {
    patch.endHour = input.endHour;
  }
  if (trimmedTimezone !== baselineTimezone) {
    if (trimmedTimezone.length > 0) {
      patch.timezone = trimmedTimezone;
    } else if (input.baseline?.timezone !== undefined) {
      patch.timezone = null;
    }
  }

  return patch;
}

export const ProjectHubSuppressionReason = Schema.Literals(["dnd", "quiet_hours", "both"]);
export type ProjectHubSuppressionReason = typeof ProjectHubSuppressionReason.Type;

export const ProjectHubAttentionPolicy = Schema.Struct({
  mode: ProjectHubAttentionMode,
  digestIntervalMinutes: ProjectHubAttentionMinutes,
  quietHours: Schema.optional(Schema.NullOr(ProjectHubQuietHours)),
  dedupeWindowMinutes: Schema.optional(ProjectHubAttentionMinutes),
  dndEnabled: Schema.optional(Schema.Boolean),
  dndPausedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ProjectHubAttentionPolicy = typeof ProjectHubAttentionPolicy.Type;

export const ProjectHubAttentionPolicyPatch = Schema.Struct({
  mode: Schema.optional(ProjectHubAttentionMode),
  digestIntervalMinutes: Schema.optional(ProjectHubAttentionMinutes),
  quietHours: Schema.optional(Schema.NullOr(ProjectHubQuietHoursPatch)),
  dedupeWindowMinutes: Schema.optional(ProjectHubAttentionMinutes),
  dndEnabled: Schema.optional(Schema.Boolean),
  dndPausedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ProjectHubAttentionPolicyPatch = typeof ProjectHubAttentionPolicyPatch.Type;

export interface ProjectHubAttentionSuppressionStatus {
  readonly suppressed: boolean;
  readonly activeReason: ProjectHubSuppressionReason | null;
  readonly paused: boolean;
  readonly pausedReason: ProjectHubSuppressionReason | null;
  readonly pausedUntil: string | null;
  readonly manualDndEnabled: boolean;
  readonly inQuietHoursWindow: boolean;
}

function resolveHourInTimezone(
  epochMs: number,
  timezone?: string,
  fallbackTimezone?: string,
): number {
  const instant = DateTime.makeUnsafe(epochMs);
  for (const candidate of [timezone, fallbackTimezone]) {
    if (candidate !== undefined && candidate.trim().length > 0) {
      const zone = DateTime.zoneFromString(candidate.trim());
      if (Option.isSome(zone)) {
        return DateTime.getPart(DateTime.setZone(instant, zone.value), "hour");
      }
    }
  }
  return DateTime.getPart(DateTime.setZone(instant, DateTime.zoneMakeLocal()), "hour");
}

export function isWithinQuietHours(
  epochMs: number,
  quietHours: ProjectHubQuietHours | null | undefined,
  fallbackTimezone?: string,
): boolean {
  if (quietHours === null || quietHours === undefined || !quietHours.enabled) {
    return false;
  }
  const { startHour, endHour, timezone } = quietHours;
  if (startHour === endHour) {
    return false;
  }
  const hour = resolveHourInTimezone(epochMs, timezone, fallbackTimezone);
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

function computeNextQuietHoursTransitionMs(
  epochMs: number,
  quietHours: ProjectHubQuietHours | null | undefined,
  fallbackTimezone?: string,
): number | null {
  if (quietHours === null || quietHours === undefined || !quietHours.enabled) {
    return null;
  }
  if (quietHours.startHour === quietHours.endHour) {
    return null;
  }
  const currentlyInQuiet = isWithinQuietHours(epochMs, quietHours, fallbackTimezone);
  // Stepping by 15 minutes covers half/quarter-hour UTC offsets and DST transitions without calendar drift.
  const firstStep =
    Math.floor(epochMs / QUIET_HOURS_STEP_MS) * QUIET_HOURS_STEP_MS + QUIET_HOURS_STEP_MS;
  for (let step = 0; step < QUIET_HOURS_MAX_STEPS; step += 1) {
    const candidateMs = firstStep + step * QUIET_HOURS_STEP_MS;
    if (isWithinQuietHours(candidateMs, quietHours, fallbackTimezone) !== currentlyInQuiet) {
      return candidateMs;
    }
  }
  return null;
}

export function computeQuietHoursEndIso(
  epochMs: number,
  quietHours: ProjectHubQuietHours | null | undefined,
  fallbackTimezone?: string,
): string | null {
  if (!isWithinQuietHours(epochMs, quietHours, fallbackTimezone)) {
    return null;
  }
  const transitionMs = computeNextQuietHoursTransitionMs(epochMs, quietHours, fallbackTimezone);
  return transitionMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(transitionMs));
}

export function computeNextAttentionTransitionMs(
  epochMs: number,
  policy: ProjectHubAttentionPolicy | null | undefined,
  fallbackTimezone?: string,
): number | null {
  let nextMs: number | null = null;
  const rawPausedUntil = policy?.dndPausedUntil ?? null;
  if (rawPausedUntil !== null) {
    const pausedMs = Date.parse(rawPausedUntil);
    if (Number.isFinite(pausedMs) && pausedMs > epochMs) {
      nextMs = pausedMs;
    }
  }
  const quietTransitionMs = computeNextQuietHoursTransitionMs(
    epochMs,
    policy?.quietHours,
    fallbackTimezone,
  );
  if (quietTransitionMs !== null && quietTransitionMs > epochMs) {
    nextMs = nextMs === null ? quietTransitionMs : Math.min(nextMs, quietTransitionMs);
  }
  return nextMs;
}

export function evaluateAttentionSuppression(
  epochMs: number,
  policy: ProjectHubAttentionPolicy | null | undefined,
  fallbackTimezone?: string,
): ProjectHubAttentionSuppressionStatus {
  const manualDndEnabled = policy?.dndEnabled === true;
  const inQuietHoursWindow = isWithinQuietHours(epochMs, policy?.quietHours, fallbackTimezone);
  const underlyingReason: ProjectHubSuppressionReason | null =
    manualDndEnabled && inQuietHoursWindow
      ? "both"
      : manualDndEnabled
        ? "dnd"
        : inQuietHoursWindow
          ? "quiet_hours"
          : null;

  if (underlyingReason === null) {
    return {
      suppressed: false,
      activeReason: null,
      paused: false,
      pausedReason: null,
      pausedUntil: null,
      manualDndEnabled,
      inQuietHoursWindow,
    };
  }

  const rawPausedUntil = policy?.dndPausedUntil ?? null;
  const pausedUntilMs = rawPausedUntil !== null ? Date.parse(rawPausedUntil) : Number.NaN;
  const hasActivePause = Number.isFinite(pausedUntilMs) && pausedUntilMs > epochMs;
  if (hasActivePause) {
    return {
      suppressed: false,
      activeReason: null,
      paused: true,
      pausedReason: underlyingReason,
      pausedUntil: rawPausedUntil,
      manualDndEnabled,
      inQuietHoursWindow,
    };
  }

  return {
    suppressed: true,
    activeReason: underlyingReason,
    paused: false,
    pausedReason: null,
    pausedUntil: null,
    manualDndEnabled,
    inQuietHoursWindow,
  };
}

export function computeDndPauseUntilIso(
  epochMs: number,
  policy: ProjectHubAttentionPolicy,
  defaultPauseMs: number = DEFAULT_DND_PAUSE_MS,
  fallbackTimezone?: string,
): string {
  const manualDndEnabled = policy.dndEnabled === true;
  const quietHoursEndIso = computeQuietHoursEndIso(epochMs, policy.quietHours, fallbackTimezone);
  const quietHoursEndMs = quietHoursEndIso !== null ? Date.parse(quietHoursEndIso) : Number.NaN;
  const sessionFallbackMs = epochMs + defaultPauseMs;

  if (!manualDndEnabled && Number.isFinite(quietHoursEndMs) && quietHoursEndMs > epochMs) {
    return DateTime.formatIso(DateTime.makeUnsafe(quietHoursEndMs));
  }
  if (manualDndEnabled && Number.isFinite(quietHoursEndMs) && quietHoursEndMs > sessionFallbackMs) {
    return DateTime.formatIso(DateTime.makeUnsafe(quietHoursEndMs));
  }
  return DateTime.formatIso(DateTime.makeUnsafe(sessionFallbackMs));
}

export const ProjectHubDreamConfig = Schema.Struct({
  enabled: Schema.Boolean,
  modelSelection: Schema.NullOr(ModelSelection),
  idleMinutes: PositiveInt,
  minEvents: PositiveInt,
  lastDreamAt: Schema.NullOr(IsoDateTime),
});
export type ProjectHubDreamConfig = typeof ProjectHubDreamConfig.Type;

export const ProjectHubDreamConfigPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  idleMinutes: Schema.optional(PositiveInt),
  minEvents: Schema.optional(PositiveInt),
});
export type ProjectHubDreamConfigPatch = typeof ProjectHubDreamConfigPatch.Type;

export const ProjectHubWorkerModelPreferences = Schema.Struct({
  implementation: Schema.NullOr(ModelSelection),
  review: Schema.NullOr(ModelSelection),
});
export type ProjectHubWorkerModelPreferences = typeof ProjectHubWorkerModelPreferences.Type;

export const ProjectHubWorkerModelPreferencesPatch = Schema.Struct({
  implementation: Schema.optional(Schema.NullOr(ModelSelection)),
  review: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type ProjectHubWorkerModelPreferencesPatch =
  typeof ProjectHubWorkerModelPreferencesPatch.Type;

export const ProjectHubRotationConfig = Schema.Struct({
  enabled: Schema.Boolean,
  maxTurnsBeforeRotate: PositiveInt,
  maxHoursBeforeRotate: PositiveInt,
  lastRotatedAt: Schema.NullOr(IsoDateTime),
  rotationCount: NonNegativeInt,
});
export type ProjectHubRotationConfig = typeof ProjectHubRotationConfig.Type;

export const DEFAULT_PROJECT_HUB_ROTATION_CONFIG: ProjectHubRotationConfig = {
  enabled: true,
  maxTurnsBeforeRotate: 40,
  maxHoursBeforeRotate: 24,
  lastRotatedAt: null,
  rotationCount: 0,
};

const DEFAULT_PROJECT_HUB_REVIEW_MAX_ROUNDS = 2;
export const MAX_PROJECT_HUB_REVIEW_ROUNDS = 20;
export const MAX_PROJECT_HUB_REVIEW_GRANT_ROUNDS = 5;

export const ProjectHubReviewMaxRounds = PositiveInt.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_PROJECT_HUB_REVIEW_ROUNDS }),
);
export type ProjectHubReviewMaxRounds = typeof ProjectHubReviewMaxRounds.Type;

export const ProjectHubReviewGrantRounds = PositiveInt.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_PROJECT_HUB_REVIEW_GRANT_ROUNDS }),
);
export type ProjectHubReviewGrantRounds = typeof ProjectHubReviewGrantRounds.Type;

export const ProjectHubReviewPolicy = Schema.Struct({
  maxRounds: ProjectHubReviewMaxRounds,
  escalateUnresolvedP1: Schema.Boolean,
});
export type ProjectHubReviewPolicy = typeof ProjectHubReviewPolicy.Type;

export const ProjectHubReviewPolicyPatch = Schema.Struct({
  maxRounds: Schema.optional(ProjectHubReviewMaxRounds),
  escalateUnresolvedP1: Schema.optional(Schema.Boolean),
});
export type ProjectHubReviewPolicyPatch = typeof ProjectHubReviewPolicyPatch.Type;

export const DEFAULT_PROJECT_HUB_REVIEW_POLICY: ProjectHubReviewPolicy = {
  maxRounds: DEFAULT_PROJECT_HUB_REVIEW_MAX_ROUNDS,
  escalateUnresolvedP1: true,
};

export type ReviewRoundStage =
  | "not_started"
  | "full_review"
  | "p1_and_regressions"
  | "blocker_verification"
  | "escalate_or_close";

export interface ResolvedReviewRoundPolicy {
  readonly round: number;
  readonly maxRounds: number;
  readonly stage: ReviewRoundStage;
  readonly allowedSeverities: ReadonlyArray<"P1" | "P2">;
  readonly allowRegressions: boolean;
  readonly allowDeclineNonBlockers: boolean;
  readonly shouldEscalateUnresolvedP1: boolean;
  readonly outboxLevel: "attention" | null;
  readonly summary: string;
}

export function resolveReviewRoundPolicy(
  round: number,
  maxRounds: number = DEFAULT_PROJECT_HUB_REVIEW_MAX_ROUNDS,
  options?: { readonly escalateUnresolvedP1?: boolean | undefined },
): ResolvedReviewRoundPolicy {
  const normalizedMaxRounds = Number.isFinite(maxRounds)
    ? Math.max(1, Math.min(MAX_PROJECT_HUB_REVIEW_ROUNDS, Math.floor(maxRounds)))
    : DEFAULT_PROJECT_HUB_REVIEW_MAX_ROUNDS;
  const normalizedRound = Number.isFinite(round) ? Math.max(0, Math.floor(round)) : 0;
  const escalateUnresolvedP1 = options?.escalateUnresolvedP1 ?? true;

  if (normalizedRound === 0) {
    return {
      round: normalizedRound,
      maxRounds: normalizedMaxRounds,
      stage: "not_started",
      allowedSeverities: ["P1", "P2"],
      allowRegressions: true,
      allowDeclineNonBlockers: false,
      shouldEscalateUnresolvedP1: false,
      outboxLevel: null,
      summary: "Review has not started (round 0); R1 begins full P1/P2 review.",
    };
  }

  if (normalizedRound > normalizedMaxRounds) {
    return {
      round: normalizedRound,
      maxRounds: normalizedMaxRounds,
      stage: "escalate_or_close",
      allowedSeverities: ["P1"],
      allowRegressions: false,
      allowDeclineNonBlockers: true,
      shouldEscalateUnresolvedP1: escalateUnresolvedP1,
      outboxLevel: escalateUnresolvedP1 ? "attention" : null,
      summary: escalateUnresolvedP1
        ? `Exceeded max review rounds (${normalizedMaxRounds}); escalate unresolved P1 to user via attention Outbox and decline non-blocking nits/extreme edge cases with written rationale in #reviews.`
        : `Exceeded max review rounds (${normalizedMaxRounds}); decline non-blocking nits/extreme edge cases with written rationale in #reviews and record unresolved P1 status in #reviews.`,
    };
  }

  if (normalizedMaxRounds === 1) {
    return {
      round: normalizedRound,
      maxRounds: normalizedMaxRounds,
      stage: "full_review",
      allowedSeverities: ["P1", "P2"],
      allowRegressions: true,
      allowDeclineNonBlockers: false,
      shouldEscalateUnresolvedP1: false,
      outboxLevel: null,
      summary: "Round 1/1: full P1/P2 review.",
    };
  }

  if (normalizedRound === normalizedMaxRounds) {
    return {
      round: normalizedRound,
      maxRounds: normalizedMaxRounds,
      stage: "blocker_verification",
      allowedSeverities: ["P1"],
      allowRegressions: true,
      allowDeclineNonBlockers: true,
      shouldEscalateUnresolvedP1: false,
      outboxLevel: null,
      summary: `Round ${normalizedRound}/${normalizedMaxRounds}: blocker verification only; decline non-blocking nits/extreme edge cases with written rationale in #reviews.`,
    };
  }

  const fullReviewEnd = normalizedMaxRounds >= 4 ? 2 : 1;
  if (normalizedRound <= fullReviewEnd) {
    return {
      round: normalizedRound,
      maxRounds: normalizedMaxRounds,
      stage: "full_review",
      allowedSeverities: ["P1", "P2"],
      allowRegressions: true,
      allowDeclineNonBlockers: false,
      shouldEscalateUnresolvedP1: false,
      outboxLevel: null,
      summary: `Round ${normalizedRound}/${normalizedMaxRounds}: full P1/P2 review.`,
    };
  }

  return {
    round: normalizedRound,
    maxRounds: normalizedMaxRounds,
    stage: "p1_and_regressions",
    allowedSeverities: ["P1"],
    allowRegressions: true,
    allowDeclineNonBlockers: true,
    shouldEscalateUnresolvedP1: false,
    outboxLevel: null,
    summary: `Round ${normalizedRound}/${normalizedMaxRounds}: P1 + regressions only; decline non-blocking nits/extreme edge cases with written rationale in #reviews.`,
  };
}

// Left by `t3 project-hub export --handoff`: the Hub moved to another environment, so this one stays
// disabled until someone re-enables it with confirmMovedTo naming that destination.
export const ProjectHubHandoffTombstone = Schema.Struct({
  movedTo: TrimmedNonEmptyString,
  movedAt: IsoDateTime,
  // Whether the Hub was enabled before the handoff, so a retried export carries it. Absent means no.
  wasEnabled: Schema.optional(Schema.Boolean),
});
export type ProjectHubHandoffTombstone = typeof ProjectHubHandoffTombstone.Type;

export const ProjectHubConfig = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  // Servers predating the handoff guard omit this; absent and null both mean "not handed off".
  handoffTombstone: Schema.optional(Schema.NullOr(ProjectHubHandoffTombstone)),
  goal: Schema.String,
  coordinatorThreadId: Schema.NullOr(ThreadId),
  coordinatorModelSelection: Schema.NullOr(ModelSelection),
  workerModelPreferences: ProjectHubWorkerModelPreferences,
  attentionPolicy: ProjectHubAttentionPolicy,
  dreamConfig: ProjectHubDreamConfig,
  // Servers predating T-102 omit rotationConfig in snapshots; decode with defaults.
  rotationConfig: ProjectHubRotationConfig.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_HUB_ROTATION_CONFIG)),
  ),
  voiceAutoRun: Schema.optionalKey(Schema.Boolean),
  voiceCallMinutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  voiceCallUsd: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  // Servers predating T-301 omit reviewPolicy in snapshots; decode with defaults.
  reviewPolicy: ProjectHubReviewPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_HUB_REVIEW_POLICY)),
  ),
  // Servers predating T-210 omit allowCrossProjectMessages in snapshots; decode with default true.
  allowCrossProjectMessages: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ALLOW_CROSS_PROJECT_MESSAGES)),
  ),
  // Servers predating T-305 omit maxWakesPerHour in snapshots; decode with default 50.
  maxWakesPerHour: ProjectHubMaxWakesPerHour.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR)),
  ),
  // Older servers omit prStackCli in snapshots; absent means "default".
  prStackCli: Schema.optional(ProjectHubPrStackCli),
  inboxCoalesceMs: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectHubConfig = typeof ProjectHubConfig.Type;

export const ProjectOutboxUrgentAlert = Schema.Struct({
  id: TrimmedNonEmptyString,
  seq: Schema.optional(PositiveInt),
  title: TrimmedNonEmptyString,
  body: Schema.String,
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
});
export type ProjectOutboxUrgentAlert = typeof ProjectOutboxUrgentAlert.Type;

export const ProjectHubRemoteThreadRef = Schema.Struct({
  remoteEnvironmentId: EnvironmentId,
  remoteThreadId: ThreadId,
});
export type ProjectHubRemoteThreadRef = typeof ProjectHubRemoteThreadRef.Type;

export const ProjectHubSummary = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  handoffTombstone: Schema.optional(Schema.NullOr(ProjectHubHandoffTombstone)),
  goal: Schema.String,
  coordinatorThreadId: Schema.NullOr(ThreadId),
  unreadOutboxCount: NonNegativeInt,
  urgentUnreadCount: NonNegativeInt,
  unreadUrgentOutbox: Schema.Array(ProjectOutboxUrgentAlert),
  // Servers predating attention alerts omit both; clients treat them as empty.
  // The list holds only the newest attention previews; the count is exact.
  attentionUnreadCount: Schema.optional(NonNegativeInt),
  unreadAttentionOutbox: Schema.optional(Schema.Array(ProjectOutboxUrgentAlert)),
  readyTaskCount: NonNegativeInt,
  claimedTaskCount: NonNegativeInt,
  blockedTaskCount: NonNegativeInt,
  pendingInboxCount: NonNegativeInt,
  // Compact refs to Hub-owned remote threads for Hub-First sidebar Direct-thread deduplication; absent on older hosts.
  remoteThreadRefs: Schema.optional(Schema.Array(ProjectHubRemoteThreadRef)),
});
export type ProjectHubSummary = typeof ProjectHubSummary.Type;

export const ProjectMemoryActorKind = Schema.Literals([
  "user",
  "coordinator",
  "worker",
  "dream",
  "system",
]);
export type ProjectMemoryActorKind = typeof ProjectMemoryActorKind.Type;

export const ProjectMemoryFileMeta = Schema.Struct({
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  summary: Schema.String,
  pinned: Schema.Boolean,
  updatedByThreadId: Schema.NullOr(ThreadId),
  updatedByActor: ProjectMemoryActorKind,
  updatedAt: IsoDateTime,
});
export type ProjectMemoryFileMeta = typeof ProjectMemoryFileMeta.Type;

export const ProjectMemoryFile = Schema.Struct({
  ...ProjectMemoryFileMeta.fields,
  content: Schema.String,
});
export type ProjectMemoryFile = typeof ProjectMemoryFile.Type;

export const ProjectMemoryRevision = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
  revision: PositiveInt,
  content: Schema.String,
  reason: Schema.String,
  actorThreadId: Schema.NullOr(ThreadId),
  actorKind: ProjectMemoryActorKind,
  // The dream run that wrote this revision; absent on older servers.
  dreamRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdAt: IsoDateTime,
});
export type ProjectMemoryRevision = typeof ProjectMemoryRevision.Type;

export const ProjectMemorySearchHit = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  snippet: Schema.String,
  revision: PositiveInt,
  updatedAt: IsoDateTime,
});
export type ProjectMemorySearchHit = typeof ProjectMemorySearchHit.Type;

export const PROJECT_HUB_INSTRUCTIONS_SOFT_HYGIENE_CHARS = 16_000;

export const ProjectDreamProposedInstructionCleanup = Schema.Struct({
  ruleExcerpt: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  action: Schema.Literals(["remove", "archive", "update"]),
  suggestedReplacement: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(400))),
});
export type ProjectDreamProposedInstructionCleanup =
  typeof ProjectDreamProposedInstructionCleanup.Type;
export const DEFAULT_PROVISIONAL_HABIT_STALE_DAYS = 14;
export const MAX_PROVISIONAL_HABIT_TITLE_CHARS = 160;
export const MAX_PROVISIONAL_HABIT_RULE_CHARS = 1_000;
export const MAX_PROVISIONAL_HABIT_RATIONALE_CHARS = 1_000;

export type ProjectMemoryFileTier = "laws" | "facts" | "memory";

export function classifyMemoryFileTier(relPath: string): ProjectMemoryFileTier {
  const normalized = relPath.trim().normalize("NFC").toLowerCase().replace(/^\/+/, "");
  if (normalized === "instructions.md") return "laws";
  if (normalized.startsWith("facts/")) return "facts";
  return "memory";
}

export function formatProvisionalHabitModelKey(
  selection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
): string | null {
  if (selection === null || selection === undefined) return null;
  const instanceId = String(selection.instanceId).trim();
  const model = selection.model.trim();
  if (instanceId.length === 0 || model.length === 0) return null;
  return `${instanceId}/${model}`;
}

export const ProjectProvisionalHabitSource = Schema.Literals(["dream", "coordinator", "worker"]);
export type ProjectProvisionalHabitSource = typeof ProjectProvisionalHabitSource.Type;

export const ProjectProvisionalHabitStatus = Schema.Literals([
  "active",
  "stale",
  "promoted",
  "dismissed",
]);
export type ProjectProvisionalHabitStatus = typeof ProjectProvisionalHabitStatus.Type;

export const ProjectProvisionalHabitStaleReason = Schema.Literals(["model_changed", "inactive"]);
export type ProjectProvisionalHabitStaleReason = typeof ProjectProvisionalHabitStaleReason.Type;

export const ProjectProvisionalHabit = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  ruleText: TrimmedNonEmptyString,
  rationale: Schema.String,
  source: ProjectProvisionalHabitSource,
  sourceModelKey: Schema.NullOr(Schema.String),
  status: ProjectProvisionalHabitStatus,
  staleReason: Schema.NullOr(ProjectProvisionalHabitStaleReason),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastConfirmedAt: IsoDateTime,
});
export type ProjectProvisionalHabit = typeof ProjectProvisionalHabit.Type;

export const ProjectArtifactKind = Schema.Literals([
  "markdown",
  "html",
  "json",
  "code_ref",
  "image",
  "file_ref",
  "canvas",
]);
export type ProjectArtifactKind = typeof ProjectArtifactKind.Type;

export const ProjectArtifactMeta = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ProjectArtifactKind,
  mimeType: TrimmedNonEmptyString,
  summary: Schema.String,
  tags: Schema.Array(TrimmedNonEmptyString),
  pinned: Schema.Boolean,
  currentVersion: PositiveInt,
  sourceThreadId: Schema.NullOr(ThreadId),
  sourceRunId: Schema.NullOr(RunId),
  sourcePath: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectArtifactMeta = typeof ProjectArtifactMeta.Type;

export const ProjectArtifactVersion = Schema.Struct({
  id: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
  version: PositiveInt,
  sha256: Schema.String,
  byteSize: NonNegativeInt,
  changeNote: Schema.String,
  createdByThreadId: Schema.NullOr(ThreadId),
  createdByRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
});
export type ProjectArtifactVersion = typeof ProjectArtifactVersion.Type;

export const ProjectArtifactContent = Schema.Struct({
  artifact: ProjectArtifactMeta,
  version: ProjectArtifactVersion,
  content: Schema.String,
});
export type ProjectArtifactContent = typeof ProjectArtifactContent.Type;

export const ProjectBoardChannel = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  createdAt: IsoDateTime,
});
export type ProjectBoardChannel = typeof ProjectBoardChannel.Type;

export const ProjectBoardTaskStatus = Schema.Literals([
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
]);
export type ProjectBoardTaskStatus = typeof ProjectBoardTaskStatus.Type;

/** A colon cannot occur in a Git branch. The complete string identifies the Board delivery. */
export function parseProjectBoardBranch(value: string | null | undefined) {
  const ref = value?.trim() ?? "";
  const separator = ref.indexOf(":");
  return separator > 0 && separator < ref.length - 1
    ? { repository: ref.slice(0, separator), branch: ref.slice(separator + 1) }
    : { repository: null, branch: ref };
}

// A worker delivered `branch`, which is not on trunk yet. The task keeps status `claimed`
// (no lease) so clients that predate this field still decode it; only landing completes it.
export const ProjectBoardTaskReview = Schema.Struct({
  // Unique per delivery, so landing names exactly the delivery that was reviewed.
  deliveryId: TrimmedNonEmptyString,
  branch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  deliveredAt: IsoDateTime,
  deliveredByThreadId: Schema.optional(ThreadId),
  deliveredByEnvironmentId: Schema.optional(EnvironmentId),
});
export type ProjectBoardTaskReview = typeof ProjectBoardTaskReview.Type;

export const ProjectBoardTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  channelId: TrimmedNonEmptyString,
  seq: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: ProjectBoardTaskStatus,
  priority: NonNegativeInt,
  labels: Schema.Array(TrimmedNonEmptyString),
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  claimedByThreadId: Schema.NullOr(ThreadId),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  resultSummary: Schema.NullOr(Schema.String),
  resultArtifactIds: Schema.Array(TrimmedNonEmptyString),
  linkedPrUrl: Schema.NullOr(Schema.String),
  linkedBranch: Schema.NullOr(Schema.String),
  targetEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  // Servers predating T-301 omit reviewRound in snapshots; decode with default 0.
  reviewRound: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  // Servers predating T-133 omit reviewBonusRounds in snapshots; decode with default 0.
  reviewBonusRounds: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  review: Schema.optional(ProjectBoardTaskReview),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectBoardTask = typeof ProjectBoardTask.Type;

export type ProjectBoardTaskDisplayStatus = ProjectBoardTaskStatus | "in_review";

export const boardTaskDisplayStatus = (
  task: Pick<ProjectBoardTask, "status" | "review">,
): ProjectBoardTaskDisplayStatus => (task.review === undefined ? task.status : "in_review");

export const ProjectBoardClaimResult = Schema.Struct({
  task: ProjectBoardTask,
  leaseToken: TrimmedNonEmptyString,
  leaseExpiresAt: IsoDateTime,
});
export type ProjectBoardClaimResult = typeof ProjectBoardClaimResult.Type;

export const ProjectBoardPostKind = Schema.Literals([
  "note",
  "status",
  "decision",
  "handoff",
  "question",
  "review",
  "system_event",
]);
export type ProjectBoardPostKind = typeof ProjectBoardPostKind.Type;

export const ProjectBoardAuthorKind = Schema.Literals([
  "user",
  "coordinator",
  "worker",
  "system",
  "external",
]);
export type ProjectBoardAuthorKind = typeof ProjectBoardAuthorKind.Type;

export const ProjectArtifactCommentAnchorKind = Schema.Literals([
  "text_range",
  "document",
  "element",
]);
export type ProjectArtifactCommentAnchorKind = typeof ProjectArtifactCommentAnchorKind.Type;

export const ProjectBoardPost = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  channelId: TrimmedNonEmptyString,
  taskId: Schema.NullOr(TrimmedNonEmptyString),
  authorKind: ProjectBoardAuthorKind,
  authorThreadId: Schema.NullOr(ThreadId),
  authorLabel: TrimmedNonEmptyString,
  kind: ProjectBoardPostKind,
  body: Schema.String,
  artifactIds: Schema.Array(TrimmedNonEmptyString),
  mentions: Schema.Array(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
export type ProjectBoardPost = typeof ProjectBoardPost.Type;

export function isValidArtifactCommentAnchor(anchor: {
  readonly anchorKind?: ProjectArtifactCommentAnchorKind | undefined;
  readonly elementSelector?: string | undefined;
  readonly quote: string;
  readonly startOffset: number;
  readonly endOffset: number;
}) {
  const { anchorKind, elementSelector, quote, startOffset, endOffset } = anchor;
  if (anchorKind === "element") {
    return (
      startOffset === 0 &&
      endOffset === 0 &&
      quote.length <= 240 &&
      quote.trim().length > 0 &&
      elementSelector !== undefined &&
      elementSelector.length <= 512 &&
      elementSelector.trim().length > 0
    );
  }
  if (elementSelector !== undefined) return false;
  return anchorKind === "document"
    ? startOffset === 0 && endOffset === 0
    : quote.trim().length > 0 && startOffset >= 0 && endOffset > startOffset;
}

function isValidArtifactCommentAnchorWire(anchor: {
  readonly anchorKind?: ProjectArtifactCommentAnchorKind | undefined;
  readonly elementSelector?: string | undefined;
  readonly quote: string;
  readonly startOffset: number;
  readonly endOffset: number;
}) {
  if (anchor.elementSelector !== undefined && anchor.anchorKind === "document") {
    return isValidArtifactCommentAnchor({ ...anchor, anchorKind: "element" });
  }
  return isValidArtifactCommentAnchor(anchor);
}

const ProjectArtifactCommentAnchorFields = {
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  artifactVersion: PositiveInt,
  rootPostId: TrimmedNonEmptyString,
  anchorKind: Schema.optional(ProjectArtifactCommentAnchorKind),
  elementSelector: Schema.optional(Schema.String),
  quote: Schema.String,
  prefixContext: Schema.String,
  suffixContext: Schema.String,
  startOffset: NonNegativeInt,
  endOffset: NonNegativeInt,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};

export const ProjectArtifactCommentAnchorStruct = Schema.Struct(ProjectArtifactCommentAnchorFields);

const ProjectArtifactCommentAnchorDecoded = ProjectArtifactCommentAnchorStruct.check(
  Schema.makeFilter(isValidArtifactCommentAnchor, { expected: "a valid artifact comment anchor" }),
);

// Encode element anchors as document + elementSelector so pre-v26 clients decode comment lists cleanly.
export const ProjectArtifactCommentAnchor = ProjectArtifactCommentAnchorStruct.check(
  Schema.makeFilter(isValidArtifactCommentAnchorWire, {
    expected: "a valid artifact comment anchor",
  }),
).pipe(
  Schema.decodeTo(
    Schema.toType(ProjectArtifactCommentAnchorDecoded),
    SchemaTransformation.transform({
      decode: (wire) =>
        wire.elementSelector !== undefined ? { ...wire, anchorKind: "element" as const } : wire,
      encode: (anchor) =>
        anchor.anchorKind === "element" ? { ...anchor, anchorKind: "document" as const } : anchor,
    }),
  ),
);
export type ProjectArtifactCommentAnchor = typeof ProjectArtifactCommentAnchor.Type;

export const ProjectArtifactExternalCommentInfo = Schema.Struct({
  cloudCommentId: TrimmedNonEmptyString,
  shareId: TrimmedNonEmptyString,
  origin: Schema.Literals(["external", "hub"]),
  authorUserId: Schema.NullOr(Schema.String),
  authorEmail: Schema.NullOr(Schema.String),
  hiddenAt: Schema.NullOr(IsoDateTime),
  hiddenBy: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectArtifactExternalCommentInfo = typeof ProjectArtifactExternalCommentInfo.Type;

export const ProjectArtifactSharedThreadMeta = Schema.Struct({
  shareId: TrimmedNonEmptyString,
  shareActive: Schema.Boolean,
  rootCloudCommentId: TrimmedNonEmptyString,
  hiddenAt: Schema.NullOr(IsoDateTime),
  hiddenBy: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(IsoDateTime),
  commentsByPostId: Schema.Record(Schema.String, ProjectArtifactExternalCommentInfo),
});
export type ProjectArtifactSharedThreadMeta = typeof ProjectArtifactSharedThreadMeta.Type;

export const ProjectArtifactCommentThread = Schema.Struct({
  anchor: ProjectArtifactCommentAnchor,
  rootPost: ProjectBoardPost,
  replies: Schema.Array(ProjectBoardPost),
  sharedThread: Schema.optional(ProjectArtifactSharedThreadMeta),
});
export type ProjectArtifactCommentThread = typeof ProjectArtifactCommentThread.Type;

export const ProjectBoardPeerStatus = Schema.Literals(["active", "idle", "remote"]);
export type ProjectBoardPeerStatus = typeof ProjectBoardPeerStatus.Type;

export const ProjectBoardPeer = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  taskId: Schema.NullOr(TrimmedNonEmptyString),
  taskSeq: Schema.NullOr(PositiveInt),
  taskTitle: Schema.NullOr(Schema.String),
  linkedBranch: Schema.NullOr(Schema.String),
  targetEnvironmentId: Schema.NullOr(EnvironmentId),
  status: ProjectBoardPeerStatus,
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
});
export type ProjectBoardPeer = typeof ProjectBoardPeer.Type;

export const PROJECT_BOARD_TASK_MAX_PRIORITY = 1000;
export const PROJECT_BOARD_GROOMING_MAX_ACTIONS = 100;
export const PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS = 200;
export const PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH = 128;
export const PROJECT_BOARD_GROOMING_MAX_ID_LENGTH = 256;
const PROJECT_BOARD_GROOMING_MAX_TIMESTAMP_LENGTH = 64;

export const ProjectBoardTaskPriority = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: PROJECT_BOARD_TASK_MAX_PRIORITY }),
);
export type ProjectBoardTaskPriority = typeof ProjectBoardTaskPriority.Type;

const ProjectBoardGroomingId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_ID_LENGTH),
);
const ProjectBoardGroomingLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_LABEL_LENGTH),
);
const ProjectBoardGroomingTimestamp = IsoDateTime.check(
  Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_TIMESTAMP_LENGTH),
);

export const ProjectBoardGroomingLabelMatchKind = Schema.Literals(["exact", "fuzzy"]);
export type ProjectBoardGroomingLabelMatchKind = typeof ProjectBoardGroomingLabelMatchKind.Type;

export const ProjectBoardGroomingCategory = Schema.Literals([
  "close_stale_parent",
  "merge_duplicate_label",
  "archive_stale_waiting",
  "reprioritize_stale",
]);
export type ProjectBoardGroomingCategory = typeof ProjectBoardGroomingCategory.Type;

export const ProjectBoardGroomingSummary = Schema.Struct({
  suggestionCount: NonNegativeInt,
  detectedAt: IsoDateTime,
});
export type ProjectBoardGroomingSummary = typeof ProjectBoardGroomingSummary.Type;

export const ProjectBoardGroomingTaskRef = Schema.Struct({
  taskId: ProjectBoardGroomingId,
  seq: PositiveInt,
  title: TrimmedNonEmptyString,
  expectedUpdatedAt: ProjectBoardGroomingTimestamp,
});
export type ProjectBoardGroomingTaskRef = typeof ProjectBoardGroomingTaskRef.Type;

export const ProjectBoardGroomingSuggestion = Schema.Union([
  Schema.Struct({
    id: ProjectBoardGroomingId,
    category: Schema.Literal("close_stale_parent"),
    taskId: ProjectBoardGroomingId,
    taskSeq: PositiveInt,
    taskTitle: TrimmedNonEmptyString,
    currentStatus: ProjectBoardTaskStatus,
    targetStatus: Schema.Literal("completed"),
    completedChildSeqs: Schema.Array(PositiveInt).check(
      Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS),
    ),
    expectedCompletedTaskIds: Schema.Array(ProjectBoardGroomingId).check(
      Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS),
    ),
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
    reason: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    id: ProjectBoardGroomingId,
    category: Schema.Literal("merge_duplicate_label"),
    fromLabel: ProjectBoardGroomingLabel,
    toLabel: ProjectBoardGroomingLabel,
    matchKind: ProjectBoardGroomingLabelMatchKind,
    tasks: Schema.Array(ProjectBoardGroomingTaskRef).check(
      Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS),
    ),
    canonicalUsageCount: PositiveInt,
    reason: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    id: ProjectBoardGroomingId,
    category: Schema.Literal("archive_stale_waiting"),
    taskId: ProjectBoardGroomingId,
    taskSeq: PositiveInt,
    taskTitle: TrimmedNonEmptyString,
    currentStatus: Schema.Literal("waiting"),
    targetStatus: Schema.Literal("canceled"),
    staleDays: NonNegativeInt,
    isDreamProposed: Schema.Boolean,
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
    reason: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    id: ProjectBoardGroomingId,
    category: Schema.Literal("reprioritize_stale"),
    taskId: ProjectBoardGroomingId,
    taskSeq: PositiveInt,
    taskTitle: TrimmedNonEmptyString,
    currentStatus: ProjectBoardTaskStatus,
    fromPriority: ProjectBoardTaskPriority,
    toPriority: ProjectBoardTaskPriority,
    staleDays: NonNegativeInt,
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
    reason: TrimmedNonEmptyString,
  }),
]);
export type ProjectBoardGroomingSuggestion = typeof ProjectBoardGroomingSuggestion.Type;

export const ProjectBoardGroomingReport = Schema.Struct({
  projectId: ProjectId,
  detectedAt: IsoDateTime,
  suggestionCount: NonNegativeInt,
  suggestions: Schema.Array(ProjectBoardGroomingSuggestion),
});
export type ProjectBoardGroomingReport = typeof ProjectBoardGroomingReport.Type;

export const ProjectBoardGroomingAction = Schema.Union([
  Schema.Struct({
    suggestionId: ProjectBoardGroomingId,
    category: Schema.Literal("close_stale_parent"),
    taskId: ProjectBoardGroomingId,
    expectedStatus: ProjectBoardTaskStatus,
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
    expectedCompletedTaskIds: Schema.Array(ProjectBoardGroomingId).check(
      Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS),
    ),
  }),
  Schema.Struct({
    suggestionId: ProjectBoardGroomingId,
    category: Schema.Literal("merge_duplicate_label"),
    fromLabel: ProjectBoardGroomingLabel,
    toLabel: ProjectBoardGroomingLabel,
    tasks: Schema.Array(
      Schema.Struct({
        taskId: ProjectBoardGroomingId,
        expectedUpdatedAt: ProjectBoardGroomingTimestamp,
      }),
    ).check(Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_NESTED_ITEMS)),
  }),
  Schema.Struct({
    suggestionId: ProjectBoardGroomingId,
    category: Schema.Literal("archive_stale_waiting"),
    taskId: ProjectBoardGroomingId,
    targetStatus: Schema.Literal("canceled"),
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
  }),
  Schema.Struct({
    suggestionId: ProjectBoardGroomingId,
    category: Schema.Literal("reprioritize_stale"),
    taskId: ProjectBoardGroomingId,
    expectedStatus: ProjectBoardTaskStatus,
    expectedPriority: ProjectBoardTaskPriority,
    toPriority: ProjectBoardTaskPriority,
    expectedUpdatedAt: ProjectBoardGroomingTimestamp,
  }),
]);
export type ProjectBoardGroomingAction = typeof ProjectBoardGroomingAction.Type;

export const ProjectHubBoardGroomPreviewInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubBoardGroomPreviewInput = typeof ProjectHubBoardGroomPreviewInput.Type;

export const ProjectHubBoardGroomApplyInput = Schema.Struct({
  projectId: ProjectId,
  actions: Schema.Array(ProjectBoardGroomingAction).check(
    Schema.isMaxLength(PROJECT_BOARD_GROOMING_MAX_ACTIONS),
  ),
});
export type ProjectHubBoardGroomApplyInput = typeof ProjectHubBoardGroomApplyInput.Type;

export const ProjectBoardGroomingSkippedItem = Schema.Struct({
  suggestionId: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type ProjectBoardGroomingSkippedItem = typeof ProjectBoardGroomingSkippedItem.Type;

export const ProjectHubBoardGroomApplyResult = Schema.Struct({
  appliedCount: NonNegativeInt,
  skippedCount: NonNegativeInt,
  appliedSuggestionIds: Schema.Array(TrimmedNonEmptyString),
  skipped: Schema.Array(ProjectBoardGroomingSkippedItem),
  updatedTaskIds: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectHubBoardGroomApplyResult = typeof ProjectHubBoardGroomApplyResult.Type;

export function boardGroomingSuggestionToAction(
  suggestion: ProjectBoardGroomingSuggestion,
): ProjectBoardGroomingAction {
  switch (suggestion.category) {
    case "close_stale_parent":
      return {
        suggestionId: suggestion.id,
        category: "close_stale_parent",
        taskId: suggestion.taskId,
        expectedStatus: suggestion.currentStatus,
        expectedUpdatedAt: suggestion.expectedUpdatedAt,
        expectedCompletedTaskIds: suggestion.expectedCompletedTaskIds,
      };
    case "merge_duplicate_label":
      return {
        suggestionId: suggestion.id,
        category: "merge_duplicate_label",
        fromLabel: suggestion.fromLabel,
        toLabel: suggestion.toLabel,
        tasks: suggestion.tasks.map((task) => ({
          taskId: task.taskId,
          expectedUpdatedAt: task.expectedUpdatedAt,
        })),
      };
    case "archive_stale_waiting":
      return {
        suggestionId: suggestion.id,
        category: "archive_stale_waiting",
        taskId: suggestion.taskId,
        targetStatus: suggestion.targetStatus,
        expectedUpdatedAt: suggestion.expectedUpdatedAt,
      };
    case "reprioritize_stale":
      return {
        suggestionId: suggestion.id,
        category: "reprioritize_stale",
        taskId: suggestion.taskId,
        expectedStatus: suggestion.currentStatus,
        expectedPriority: suggestion.fromPriority,
        toPriority: suggestion.toPriority,
        expectedUpdatedAt: suggestion.expectedUpdatedAt,
      };
  }
}

export const ProjectInboxEventKind = Schema.Literals([
  "user_message",
  "thread_completed",
  "thread_failed",
  "thread_awaiting_input",
  "task_ready",
  "task_completed",
  "task_failed",
  "task_blocked",
  "lease_expired",
  "board_mention",
  "board_comment",
  "timer_fired",
  "artifact_published",
  "pr_status_changed",
  "webhook_received",
  "dream_completed",
  "cross_project_message",
  "manual_wake",
]);
export type ProjectInboxEventKind = typeof ProjectInboxEventKind.Type;

export const ProjectInboxEventSourceType = Schema.Literals([
  "user",
  "thread",
  "board",
  "timer",
  "webhook",
  "system",
]);
export type ProjectInboxEventSourceType = typeof ProjectInboxEventSourceType.Type;

export const ProjectInboxEventStatus = Schema.Literals([
  "pending",
  "processing",
  "completed",
  "failed",
  "superseded",
]);
export type ProjectInboxEventStatus = typeof ProjectInboxEventStatus.Type;

export const ProjectInboxEvent = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  kind: ProjectInboxEventKind,
  sourceType: ProjectInboxEventSourceType,
  sourceId: Schema.NullOr(Schema.String),
  dedupeKey: Schema.NullOr(Schema.String),
  priority: NonNegativeInt,
  payload: Schema.Json,
  status: ProjectInboxEventStatus,
  coalescedIntoBatchId: Schema.NullOr(Schema.String),
  coordinatorRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
  processedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectInboxEvent = typeof ProjectInboxEvent.Type;

export const ProjectHubTimerKind = Schema.Literals(["followup", "interval", "fixed_time", "dream"]);
export type ProjectHubTimerKind = typeof ProjectHubTimerKind.Type;

export const ProjectHubTimerSchedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("once"),
    runAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("interval"),
    everyMs: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("fixed_time"),
    timeOfDay: TrimmedNonEmptyString,
    weekdays: Schema.optional(Schema.Array(Schema.Int)),
    /** Zone for timeOfDay/weekdays; defaults to the Hub's Quiet Hours timezone, then the host's. */
    timezone: Schema.optional(ProjectHubIanaTimezone),
  }),
]);
export type ProjectHubTimerSchedule = typeof ProjectHubTimerSchedule.Type;

export const ProjectHubTimer = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  kind: ProjectHubTimerKind,
  title: TrimmedNonEmptyString,
  promptHint: Schema.String,
  schedule: ProjectHubTimerSchedule,
  cancelOnEventKey: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  nextFireAt: Schema.NullOr(IsoDateTime),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  createdByThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectHubTimer = typeof ProjectHubTimer.Type;

export type ProjectHubTimerStatus = "active" | "paused" | "fired" | "canceled";

export const isRecurringProjectHubTimer = (timer: Pick<ProjectHubTimer, "schedule">): boolean =>
  timer.schedule.type !== "once";

export const projectHubTimerStatus = (
  timer: Pick<ProjectHubTimer, "enabled" | "schedule" | "lastFiredAt">,
): ProjectHubTimerStatus => {
  if (timer.enabled) return "active";
  if (timer.schedule.type !== "once") return "paused";
  if (timer.lastFiredAt === null) return "canceled";
  // Pre-upgrade rows converted from recurring to once before cancellation can retain an earlier recurring tick.
  const lastFiredMs = Date.parse(timer.lastFiredAt);
  const runAtMs = Date.parse(timer.schedule.runAt);
  if (Number.isFinite(lastFiredMs) && Number.isFinite(runAtMs) && lastFiredMs < runAtMs) {
    return "canceled";
  }
  return "fired";
};

export const PROJECT_HUB_NIGHTLY_DREAM_TIME = "03:00";

export const ProjectOutboxLevel = Schema.Literals(["silent", "digest", "attention", "urgent"]);
export type ProjectOutboxLevel = typeof ProjectOutboxLevel.Type;

export const ProjectOutboxStatus = Schema.Literals([
  "pending",
  "delivered",
  "read",
  "dismissed",
  "suppressed",
]);
export type ProjectOutboxStatus = typeof ProjectOutboxStatus.Type;

export const ProjectOutboxAnswerChannel = Schema.Literals(["push_button", "in_app", "slack"]);
export type ProjectOutboxAnswerChannel = typeof ProjectOutboxAnswerChannel.Type;

export const MIN_PROJECT_OUTBOX_OPTIONS = 2;
export const MAX_PROJECT_OUTBOX_OPTIONS = 6;
/** Reserved optionId used when the user sends a free-form "Other" reply to an Outbox question. */
export const PROJECT_OUTBOX_OTHER_OPTION_ID = "__other__";
export const MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS = 2000;

export const ProjectOutboxOption = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  recommended: Schema.optional(Schema.Boolean),
});
export type ProjectOutboxOption = typeof ProjectOutboxOption.Type;

export const ProjectOutboxAnswerActorRole = Schema.Literals(["owner", "maintainer", "operator"]);
export type ProjectOutboxAnswerActorRole = typeof ProjectOutboxAnswerActorRole.Type;

export const ProjectOutboxAnswerActor = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  subject: TrimmedNonEmptyString,
  method: TrimmedNonEmptyString,
  role: ProjectOutboxAnswerActorRole,
});
export type ProjectOutboxAnswerActor = typeof ProjectOutboxAnswerActor.Type;

export const PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER = "devops-loops" as const;
export const PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID = "approve_maintainer_review" as const;
export const PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID = "reject_maintainer_review" as const;

export function isProjectHubMaintainerReviewOutboxMessageId(messageId: string): boolean {
  return messageId.startsWith(`system:${PROJECT_HUB_DEVOPS_OUTBOX_PRODUCER}:`);
}

export function isProjectHubMaintainerReviewOutboxMessage(message: {
  readonly id: string;
  readonly dedupeKey?: string | null | undefined;
  readonly options?: ReadonlyArray<{ readonly id: string }> | undefined;
}): boolean {
  if (isProjectHubMaintainerReviewOutboxMessageId(message.id)) {
    if (message.dedupeKey?.includes(":maintainer-review:")) return true;
    if (
      message.options?.some(
        (option) =>
          option.id === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
          option.id === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
      )
    ) {
      return true;
    }
    return message.id.includes(":maintainer-review:");
  }
  return (
    message.options?.some(
      (option) =>
        option.id === PROJECT_HUB_MAINTAINER_REVIEW_APPROVE_OPTION_ID ||
        option.id === PROJECT_HUB_MAINTAINER_REVIEW_REJECT_OPTION_ID,
    ) === true
  );
}

export function isAuthorizedProjectHubMaintainerActor(
  actor: ProjectOutboxAnswerActor | null | undefined,
): actor is ProjectOutboxAnswerActor {
  if (actor === null || actor === undefined) return false;
  if (actor.role !== "owner" && actor.role !== "maintainer") return false;
  if (actor.subject === "mcp-client") return false;
  return (
    actor.sessionId.trim().length > 0 &&
    actor.subject.trim().length > 0 &&
    actor.method.trim().length > 0
  );
}

export const ProjectOutboxAnswer = Schema.Struct({
  optionId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  answeredAt: IsoDateTime,
  isCustom: Schema.optional(Schema.Boolean),
  answeredBy: Schema.optional(ProjectOutboxAnswerActor),
});
export type ProjectOutboxAnswer = typeof ProjectOutboxAnswer.Type;

export const ProjectOutboxMessage = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  level: ProjectOutboxLevel,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  dedupeKey: Schema.NullOr(Schema.String),
  sourceRunId: Schema.NullOr(RunId),
  replyToInboxEventId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  relatedTaskId: Schema.NullOr(Schema.String),
  relatedArtifactId: Schema.NullOr(Schema.String),
  status: ProjectOutboxStatus,
  deliverAfter: Schema.optional(Schema.NullOr(IsoDateTime)),
  digestBatchId: Schema.optional(Schema.NullOr(Schema.String)),
  /** One-tap choices for a question; absent on plain notifications. */
  options: Schema.optional(Schema.Array(ProjectOutboxOption)),
  answer: Schema.optional(Schema.NullOr(ProjectOutboxAnswer)),
  /** Monotonic per-message answer revision (0 when unanswered); absent on older servers. */
  answerRevision: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
  readAt: Schema.NullOr(IsoDateTime),
});
export type ProjectOutboxMessage = typeof ProjectOutboxMessage.Type;

export const ProjectDreamRunStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  // The worker stopped before dream_finish; its edits are kept and can be reverted.
  "partial",
  "failed",
  "reverted",
]);
export type ProjectDreamRunStatus = typeof ProjectDreamRunStatus.Type;

export const ProjectDreamTrigger = Schema.Literals(["manual", "idle", "scheduled"]);
export type ProjectDreamTrigger = typeof ProjectDreamTrigger.Type;

export const ProjectDreamRunRevision = Schema.Struct({
  relPath: TrimmedNonEmptyString,
  revisionId: TrimmedNonEmptyString,
  beforeRevision: Schema.NullOr(PositiveInt),
  beforeRevisionId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  beforeSha256: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  beforeSummary: Schema.optional(Schema.NullOr(Schema.String)),
  beforePinned: Schema.optional(Schema.NullOr(Schema.Boolean)),
  afterRevision: PositiveInt,
});
export type ProjectDreamRunRevision = typeof ProjectDreamRunRevision.Type;

export const ProjectDreamErrorCategory = Schema.Literals([
  "auth",
  "schema",
  "timeout",
  "rate_limit",
  "model_unavailable",
  "provider_unavailable",
  "network",
  "write_conflict",
  "validation",
  "interrupted",
  "unknown",
]);
export type ProjectDreamErrorCategory = typeof ProjectDreamErrorCategory.Type;

export const ProjectDreamErrorDiagnostic = Schema.Struct({
  provider: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  stage: TrimmedNonEmptyString,
  category: ProjectDreamErrorCategory,
  hint: TrimmedNonEmptyString,
});
export type ProjectDreamErrorDiagnostic = typeof ProjectDreamErrorDiagnostic.Type;

export const ProjectDreamCodeDriftFinding = Schema.Struct({
  citedPath: TrimmedNonEmptyString,
  memoryRelPaths: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectDreamCodeDriftFinding = typeof ProjectDreamCodeDriftFinding.Type;

export const ProjectDreamRunDiagnostics = Schema.Struct({
  codeDriftCount: NonNegativeInt,
  codeDriftPaths: Schema.Array(TrimmedNonEmptyString),
  weeklyRollupPaths: Schema.Array(TrimmedNonEmptyString),
  proposedTaskCount: NonNegativeInt,
  preservedOpenUserRequests: Schema.Boolean,
  briefOutboxMessageId: Schema.NullOr(TrimmedNonEmptyString),
  error: Schema.NullOr(ProjectDreamErrorDiagnostic),
  // Inputs the run left unread; the next run reads them first.
  remainingInputCount: Schema.optional(NonNegativeInt),
  // Open requests older than 30 days, listed for the user as "still wanted?".
  staleRequestIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  // Set when MEMORY.md ended the run over its index budget.
  memoryIndexBytes: Schema.optional(NonNegativeInt),
  // Passive read-only Board rot count observed during the dream run; absent on older servers.
  boardRotCount: Schema.optional(NonNegativeInt),
  boardGroomingSummary: Schema.optional(ProjectBoardGroomingSummary),
  // Continuation chain metadata persisted durably when a wake spans multiple passes.
  chainRootRunId: Schema.optional(TrimmedNonEmptyString),
  continuationPass: Schema.optional(NonNegativeInt),
  queuedContinuationRunId: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectDreamRunDiagnostics = typeof ProjectDreamRunDiagnostics.Type;

export const ProjectDreamRun = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: ProjectId,
  trigger: ProjectDreamTrigger,
  status: ProjectDreamRunStatus,
  modelSelection: Schema.NullOr(ModelSelection),
  // The worker thread running the dream; absent for deterministic runs and older servers.
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  summary: Schema.String,
  changedPaths: Schema.Array(TrimmedNonEmptyString),
  revisionIds: Schema.Array(TrimmedNonEmptyString),
  revisions: Schema.Array(ProjectDreamRunRevision),
  errorMessage: Schema.NullOr(Schema.String),
  // Servers predating T-306 omit diagnostics; keep optional for wire compatibility.
  diagnostics: Schema.optional(ProjectDreamRunDiagnostics),
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  revertedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectDreamRun = typeof ProjectDreamRun.Type;

export const ProjectInboxStatusCounts = Schema.Struct({
  pending: NonNegativeInt,
  processing: NonNegativeInt,
  completed: NonNegativeInt,
  failed: NonNegativeInt,
  superseded: NonNegativeInt,
});
export type ProjectInboxStatusCounts = typeof ProjectInboxStatusCounts.Type;

export const DEFAULT_PROJECT_INBOX_STATUS_COUNTS: ProjectInboxStatusCounts = {
  pending: 0,
  processing: 0,
  completed: 0,
  failed: 0,
  superseded: 0,
};

export const ProjectOutboxCounts = Schema.Struct({
  total: NonNegativeInt,
  unread: NonNegativeInt,
  urgentUnread: NonNegativeInt,
  pending: NonNegativeInt,
  delivered: NonNegativeInt,
  read: NonNegativeInt,
  dismissed: NonNegativeInt,
  suppressed: NonNegativeInt,
});
export type ProjectOutboxCounts = typeof ProjectOutboxCounts.Type;

export const DEFAULT_PROJECT_OUTBOX_COUNTS: ProjectOutboxCounts = {
  total: 0,
  unread: 0,
  urgentUnread: 0,
  pending: 0,
  delivered: 0,
  read: 0,
  dismissed: 0,
  suppressed: 0,
};

export const ProjectHubCircuitBreakerTripReason = Schema.Literals([
  "hourly_budget",
  "tight_loop",
  "consecutive_failures",
]);
export type ProjectHubCircuitBreakerTripReason = typeof ProjectHubCircuitBreakerTripReason.Type;

export const ProjectHubCircuitBreakerState = Schema.Struct({
  wakesInWindow: NonNegativeInt,
  maxWakesPerHour: PositiveInt,
  tripped: Schema.Boolean,
  cooldownUntil: Schema.NullOr(IsoDateTime),
  // Servers predating T-305 omit tight-loop guard fields; keep optional for wire compatibility.
  tripReason: Schema.optional(Schema.NullOr(ProjectHubCircuitBreakerTripReason)),
  consecutiveFailures: Schema.optional(NonNegativeInt),
  rapidWakesInWindow: Schema.optional(NonNegativeInt),
});
export type ProjectHubCircuitBreakerState = typeof ProjectHubCircuitBreakerState.Type;

export const DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE: ProjectHubCircuitBreakerState = {
  wakesInWindow: 0,
  maxWakesPerHour: DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  tripped: false,
  cooldownUntil: null,
  tripReason: null,
  consecutiveFailures: 0,
  rapidWakesInWindow: 0,
};

export const ProjectHubCoordinatorSessionState = Schema.Struct({
  activeModel: Schema.NullOr(ModelSelection),
  fallbackFor: Schema.NullOr(ModelSelection),
  fallbackPending: Schema.optional(Schema.Boolean),
});
export type ProjectHubCoordinatorSessionState = typeof ProjectHubCoordinatorSessionState.Type;

export const PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_LIMIT = 50;
export const PROJECT_HUB_REMOTE_THREADS_SNAPSHOT_MAX_BYTES = 8_192;
export const MAX_REMOTE_THREAD_ROUTING_ID_CHARS = 512;
export const MAX_REMOTE_THREAD_LABEL_CHARS = 120;
export const MAX_REMOTE_THREAD_TITLE_CHARS = 200;
export const MAX_REMOTE_THREAD_ERROR_CHARS = 300;

const REMOTE_THREAD_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

export function isValidRemoteThreadRoutingId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_REMOTE_THREAD_ROUTING_ID_CHARS &&
    !REMOTE_THREAD_CONTROL_CHAR_REGEX.test(value)
  );
}

const isSafeRemoteThreadRoutingId = Schema.makeFilter(isValidRemoteThreadRoutingId, {
  expected: `a routing identifier of 1-${MAX_REMOTE_THREAD_ROUTING_ID_CHARS} characters without ASCII control characters`,
});

const SafeRemoteEnvironmentId = EnvironmentId.check(isSafeRemoteThreadRoutingId);
const SafeRemoteThreadId = ThreadId.check(isSafeRemoteThreadRoutingId);
const SafeRemoteProjectId = ProjectId.check(isSafeRemoteThreadRoutingId);

export const ProjectHubRemoteThreadSourceKind = Schema.Literals([
  "delegate_task",
  "thread_launch",
  "board_claim",
  "human_launch",
]);
export type ProjectHubRemoteThreadSourceKind = typeof ProjectHubRemoteThreadSourceKind.Type;

export const ProjectHubRemoteThreadStatus = Schema.Literals([
  "working",
  "waiting",
  "idle",
  "completed",
  "failed",
  "cancelled",
  "settled",
]);
export type ProjectHubRemoteThreadStatus = typeof ProjectHubRemoteThreadStatus.Type;

export const ProjectHubRemoteThread = Schema.Struct({
  projectId: ProjectId,
  remoteEnvironmentId: EnvironmentId,
  remoteThreadId: ThreadId,
  remoteProjectId: Schema.NullOr(ProjectId),
  remoteEnvironmentLabel: Schema.String,
  title: Schema.String,
  sourceKind: ProjectHubRemoteThreadSourceKind,
  sourceThreadId: Schema.NullOr(ThreadId),
  delegatedTaskId: Schema.NullOr(Schema.String),
  boardTaskId: Schema.NullOr(Schema.String),
  lastStatus: ProjectHubRemoteThreadStatus,
  lastError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  settledAt: Schema.NullOr(IsoDateTime),
});
export type ProjectHubRemoteThread = typeof ProjectHubRemoteThread.Type;

export const ProjectHubRegisterRemoteThreadInput = Schema.Struct({
  projectId: ProjectId,
  remoteEnvironmentId: SafeRemoteEnvironmentId,
  remoteThreadId: SafeRemoteThreadId,
  remoteProjectId: Schema.optional(Schema.NullOr(SafeRemoteProjectId)),
  remoteEnvironmentLabel: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_REMOTE_THREAD_LABEL_CHARS)),
  ),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_REMOTE_THREAD_TITLE_CHARS))),
});
export type ProjectHubRegisterRemoteThreadInput = typeof ProjectHubRegisterRemoteThreadInput.Type;

export const ProjectHubSettleRemoteThreadInput = Schema.Struct({
  projectId: ProjectId,
  remoteEnvironmentId: SafeRemoteEnvironmentId,
  remoteThreadId: SafeRemoteThreadId,
  settled: Schema.Boolean,
});
export type ProjectHubSettleRemoteThreadInput = typeof ProjectHubSettleRemoteThreadInput.Type;

export const ProjectHubSnapshot = Schema.Struct({
  projectId: ProjectId,
  config: Schema.NullOr(ProjectHubConfig),
  // Active Coordinator session/fallback state; absent on older servers or disabled Hubs.
  coordinatorSession: Schema.optional(ProjectHubCoordinatorSessionState),
  channels: Schema.Array(ProjectBoardChannel),
  tasks: Schema.Array(ProjectBoardTask),
  recentPosts: Schema.Array(ProjectBoardPost),
  // Servers predating T-94 omit post/outbox totals and cursors; clients fall back to snapshot slices.
  recentPostsTotalCount: Schema.optional(NonNegativeInt),
  recentPostsNextCursor: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  memoryFiles: Schema.Array(ProjectMemoryFileMeta),
  // Servers predating Move 2 omit provisionalHabits; clients treat absent as empty.
  provisionalHabits: Schema.optional(Schema.Array(ProjectProvisionalHabit)),
  artifacts: Schema.Array(ProjectArtifactMeta),
  timers: Schema.Array(ProjectHubTimer),
  // The timer behind Dreaming's nightly dream; null until Dreaming first turns on, absent on older servers.
  nightlyDreamTimerId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  outbox: Schema.Array(ProjectOutboxMessage),
  outboxCounts: Schema.optional(ProjectOutboxCounts),
  recentInbox: Schema.Array(ProjectInboxEvent),
  // Servers predating T-104 R1 omit inboxCounts in snapshots; clients fall back to recentInbox counts.
  inboxCounts: Schema.optional(ProjectInboxStatusCounts),
  // Servers predating T-101 omit recentDreamRuns in snapshots; decode with [].
  recentDreamRuns: Schema.Array(ProjectDreamRun).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as const)),
  ),
  // Servers predating T-104 omit circuitBreaker in snapshots; decode with defaults.
  circuitBreaker: ProjectHubCircuitBreakerState.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE)),
  ),
  // Resolved server/host IANA timezone so remote clients evaluate Quiet Hours 1:1 with the server.
  serverTimeZone: Schema.optional(ProjectHubIanaTimezone),
  // True when outbox answers honor `expectedRevision`; older hosts drop it and overwrite.
  guardsOutboxAnswerRevision: Schema.optional(Schema.Boolean),
  // True when outbox answers accept free-form "Other" customText replies; older hosts reject them.
  supportsOutboxCustomAnswer: Schema.optional(Schema.Boolean),
  // True when optionless outbox messages accept free-form inline replies; older hosts reject them.
  supportsOutboxOptionlessReply: Schema.optional(Schema.Boolean),
  // True when the host supports `projectHub.grantReviewRound`; older hosts omit it.
  supportsReviewRoundGrant: Schema.optional(Schema.Boolean),
  // Tracked threads spawned on linked remote environments; absent on older hosts.
  remoteThreads: Schema.optional(Schema.Array(ProjectHubRemoteThread)),
  // True when the host supports remote Hub thread tracking (`registerRemoteThread` / `settleRemoteThread`).
  supportsRemoteThreads: Schema.optional(Schema.Boolean),
  // Passive read-only Board grooming suggestion count; absent on older servers.
  boardGroomingSummary: Schema.optional(ProjectBoardGroomingSummary),
  revision: NonNegativeInt,
});
export type ProjectHubSnapshot = typeof ProjectHubSnapshot.Type;

export const ProjectHubSubscribeInput = Schema.Struct({
  projectId: ProjectId,
  includeCrossProjectEvents: Schema.optional(Schema.Boolean),
  includeAwaitingInputEvents: Schema.optional(Schema.Boolean),
});
export type ProjectHubSubscribeInput = typeof ProjectHubSubscribeInput.Type;

export const ProjectHubSummariesSubscribeInput = Schema.Struct({});
export type ProjectHubSummariesSubscribeInput = typeof ProjectHubSummariesSubscribeInput.Type;

export const ProjectHubSummariesSnapshot = Schema.Struct({
  summaries: Schema.Array(ProjectHubSummary),
});
export type ProjectHubSummariesSnapshot = typeof ProjectHubSummariesSnapshot.Type;

export const ProjectHubEnableInput = Schema.Struct({
  projectId: ProjectId,
  goal: Schema.optional(Schema.String),
  coordinatorModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  workerModelPreferences: Schema.optional(ProjectHubWorkerModelPreferencesPatch),
  dreamConfig: Schema.optional(ProjectHubDreamConfigPatch),
  allowCrossProjectMessages: Schema.optional(Schema.Boolean),
  maxWakesPerHour: Schema.optional(ProjectHubMaxWakesPerHour),
  prStackCli: Schema.optional(ProjectHubPrStackCli),
  createCoordinatorThread: Schema.optional(Schema.Boolean),
  // Required to re-enable a handed-off Hub; must equal its tombstone's movedTo.
  confirmMovedTo: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectHubEnableInput = typeof ProjectHubEnableInput.Type;

export const ProjectHubDisableInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubDisableInput = typeof ProjectHubDisableInput.Type;

export const ProjectHubUpdateConfigInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.optional(Schema.Boolean),
  goal: Schema.optional(Schema.String),
  coordinatorThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  coordinatorModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  workerModelPreferences: Schema.optional(ProjectHubWorkerModelPreferencesPatch),
  attentionPolicy: Schema.optional(ProjectHubAttentionPolicyPatch),
  dreamConfig: Schema.optional(ProjectHubDreamConfigPatch),
  /** HH:MM, 24-hour, for the nightly dream; the timer keeps its own timezone if it has one. */
  nightlyDreamTime: Schema.optional(TrimmedNonEmptyString),
  rotationConfig: Schema.optional(ProjectHubRotationConfig),
  voiceAutoRun: Schema.optionalKey(Schema.Boolean),
  voiceCallMinutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  voiceCallUsd: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  reviewPolicy: Schema.optional(ProjectHubReviewPolicyPatch),
  allowCrossProjectMessages: Schema.optional(Schema.Boolean),
  maxWakesPerHour: Schema.optional(ProjectHubMaxWakesPerHour),
  prStackCli: Schema.optional(ProjectHubPrStackCli),
  inboxCoalesceMs: Schema.optional(NonNegativeInt),
  confirmMovedTo: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectHubUpdateConfigInput = typeof ProjectHubUpdateConfigInput.Type;

export const ProjectHubDirectoryEntry = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.NullOr(Schema.String),
  goal: Schema.String,
  coordinatorThreadId: Schema.NullOr(ThreadId),
  channels: Schema.Array(TrimmedNonEmptyString),
  allowCrossProjectMessages: Schema.Boolean,
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.String),
});
export type ProjectHubDirectoryEntry = typeof ProjectHubDirectoryEntry.Type;

export const ProjectHubBootstrapArtifactInput = Schema.Struct({
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: Schema.optional(ProjectArtifactKind),
  content: Schema.String,
  summary: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  pinned: Schema.optional(Schema.Boolean),
});
export type ProjectHubBootstrapArtifactInput = typeof ProjectHubBootstrapArtifactInput.Type;

export const ProjectHubBootstrapTaskInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  channelName: Schema.optional(TrimmedNonEmptyString),
  priority: Schema.optional(NonNegativeInt),
  labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ProjectHubBootstrapTaskInput = typeof ProjectHubBootstrapTaskInput.Type;

export const ProjectHubBootstrapResult = Schema.Struct({
  config: ProjectHubConfig,
  seededMemoryPaths: Schema.Array(TrimmedNonEmptyString),
  publishedArtifacts: Schema.Array(ProjectArtifactMeta),
  createdTasks: Schema.Array(ProjectBoardTask),
  handoffEvent: Schema.NullOr(ProjectInboxEvent),
  /** Every channel the new Hub has. Optional: older linked servers do not send it. */
  channels: Schema.optional(Schema.Array(ProjectBoardChannel)),
});
export type ProjectHubBootstrapResult = typeof ProjectHubBootstrapResult.Type;

export const ProjectHubCrossProjectMessageResult = Schema.Struct({
  targetProjectId: ProjectId,
  post: Schema.NullOr(ProjectBoardPost),
  inboxEvent: Schema.NullOr(ProjectInboxEvent),
  deduplicated: Schema.Boolean,
  hopCount: PositiveInt,
});
export type ProjectHubCrossProjectMessageResult = typeof ProjectHubCrossProjectMessageResult.Type;

export const ProjectHubWakeInput = Schema.Struct({
  projectId: ProjectId,
  reason: Schema.optional(Schema.String),
});
export type ProjectHubWakeInput = typeof ProjectHubWakeInput.Type;

export const ProjectHubResetCircuitBreakerInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubResetCircuitBreakerInput = typeof ProjectHubResetCircuitBreakerInput.Type;

export const ProjectHubResetCircuitBreakerResult = Schema.Struct({
  circuitBreaker: ProjectHubCircuitBreakerState,
  resumedDrain: Schema.Boolean,
});
export type ProjectHubResetCircuitBreakerResult = typeof ProjectHubResetCircuitBreakerResult.Type;

export const ProjectHubGrantReviewRoundInput = Schema.Struct({
  projectId: ProjectId,
  taskId: Schema.optional(TrimmedNonEmptyString),
  scopeKey: Schema.optional(TrimmedNonEmptyString),
  rounds: Schema.optional(ProjectHubReviewGrantRounds),
}).check(
  Schema.makeFilter((input) => input.taskId !== undefined || input.scopeKey !== undefined, {
    expected: "either taskId or scopeKey",
  }),
);
export type ProjectHubGrantReviewRoundInput = typeof ProjectHubGrantReviewRoundInput.Type;

export const ProjectHubGrantReviewRoundResult = Schema.Struct({
  scopeKey: TrimmedNonEmptyString,
  dispatchedCount: NonNegativeInt,
  bonusRounds: NonNegativeInt,
  effectiveCap: PositiveInt,
});
export type ProjectHubGrantReviewRoundResult = typeof ProjectHubGrantReviewRoundResult.Type;

export const ProjectHubRotateCoordinatorInput = Schema.Struct({
  projectId: ProjectId,
  reason: Schema.optional(Schema.String),
});
export type ProjectHubRotateCoordinatorInput = typeof ProjectHubRotateCoordinatorInput.Type;

export const ProjectHubRotateCoordinatorResult = Schema.Struct({
  rotated: Schema.Boolean,
  deferred: Schema.Boolean,
  reason: Schema.String,
  checkpointRelPath: Schema.NullOr(TrimmedNonEmptyString),
  runId: Schema.NullOr(RunId),
  rotationCount: NonNegativeInt,
  lastRotatedAt: Schema.NullOr(IsoDateTime),
  pendingInboxCount: NonNegativeInt,
});
export type ProjectHubRotateCoordinatorResult = typeof ProjectHubRotateCoordinatorResult.Type;

export const ProjectHubMemoryReadInput = Schema.Struct({
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
});
export type ProjectHubMemoryReadInput = typeof ProjectHubMemoryReadInput.Type;

export const ProjectHubMemoryWriteInput = Schema.Struct({
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
  content: Schema.String,
  summary: Schema.optional(Schema.String),
  pinned: Schema.optional(Schema.Boolean),
  expectedRevision: Schema.optional(NonNegativeInt),
  reason: Schema.optional(Schema.String),
});
export type ProjectHubMemoryWriteInput = typeof ProjectHubMemoryWriteInput.Type;

export const ProjectHubMemoryHistoryInput = Schema.Struct({
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
  limit: Schema.optional(PositiveInt),
});
export type ProjectHubMemoryHistoryInput = typeof ProjectHubMemoryHistoryInput.Type;

export const ProjectHubMemoryHistoryResult = Schema.Struct({
  revisions: Schema.Array(ProjectMemoryRevision),
});
export type ProjectHubMemoryHistoryResult = typeof ProjectHubMemoryHistoryResult.Type;

export const ProjectHubMemoryRevertInput = Schema.Struct({
  projectId: ProjectId,
  relPath: TrimmedNonEmptyString,
  targetRevision: PositiveInt,
  reason: Schema.optional(Schema.String),
});
export type ProjectHubMemoryRevertInput = typeof ProjectHubMemoryRevertInput.Type;

export const ProjectHubMemorySearchInput = Schema.Struct({
  projectId: ProjectId,
  query: TrimmedNonEmptyString,
  limit: Schema.optional(PositiveInt),
});
export type ProjectHubMemorySearchInput = typeof ProjectHubMemorySearchInput.Type;

export const ProjectHubMemorySearchResult = Schema.Struct({
  hits: Schema.Array(ProjectMemorySearchHit),
});
export type ProjectHubMemorySearchResult = typeof ProjectHubMemorySearchResult.Type;

export const ProjectHubProvisionalHabitActionInput = Schema.Struct({
  projectId: ProjectId,
  habitId: TrimmedNonEmptyString,
});
export type ProjectHubProvisionalHabitActionInput =
  typeof ProjectHubProvisionalHabitActionInput.Type;

export const ProjectHubProvisionalHabitPromoteResult = Schema.Struct({
  habit: ProjectProvisionalHabit,
  instructionsFile: ProjectMemoryFile,
});
export type ProjectHubProvisionalHabitPromoteResult =
  typeof ProjectHubProvisionalHabitPromoteResult.Type;

export const ProjectHubProvisionalHabitPruneStaleInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubProvisionalHabitPruneStaleInput =
  typeof ProjectHubProvisionalHabitPruneStaleInput.Type;

export const ProjectHubProvisionalHabitPruneStaleResult = Schema.Struct({
  dismissedCount: NonNegativeInt,
  habits: Schema.Array(ProjectProvisionalHabit),
});
export type ProjectHubProvisionalHabitPruneStaleResult =
  typeof ProjectHubProvisionalHabitPruneStaleResult.Type;

export const ProjectHubArtifactListInput = Schema.Struct({
  projectId: ProjectId,
  includeArchived: Schema.optional(Schema.Boolean),
  archivedOnly: Schema.optional(Schema.Boolean),
  kind: Schema.optional(ProjectArtifactKind),
  tag: Schema.optional(TrimmedNonEmptyString),
  pinnedOnly: Schema.optional(Schema.Boolean),
});
export type ProjectHubArtifactListInput = typeof ProjectHubArtifactListInput.Type;

export const ProjectHubArtifactListResult = Schema.Struct({
  artifacts: Schema.Array(ProjectArtifactMeta),
});
export type ProjectHubArtifactListResult = typeof ProjectHubArtifactListResult.Type;

export const ProjectHubArtifactReadInput = Schema.Struct({
  projectId: ProjectId,
  artifactIdOrSlug: TrimmedNonEmptyString,
  version: Schema.optional(PositiveInt),
  maxBytes: Schema.optional(PositiveInt),
});
export type ProjectHubArtifactReadInput = typeof ProjectHubArtifactReadInput.Type;

export const ProjectHubArtifactBrowserPreviewUrlInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  version: Schema.optional(PositiveInt),
});
export type ProjectHubArtifactBrowserPreviewUrlInput =
  typeof ProjectHubArtifactBrowserPreviewUrlInput.Type;

export const ProjectHubArtifactBrowserPreviewUrlResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type ProjectHubArtifactBrowserPreviewUrlResult =
  typeof ProjectHubArtifactBrowserPreviewUrlResult.Type;

export const ProjectHubArtifactPublishInput = Schema.Struct({
  projectId: ProjectId,
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ProjectArtifactKind,
  mimeType: Schema.optional(TrimmedNonEmptyString),
  summary: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  pinned: Schema.optional(Schema.Boolean),
  content: Schema.String,
  changeNote: Schema.optional(Schema.String),
  sourcePath: Schema.optional(Schema.NullOr(Schema.String)),
  createIfAbsent: Schema.optional(Schema.Boolean),
  expectedVersion: Schema.optional(PositiveInt),
});
export type ProjectHubArtifactPublishInput = typeof ProjectHubArtifactPublishInput.Type;

export const ProjectHubArtifactPinInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  pinned: Schema.Boolean,
});
export type ProjectHubArtifactPinInput = typeof ProjectHubArtifactPinInput.Type;

export const ProjectHubArtifactArchiveInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  archived: Schema.Boolean,
});
export type ProjectHubArtifactArchiveInput = typeof ProjectHubArtifactArchiveInput.Type;

export const ProjectHubArtifactHistoryInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
});
export type ProjectHubArtifactHistoryInput = typeof ProjectHubArtifactHistoryInput.Type;

export const ProjectHubArtifactHistoryResult = Schema.Struct({
  versions: Schema.Array(ProjectArtifactVersion),
});
export type ProjectHubArtifactHistoryResult = typeof ProjectHubArtifactHistoryResult.Type;

export const ProjectHubArtifactListCommentsInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  includeResolved: Schema.optional(Schema.Boolean),
  includeHidden: Schema.optional(Schema.Boolean),
});
export type ProjectHubArtifactListCommentsInput = typeof ProjectHubArtifactListCommentsInput.Type;

export const ProjectHubArtifactListCommentsResult = Schema.Struct({
  comments: Schema.Array(ProjectArtifactCommentThread),
});
export type ProjectHubArtifactListCommentsResult = typeof ProjectHubArtifactListCommentsResult.Type;

export const ProjectHubArtifactCreateCommentInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: TrimmedNonEmptyString,
  artifactVersion: PositiveInt,
  anchorKind: Schema.optional(ProjectArtifactCommentAnchorKind),
  elementSelector: Schema.optional(Schema.String),
  quote: Schema.String,
  prefixContext: Schema.optional(Schema.String),
  suffixContext: Schema.optional(Schema.String),
  startOffset: NonNegativeInt,
  endOffset: NonNegativeInt,
  body: TrimmedNonEmptyString,
  channelName: Schema.optional(TrimmedNonEmptyString),
  mentions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
}).check(
  Schema.makeFilter(isValidArtifactCommentAnchor, { expected: "a valid artifact comment anchor" }),
);
export type ProjectHubArtifactCreateCommentInput = typeof ProjectHubArtifactCreateCommentInput.Type;

export const ProjectHubArtifactReplyCommentInput = Schema.Struct({
  projectId: ProjectId,
  anchorId: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  mentions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Only set true when explicitly replying to a synced shared thread; internal replies never upload. */
  publishToShare: Schema.optional(Schema.Boolean),
});
export type ProjectHubArtifactReplyCommentInput = typeof ProjectHubArtifactReplyCommentInput.Type;

export const ProjectHubArtifactResolveCommentInput = Schema.Struct({
  projectId: ProjectId,
  anchorId: TrimmedNonEmptyString,
  resolved: Schema.Boolean,
});
export type ProjectHubArtifactResolveCommentInput =
  typeof ProjectHubArtifactResolveCommentInput.Type;

export const ProjectHubBoardCreateChannelInput = Schema.Struct({
  projectId: ProjectId,
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
});
export type ProjectHubBoardCreateChannelInput = typeof ProjectHubBoardCreateChannelInput.Type;

export const ProjectHubBoardPostInput = Schema.Struct({
  projectId: ProjectId,
  channelName: Schema.optional(TrimmedNonEmptyString),
  channelId: Schema.optional(TrimmedNonEmptyString),
  taskId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  kind: Schema.optional(ProjectBoardPostKind),
  body: TrimmedNonEmptyString,
  artifactIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  mentions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ProjectHubBoardPostInput = typeof ProjectHubBoardPostInput.Type;

export const ProjectHubBoardListPostsInput = Schema.Struct({
  projectId: ProjectId,
  postId: Schema.optional(TrimmedNonEmptyString),
  channelId: Schema.optional(TrimmedNonEmptyString),
  taskId: Schema.optional(TrimmedNonEmptyString),
  cursor: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt),
});
export type ProjectHubBoardListPostsInput = typeof ProjectHubBoardListPostsInput.Type;

export const ProjectHubBoardListPostsResult = Schema.Struct({
  posts: Schema.Array(ProjectBoardPost),
  // Optional for backwards compatibility with older servers that only return `{ posts }`.
  nextCursor: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  hasMore: Schema.optional(Schema.Boolean),
  totalCount: Schema.optional(NonNegativeInt),
});
export type ProjectHubBoardListPostsResult = typeof ProjectHubBoardListPostsResult.Type;

export const ProjectHubBoardCreateTaskInput = Schema.Struct({
  projectId: ProjectId,
  channelName: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  priority: Schema.optional(NonNegativeInt),
  labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  dependsOn: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  targetEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
});
export type ProjectHubBoardCreateTaskInput = typeof ProjectHubBoardCreateTaskInput.Type;

export const ProjectHubBoardUpdateTaskInput = Schema.Struct({
  projectId: ProjectId,
  taskId: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  status: Schema.optional(ProjectBoardTaskStatus),
  priority: Schema.optional(NonNegativeInt),
  labels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  resultArtifactIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  linkedPrUrl: Schema.optional(Schema.NullOr(Schema.String)),
  linkedBranch: Schema.optional(Schema.NullOr(Schema.String)),
  targetEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  reviewRound: Schema.optional(NonNegativeInt),
});
export type ProjectHubBoardUpdateTaskInput = typeof ProjectHubBoardUpdateTaskInput.Type;

// Landing names the delivery it saw so a stale click cannot land a later, unreviewed delivery.
export const ProjectBoardLandIntent = Schema.Struct({
  deliveryId: TrimmedNonEmptyString,
  headSha: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectBoardLandIntent = typeof ProjectBoardLandIntent.Type;

export const ProjectHubBoardTaskActionInput = Schema.Struct({
  projectId: ProjectId,
  taskId: TrimmedNonEmptyString,
  resultSummary: Schema.optional(Schema.String),
  resultArtifactIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ProjectHubBoardTaskActionInput = typeof ProjectHubBoardTaskActionInput.Type;

export const ProjectHubBoardCompleteTaskInput = Schema.Struct({
  ...ProjectHubBoardTaskActionInput.fields,
  linkedPrUrl: Schema.optional(Schema.NullOr(Schema.String)),
  linkedBranch: Schema.optional(Schema.NullOr(Schema.String)),
  reviewRound: Schema.optional(NonNegativeInt),
  headSha: Schema.optional(TrimmedNonEmptyString),
  deliveryId: Schema.optional(TrimmedNonEmptyString),
  land: Schema.optional(ProjectBoardLandIntent),
});
export type ProjectHubBoardCompleteTaskInput = typeof ProjectHubBoardCompleteTaskInput.Type;

export const ProjectHubTimerCreateInput = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectHubTimerKind,
  title: TrimmedNonEmptyString,
  promptHint: Schema.String,
  schedule: ProjectHubTimerSchedule,
  cancelOnEventKey: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ProjectHubTimerCreateInput = typeof ProjectHubTimerCreateInput.Type;

export const ProjectHubTimerUpdateInput = Schema.Struct({
  projectId: ProjectId,
  timerId: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedNonEmptyString),
  promptHint: Schema.optional(Schema.String),
  schedule: Schema.optional(ProjectHubTimerSchedule),
  cancelOnEventKey: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ProjectHubTimerUpdateInput = typeof ProjectHubTimerUpdateInput.Type;

export const ProjectHubTimerCancelInput = Schema.Struct({
  projectId: ProjectId,
  timerId: TrimmedNonEmptyString,
});
export type ProjectHubTimerCancelInput = typeof ProjectHubTimerCancelInput.Type;

export const ProjectHubTimerResumeInput = Schema.Struct({
  projectId: ProjectId,
  timerId: TrimmedNonEmptyString,
});
export type ProjectHubTimerResumeInput = typeof ProjectHubTimerResumeInput.Type;

export const ProjectHubOutboxListInput = Schema.Struct({
  projectId: ProjectId,
  messageId: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(ProjectOutboxStatus),
  level: Schema.optional(ProjectOutboxLevel),
  unreadOnly: Schema.optional(Schema.Boolean),
  urgentOnly: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt),
});
export type ProjectHubOutboxListInput = typeof ProjectHubOutboxListInput.Type;

export const ProjectHubOutboxListResult = Schema.Struct({
  messages: Schema.Array(ProjectOutboxMessage),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
  hasMore: Schema.Boolean,
  totalCount: NonNegativeInt,
  unreadCount: NonNegativeInt,
  urgentUnreadCount: Schema.optional(NonNegativeInt),
});
export type ProjectHubOutboxListResult = typeof ProjectHubOutboxListResult.Type;

export const ProjectHubOutboxActionInput = Schema.Struct({
  projectId: ProjectId,
  messageId: TrimmedNonEmptyString,
});
export type ProjectHubOutboxActionInput = typeof ProjectHubOutboxActionInput.Type;

export const ProjectHubOutboxMarkAllReadInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubOutboxMarkAllReadInput = typeof ProjectHubOutboxMarkAllReadInput.Type;

export const ProjectHubOutboxMarkAllReadResult = Schema.Struct({
  markedCount: NonNegativeInt,
});
export type ProjectHubOutboxMarkAllReadResult = typeof ProjectHubOutboxMarkAllReadResult.Type;

const homeEncoder = new TextEncoder();
const homeBytes = (limit: number) =>
  Schema.makeFilter((value: unknown) => homeEncoder.encode(JSON.stringify(value)).length <= limit, {
    expected: `at most ${limit} JSON bytes`,
  });
const HomeId = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  homeBytes(256),
  Schema.makeFilter((id) => !/[\u0000\uD800-\uDFFF]/u.test(id)),
);
const isHomeId = Schema.is(HomeId);
const HomeProjectId = Schema.toType(ProjectId).check(Schema.makeFilter(isHomeId));
const HomeTime = IsoDateTime.check(
  Schema.isMaxLength(40),
  Schema.makeFilter((time) => /^\d{4}-\d\d-\d\dT/.test(time) && Number.isFinite(Date.parse(time))),
);
const HomeTitle = Schema.String.check(homeBytes(160));

export const ProjectHubHomeQCursor = Schema.Struct({ createdAt: HomeTime, id: HomeId });
export const ProjectHubHomeTCursor = Schema.Struct({
  priority: ProjectBoardTaskPriority,
  seq: PositiveInt,
});
export const ProjectHubHomeInput = Schema.Unknown.check(homeBytes(8192)).pipe(
  Schema.decodeTo(
    Schema.Struct({
      environmentId: Schema.optionalKey(Schema.Never),
      // Older Home decoders reject inline actions on truncated questions.
      inlineTruncated: Schema.optionalKey(Schema.Boolean),
      hubs: Schema.Array(
        Schema.Struct({
          environmentId: Schema.optionalKey(Schema.Never),
          projectId: HomeProjectId,
          afterQ: Schema.optionalKey(ProjectHubHomeQCursor),
          afterT: Schema.optionalKey(ProjectHubHomeTCursor),
        }),
      ).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(8),
        Schema.makeFilter((hubs) => new Set(hubs.map((h) => h.projectId)).size === hubs.length),
      ),
    }),
  ),
);
export type ProjectHubHomeInput = typeof ProjectHubHomeInput.Type;

export const ProjectHubHomeQuestion = Schema.Struct({
  id: HomeId,
  createdAt: HomeTime,
  level: ProjectOutboxLevel,
  answerRevision: NonNegativeInt,
  title: HomeTitle,
  bodyPreview: Schema.String.check(homeBytes(384)),
  truncated: Schema.Boolean,
  action: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("inline"),
      options: Schema.Array(ProjectOutboxOption).check(
        Schema.isMinLength(MIN_PROJECT_OUTBOX_OPTIONS),
        Schema.isMaxLength(MAX_PROJECT_OUTBOX_OPTIONS),
        Schema.makeFilter((options) => options.every(({ id }) => isHomeId(id))),
      ),
    }),
    Schema.Struct({ kind: Schema.Literal("openHub") }),
  ]),
}).check(homeBytes(4096));
export type ProjectHubHomeQuestion = typeof ProjectHubHomeQuestion.Type;

export const ProjectHubHomeMotion = Schema.Struct({
  id: HomeId,
  seq: PositiveInt,
  title: HomeTitle,
  truncated: Schema.Boolean,
  updatedAt: HomeTime,
  leaseExpiresAt: HomeTime,
}).check(homeBytes(768));

export const ProjectHubHomePage = Schema.Struct({
  asOf: HomeTime,
  hubs: Schema.Array(
    Schema.Struct({
      projectId: HomeProjectId,
      needs: Schema.Array(ProjectHubHomeQuestion).check(Schema.isMaxLength(3)),
      motion: Schema.Array(ProjectHubHomeMotion).check(Schema.isMaxLength(2)),
      nextQ: Schema.NullOr(ProjectHubHomeQCursor),
      nextT: Schema.NullOr(ProjectHubHomeTCursor),
    }).check(homeBytes(7 * 1024)),
  ).check(Schema.isMaxLength(8)),
}).check(homeBytes(64 * 1024));
export type ProjectHubHomePage = typeof ProjectHubHomePage.Type;

export const ProjectHubOutboxAnswerInput = Schema.Struct({
  projectId: ProjectId,
  messageId: TrimmedNonEmptyString,
  optionId: TrimmedNonEmptyString,
  /** Free-form reply text; required when `optionId` is `PROJECT_OUTBOX_OTHER_OPTION_ID`. */
  customText: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS)),
  ),
  /**
   * The answer revision the caller saw (0 when unanswered). A different stored revision fails
   * with a conflict instead of changing someone else's newer answer.
   */
  expectedRevision: Schema.optional(NonNegativeInt),
  /** Where the user tapped their answer (defaults to `in_app` when omitted). */
  answerChannel: Schema.optional(ProjectOutboxAnswerChannel),
});
export type ProjectHubOutboxAnswerInput = typeof ProjectHubOutboxAnswerInput.Type;

export const ProjectHubDreamTriggerInput = Schema.Struct({
  projectId: ProjectId,
  reason: Schema.optional(Schema.String),
});
export type ProjectHubDreamTriggerInput = typeof ProjectHubDreamTriggerInput.Type;

export const ProjectHubDreamListInput = Schema.Struct({
  projectId: ProjectId,
  limit: Schema.optional(PositiveInt),
});
export type ProjectHubDreamListInput = typeof ProjectHubDreamListInput.Type;

export const ProjectHubDreamListResult = Schema.Struct({
  runs: Schema.Array(ProjectDreamRun),
});
export type ProjectHubDreamListResult = typeof ProjectHubDreamListResult.Type;

export const ProjectHubDreamRevertInput = Schema.Struct({
  projectId: ProjectId,
  dreamRunId: TrimmedNonEmptyString,
  reason: Schema.optional(Schema.String),
});
export type ProjectHubDreamRevertInput = typeof ProjectHubDreamRevertInput.Type;

export const ProjectHubCatchUpTaskItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  seq: PositiveInt,
  title: TrimmedNonEmptyString,
  status: ProjectBoardTaskStatus,
  resultSummary: Schema.NullOr(Schema.String),
  linkedPrUrl: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type ProjectHubCatchUpTaskItem = typeof ProjectHubCatchUpTaskItem.Type;

export const ProjectHubCatchUpOutboxItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  level: ProjectOutboxLevel,
  title: TrimmedNonEmptyString,
  body: Schema.String,
  status: ProjectOutboxStatus,
  createdAt: IsoDateTime,
});
export type ProjectHubCatchUpOutboxItem = typeof ProjectHubCatchUpOutboxItem.Type;

export const ProjectHubCatchUpPostItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ProjectBoardPostKind,
  authorLabel: TrimmedNonEmptyString,
  body: Schema.String,
  taskId: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
export type ProjectHubCatchUpPostItem = typeof ProjectHubCatchUpPostItem.Type;

export const ProjectHubCatchUpMergedPrItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  prKey: TrimmedNonEmptyString,
  number: Schema.NullOr(PositiveInt),
  repository: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  baseBranch: Schema.NullOr(Schema.String),
  mergedBy: Schema.NullOr(Schema.String),
  mergedAt: IsoDateTime,
});
export type ProjectHubCatchUpMergedPrItem = typeof ProjectHubCatchUpMergedPrItem.Type;

export const ProjectHubCatchUpBrief = Schema.Struct({
  since: IsoDateTime,
  generatedAt: IsoDateTime,
  triggeredBy: ProjectHubSuppressionReason,
  pausedUntil: IsoDateTime,
  completedTasks: Schema.Array(ProjectHubCatchUpTaskItem),
  completedTasksTotal: NonNegativeInt,
  blockedOrFailedTasks: Schema.Array(ProjectHubCatchUpTaskItem),
  blockedOrFailedTasksTotal: NonNegativeInt,
  unreadOutbox: Schema.Array(ProjectHubCatchUpOutboxItem),
  unreadOutboxTotal: NonNegativeInt,
  recentDecisionsAndReviews: Schema.Array(ProjectHubCatchUpPostItem),
  recentDecisionsAndReviewsTotal: NonNegativeInt,
  mergedPullRequests: Schema.Array(ProjectHubCatchUpMergedPrItem).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as const)),
  ),
  mergedPullRequestsTotal: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
});
export type ProjectHubCatchUpBrief = typeof ProjectHubCatchUpBrief.Type;

export const ProjectHubActiveCatchUpBriefReceipt = Schema.Struct({
  brief: ProjectHubCatchUpBrief,
  previousVisitAt: Schema.NullOr(IsoDateTime),
});
export type ProjectHubActiveCatchUpBriefReceipt = typeof ProjectHubActiveCatchUpBriefReceipt.Type;

export const ProjectHubAcknowledgeVisitInput = Schema.Struct({
  projectId: ProjectId,
  dismissBrief: Schema.optional(Schema.Boolean),
});
export type ProjectHubAcknowledgeVisitInput = typeof ProjectHubAcknowledgeVisitInput.Type;

export const ProjectHubAcknowledgeVisitResult = Schema.Struct({
  wasSuppressed: Schema.Boolean,
  dndPaused: Schema.Boolean,
  pausedUntil: Schema.NullOr(IsoDateTime),
  lastUserVisitAt: IsoDateTime,
  previousVisitAt: Schema.NullOr(IsoDateTime),
  brief: Schema.NullOr(ProjectHubCatchUpBrief),
  config: ProjectHubConfig,
});
export type ProjectHubAcknowledgeVisitResult = typeof ProjectHubAcknowledgeVisitResult.Type;

const DEVOPS_SAFE_GIT_REF_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;

function isValidDevOpsGitRefSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!DEVOPS_SAFE_GIT_REF_SEGMENT_PATTERN.test(trimmed)) return false;
  if (trimmed.includes("..") || trimmed.includes("@{") || trimmed.endsWith(".lock")) return false;
  return true;
}

const isDevOpsSafeGitRef = Schema.makeFilter(isValidDevOpsGitRefSegment, {
  expected: "a valid git ref segment",
});

export const ProjectHubDevOpsSafeGitRef = TrimmedNonEmptyString.check(isDevOpsSafeGitRef);
export type ProjectHubDevOpsSafeGitRef = typeof ProjectHubDevOpsSafeGitRef.Type;

export const ProjectHubDevOpsMaxConcurrentLoops = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 5 }),
);
export type ProjectHubDevOpsMaxConcurrentLoops = typeof ProjectHubDevOpsMaxConcurrentLoops.Type;

export const ProjectHubWatchdogTimeoutMs = Schema.Int.check(
  Schema.isBetween({ minimum: 5_000, maximum: 300_000 }),
);
export type ProjectHubWatchdogTimeoutMs = typeof ProjectHubWatchdogTimeoutMs.Type;

export const ProjectHubUpstreamSyncWatchdogConfig = Schema.Struct({
  branch: ProjectHubDevOpsSafeGitRef,
  upstreamRemote: ProjectHubDevOpsSafeGitRef,
  upstreamBranch: ProjectHubDevOpsSafeGitRef,
  fetchUpstream: Schema.Boolean,
  timeoutMs: ProjectHubWatchdogTimeoutMs,
});
export type ProjectHubUpstreamSyncWatchdogConfig = typeof ProjectHubUpstreamSyncWatchdogConfig.Type;

export const ProjectHubDevOpsPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  autoTriggerFromWebhooks: Schema.Boolean,
  autoTriggerFromPrChecks: Schema.Boolean,
  watchdogEnabled: Schema.Boolean,
  maxConcurrentLoops: ProjectHubDevOpsMaxConcurrentLoops,
  defaultTargetEnvironmentId: Schema.NullOr(EnvironmentId),
  upstreamSyncWatchdog: ProjectHubUpstreamSyncWatchdogConfig,
});
export type ProjectHubDevOpsPolicy = typeof ProjectHubDevOpsPolicy.Type;

export const ProjectHubGetDevOpsPolicyInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectHubGetDevOpsPolicyInput = typeof ProjectHubGetDevOpsPolicyInput.Type;

export const ProjectHubUpdateDevOpsPolicyInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.optional(Schema.Boolean),
  autoTriggerFromWebhooks: Schema.optional(Schema.Boolean),
  autoTriggerFromPrChecks: Schema.optional(Schema.Boolean),
  watchdogEnabled: Schema.optional(Schema.Boolean),
  maxConcurrentLoops: Schema.optional(ProjectHubDevOpsMaxConcurrentLoops),
  defaultTargetEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  upstreamSyncWatchdog: Schema.optional(
    Schema.Struct({
      branch: Schema.optional(ProjectHubDevOpsSafeGitRef),
      upstreamRemote: Schema.optional(ProjectHubDevOpsSafeGitRef),
      upstreamBranch: Schema.optional(ProjectHubDevOpsSafeGitRef),
      fetchUpstream: Schema.optional(Schema.Boolean),
      timeoutMs: Schema.optional(ProjectHubWatchdogTimeoutMs),
    }),
  ),
});
export type ProjectHubUpdateDevOpsPolicyInput = typeof ProjectHubUpdateDevOpsPolicyInput.Type;

export const ProjectHubScheduleUpstreamWatchdogInput = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(ProjectHubDevOpsSafeGitRef),
  upstreamRemote: Schema.optional(ProjectHubDevOpsSafeGitRef),
  upstreamBranch: Schema.optional(ProjectHubDevOpsSafeGitRef),
  fetchUpstream: Schema.optional(Schema.Boolean),
  timeOfDay: Schema.optional(TrimmedNonEmptyString),
  weekdays: Schema.optional(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  ),
  everyMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(60_000))),
});
export type ProjectHubScheduleUpstreamWatchdogInput =
  typeof ProjectHubScheduleUpstreamWatchdogInput.Type;

export const ProjectHubScheduleUpstreamWatchdogResult = Schema.Struct({
  timer: ProjectHubTimer,
  created: Schema.Boolean,
});
export type ProjectHubScheduleUpstreamWatchdogResult =
  typeof ProjectHubScheduleUpstreamWatchdogResult.Type;

export const PROTECTED_UPSTREAM_EXACT_PATHS = [
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/orchestration/Orchestrator.ts",
  "apps/server/src/orchestration-v2/Orchestrator.ts",
  "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
  "apps/mobile/eas.json",
  "apps/mobile/plugins/withoutIosPersonalTeamCapabilities.cjs",
  "scripts/apply-web-brand-assets.ts",
  "scripts/build-cli-archive.ts",
  "scripts/merge-update-manifests.ts",
  "scripts/sign-macos.ts",
  "scripts/update-release-package-versions.ts",
] as const;

export const PROTECTED_UPSTREAM_PREFIX_PATHS = [
  ".github/actions/",
  ".github/workflows/",
  "apps/mobile/assets/",
] as const;

export const SENSITIVE_FORK_RELEASE_EXACT_PATHS = [
  "apps/desktop/resources/installer.nsh",
  "apps/desktop/resources/linux/com.bglick13.projecthub.metainfo.xml",
  "apps/desktop/src/app/DesktopPersonalOverlay.ts",
  "apps/desktop/src/updates/ReleaseFeedProvider.ts",
  "apps/server/resources/cli-entitlements.plist",
  "apps/server/scripts/cli.ts",
  "apps/server/src/projectHub/ProjectHubDevOpsLoops.ts",
  "apps/server/src/projectHub/ProjectOutboxService.ts",
  "package.json",
  "packages/contracts/src/clientRpcPermissions.ts",
  "packages/contracts/src/projectHub.ts",
  "packages/shared/src/cliRelease.ts",
  "packages/shared/src/forkNotice.ts",
  "scripts/build-desktop-artifact.ts",
  "scripts/install.ps1",
  "scripts/install.sh",
  "scripts/projectHub/brand-overlay.ts",
  "scripts/projectHub/build-ios-testflight.ts",
  "scripts/projectHub/build-personal-release.ts",
  "scripts/projectHub/desktop-overlay-env.ts",
  "scripts/projectHub/desktop-packaging-overlay.ts",
  "scripts/projectHub/devbox-release.sh",
  "scripts/projectHub/fork-safety.ts",
  "scripts/projectHub/merge-train.ts",
  "scripts/projectHub/mobile-ios-overlay.ts",
  "scripts/projectHub/relay-build-config.ts",
  "scripts/projectHub/update-feed-check.ts",
  "scripts/projectHub/workflow-lockdown.ts",
] as const;

export const SENSITIVE_FORK_RELEASE_PREFIX_PATHS = [
  "brand/",
  "infra/hub-web/",
  "infra/relay/",
] as const;

const PROTECTED_UPSTREAM_EXACT_LOWER: ReadonlySet<string> = new Set(
  PROTECTED_UPSTREAM_EXACT_PATHS.map((entry) => entry.toLowerCase()),
);
const PROTECTED_UPSTREAM_PREFIX_LOWER = PROTECTED_UPSTREAM_PREFIX_PATHS.map((entry) =>
  entry.toLowerCase(),
);
const SENSITIVE_FORK_RELEASE_EXACT_LOWER: ReadonlySet<string> = new Set(
  SENSITIVE_FORK_RELEASE_EXACT_PATHS.map((entry) => entry.toLowerCase()),
);
const SENSITIVE_FORK_RELEASE_PREFIX_LOWER = SENSITIVE_FORK_RELEASE_PREFIX_PATHS.map((entry) =>
  entry.toLowerCase(),
);
const FORK_RELEASE_WORKFLOW_PATTERN = /^\.github\/workflows\/hub-[^/]+\.ya?ml$/u;
const SENSITIVE_FORK_SIGNING_CONFIG_PATTERNS = [
  /(?:^|\/)[^/]+\.entitlements$/u,
  /(?:^|\/)[^/]*entitlements[^/]*\.plist$/u,
  /(?:^|\/)exportoptions\.plist$/u,
  /(?:^|\/)[^/]*notariz[^/]*\.(?:[cm]?[jt]s|json|ya?ml|sh|plist)$/u,
  /(?:^|\/)[^/]+\.(?:p12|p8|mobileprovision|jks|keystore)$/u,
] as const;

export type ProjectHubRepoPathClassification =
  | "protected_upstream"
  | "sensitive_fork_release"
  | "standard";

export interface ClassifiedProjectHubRepoPaths {
  readonly protectedUpstreamPaths: ReadonlyArray<string>;
  readonly sensitiveForkReleasePaths: ReadonlyArray<string>;
}

/**
 * Resolves a repository-relative path in POSIX form clamped to repo root so `./`, `\`, `//`, and
 * `..` segments cannot obscure upstream-protected or fork-release paths.
 */
export function normalizeProjectHubRepoPath(rawPath: string): string {
  const posix = rawPath.trim().replaceAll("\\", "/");
  if (posix.length === 0) return "";
  const segments: Array<string> = [];
  for (const part of posix.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join("/");
}

function isForkReleaseWorkflowPath(rawPath: string): boolean {
  const normalized = normalizeProjectHubRepoPath(rawPath).toLowerCase();
  return FORK_RELEASE_WORKFLOW_PATTERN.test(normalized);
}

export function isProtectedUpstreamPath(rawPath: string): boolean {
  const normalized = normalizeProjectHubRepoPath(rawPath).toLowerCase();
  if (normalized.length === 0) return false;
  if (isForkReleaseWorkflowPath(normalized)) return false;
  if (PROTECTED_UPSTREAM_EXACT_LOWER.has(normalized)) return true;
  return PROTECTED_UPSTREAM_PREFIX_LOWER.some(
    (prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix),
  );
}

export function isSensitiveForkReleasePath(rawPath: string): boolean {
  const normalized = normalizeProjectHubRepoPath(rawPath).toLowerCase();
  if (normalized.length === 0) return false;
  if (isProtectedUpstreamPath(normalized)) return false;
  if (isForkReleaseWorkflowPath(normalized)) return true;
  if (SENSITIVE_FORK_RELEASE_EXACT_LOWER.has(normalized)) return true;
  if (
    SENSITIVE_FORK_RELEASE_PREFIX_LOWER.some(
      (prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix),
    )
  ) {
    return true;
  }
  return SENSITIVE_FORK_SIGNING_CONFIG_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyProjectHubRepoPath(rawPath: string): ProjectHubRepoPathClassification {
  if (isProtectedUpstreamPath(rawPath)) return "protected_upstream";
  if (isSensitiveForkReleasePath(rawPath)) return "sensitive_fork_release";
  return "standard";
}

export function findProtectedUpstreamPaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const matched: Array<string> = [];
  for (const raw of paths) {
    const normalized = normalizeProjectHubRepoPath(raw);
    if (normalized.length === 0 || !isProtectedUpstreamPath(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    matched.push(normalized);
  }
  return matched;
}

export function findSensitiveForkReleasePaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const matched: Array<string> = [];
  for (const raw of paths) {
    const normalized = normalizeProjectHubRepoPath(raw);
    if (normalized.length === 0 || !isSensitiveForkReleasePath(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    matched.push(normalized);
  }
  return matched;
}

export function classifyProjectHubRepoPaths(
  paths: ReadonlyArray<string>,
): ClassifiedProjectHubRepoPaths {
  const seenProtected = new Set<string>();
  const seenSensitive = new Set<string>();
  const protectedUpstreamPaths: Array<string> = [];
  const sensitiveForkReleasePaths: Array<string> = [];
  for (const raw of paths) {
    const normalized = normalizeProjectHubRepoPath(raw);
    if (normalized.length === 0) continue;
    const kind = classifyProjectHubRepoPath(normalized);
    if (kind === "protected_upstream") {
      if (!seenProtected.has(normalized)) {
        seenProtected.add(normalized);
        protectedUpstreamPaths.push(normalized);
      }
    } else if (kind === "sensitive_fork_release") {
      if (!seenSensitive.has(normalized)) {
        seenSensitive.add(normalized);
        sensitiveForkReleasePaths.push(normalized);
      }
    }
  }
  return { protectedUpstreamPaths, sensitiveForkReleasePaths };
}

export const ProjectHubSlackTransportMode = Schema.Literals(["socket_mode", "relay"]);
export type ProjectHubSlackTransportMode = typeof ProjectHubSlackTransportMode.Type;

export const ProjectHubSlackReturnSurface = Schema.Literals(["web", "desktop", "mobile"]);
export type ProjectHubSlackReturnSurface = typeof ProjectHubSlackReturnSurface.Type;

export const ProjectHubSlackReauthReason = Schema.Literals([
  "app_uninstalled",
  "tokens_revoked",
  "relay_unlinked",
]);
export type ProjectHubSlackReauthReason = typeof ProjectHubSlackReauthReason.Type;

export const ProjectHubSlackConnectionState = Schema.Literals([
  "disconnected",
  "connecting",
  "connected",
  "reauth_required",
  "error",
  "paused_copied_state",
  "policy_disabled",
]);
export type ProjectHubSlackConnectionState = typeof ProjectHubSlackConnectionState.Type;

export const ProjectHubSlackMirrorOutboxMode = Schema.Literals([
  "off",
  "correlated_only",
  "attention",
]);
export type ProjectHubSlackMirrorOutboxMode = typeof ProjectHubSlackMirrorOutboxMode.Type;

export const ProjectHubSlackUser = Schema.Struct({
  userId: TrimmedNonEmptyString,
  displayName: Schema.String,
  addedBy: Schema.String,
  addedAt: IsoDateTime,
});
export type ProjectHubSlackUser = typeof ProjectHubSlackUser.Type;

export const ProjectHubSlackHubUserRole = Schema.Literals(["chat", "operator"]);
export type ProjectHubSlackHubUserRole = typeof ProjectHubSlackHubUserRole.Type;

export const ProjectHubSlackHubUser = Schema.Struct({
  userId: TrimmedNonEmptyString,
  displayName: Schema.String,
  role: ProjectHubSlackHubUserRole,
  addedBy: Schema.String,
  addedAt: IsoDateTime,
});
export type ProjectHubSlackHubUser = typeof ProjectHubSlackHubUser.Type;

export const ProjectHubSlackAccessPolicyMode = Schema.Literals([
  "owner_only",
  "selected",
  "shared_channel",
  "workspace_members",
]);
export type ProjectHubSlackAccessPolicyMode = typeof ProjectHubSlackAccessPolicyMode.Type;

export const ProjectHubSlackAccessPolicy = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("owner_only"),
  }),
  Schema.Struct({
    mode: Schema.Literal("selected"),
    userGroupIds: Schema.Array(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    mode: Schema.Literal("shared_channel"),
    includeGuests: Schema.Boolean,
  }),
  Schema.Struct({
    mode: Schema.Literal("workspace_members"),
    includeGuests: Schema.Boolean,
  }),
]);
export type ProjectHubSlackAccessPolicy = typeof ProjectHubSlackAccessPolicy.Type;

export const ProjectHubSlackCapabilities = Schema.Struct({
  customPersona: Schema.Boolean,
  userGroups: Schema.Boolean,
  userGroupsWrite: Schema.optional(Schema.Boolean),
  channelPicker: Schema.Boolean,
});
export type ProjectHubSlackCapabilities = typeof ProjectHubSlackCapabilities.Type;

export const ProjectHubSlackDirectoryUser = Schema.Struct({
  userId: TrimmedNonEmptyString,
  displayName: Schema.String,
  realName: Schema.String,
  handle: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String),
  isGuest: Schema.Boolean,
});
export type ProjectHubSlackDirectoryUser = typeof ProjectHubSlackDirectoryUser.Type;

export const ProjectHubSlackDirectoryUserGroup = Schema.Struct({
  id: TrimmedNonEmptyString,
  handle: Schema.String,
  name: Schema.String,
  userCount: NonNegativeInt,
});
export type ProjectHubSlackDirectoryUserGroup = typeof ProjectHubSlackDirectoryUserGroup.Type;

export const ProjectHubSlackDirectoryChannel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  isPrivate: Schema.Boolean,
});
export type ProjectHubSlackDirectoryChannel = typeof ProjectHubSlackDirectoryChannel.Type;

export const ProjectHubSlackDirectory = Schema.Struct({
  users: Schema.Array(ProjectHubSlackDirectoryUser),
  userGroups: Schema.Array(ProjectHubSlackDirectoryUserGroup),
  channels: Schema.Array(ProjectHubSlackDirectoryChannel),
  fetchedAt: IsoDateTime,
  truncated: Schema.optional(Schema.Boolean),
});
export type ProjectHubSlackDirectory = typeof ProjectHubSlackDirectory.Type;

export const ProjectHubSlackListDirectoryInput = Schema.Struct({
  refresh: Schema.optional(Schema.Boolean),
});
export type ProjectHubSlackListDirectoryInput = typeof ProjectHubSlackListDirectoryInput.Type;

export const ProjectHubSlackStatusSummary = Schema.Struct({
  connected: Schema.Boolean,
  transportMode: ProjectHubSlackTransportMode,
  enabled: Schema.Boolean,
  handle: Schema.NullOr(TrimmedNonEmptyString),
  homeChannelId: Schema.NullOr(TrimmedNonEmptyString),
  sharedHomeChannel: Schema.optional(Schema.Boolean),
  aliasSubteamId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  accessPolicyMode: ProjectHubSlackAccessPolicyMode,
  needsScopeUpgrade: Schema.optional(Schema.Boolean),
});
export type ProjectHubSlackStatusSummary = typeof ProjectHubSlackStatusSummary.Type;

export const ProjectHubSlackRoutingConflict = Schema.Struct({
  kind: Schema.Literals(["shared_channel", "subteam_alias"]),
  key: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type ProjectHubSlackRoutingConflict = typeof ProjectHubSlackRoutingConflict.Type;

export const ProjectHubSlackHubConfig = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.String,
  hubEnabled: Schema.Boolean,
  enabled: Schema.Boolean,
  handle: Schema.NullOr(TrimmedNonEmptyString),
  homeChannelId: Schema.NullOr(TrimmedNonEmptyString),
  mirrorOutboxMode: ProjectHubSlackMirrorOutboxMode,
  // Older servers omit per-Hub collaborators and ergonomics fields; keep optional for compatibility.
  users: Schema.optional(Schema.Array(ProjectHubSlackHubUser)),
  accessPolicy: Schema.optional(ProjectHubSlackAccessPolicy),
  sharedHomeChannel: Schema.optional(Schema.Boolean),
  aliasSubteamId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  personaName: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  personaEmoji: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ProjectHubSlackHubConfig = typeof ProjectHubSlackHubConfig.Type;

const SLACK_DERIVED_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SLACK_RESERVED_HANDLES: ReadonlySet<string> = new Set(["help", "hubs", "home", "link"]);

export const SLACK_USERGROUP_HANDLE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,20}$/;
export const SLACK_USERGROUP_NAME_MAX_LENGTH = 80;
export const SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH = 140;
export const SLACK_USERGROUP_RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "here",
  "channel",
  "everyone",
  "slackbot",
  "all",
  "group",
]);

export function isValidSlackUserGroupHandle(raw: string): boolean {
  const normalized = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!SLACK_USERGROUP_HANDLE_PATTERN.test(normalized)) return false;
  return !SLACK_USERGROUP_RESERVED_HANDLES.has(normalized);
}

export function deriveSlackUserGroupHandle(raw: string): string | null {
  const ascii = raw
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = ascii
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replaceAll(/^[._-]+|[._-]+$/g, "")
    .slice(0, 21)
    .replaceAll(/[._-]+$/g, "");
  if (slug.length === 0) return null;
  if (!SLACK_USERGROUP_HANDLE_PATTERN.test(slug)) return null;
  if (SLACK_USERGROUP_RESERVED_HANDLES.has(slug)) return null;
  return slug;
}

export function deriveSlackHandleFromProjectTitle(projectTitle: string): string | null {
  const ascii = projectTitle
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = ascii
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replaceAll(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32)
    .replaceAll(/[-_]+$/g, "");
  if (slug.length === 0) return null;
  if (!SLACK_DERIVED_HANDLE_PATTERN.test(slug)) return null;
  if (SLACK_RESERVED_HANDLES.has(slug)) return null;
  return slug;
}

export const ProjectHubSlackPendingLinkCodeStatus = Schema.Struct({
  expiresAt: IsoDateTime,
  remainingAttempts: NonNegativeInt,
});
export type ProjectHubSlackPendingLinkCodeStatus = typeof ProjectHubSlackPendingLinkCodeStatus.Type;

export const ProjectHubSlackCreatedLinkCode = Schema.Struct({
  code: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  remainingAttempts: NonNegativeInt,
});
export type ProjectHubSlackCreatedLinkCode = typeof ProjectHubSlackCreatedLinkCode.Type;

export const ProjectHubSlackStatus = Schema.Struct({
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  // Older servers omit relay transport fields; decode with Socket Mode defaults.
  transportMode: ProjectHubSlackTransportMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("socket_mode" as const)),
  ),
  relayAvailable: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  tunnelReachable: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  connectionState: ProjectHubSlackConnectionState,
  copiedStateBlocked: Schema.Boolean,
  policyDeniedBy: Schema.NullOr(Schema.String),
  teamId: Schema.NullOr(TrimmedNonEmptyString),
  teamName: Schema.NullOr(Schema.String),
  appId: Schema.NullOr(TrimmedNonEmptyString),
  botUserId: Schema.NullOr(TrimmedNonEmptyString),
  installedByUserId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  reauthReason: Schema.NullOr(ProjectHubSlackReauthReason).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  grantedScopes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  capabilities: Schema.optional(ProjectHubSlackCapabilities),
  needsScopeUpgrade: Schema.optional(Schema.Boolean),
  routingConflicts: Schema.optional(Schema.Array(ProjectHubSlackRoutingConflict)),
  appTokenLast4: Schema.NullOr(Schema.String),
  botTokenLast4: Schema.NullOr(Schema.String),
  numConnections: NonNegativeInt,
  multiConnectionWarning: Schema.Boolean,
  lastError: Schema.NullOr(Schema.String),
  lastConnectedAt: Schema.NullOr(IsoDateTime),
  users: Schema.Array(ProjectHubSlackUser),
  hubs: Schema.Array(ProjectHubSlackHubConfig),
  pendingLinkCode: Schema.NullOr(ProjectHubSlackPendingLinkCodeStatus),
  manifestYaml: Schema.String,
  createAppUrl: Schema.String,
});
export type ProjectHubSlackStatus = typeof ProjectHubSlackStatus.Type;

export const ProjectHubSlackStartOAuthInput = Schema.Struct({
  returnSurface: Schema.optional(ProjectHubSlackReturnSurface),
});
export type ProjectHubSlackStartOAuthInput = typeof ProjectHubSlackStartOAuthInput.Type;

export const ProjectHubSlackStartOAuthResult = Schema.Struct({
  authorizeUrl: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  status: ProjectHubSlackStatus,
});
export type ProjectHubSlackStartOAuthResult = typeof ProjectHubSlackStartOAuthResult.Type;

export const ProjectHubSlackCreateLinkCodeResult = Schema.Struct({
  status: ProjectHubSlackStatus,
  linkCode: ProjectHubSlackCreatedLinkCode,
});
export type ProjectHubSlackCreateLinkCodeResult = typeof ProjectHubSlackCreateLinkCodeResult.Type;

export const ProjectHubSlackGetStatusInput = Schema.Struct({});
export type ProjectHubSlackGetStatusInput = typeof ProjectHubSlackGetStatusInput.Type;

export const ProjectHubSlackConnectInput = Schema.Struct({
  appToken: Schema.optional(TrimmedNonEmptyString),
  botToken: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
});
export type ProjectHubSlackConnectInput = typeof ProjectHubSlackConnectInput.Type;

export const ProjectHubSlackDisconnectInput = Schema.Struct({
  clearTokens: Schema.optional(Schema.Boolean),
});
export type ProjectHubSlackDisconnectInput = typeof ProjectHubSlackDisconnectInput.Type;

export const ProjectHubSlackCreateLinkCodeInput = Schema.Struct({});
export type ProjectHubSlackCreateLinkCodeInput = typeof ProjectHubSlackCreateLinkCodeInput.Type;

export const ProjectHubSlackUpdateUsersInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["add", "remove"]),
    userId: TrimmedNonEmptyString,
    displayName: Schema.optional(Schema.String),
    projectId: Schema.optionalKey(Schema.Never),
    role: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    action: Schema.Literals(["add_hub_collaborator", "remove_hub_collaborator"]),
    projectId: ProjectId,
    userId: TrimmedNonEmptyString,
    displayName: Schema.optional(Schema.String),
    role: Schema.optional(ProjectHubSlackHubUserRole),
  }),
]);
export type ProjectHubSlackUpdateUsersInput = typeof ProjectHubSlackUpdateUsersInput.Type;

export const ProjectHubSlackUpdateHubInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.optional(Schema.Boolean),
  handle: Schema.optional(Schema.NullOr(Schema.String)),
  homeChannelId: Schema.optional(Schema.NullOr(Schema.String)),
  mirrorOutboxMode: Schema.optional(ProjectHubSlackMirrorOutboxMode),
  accessPolicy: Schema.optional(ProjectHubSlackAccessPolicy),
  sharedHomeChannel: Schema.optional(Schema.Boolean),
  aliasSubteamId: Schema.optional(Schema.NullOr(Schema.String)),
  personaName: Schema.optional(Schema.NullOr(Schema.String)),
  personaEmoji: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ProjectHubSlackUpdateHubInput = typeof ProjectHubSlackUpdateHubInput.Type;

export const ProjectHubSlackCreateUserGroupInput = Schema.Struct({
  projectId: ProjectId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(SLACK_USERGROUP_NAME_MAX_LENGTH)),
  handle: TrimmedNonEmptyString.check(Schema.isMaxLength(22)),
  description: Schema.optional(
    Schema.String.check(Schema.isMaxLength(SLACK_USERGROUP_DESCRIPTION_MAX_LENGTH)),
  ),
});
export type ProjectHubSlackCreateUserGroupInput = typeof ProjectHubSlackCreateUserGroupInput.Type;

export const ProjectHubSlackCreateUserGroupResult = Schema.Struct({
  userGroup: ProjectHubSlackDirectoryUserGroup,
  status: ProjectHubSlackStatus,
  routingSyncWarning: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectHubSlackCreateUserGroupResult = typeof ProjectHubSlackCreateUserGroupResult.Type;

export const ProjectHubPrStacksScope = Schema.Literals(["mine", "all"]);
export type ProjectHubPrStacksScope = typeof ProjectHubPrStacksScope.Type;

export const ProjectHubPrStacksTopologyState = Schema.Literals(["ready", "refreshing"]);
export type ProjectHubPrStacksTopologyState = typeof ProjectHubPrStacksTopologyState.Type;

export const ProjectHubPrStacksClassificationState = Schema.Literals([
  "ready",
  "refreshing",
  "fallback",
]);
export type ProjectHubPrStacksClassificationState =
  typeof ProjectHubPrStacksClassificationState.Type;

export const ProjectHubPrStacksClassifierKind = Schema.Literals(["model", "fallback"]);
export type ProjectHubPrStacksClassifierKind = typeof ProjectHubPrStacksClassifierKind.Type;

export const ProjectHubPrStackCiStatus = Schema.Literals(["failing", "pending", "passing", "none"]);
export type ProjectHubPrStackCiStatus = typeof ProjectHubPrStackCiStatus.Type;

export const ProjectHubPrStackReviewState = Schema.Literals([
  "changes_requested",
  "approved",
  "review_required",
  "draft",
]);
export type ProjectHubPrStackReviewState = typeof ProjectHubPrStackReviewState.Type;

export const ProjectHubPrStacksInput = Schema.Struct({
  scope: Schema.optional(ProjectHubPrStacksScope),
  projectIds: Schema.optional(Schema.Array(ProjectId).check(Schema.isMaxLength(100))),
  forceRefresh: Schema.optional(Schema.Boolean),
});
export type ProjectHubPrStacksInput = typeof ProjectHubPrStacksInput.Type;

export const ProjectHubPrStackItem = Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  graphiteUrl: Schema.NullOr(TrimmedNonEmptyString),
  authorLogin: Schema.NullOr(TrimmedNonEmptyString),
  headBranch: GitRefName,
  baseBranch: GitRefName,
  isDraft: Schema.Boolean,
  mergeability: PullRequestMergeability,
  rebaseRequired: Schema.Boolean,
  reviewDecision: Schema.NullOr(PullRequestReviewDecision),
  checksState: Schema.NullOr(PullRequestChecksState),
  viewerReviewRequested: Schema.Boolean,
  labels: Schema.Array(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
  depth: NonNegativeInt,
  parentNumber: Schema.NullOr(PositiveInt),
  isForkBranch: Schema.Boolean,
  primaryProjectId: ProjectId,
  hubProjectIds: Schema.Array(ProjectId),
});
export type ProjectHubPrStackItem = typeof ProjectHubPrStackItem.Type;

export const ProjectHubPrStack = Schema.Struct({
  stackKey: TrimmedNonEmptyString,
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  repoShort: TrimmedNonEmptyString,
  trunkBranch: GitRefName,
  primaryProjectId: ProjectId,
  primaryProjectTitle: TrimmedNonEmptyString,
  hubProjectIds: Schema.Array(ProjectId),
  size: PositiveInt,
  isBranching: Schema.Boolean,
  containsMine: Schema.Boolean,
  ciStatus: ProjectHubPrStackCiStatus,
  ciFailingCount: NonNegativeInt,
  ciPassingCount: NonNegativeInt,
  reviewState: ProjectHubPrStackReviewState,
  needsRestack: Schema.Boolean,
  updatedAt: IsoDateTime,
  /** Ordered top-to-bottom (`Tip` at index 0, `Base · merges first` last). */
  prs: Schema.Array(ProjectHubPrStackItem),
});
export type ProjectHubPrStack = typeof ProjectHubPrStack.Type;

export const ProjectHubPrStackGroup = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  summary: Schema.NullOr(Schema.String),
  stackKeys: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectHubPrStackGroup = typeof ProjectHubPrStackGroup.Type;

export const ProjectHubPrStacksResponse = Schema.Struct({
  scope: ProjectHubPrStacksScope,
  asOf: IsoDateTime,
  topologyState: Schema.optional(ProjectHubPrStacksTopologyState),
  classificationState: ProjectHubPrStacksClassificationState,
  classifierKind: ProjectHubPrStacksClassifierKind,
  classifierModel: Schema.NullOr(TrimmedNonEmptyString),
  canRecategorize: Schema.Boolean,
  stacks: Schema.Array(ProjectHubPrStack),
  groups: Schema.Array(ProjectHubPrStackGroup),
  errors: Schema.Array(TrimmedNonEmptyString),
});
export type ProjectHubPrStacksResponse = typeof ProjectHubPrStacksResponse.Type;

export const ProjectHubPrStacksRecategorizeInput = ProjectHubPrStacksInput;
export type ProjectHubPrStacksRecategorizeInput = typeof ProjectHubPrStacksRecategorizeInput.Type;

export const ProjectHubPrStacksRecategorizeOutput = ProjectHubPrStacksResponse;
export type ProjectHubPrStacksRecategorizeOutput = typeof ProjectHubPrStacksRecategorizeOutput.Type;

export const PROJECT_HUB_PR_STACKS_MAX_INSTRUCTIONS_CHARS = 1000;

const ProjectHubPrStacksMaxAgeDays = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 365 }),
);

export const ProjectHubPrStacksConfig = Schema.Struct({
  modelSelection: Schema.NullOr(ModelSelection),
  groupingInstructions: Schema.NullOr(Schema.String),
  maxPrAgeDays: Schema.NullOr(ProjectHubPrStacksMaxAgeDays),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectHubPrStacksConfig = typeof ProjectHubPrStacksConfig.Type;

export const DEFAULT_PROJECT_HUB_PR_STACKS_CONFIG: ProjectHubPrStacksConfig = {
  modelSelection: null,
  groupingInstructions: null,
  maxPrAgeDays: null,
  updatedAt: null,
};

export const ProjectHubPrStacksConfigGetInput = Schema.Struct({});
export type ProjectHubPrStacksConfigGetInput = typeof ProjectHubPrStacksConfigGetInput.Type;

export const ProjectHubPrStacksConfigUpdateInput = Schema.Struct({
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  groupingInstructions: Schema.optional(Schema.NullOr(Schema.String)),
  maxPrAgeDays: Schema.optional(Schema.NullOr(ProjectHubPrStacksMaxAgeDays)),
});
export type ProjectHubPrStacksConfigUpdateInput = typeof ProjectHubPrStacksConfigUpdateInput.Type;

export class ProjectHubRequestError extends Schema.TaggedError<ProjectHubRequestError>()(
  "ProjectHubRequestError",
  {
    field: Schema.optionalKey(Schema.String),
    code: Schema.Literals([
      "not_found",
      "conflict",
      "claim_lost",
      "invalid_request",
      "not_enabled",
      "internal",
    ]),
    message: Schema.String,
  },
) {}

export const PROJECT_HUB_VOICE_MEDIA_PATH = "/ws/project-hub/voice" as const;
export const PROJECT_HUB_VOICE_MAX_ROSTER_HUBS = 5;
export const PROJECT_HUB_VOICE_GRANT_TTL_MS = 30_000;
export const PROJECT_HUB_VOICE_MAX_CONTROL_BYTES = 8 * 1024;
export const PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES = 2_560;
export const PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES = 32 * 1024;
export const PROJECT_HUB_VOICE_MAX_UNSENT_INPUT_BYTES = 32_000;
export const PROJECT_HUB_VOICE_HEARTBEAT_INTERVAL_MS = 10_000;
export const PROJECT_HUB_VOICE_HEARTBEAT_MAX_MISSES = 3;
export const PROJECT_HUB_VOICE_SUSPENDED_EXPIRY_MS = 60_000;
export const PROJECT_HUB_VOICE_PROPOSAL_TTL_MS = 120_000;
export const PROJECT_HUB_VOICE_MAX_PROPOSAL_SUMMARY_CHARS = 320;
const PROJECT_HUB_VOICE_BINARY_VERSION = 1;
const PROJECT_HUB_VOICE_BINARY_HEADER_BYTES = 16;

const VoiceBoundedId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(160),
  Schema.makeFilter((id) => !/[\u0000\uD800-\uDFFF]/u.test(id)),
);

export const ProjectHubVoiceHubRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
});
export type ProjectHubVoiceHubRef = typeof ProjectHubVoiceHubRef.Type;

export const ProjectHubVoiceFallbackReason = Schema.Literals([
  "budget",
  "capture",
  "capture-limit",
  "configuration",
  "fidelity",
  "metering",
  "missing-key",
  "output-limit",
  "paid-call-active",
  "protocol",
  "quota",
  "rollover",
  "timeout",
  "transport",
  "unsolicited",
  "vendor",
]);
export type ProjectHubVoiceFallbackReason = typeof ProjectHubVoiceFallbackReason.Type;

export const ProjectHubVoiceCapabilities = Schema.Struct({
  fallbackReason: Schema.optionalKey(ProjectHubVoiceFallbackReason),
  engine: Schema.optionalKey(Schema.Literals(["cascade", "openai-realtime"])),
  nativeTurnDetection: Schema.Boolean,
  nativeBargeIn: Schema.Boolean,
  voices: Schema.Literals(["per-speaker", "single"]),
});
export type ProjectHubVoiceCapabilities = typeof ProjectHubVoiceCapabilities.Type;

export const ProjectHubVoiceSuspendReason = Schema.Literals(["route", "network", "interruption"]);
export type ProjectHubVoiceSuspendReason = typeof ProjectHubVoiceSuspendReason.Type;

export const ProjectHubVoiceCaptureState = Schema.Literals(["muted", "listening", "speaking"]);
export type ProjectHubVoiceCaptureState = typeof ProjectHubVoiceCaptureState.Type;

export const ProjectHubVoiceTurnEndReason = Schema.Literals(["done", "interrupted", "failed"]);
export type ProjectHubVoiceTurnEndReason = typeof ProjectHubVoiceTurnEndReason.Type;

export const ProjectHubVoiceProposalClearReason = Schema.Literals([
  "uncertain",
  "confirmed",
  "dismissed",
  "expired",
  "superseded",
  "revoked",
  "rotated",
  "suspended",
  "ended",
]);
export type ProjectHubVoiceProposalClearReason = typeof ProjectHubVoiceProposalClearReason.Type;

export const ProjectHubVoiceVisibilityState = Schema.Literals([
  "foreground",
  "locked",
  "background",
]);
export type ProjectHubVoiceVisibilityState = typeof ProjectHubVoiceVisibilityState.Type;

export const ProjectHubVoiceConfirmAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("send"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("outbox_answer"),
    messageId: VoiceBoundedId,
    optionId: VoiceBoundedId,
    expectedRevision: NonNegativeInt,
    customText: Schema.optionalKey(
      TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS)),
    ),
  }),
]);
export type ProjectHubVoiceConfirmAction = typeof ProjectHubVoiceConfirmAction.Type;

export const ProjectHubVoiceConfirmOutput = Schema.Struct({
  callId: VoiceBoundedId,
  epoch: PositiveInt,
  proposalId: VoiceBoundedId,
  target: ProjectHubVoiceHubRef,
  status: Schema.Literals(["queued", "started"]),
  deliveryId: Schema.NullOr(TrimmedNonEmptyString),
  runId: Schema.NullOr(RunId),
});
export type ProjectHubVoiceConfirmOutput = typeof ProjectHubVoiceConfirmOutput.Type;

export const ProjectHubVoiceActionProposal = Schema.Struct({
  proposalId: VoiceBoundedId,
  utteranceId: VoiceBoundedId,
  target: ProjectHubVoiceHubRef,
  action: ProjectHubVoiceConfirmAction,
  summary: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROJECT_HUB_VOICE_MAX_PROPOSAL_SUMMARY_CHARS),
  ),
  answerLabel: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS)),
  ),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  trigger: Schema.optionalKey(Schema.Literal("policy")),
  locked: Schema.optionalKey(Schema.Boolean),
});
export type ProjectHubVoiceActionProposal = typeof ProjectHubVoiceActionProposal.Type;

const ProjectHubVoiceEventEnvelopeFields = {
  callId: VoiceBoundedId,
  epoch: PositiveInt,
  seq: PositiveInt,
};

export const ProjectHubVoiceCallEventBody = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("capture"),
    state: ProjectHubVoiceCaptureState,
    fallbackReason: Schema.optionalKey(ProjectHubVoiceFallbackReason),
    interruptedUtteranceId: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("heard"),
    utteranceId: VoiceBoundedId,
    text: Schema.String,
    final: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.started"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    speaker: ProjectHubVoiceHubRef,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.text"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    text: Schema.String,
    clauseSeq: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.audio_end"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    clauseSeq: PositiveInt,
    lastAudioSeq: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.ended"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    reason: ProjectHubVoiceTurnEndReason,
  }),
  Schema.Struct({
    type: Schema.Literal("action.proposed"),
    proposal: ProjectHubVoiceActionProposal,
  }),
  Schema.Struct({
    type: Schema.Literal("action.cleared"),
    proposalId: VoiceBoundedId,
    reason: ProjectHubVoiceProposalClearReason,
    receipt: Schema.optionalKey(ProjectHubVoiceConfirmOutput),
  }),
  Schema.Struct({
    type: Schema.Literal("suspended"),
    reason: ProjectHubVoiceSuspendReason,
  }),
  Schema.Struct({
    type: Schema.Literal("resumed"),
    actionsSupported: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ProjectHubVoiceCallEventBody = typeof ProjectHubVoiceCallEventBody.Type;

export const ProjectHubVoiceCallEvent = Schema.Union([
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("capture"),
    state: ProjectHubVoiceCaptureState,
    fallbackReason: Schema.optionalKey(ProjectHubVoiceFallbackReason),
    interruptedUtteranceId: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("heard"),
    utteranceId: VoiceBoundedId,
    text: Schema.String,
    final: Schema.Boolean,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("turn.started"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    speaker: ProjectHubVoiceHubRef,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("turn.text"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    text: Schema.String,
    clauseSeq: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("turn.audio_end"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    clauseSeq: PositiveInt,
    lastAudioSeq: PositiveInt,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("turn.ended"),
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    reason: ProjectHubVoiceTurnEndReason,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("action.proposed"),
    proposal: ProjectHubVoiceActionProposal,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("action.cleared"),
    proposalId: VoiceBoundedId,
    reason: ProjectHubVoiceProposalClearReason,
    receipt: Schema.optionalKey(ProjectHubVoiceConfirmOutput),
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("suspended"),
    reason: ProjectHubVoiceSuspendReason,
  }),
  Schema.Struct({
    ...ProjectHubVoiceEventEnvelopeFields,
    type: Schema.Literal("resumed"),
    actionsSupported: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ProjectHubVoiceCallEvent = typeof ProjectHubVoiceCallEvent.Type;

const ProjectHubVoiceRoster = Schema.Array(ProjectHubVoiceHubRef).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(PROJECT_HUB_VOICE_MAX_ROSTER_HUBS),
  Schema.makeFilter(
    (roster) =>
      new Set(roster.map((ref) => ref.projectId)).size === roster.length &&
      new Set(roster.map((ref) => ref.environmentId)).size === 1,
    { expected: "1 to 5 distinct Hubs on the same environment" },
  ),
);

const ProjectHubVoiceSttConfig = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local"),
  }),
  Schema.Struct({
    kind: Schema.Literal("cloud"),
    provider: CloudSpeechProvider,
    model: Schema.optionalKey(CloudSpeechModelId),
  }),
]);
export type ProjectHubVoiceSttConfig = typeof ProjectHubVoiceSttConfig.Type;

const ProjectHubVoiceTtsConfig = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local"),
    model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    voice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    speed: Schema.optionalKey(
      Schema.Number.check(Schema.isBetween({ minimum: 0.7, maximum: 1.5 })),
    ),
    language: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("cloud"),
    provider: CloudSpeechSynthesisProvider,
    model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    voice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    speed: Schema.optionalKey(
      Schema.Number.check(Schema.isBetween({ minimum: 0.7, maximum: 1.5 })),
    ),
    language: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
    ),
  }),
]);
export type ProjectHubVoiceTtsConfig = typeof ProjectHubVoiceTtsConfig.Type;

const ProjectHubVoiceSpeechConfig = Schema.Struct({
  consentOpenAIRealtimeAndCascade: Schema.optionalKey(Schema.Boolean),
  speakerVoices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ projectId: ProjectId, voice: Schema.String.check(Schema.isMaxLength(160)) }),
    ).check(Schema.isMaxLength(5)),
  ),
  stt: Schema.optionalKey(ProjectHubVoiceSttConfig),
  tts: Schema.optionalKey(ProjectHubVoiceTtsConfig),
});
export type ProjectHubVoiceSpeechConfig = typeof ProjectHubVoiceSpeechConfig.Type;

export const ProjectHubVoiceOpenInput = Schema.Unknown.check(
  homeBytes(PROJECT_HUB_VOICE_MAX_CONTROL_BYTES),
).pipe(
  Schema.decodeTo(
    Schema.Struct({
      callId: Schema.optionalKey(VoiceBoundedId),
      deviceId: VoiceBoundedId,
      roster: ProjectHubVoiceRoster,
      supportsVoiceAutoRun: Schema.optionalKey(Schema.Boolean),
      speech: Schema.optionalKey(ProjectHubVoiceSpeechConfig),
    }),
  ),
);
export type ProjectHubVoiceOpenInput = typeof ProjectHubVoiceOpenInput.Type;

export const ProjectHubVoiceOpenOutput = Schema.Struct({
  callId: VoiceBoundedId,
  epoch: PositiveInt,
  grantToken: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  roster: ProjectHubVoiceRoster,
  capabilities: ProjectHubVoiceCapabilities,
});
export type ProjectHubVoiceOpenOutput = typeof ProjectHubVoiceOpenOutput.Type;

export const ProjectHubVoiceConfirmInput = Schema.Unknown.check(
  homeBytes(PROJECT_HUB_VOICE_MAX_CONTROL_BYTES),
).pipe(
  Schema.decodeTo(
    Schema.Struct({
      callId: VoiceBoundedId,
      epoch: PositiveInt,
      deviceId: Schema.optionalKey(VoiceBoundedId),
      proposalId: VoiceBoundedId,
      utteranceId: VoiceBoundedId,
      target: ProjectHubVoiceHubRef,
      action: ProjectHubVoiceConfirmAction,
    }),
  ),
);
export type ProjectHubVoiceConfirmInput = typeof ProjectHubVoiceConfirmInput.Type;

export const ProjectHubVoiceMediaErrorCode = Schema.Literals([
  "unauthorized",
  "invalid_grant",
  "control_frame_too_large",
  "invalid_control_frame",
  "unexpected_auth",
  "epoch_mismatch",
  "seq_replay",
  "audio_frame_too_large",
  "invalid_audio_frame",
  "handshake_timeout",
  "suspended_expired",
  "epoch_superseded",
  "access_revoked",
  "engine_error",
]);
export type ProjectHubVoiceMediaErrorCode = typeof ProjectHubVoiceMediaErrorCode.Type;

export const ProjectHubVoiceClientControlFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("auth"),
    nativeReconnect: Schema.optionalKey(Schema.Boolean),
    reconnectProof: Schema.optionalKey(TrimmedNonEmptyString),
    grantToken: TrimmedNonEmptyString,
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    deviceId: VoiceBoundedId,
    seq: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("heartbeat"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("mute"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    muted: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("cancel"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    generation: PositiveInt,
    playedMs: NonNegativeInt,
    clauseSeq: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("standup"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    command: Schema.Union([
      Schema.Struct({ type: Schema.Literal("round") }),
      Schema.Struct({ type: Schema.Literal("skip"), generation: PositiveInt }),
      Schema.Struct({
        type: Schema.Literals(["mute", "unmute", "pin", "unpin", "talk"]),
        projectId: ProjectId,
      }),
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("repeat"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("utterance.end"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    utteranceId: PositiveInt,
    aborted: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("playout.drained"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    turnId: VoiceBoundedId,
    generation: PositiveInt,
    clauseSeq: Schema.optionalKey(PositiveInt),
    decodeFailed: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("suspend"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    reason: ProjectHubVoiceSuspendReason,
  }),
  Schema.Struct({
    kind: Schema.Literal("resume"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("action.dismiss"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    proposalId: VoiceBoundedId,
  }),
  Schema.Struct({
    kind: Schema.Literal("action.restore"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    proposalId: VoiceBoundedId,
  }),
  Schema.Struct({
    kind: Schema.Literal("visibility"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    state: ProjectHubVoiceVisibilityState,
  }),
  Schema.Struct({
    kind: Schema.Literal("end"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
  }),
]);
export type ProjectHubVoiceClientControlFrame = typeof ProjectHubVoiceClientControlFrame.Type;

export const ProjectHubVoiceServerControlFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ready"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    capabilities: ProjectHubVoiceCapabilities,
    roster: ProjectHubVoiceRoster,
    heartbeatIntervalMs: PositiveInt,
    reconnectGrant: Schema.optionalKey(TrimmedNonEmptyString),
    actionsSupported: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("heartbeat.ack"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: ProjectHubVoiceCallEvent,
  }),
  Schema.Struct({
    kind: Schema.Literal("repeat_requested"),
    callId: VoiceBoundedId,
    epoch: PositiveInt,
    seq: PositiveInt,
    utteranceId: PositiveInt,
    reason: Schema.Literals(["input_overflow", "decode_error"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    callId: Schema.optionalKey(VoiceBoundedId),
    epoch: Schema.optionalKey(PositiveInt),
    code: ProjectHubVoiceMediaErrorCode,
    message: Schema.String,
    fatal: Schema.Boolean,
  }),
]);
export type ProjectHubVoiceServerControlFrame = typeof ProjectHubVoiceServerControlFrame.Type;

export type ProjectHubVoiceBinaryDirection = "uplink_pcm16" | "downlink_mp3";

export interface ProjectHubVoiceBinaryFrame {
  readonly direction: ProjectHubVoiceBinaryDirection;
  readonly epoch: number;
  /** Utterance ID for uplink PCM16 frames, or playback generation for downlink MP3 chunks. */
  readonly streamId: number;
  readonly seq: number;
  readonly payload: Uint8Array;
}

export type ProjectHubVoiceBinaryDecodeFailureReason =
  | "truncated_header"
  | "unsupported_version"
  | "invalid_direction"
  | "direction_mismatch"
  | "unsupported_flags"
  | "invalid_header_values"
  | "empty_payload"
  | "odd_pcm16_length"
  | "payload_too_large";

export type ProjectHubVoiceBinaryDecodeResult =
  | { readonly ok: true; readonly frame: ProjectHubVoiceBinaryFrame }
  | { readonly ok: false; readonly reason: ProjectHubVoiceBinaryDecodeFailureReason };

const BINARY_DIRECTION_UPLINK_PCM16 = 1;
const BINARY_DIRECTION_DOWNLINK_MP3 = 2;
const MAX_UINT32 = 0xffff_ffff;

function isPositiveUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_UINT32;
}

export function encodeProjectHubVoiceBinaryFrame(frame: ProjectHubVoiceBinaryFrame): Uint8Array {
  if (
    !isPositiveUint32(frame.epoch) ||
    !isPositiveUint32(frame.streamId) ||
    !isPositiveUint32(frame.seq)
  ) {
    throw new RangeError("Voice binary frame header integers must be positive uint32 values.");
  }
  const maxBytes =
    frame.direction === "uplink_pcm16"
      ? PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES
      : PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES;
  if (frame.payload.byteLength === 0 || frame.payload.byteLength > maxBytes) {
    throw new RangeError(
      `Voice binary frame payload (${frame.payload.byteLength} B) exceeds allowed range 1..${maxBytes} B.`,
    );
  }
  if (frame.direction === "uplink_pcm16" && frame.payload.byteLength % 2 !== 0) {
    throw new RangeError("Uplink PCM16 audio payload must have an even byte length.");
  }
  const out = new Uint8Array(PROJECT_HUB_VOICE_BINARY_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, PROJECT_HUB_VOICE_BINARY_VERSION);
  view.setUint8(
    1,
    frame.direction === "uplink_pcm16"
      ? BINARY_DIRECTION_UPLINK_PCM16
      : BINARY_DIRECTION_DOWNLINK_MP3,
  );
  view.setUint16(2, 0, false);
  view.setUint32(4, frame.epoch, false);
  view.setUint32(8, frame.streamId, false);
  view.setUint32(12, frame.seq, false);
  out.set(frame.payload, PROJECT_HUB_VOICE_BINARY_HEADER_BYTES);
  return out;
}

export function decodeProjectHubVoiceBinaryFrame(
  bytes: Uint8Array,
  expectedDirection?: ProjectHubVoiceBinaryDirection,
): ProjectHubVoiceBinaryDecodeResult {
  if (bytes.byteLength < PROJECT_HUB_VOICE_BINARY_HEADER_BYTES) {
    return { ok: false, reason: "truncated_header" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== PROJECT_HUB_VOICE_BINARY_VERSION) {
    return { ok: false, reason: "unsupported_version" };
  }
  const directionByte = view.getUint8(1);
  const direction: ProjectHubVoiceBinaryDirection | null =
    directionByte === BINARY_DIRECTION_UPLINK_PCM16
      ? "uplink_pcm16"
      : directionByte === BINARY_DIRECTION_DOWNLINK_MP3
        ? "downlink_mp3"
        : null;
  if (direction === null) {
    return { ok: false, reason: "invalid_direction" };
  }
  if (expectedDirection !== undefined && direction !== expectedDirection) {
    return { ok: false, reason: "direction_mismatch" };
  }
  const flags = view.getUint16(2, false);
  if (flags !== 0) {
    return { ok: false, reason: "unsupported_flags" };
  }
  const epoch = view.getUint32(4, false);
  const streamId = view.getUint32(8, false);
  const seq = view.getUint32(12, false);
  if (epoch < 1 || streamId < 1 || seq < 1) {
    return { ok: false, reason: "invalid_header_values" };
  }
  const payload = bytes.subarray(PROJECT_HUB_VOICE_BINARY_HEADER_BYTES);
  if (payload.byteLength === 0) {
    return { ok: false, reason: "empty_payload" };
  }
  const maxBytes =
    direction === "uplink_pcm16"
      ? PROJECT_HUB_VOICE_MAX_UPLINK_AUDIO_BYTES
      : PROJECT_HUB_VOICE_MAX_DOWNLINK_AUDIO_BYTES;
  if (payload.byteLength > maxBytes) {
    return { ok: false, reason: "payload_too_large" };
  }
  if (direction === "uplink_pcm16" && payload.byteLength % 2 !== 0) {
    return { ok: false, reason: "odd_pcm16_length" };
  }
  return {
    ok: true,
    frame: {
      direction,
      epoch,
      streamId,
      seq,
      payload,
    },
  };
}

const FeedbackLine = Schema.String.check(Schema.isMaxLength(4000));
const Fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const FeedbackBrief = Schema.Struct({
  change: FeedbackLine,
  notes: FeedbackLine,
  expected: FeedbackLine,
  caption: FeedbackLine,
  width: PositiveInt.check(Schema.isLessThanOrEqualTo(2560)),
  height: PositiveInt.check(Schema.isLessThanOrEqualTo(2560)),
  marks: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["pin", "circle", "mask"]),
      x: Fraction,
      y: Fraction,
      width: Fraction,
      height: Fraction,
    }),
  ).check(Schema.isMaxLength(64)),
});
export type FeedbackBrief = typeof FeedbackBrief.Type;
export const RECORDING_MAX_DURATION_MS = 86_400_000;
export const RECORDING_MAX_PHRASES = 1_500;
const RECORDING_MAX_PHRASE_LENGTH = 32_768;
export const RECORDING_MAX_PHRASE_BYTES = PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
export const RECORDING_MAX_CLICKS = 500;
export const RECORDING_MAX_MARKDOWN_BYTES = PROVIDER_SEND_TURN_MAX_INPUT_CHARS;

const RecordingTime = NonNegativeInt.check(Schema.isLessThanOrEqualTo(RECORDING_MAX_DURATION_MS));
const RecordingDimension = PositiveInt.check(Schema.isLessThanOrEqualTo(1600));
export const RecordingBrief = Schema.Struct({
  version: Schema.Literal(2),
  duration: RecordingTime,
  modelSelection: ModelSelection,
  phrases: Schema.Array(
    Schema.Struct({
      start: RecordingTime,
      end: RecordingTime,
      text: Schema.String.check(Schema.isMaxLength(RECORDING_MAX_PHRASE_LENGTH)),
    }),
  ).check(Schema.isMaxLength(RECORDING_MAX_PHRASES)),
  clicks: Schema.Array(Schema.Struct({ at: RecordingTime, x: Fraction, y: Fraction })).check(
    Schema.isMaxLength(RECORDING_MAX_CLICKS),
  ),
  frames: Schema.Array(
    Schema.Struct({
      at: RecordingTime,
      width: RecordingDimension,
      height: RecordingDimension,
      sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(409600)),
      attachmentId: Schema.optionalKey(FeedbackAttachmentId),
      before: Schema.optionalKey(PositiveInt),
      after: Schema.optionalKey(PositiveInt),
    }),
  ).check(Schema.isMaxLength(8)),
}).check(
  Schema.makeFilter((b) => {
    const ids = b.frames.flatMap((f) => (f.attachmentId ? [f.attachmentId] : []));
    return (
      new Set(ids).size === ids.length &&
      b.phrases.reduce((n, p) => n + homeEncoder.encode(p.text).length, 0) <=
        RECORDING_MAX_PHRASE_BYTES &&
      b.frames.reduce((sum, f) => sum + f.sizeBytes, 0) <= 2097152 &&
      (b.phrases.some((p) => p.text.trim()) || b.frames.length > 0) &&
      b.phrases.every(
        (p, i) =>
          p.start >= (b.phrases[i - 1]?.end ?? 0) && p.end >= p.start && p.end <= b.duration,
      ) &&
      b.clicks.every((c, i) => c.at >= (b.clicks[i - 1]?.at ?? 0) && c.at <= b.duration) &&
      b.frames.every(
        (f, i) =>
          f.at > (b.frames[i - 1]?.at ?? -1) &&
          f.at <= b.duration &&
          !(f.before && f.after) &&
          (!f.before || f.at <= (b.clicks[f.before - 1]?.at ?? -1)) &&
          (!f.after || f.at >= (b.clicks[f.after - 1]?.at ?? Infinity)),
      )
    );
  }),
);
export type RecordingBrief = typeof RecordingBrief.Type;
export const ProjectHubFeedbackInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  deliveryId: Schema.String.check(Schema.isUUID()),
  brief: Schema.Union([FeedbackBrief, RecordingBrief]),
  action: Schema.Literals(["check", "send"]),
  images: Schema.Boolean,
  attachmentId: Schema.optional(FeedbackAttachmentId),
  sizeBytes: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(5 * 1024 * 1024))),
});
export type ProjectHubFeedbackInput = typeof ProjectHubFeedbackInput.Type;
