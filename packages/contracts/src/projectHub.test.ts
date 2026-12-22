import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyProjectHubRepoPath,
  classifyProjectHubRepoPaths,
  computeDndPauseUntilIso,
  computeNextAttentionTransitionMs,
  DEFAULT_PROJECT_BOARD_LEASE_MS,
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  evaluateAttentionSuppression,
  isProtectedUpstreamPath,
  isRecurringProjectHubTimer,
  isSensitiveForkReleasePath,
  MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
  ProjectBoardTask,
  ProjectDreamRun,
  ProjectDreamRunRevision,
  ProjectHubArtifactArchiveInput,
  ProjectHubArtifactListInput,
  ProjectHubArtifactPublishInput,
  ProjectHubArtifactReadInput,
  ProjectHubAttentionPolicy,
  ProjectHubBoardListPostsInput,
  ProjectHubBoardListPostsResult,
  ProjectHubCatchUpBrief,
  ProjectHubCircuitBreakerState,
  ProjectHubConfig,
  ProjectHubGrantReviewRoundInput,
  ProjectHubMemoryWriteInput,
  ProjectHubOutboxListInput,
  ProjectHubOutboxListResult,
  ProjectHubSlackAccessPolicy,
  ProjectHubSlackDirectory,
  ProjectHubSlackHubConfig,
  ProjectHubSlackStatus,
  ProjectHubSlackStatusSummary,
  ProjectHubSnapshot,
  ProjectHubSubscribeInput,
  ProjectHubTimerResumeInput,
  projectHubTimerStatus,
  ProjectHubUpdateConfigInput,
  ProjectInboxEvent,
  resolveReviewRoundPolicy,
} from "./projectHub.ts";

const decodeProjectHubConfig = Schema.decodeUnknownSync(ProjectHubConfig);
const decodeProjectHubSnapshot = Schema.decodeUnknownSync(ProjectHubSnapshot);
const decodeProjectDreamRunRevision = Schema.decodeUnknownSync(ProjectDreamRunRevision);
const decodeProjectBoardTask = Schema.decodeUnknownSync(ProjectBoardTask);
const decodeGrantReviewRoundInput = Schema.decodeUnknownSync(ProjectHubGrantReviewRoundInput);
const decodeAttentionPolicy = Schema.decodeUnknownSync(ProjectHubAttentionPolicy);

const LEGACY_CONFIG_WITHOUT_ROTATION = {
  projectId: "proj-legacy-109",
  enabled: true,
  goal: "Ship Project Hub",
  coordinatorThreadId: "thread-coord-legacy",
  coordinatorModelSelection: null,
  workerModelPreferences: {
    implementation: null,
    review: null,
  },
  attentionPolicy: {
    mode: "balanced",
    digestIntervalMinutes: 60,
  },
  dreamConfig: {
    enabled: false,
    modelSelection: null,
    idleMinutes: 30,
    minEvents: 5,
    lastDreamAt: null,
  },
  inboxCoalesceMs: 5_000,
  createdAt: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-09-20T00:00:00.000Z",
} as const;

describe("ProjectHubConfig wire compatibility", () => {
  it("decodes a legacy ProjectHubConfig payload without rotationConfig using defaults", () => {
    const decoded = decodeProjectHubConfig(LEGACY_CONFIG_WITHOUT_ROTATION);
    expect(decoded.rotationConfig).toEqual(DEFAULT_PROJECT_HUB_ROTATION_CONFIG);
    expect(decoded.reviewPolicy).toEqual(DEFAULT_PROJECT_HUB_REVIEW_POLICY);
    expect(decoded.allowCrossProjectMessages).toBe(true);
    expect(decoded.maxWakesPerHour).toBe(DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR);
    expect(DEFAULT_PROJECT_HUB_MAX_WAKES_PER_HOUR).toBe(50);
    expect(DEFAULT_PROJECT_BOARD_LEASE_MS).toBe(25 * 60_000);
  });

  it("validates maxWakesPerHour bounds and decodes legacy/upgraded circuitBreaker payloads", () => {
    const decodeUpdate = Schema.decodeUnknownSync(ProjectHubUpdateConfigInput);
    const decodeBreaker = Schema.decodeUnknownSync(ProjectHubCircuitBreakerState);

    expect(
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      }).maxWakesPerHour,
    ).toBe(5);
    expect(
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR,
      }).maxWakesPerHour,
    ).toBe(200);
    expect(() =>
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MIN_PROJECT_HUB_MAX_WAKES_PER_HOUR - 1,
      }),
    ).toThrow();
    expect(() =>
      decodeUpdate({
        projectId: "proj-1",
        maxWakesPerHour: MAX_PROJECT_HUB_MAX_WAKES_PER_HOUR + 1,
      }),
    ).toThrow();

    const legacyBreaker = decodeBreaker({
      wakesInWindow: 20,
      maxWakesPerHour: 20,
      tripped: true,
      cooldownUntil: "2026-11-28T16:00:00.000Z",
    });
    expect(legacyBreaker.tripReason).toBeUndefined();
    expect(legacyBreaker.consecutiveFailures).toBeUndefined();
    expect(legacyBreaker.rapidWakesInWindow).toBeUndefined();

    const upgradedBreaker = decodeBreaker({
      wakesInWindow: 7,
      maxWakesPerHour: 80,
      tripped: true,
      cooldownUntil: "2026-11-28T16:05:00.000Z",
      tripReason: "tight_loop",
      consecutiveFailures: 0,
      rapidWakesInWindow: 5,
    });
    expect(upgradedBreaker.tripReason).toBe("tight_loop");
    expect(upgradedBreaker.rapidWakesInWindow).toBe(5);
  });

  it("preserves explicit allowCrossProjectMessages false when present", () => {
    const decoded = decodeProjectHubConfig({
      ...LEGACY_CONFIG_WITHOUT_ROTATION,
      allowCrossProjectMessages: false,
    });
    expect(decoded.allowCrossProjectMessages).toBe(false);
  });

  it("decodes a legacy ProjectHubSnapshot whose config omits rotationConfig", () => {
    const decoded = decodeProjectHubSnapshot({
      projectId: "proj-legacy-109",
      config: LEGACY_CONFIG_WITHOUT_ROTATION,
      channels: [],
      tasks: [],
      recentPosts: [],
      memoryFiles: [],
      artifacts: [],
      timers: [],
      outbox: [],
      recentInbox: [],
      revision: 1,
    });
    expect(decoded.config?.rotationConfig).toEqual(DEFAULT_PROJECT_HUB_ROTATION_CONFIG);
    expect(decoded.recentDreamRuns).toEqual([]);
    expect(decoded.circuitBreaker).toEqual(DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE);
    expect(decoded.inboxCounts).toBeUndefined();

    const withCounts = decodeProjectHubSnapshot({
      projectId: "proj-legacy-109",
      config: LEGACY_CONFIG_WITHOUT_ROTATION,
      channels: [],
      tasks: [],
      recentPosts: [],
      memoryFiles: [],
      artifacts: [],
      timers: [],
      outbox: [],
      recentInbox: [],
      inboxCounts: {
        pending: 3,
        processing: 1,
        completed: 45,
        failed: 2,
        superseded: 0,
      },
      revision: 2,
    });
    expect(withCounts.inboxCounts).toEqual({
      pending: 3,
      processing: 1,
      completed: 45,
      failed: 2,
      superseded: 0,
    });
  });

  it("preserves explicit rotationConfig values when present", () => {
    const customRotation = {
      enabled: false,
      maxTurnsBeforeRotate: 25,
      maxHoursBeforeRotate: 12,
      lastRotatedAt: "2026-09-21T12:00:00.000Z",
      rotationCount: 3,
    } as const;
    const decoded = decodeProjectHubConfig({
      ...LEGACY_CONFIG_WITHOUT_ROTATION,
      rotationConfig: customRotation,
    });
    expect(decoded.rotationConfig).toEqual(customRotation);
  });

  it("decodes legacy, v8, v9, and v10 ProjectDreamRunRevision entries with optional before metadata fields", () => {
    const legacy = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-1",
      beforeRevision: 1,
      afterRevision: 2,
    });
    expect(legacy.beforeRevisionId).toBeUndefined();
    expect(legacy.beforeSha256).toBeUndefined();
    expect(legacy.beforeSummary).toBeUndefined();
    expect(legacy.beforePinned).toBeUndefined();

    const withShaOnly = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-2",
      beforeRevision: 2,
      beforeSha256: "a".repeat(64),
      afterRevision: 3,
    });
    expect(withShaOnly.beforeRevisionId).toBeUndefined();
    expect(withShaOnly.beforeSha256).toBe("a".repeat(64));
    expect(withShaOnly.beforeSummary).toBeUndefined();
    expect(withShaOnly.beforePinned).toBeUndefined();

    const withRevisionId = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-3",
      beforeRevision: 3,
      beforeRevisionId: "rev-before-3",
      beforeSha256: "b".repeat(64),
      afterRevision: 4,
    });
    expect(withRevisionId.beforeRevisionId).toBe("rev-before-3");
    expect(withRevisionId.beforeSha256).toBe("b".repeat(64));
    expect(withRevisionId.beforeSummary).toBeUndefined();
    expect(withRevisionId.beforePinned).toBeUndefined();

    const withBeforeMetadata = decodeProjectDreamRunRevision({
      relPath: "decisions.md",
      revisionId: "rev-4",
      beforeRevision: 4,
      beforeRevisionId: "rev-before-4",
      beforeSha256: "c".repeat(64),
      beforeSummary: "Original pre-v3 summary",
      beforePinned: true,
      afterRevision: 5,
    });
    expect(withBeforeMetadata.beforeSummary).toBe("Original pre-v3 summary");
    expect(withBeforeMetadata.beforePinned).toBe(true);

    const withEmptyAndFalseMetadata = decodeProjectDreamRunRevision({
      relPath: "notes.md",
      revisionId: "rev-5",
      beforeRevision: 1,
      beforeRevisionId: "rev-before-5",
      beforeSha256: "d".repeat(64),
      beforeSummary: "",
      beforePinned: false,
      afterRevision: 2,
    });
    expect(withEmptyAndFalseMetadata.beforeSummary).toBe("");
    expect(withEmptyAndFalseMetadata.beforePinned).toBe(false);

    const withNullBeforeFields = decodeProjectDreamRunRevision({
      relPath: "topics/new.md",
      revisionId: "rev-6",
      beforeRevision: null,
      beforeRevisionId: null,
      beforeSha256: null,
      beforeSummary: null,
      beforePinned: null,
      afterRevision: 1,
    });
    expect(withNullBeforeFields.beforeRevisionId).toBeNull();
    expect(withNullBeforeFields.beforeSha256).toBeNull();
    expect(withNullBeforeFields.beforeSummary).toBeNull();
    expect(withNullBeforeFields.beforePinned).toBeNull();
  });

  it("decodes ProjectDreamRun with and without T-306 diagnostics for wire compatibility", () => {
    const decodeDreamRun = Schema.decodeUnknownSync(ProjectDreamRun);
    const baseRun = {
      id: "dream-run-wire-1",
      projectId: "proj-legacy-109",
      trigger: "scheduled",
      status: "completed",
      modelSelection: null,
      summary: "Consolidated memory",
      changedPaths: ["MEMORY.md"],
      revisionIds: ["rev-1"],
      revisions: [],
      errorMessage: null,
      startedAt: "2026-11-28T03:00:00.000Z",
      completedAt: "2026-11-28T03:00:05.000Z",
      revertedAt: null,
    };
    const withoutDiagnostics = decodeDreamRun(baseRun);
    expect(withoutDiagnostics.diagnostics).toBeUndefined();

    const withDiagnostics = decodeDreamRun({
      ...baseRun,
      status: "failed",
      errorMessage: "dream.executor.llm: 401 Unauthorized",
      diagnostics: {
        codeDriftCount: 2,
        codeDriftPaths: ["apps/server/src/deleted.ts", "docs/old.md"],
        weeklyRollupPaths: ["episodic/weekly/2026-W46.md"],
        proposedTaskCount: 1,
        preservedOpenUserRequests: true,
        briefOutboxMessageId: "outbox-brief-1",
        error: {
          provider: "codex",
          model: "gpt-5.3-codex",
          stage: "llm_generation",
          category: "auth",
          hint: "Authentication failed. Re-authenticate or check API credentials in Settings -> Providers.",
        },
      },
    });
    expect(withDiagnostics.diagnostics?.codeDriftCount).toBe(2);
    expect(withDiagnostics.diagnostics?.error?.category).toBe("auth");
  });

  it("supports legacy and upgraded ProjectHubSubscribeInput shapes for cross-project snapshot compatibility", () => {
    const decodeSubscribe = Schema.decodeUnknownSync(ProjectHubSubscribeInput);
    expect(decodeSubscribe({ projectId: "proj-legacy-109" })).toEqual({
      projectId: "proj-legacy-109",
    });
    expect(
      decodeSubscribe({ projectId: "proj-legacy-109", includeCrossProjectEvents: true }),
    ).toEqual({
      projectId: "proj-legacy-109",
      includeCrossProjectEvents: true,
    });
    expect(
      decodeSubscribe({
        projectId: "proj-legacy-109",
        includeCrossProjectEvents: true,
        includeAwaitingInputEvents: true,
      }),
    ).toEqual({
      projectId: "proj-legacy-109",
      includeCrossProjectEvents: true,
      includeAwaitingInputEvents: true,
    });

    const preT210EventKind = Schema.Literals([
      "user_message",
      "thread_completed",
      "thread_failed",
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
      "manual_wake",
    ]);
    const preT210EventSchema = Schema.Struct({
      ...ProjectInboxEvent.fields,
      kind: preT210EventKind,
    });
    const baseEvent = {
      id: "evt-fed-1",
      projectId: "proj-legacy-109",
      sourceType: "system",
      sourceId: "proj-alpha",
      dedupeKey: null,
      priority: 20,
      payload: { sourceProjectId: "proj-alpha", hopCount: 1, body: "Hello" },
      status: "pending",
      coalescedIntoBatchId: null,
      coordinatorRunId: null,
      createdAt: "2026-11-28T00:00:00.000Z",
      processedAt: null,
    };

    expect(() =>
      Schema.decodeUnknownSync(preT210EventSchema)({
        ...baseEvent,
        kind: "cross_project_message",
      }),
    ).toThrow();
    expect(
      Schema.decodeUnknownSync(preT210EventSchema)({
        ...baseEvent,
        kind: "manual_wake",
      }).payload,
    ).toEqual(baseEvent.payload);
  });

  it("decodes legacy and upgraded reviewPolicy on ProjectHubConfig and reviewRound on ProjectBoardTask", () => {
    const withCustomPolicy = decodeProjectHubConfig({
      ...LEGACY_CONFIG_WITHOUT_ROTATION,
      reviewPolicy: { maxRounds: 3, escalateUnresolvedP1: false },
    });
    expect(withCustomPolicy.reviewPolicy).toEqual({
      maxRounds: 3,
      escalateUnresolvedP1: false,
    });

    expect(() =>
      decodeProjectHubConfig({
        ...LEGACY_CONFIG_WITHOUT_ROTATION,
        reviewPolicy: { maxRounds: 0, escalateUnresolvedP1: true },
      }),
    ).toThrow();

    const legacyTask = {
      id: "task-legacy-1",
      projectId: "proj-legacy-109",
      channelId: "chan-tasks",
      seq: 1,
      title: "Legacy task without reviewRound",
      description: "",
      status: "ready",
      priority: 50,
      labels: [],
      dependsOn: [],
      claimedByThreadId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultArtifactIds: [],
      linkedPrUrl: null,
      linkedBranch: null,
      createdByThreadId: null,
      createdAt: "2026-09-20T00:00:00.000Z",
      updatedAt: "2026-09-20T00:00:00.000Z",
      completedAt: null,
    } as const;

    expect(decodeProjectBoardTask(legacyTask).reviewRound).toBe(0);
    expect(decodeProjectBoardTask(legacyTask).reviewBonusRounds).toBe(0);
    expect(decodeProjectBoardTask({ ...legacyTask, reviewRound: 3 }).reviewRound).toBe(3);
    expect(decodeProjectBoardTask({ ...legacyTask, reviewBonusRounds: 2 }).reviewBonusRounds).toBe(
      2,
    );
    expect(() => decodeProjectBoardTask({ ...legacyTask, reviewRound: -1 })).toThrow();
    expect(() => decodeProjectBoardTask({ ...legacyTask, reviewBonusRounds: -1 })).toThrow();
    expect(DEFAULT_PROJECT_HUB_REVIEW_POLICY.maxRounds).toBe(2);

    expect(
      decodeGrantReviewRoundInput({ projectId: "proj-1", taskId: "task-1", rounds: 1 }),
    ).toEqual({
      projectId: "proj-1",
      taskId: "task-1",
      rounds: 1,
    });
    expect(decodeGrantReviewRoundInput({ projectId: "proj-1", scopeKey: "pr:42" })).toEqual({
      projectId: "proj-1",
      scopeKey: "pr:42",
    });
    expect(() => decodeGrantReviewRoundInput({ projectId: "proj-1" })).toThrow();
    expect(() =>
      decodeGrantReviewRoundInput({ projectId: "proj-1", taskId: "task-1", rounds: 6 }),
    ).toThrow();
  });

  it("resolves severity-gated review-convergence stages across default and custom maxRounds", () => {
    const r0 = resolveReviewRoundPolicy(0, 4);
    expect(r0.stage).toBe("not_started");
    expect(r0.allowDeclineNonBlockers).toBe(false);
    expect(r0.outboxLevel).toBeNull();

    const r1 = resolveReviewRoundPolicy(1, 4);
    expect(r1.stage).toBe("full_review");
    expect(r1.allowedSeverities).toEqual(["P1", "P2"]);
    expect(r1.allowDeclineNonBlockers).toBe(false);

    const r2 = resolveReviewRoundPolicy(2, 4);
    expect(r2.stage).toBe("full_review");
    expect(r2.allowedSeverities).toEqual(["P1", "P2"]);

    const r3 = resolveReviewRoundPolicy(3, 4);
    expect(r3.stage).toBe("p1_and_regressions");
    expect(r3.allowedSeverities).toEqual(["P1"]);
    expect(r3.allowRegressions).toBe(true);
    expect(r3.allowDeclineNonBlockers).toBe(true);

    const r4 = resolveReviewRoundPolicy(4, 4);
    expect(r4.stage).toBe("blocker_verification");
    expect(r4.allowedSeverities).toEqual(["P1"]);
    expect(r4.allowDeclineNonBlockers).toBe(true);
    expect(r4.shouldEscalateUnresolvedP1).toBe(false);

    const r5 = resolveReviewRoundPolicy(5, 4);
    expect(r5.stage).toBe("escalate_or_close");
    expect(r5.shouldEscalateUnresolvedP1).toBe(true);
    expect(r5.outboxLevel).toBe("attention");
    expect(r5.allowDeclineNonBlockers).toBe(true);

    const r5NoEscalate = resolveReviewRoundPolicy(5, 4, { escalateUnresolvedP1: false });
    expect(r5NoEscalate.stage).toBe("escalate_or_close");
    expect(r5NoEscalate.shouldEscalateUnresolvedP1).toBe(false);
    expect(r5NoEscalate.outboxLevel).toBeNull();

    expect(resolveReviewRoundPolicy(1, 1).stage).toBe("full_review");
    expect(resolveReviewRoundPolicy(2, 1).stage).toBe("escalate_or_close");
    expect(resolveReviewRoundPolicy(1, 2).stage).toBe("full_review");
    expect(resolveReviewRoundPolicy(2, 2).stage).toBe("blocker_verification");
    expect(resolveReviewRoundPolicy(2, 3).stage).toBe("p1_and_regressions");
    expect(resolveReviewRoundPolicy(3, 3).stage).toBe("blocker_verification");
    expect(resolveReviewRoundPolicy(5, 6).stage).toBe("p1_and_regressions");
    expect(resolveReviewRoundPolicy(6, 6).stage).toBe("blocker_verification");
  });

  it("evaluates manual DND, overnight quiet hours, timezones, and session pause expiration", () => {
    const overnightPolicy = decodeAttentionPolicy({
      mode: "balanced",
      digestIntervalMinutes: 60,
      quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezone: "America/New_York",
      },
    });

    // 2026-11-28T04:00:00Z = 23:00 EST -> inside overnight quiet hours.
    const duringQuietMs = Date.parse("2026-11-28T04:00:00.000Z");
    expect(evaluateAttentionSuppression(duringQuietMs, overnightPolicy)).toEqual({
      suppressed: true,
      activeReason: "quiet_hours",
      paused: false,
      pausedReason: null,
      pausedUntil: null,
      manualDndEnabled: false,
      inQuietHoursWindow: true,
    });
    expect(computeDndPauseUntilIso(duringQuietMs, overnightPolicy)).toBe(
      "2026-11-28T12:00:00.000Z",
    );

    // Paused for the current quiet-hours session.
    const pausedQuietPolicy = {
      ...overnightPolicy,
      dndPausedUntil: "2026-11-28T12:00:00.000Z",
    };
    expect(evaluateAttentionSuppression(duringQuietMs, pausedQuietPolicy)).toEqual({
      suppressed: false,
      activeReason: null,
      paused: true,
      pausedReason: "quiet_hours",
      pausedUntil: "2026-11-28T12:00:00.000Z",
      manualDndEnabled: false,
      inQuietHoursWindow: true,
    });

    // Manual DND active during daytime + 4h default session pause + auto-expiry after pause window.
    const daytimeMs = Date.parse("2026-11-28T14:00:00.000Z");
    const manualDndPolicy = {
      ...overnightPolicy,
      dndEnabled: true,
    };
    expect(evaluateAttentionSuppression(daytimeMs, manualDndPolicy)).toMatchObject({
      suppressed: true,
      activeReason: "dnd",
      paused: false,
      manualDndEnabled: true,
      inQuietHoursWindow: false,
    });
    const dndPausedUntil = computeDndPauseUntilIso(daytimeMs, manualDndPolicy);
    expect(dndPausedUntil).toBe("2026-11-28T18:00:00.000Z");
    expect(
      evaluateAttentionSuppression(Date.parse("2026-11-28T15:00:00.000Z"), {
        ...manualDndPolicy,
        dndPausedUntil,
      }),
    ).toMatchObject({
      suppressed: false,
      paused: true,
      pausedReason: "dnd",
      pausedUntil: dndPausedUntil,
    });
    expect(
      evaluateAttentionSuppression(Date.parse("2026-11-28T18:01:00.000Z"), {
        ...manualDndPolicy,
        dndPausedUntil,
      }),
    ).toMatchObject({
      suppressed: true,
      activeReason: "dnd",
      paused: false,
    });

    // Both manual DND and quiet hours active simultaneously.
    expect(evaluateAttentionSuppression(duringQuietMs, manualDndPolicy)).toMatchObject({
      suppressed: true,
      activeReason: "both",
      manualDndEnabled: true,
      inQuietHoursWindow: true,
    });
    expect(computeDndPauseUntilIso(duringQuietMs, manualDndPolicy)).toBe(
      "2026-11-28T12:00:00.000Z",
    );
  });

  it("evaluates quiet hours with fallback server timezone and computes next start/end/pause transitions", () => {
    const serverLocalPolicy = decodeAttentionPolicy({
      mode: "balanced",
      digestIntervalMinutes: 60,
      quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 7,
      },
    });

    // 2026-11-28T23:30:00Z is 23:30 in Europe/London (inside 22-07) and 18:30 in America/New_York (outside 22-07).
    const instantMs = Date.parse("2026-11-28T23:30:00.000Z");
    expect(
      evaluateAttentionSuppression(instantMs, serverLocalPolicy, "Europe/London"),
    ).toMatchObject({
      suppressed: true,
      activeReason: "quiet_hours",
      inQuietHoursWindow: true,
    });
    expect(
      evaluateAttentionSuppression(instantMs, serverLocalPolicy, "America/New_York"),
    ).toMatchObject({
      suppressed: false,
      activeReason: null,
      inQuietHoursWindow: false,
    });

    // Next transition from 18:30 EST is quiet hours START at 22:00 EST (2026-11-29T03:00:00Z).
    expect(computeNextAttentionTransitionMs(instantMs, serverLocalPolicy, "America/New_York")).toBe(
      Date.parse("2026-11-29T03:00:00.000Z"),
    );
    // Next transition from 23:30 UTC (Europe/London) is quiet hours END at 07:00 UTC (2026-11-29T07:00:00Z).
    expect(computeNextAttentionTransitionMs(instantMs, serverLocalPolicy, "Europe/London")).toBe(
      Date.parse("2026-11-29T07:00:00.000Z"),
    );

    // When paused until an earlier timestamp, next transition picks the pause expiry.
    const earlierPauseIso = "2026-11-29T01:00:00.000Z";
    const earlierPauseMs = Date.parse(earlierPauseIso);
    expect(
      computeNextAttentionTransitionMs(
        instantMs,
        {
          ...serverLocalPolicy,
          dndPausedUntil: earlierPauseIso,
        },
        "Europe/London",
      ),
    ).toBe(earlierPauseMs);
  });

  it("decodes partial attentionPolicy patches and backward-compatible CatchUpBrief merged PR defaults", () => {
    const decodeUpdate = Schema.decodeUnknownSync(ProjectHubUpdateConfigInput);
    expect(
      decodeUpdate({
        projectId: "proj-1",
        attentionPolicy: { mode: "quiet" },
      }).attentionPolicy,
    ).toEqual({ mode: "quiet" });
    expect(
      decodeUpdate({
        projectId: "proj-1",
        attentionPolicy: { dndPausedUntil: null },
      }).attentionPolicy,
    ).toEqual({ dndPausedUntil: null });
    expect(
      decodeUpdate({
        projectId: "proj-1",
        attentionPolicy: { quietHours: { enabled: true, timezone: null } },
      }).attentionPolicy,
    ).toEqual({ quietHours: { enabled: true, timezone: null } });

    const decodeBrief = Schema.decodeUnknownSync(ProjectHubCatchUpBrief);
    const decodedLegacyBrief = decodeBrief({
      since: "2026-11-28T02:00:00.000Z",
      generatedAt: "2026-11-28T14:00:00.000Z",
      triggeredBy: "quiet_hours",
      pausedUntil: "2026-11-28T18:00:00.000Z",
      completedTasks: [],
      completedTasksTotal: 0,
      blockedOrFailedTasks: [],
      blockedOrFailedTasksTotal: 0,
      unreadOutbox: [],
      unreadOutboxTotal: 0,
      recentDecisionsAndReviews: [],
      recentDecisionsAndReviewsTotal: 0,
    });
    expect(decodedLegacyBrief.mergedPullRequests).toEqual([]);
    expect(decodedLegacyBrief.mergedPullRequestsTotal).toBe(0);
  });

  it("decodes legacy and upgraded ProjectHubArtifactReadInput (maxBytes) and ProjectHubArtifactPublishInput (createIfAbsent)", () => {
    const decodeRead = Schema.decodeUnknownSync(ProjectHubArtifactReadInput);
    const decodePublish = Schema.decodeUnknownSync(ProjectHubArtifactPublishInput);

    expect(
      decodeRead({
        projectId: "proj-1",
        artifactIdOrSlug: "metrics-json",
      }),
    ).toEqual({
      projectId: "proj-1",
      artifactIdOrSlug: "metrics-json",
    });

    expect(
      decodeRead({
        projectId: "proj-1",
        artifactIdOrSlug: "metrics-json",
        version: 2,
        maxBytes: 131_072,
      }),
    ).toEqual({
      projectId: "proj-1",
      artifactIdOrSlug: "metrics-json",
      version: 2,
      maxBytes: 131_072,
    });

    expect(() =>
      decodeRead({
        projectId: "proj-1",
        artifactIdOrSlug: "metrics-json",
        maxBytes: 0,
      }),
    ).toThrow();

    expect(
      decodePublish({
        projectId: "proj-1",
        slug: "metrics-json",
        title: "Metrics",
        kind: "json",
        content: "{}",
      }).createIfAbsent,
    ).toBeUndefined();

    expect(
      decodePublish({
        projectId: "proj-1",
        slug: "metrics-json",
        title: "Metrics",
        kind: "json",
        content: "{}",
        createIfAbsent: true,
      }).createIfAbsent,
    ).toBe(true);
  });

  it("classifies timer lifecycle states and validates timer resume and artifact archive/list inputs", () => {
    const recurring = { type: "interval" as const, everyMs: 60_000 };
    const oneShot = { type: "once" as const, runAt: "2026-11-30T10:00:00.000Z" };

    expect(isRecurringProjectHubTimer({ schedule: recurring })).toBe(true);
    expect(isRecurringProjectHubTimer({ schedule: oneShot })).toBe(false);

    expect(projectHubTimerStatus({ enabled: true, schedule: recurring, lastFiredAt: null })).toBe(
      "active",
    );
    expect(
      projectHubTimerStatus({
        enabled: false,
        schedule: recurring,
        lastFiredAt: "2026-11-30T09:00:00.000Z",
      }),
    ).toBe("paused");
    expect(
      projectHubTimerStatus({
        enabled: false,
        schedule: oneShot,
        lastFiredAt: "2026-11-30T10:00:00.000Z",
      }),
    ).toBe("fired");
    expect(projectHubTimerStatus({ enabled: false, schedule: oneShot, lastFiredAt: null })).toBe(
      "canceled",
    );
    expect(
      projectHubTimerStatus({
        enabled: false,
        schedule: oneShot,
        lastFiredAt: "2026-11-30T09:00:00.000Z",
      }),
    ).toBe("canceled");

    const decodeResume = Schema.decodeUnknownSync(ProjectHubTimerResumeInput);
    const decodeList = Schema.decodeUnknownSync(ProjectHubArtifactListInput);
    const decodeArchive = Schema.decodeUnknownSync(ProjectHubArtifactArchiveInput);

    expect(decodeResume({ projectId: "proj-1", timerId: "timer-1" })).toEqual({
      projectId: "proj-1",
      timerId: "timer-1",
    });
    expect(decodeList({ projectId: "proj-1", archivedOnly: true, kind: "markdown" })).toEqual({
      projectId: "proj-1",
      archivedOnly: true,
      kind: "markdown",
    });
    expect(decodeArchive({ projectId: "proj-1", artifactId: "art-1", archived: false })).toEqual({
      projectId: "proj-1",
      artifactId: "art-1",
      archived: false,
    });
  });

  it("decodes ProjectHubMemoryWriteInput with expectedRevision 0 for atomic create and rejects negative values", () => {
    const decodeWrite = Schema.decodeUnknownSync(ProjectHubMemoryWriteInput);

    expect(
      decodeWrite({
        projectId: "proj-1",
        relPath: "topics/notes.md",
        content: "# Notes",
        expectedRevision: 0,
      }).expectedRevision,
    ).toBe(0);

    expect(
      decodeWrite({
        projectId: "proj-1",
        relPath: "topics/notes.md",
        content: "# Notes",
        expectedRevision: 1,
      }).expectedRevision,
    ).toBe(1);

    expect(
      decodeWrite({
        projectId: "proj-1",
        relPath: "topics/notes.md",
        content: "# Notes",
      }).expectedRevision,
    ).toBeUndefined();

    expect(() =>
      decodeWrite({
        projectId: "proj-1",
        relPath: "topics/notes.md",
        content: "# Notes",
        expectedRevision: -1,
      }),
    ).toThrow();

    expect(() =>
      decodeWrite({
        projectId: "proj-1",
        relPath: "topics/notes.md",
        content: "# Notes",
        expectedRevision: 0.5,
      }),
    ).toThrow();
  });

  it("decodes Board and Outbox pagination contracts and snapshot counts with legacy compatibility", () => {
    const decodePostsIn = Schema.decodeUnknownSync(ProjectHubBoardListPostsInput);
    const decodePostsOut = Schema.decodeUnknownSync(ProjectHubBoardListPostsResult);
    const decodeOutboxIn = Schema.decodeUnknownSync(ProjectHubOutboxListInput);
    const decodeOutboxOut = Schema.decodeUnknownSync(ProjectHubOutboxListResult);

    expect(
      decodePostsIn({
        projectId: "proj-1",
        channelId: "chan-1",
        cursor: "eyJ2IjoxfQ",
        limit: 25,
      }),
    ).toEqual({
      projectId: "proj-1",
      channelId: "chan-1",
      cursor: "eyJ2IjoxfQ",
      limit: 25,
    });

    // Legacy server returning only `{ posts }` still decodes cleanly.
    expect(decodePostsOut({ posts: [] })).toEqual({ posts: [] });
    expect(
      decodePostsOut({
        posts: [],
        nextCursor: "eyJ2IjoxfQ",
        hasMore: true,
        totalCount: 57,
      }),
    ).toEqual({
      posts: [],
      nextCursor: "eyJ2IjoxfQ",
      hasMore: true,
      totalCount: 57,
    });

    expect(
      decodeOutboxIn({
        projectId: "proj-1",
        unreadOnly: true,
        status: "delivered",
        level: "attention",
        cursor: "eyJ2IjoxfQ",
        limit: 30,
      }),
    ).toEqual({
      projectId: "proj-1",
      unreadOnly: true,
      status: "delivered",
      level: "attention",
      cursor: "eyJ2IjoxfQ",
      limit: 30,
    });

    expect(
      decodeOutboxOut({
        messages: [],
        nextCursor: null,
        hasMore: false,
        totalCount: 120,
        unreadCount: 112,
        urgentUnreadCount: 4,
      }),
    ).toEqual({
      messages: [],
      nextCursor: null,
      hasMore: false,
      totalCount: 120,
      unreadCount: 112,
      urgentUnreadCount: 4,
    });

    const baseSnapshot = {
      projectId: "proj-1",
      config: null,
      channels: [],
      tasks: [],
      recentPosts: [],
      memoryFiles: [],
      artifacts: [],
      timers: [],
      outbox: [],
      recentInbox: [],
      revision: 1,
    };
    const legacySnapshot = decodeProjectHubSnapshot(baseSnapshot);
    expect(legacySnapshot.outboxCounts).toBeUndefined();
    expect(legacySnapshot.recentPostsTotalCount).toBeUndefined();
    expect(legacySnapshot.recentPostsNextCursor).toBeUndefined();

    const upgradedSnapshot = decodeProjectHubSnapshot({
      ...baseSnapshot,
      recentPostsTotalCount: 240,
      recentPostsNextCursor: "cursor-100",
      outboxCounts: {
        total: 180,
        unread: 115,
        urgentUnread: 3,
        pending: 2,
        delivered: 115,
        read: 50,
        dismissed: 10,
        suppressed: 3,
      },
    });
    expect(upgradedSnapshot.recentPostsTotalCount).toBe(240);
    expect(upgradedSnapshot.recentPostsNextCursor).toBe("cursor-100");
    expect(upgradedSnapshot.outboxCounts).toEqual({
      total: 180,
      unread: 115,
      urgentUnread: 3,
      pending: 2,
      delivered: 115,
      read: 50,
      dismissed: 10,
      suppressed: 3,
    });
  });
});

describe("ProjectHub repo path classification (sensitive fork release gate)", () => {
  it("classifies direct release pipeline inputs and review gate enforcers as sensitive_fork_release", () => {
    const sensitiveInputs = [
      "package.json",
      "./PACKAGE.JSON",
      "foo/../package.json",
      "apps/server/scripts/cli.ts",
      "./Apps\\Server\\Scripts\\CLI.ts",
      "apps/server/src/projectHub/ProjectOutboxService.ts",
      "apps/server/src/projectHub/sub/../ProjectOutboxService.ts",
      "packages/contracts/src/clientRpcPermissions.ts",
    ];
    for (const candidate of sensitiveInputs) {
      expect(classifyProjectHubRepoPath(candidate)).toBe("sensitive_fork_release");
      expect(isSensitiveForkReleasePath(candidate)).toBe(true);
      expect(isProtectedUpstreamPath(candidate)).toBe(false);
    }

    const classified = classifyProjectHubRepoPaths([
      "package.json",
      "apps/server/scripts/cli.ts",
      "apps/server/src/projectHub/ProjectOutboxService.ts",
      "packages/contracts/src/clientRpcPermissions.ts",
      "apps/web/src/components/ChatView.tsx",
    ]);
    expect(classified.protectedUpstreamPaths).toEqual([]);
    expect(classified.sensitiveForkReleasePaths).toEqual([
      "package.json",
      "apps/server/scripts/cli.ts",
      "apps/server/src/projectHub/ProjectOutboxService.ts",
      "packages/contracts/src/clientRpcPermissions.ts",
    ]);
  });
});

describe("ProjectHubSlackStatus wire compatibility", () => {
  it("decodes a pre-#218 Socket Mode status payload with backwards-compatible defaults", () => {
    const decodeSlackStatus = Schema.decodeUnknownSync(ProjectHubSlackStatus);
    const legacyPayload = {
      configured: true,
      enabled: true,
      connectionState: "connected",
      copiedStateBlocked: false,
      policyDeniedBy: null,
      teamId: "T05PNC06ZAL",
      teamName: "Pangram Labs",
      appId: "A0TESTAPP1",
      botUserId: "U_BOT_1",
      appTokenLast4: "1234",
      botTokenLast4: "5678",
      numConnections: 1,
      multiConnectionWarning: false,
      lastError: null,
      lastConnectedAt: "2026-12-08T18:00:00.000Z",
      users: [],
      hubs: [],
      pendingLinkCode: null,
      manifestYaml: "display_information:\n  name: B3\n",
      createAppUrl: "https://api.slack.com/apps?new_app=1",
    };

    const decoded = decodeSlackStatus(legacyPayload);
    expect(decoded.transportMode).toBe("socket_mode");
    expect(decoded.relayAvailable).toBe(false);
    expect(decoded.tunnelReachable).toBe(false);
    expect(decoded.installedByUserId).toBeNull();
    expect(decoded.reauthReason).toBeNull();

    const relayDecoded = decodeSlackStatus({
      ...legacyPayload,
      transportMode: "relay",
      relayAvailable: true,
      tunnelReachable: true,
      installedByUserId: "U_BEN",
      reauthReason: "tokens_revoked",
      connectionState: "reauth_required",
    });
    expect(relayDecoded.transportMode).toBe("relay");
    expect(relayDecoded.relayAvailable).toBe(true);
    expect(relayDecoded.tunnelReachable).toBe(true);
    expect(relayDecoded.installedByUserId).toBe("U_BEN");
    expect(relayDecoded.reauthReason).toBe("tokens_revoked");
  });

  it("decodes Slack ergonomics access policies, hub fields, capabilities, directory, and status summary", () => {
    const decodePolicy = Schema.decodeUnknownSync(ProjectHubSlackAccessPolicy);
    const decodePolicyExit = Schema.decodeUnknownExit(ProjectHubSlackAccessPolicy);
    expect(decodePolicy({ mode: "owner_only" })).toEqual({ mode: "owner_only" });
    expect(decodePolicy({ mode: "selected", userGroupIds: ["S01234567"] })).toEqual({
      mode: "selected",
      userGroupIds: ["S01234567"],
    });
    expect(decodePolicy({ mode: "shared_channel", includeGuests: false })).toEqual({
      mode: "shared_channel",
      includeGuests: false,
    });
    expect(decodePolicy({ mode: "workspace_members", includeGuests: true })).toEqual({
      mode: "workspace_members",
      includeGuests: true,
    });
    expect(decodePolicyExit({ mode: "shared_channel" })._tag).toBe("Failure");
    expect(decodePolicyExit({ mode: "selected" })._tag).toBe("Failure");

    const decodeHub = Schema.decodeUnknownSync(ProjectHubSlackHubConfig);
    expect(
      decodeHub({
        projectId: "proj-1",
        projectTitle: "Growth",
        hubEnabled: true,
        enabled: true,
        handle: "growth",
        homeChannelId: "C01234567",
        mirrorOutboxMode: "correlated_only",
        accessPolicy: { mode: "shared_channel", includeGuests: false },
        sharedHomeChannel: true,
        aliasSubteamId: "S01234567",
        personaName: "Growth Experiments",
        personaEmoji: ":chart_with_upwards_trend:",
      }),
    ).toMatchObject({
      sharedHomeChannel: true,
      aliasSubteamId: "S01234567",
      personaName: "Growth Experiments",
    });

    const decodeDirectory = Schema.decodeUnknownSync(ProjectHubSlackDirectory);
    expect(
      decodeDirectory({
        users: [
          {
            userId: "U_BEN",
            displayName: "Ben",
            realName: "Ben G",
            handle: "ben",
            avatarUrl: "https://avatars.slack-edge.com/ben.png",
            isGuest: false,
          },
        ],
        userGroups: [{ id: "S01234567", handle: "hub-growth", name: "Growth Hub", userCount: 1 }],
        channels: [{ id: "C01234567", name: "growth-general", isPrivate: false }],
        fetchedAt: "2026-12-22T19:00:00.000Z",
      }).channels,
    ).toHaveLength(1);

    const decodeSummary = Schema.decodeUnknownSync(ProjectHubSlackStatusSummary);
    expect(
      decodeSummary({
        connected: true,
        transportMode: "relay",
        enabled: true,
        handle: "growth",
        homeChannelId: "C01234567",
        sharedHomeChannel: true,
        aliasSubteamId: "S01234567",
        accessPolicyMode: "shared_channel",
      }).accessPolicyMode,
    ).toBe("shared_channel");
  });
});
