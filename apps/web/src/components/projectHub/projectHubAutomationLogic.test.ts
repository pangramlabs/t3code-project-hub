import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectInboxEvent } from "@t3tools/contracts/projectHub";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  computeMemoryLineDiff,
  findRevisionContent,
  formatCircuitBreakerAutoResumeEta,
  formatCircuitBreakerRemainingDuration,
  formatCoordinatorModelLabel,
  formatHourLabel,
  formatInboxPayloadPreview,
  isCircuitBreakerActivelyTripped,
  isQuietHoursRangeValid,
  parseMaxWakesPerHourDraft,
  resolveDreamRevisionDiff,
  resolveInboxStatusCounts,
  totalInboxCount,
} from "./projectHubAutomationLogic";

describe("projectHubAutomationLogic", () => {
  it("computes line-level diffs for created and modified memory files", () => {
    const created = computeMemoryLineDiff(null, "# Title\n- item 1");
    expect(created.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "added", text: "# Title" },
      { kind: "added", text: "- item 1" },
    ]);

    const modified = computeMemoryLineDiff(
      "# Decisions\n- Keep v1\n- Shared tail",
      "# Decisions\n- Upgrade to v2\n- Add automation tab\n- Shared tail",
    );
    expect(modified.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "context", text: "# Decisions" },
      { kind: "removed", text: "- Keep v1" },
      { kind: "added", text: "- Upgrade to v2" },
      { kind: "added", text: "- Add automation tab" },
      { kind: "context", text: "- Shared tail" },
    ]);
  });

  it("matches revisions by revisionId first and falls back to revision number", () => {
    const projectId = ProjectId.make("proj-1");
    const revisions = [
      {
        id: "rev-2",
        projectId,
        relPath: "MEMORY.md",
        revision: 2,
        content: "after",
        reason: "dream",
        actorThreadId: null,
        actorKind: "dream" as const,
        createdAt: "2026-11-28T01:00:00.000Z",
      },
      {
        id: "rev-1",
        projectId,
        relPath: "MEMORY.md",
        revision: 1,
        content: "before",
        reason: "seed",
        actorThreadId: null,
        actorKind: "system" as const,
        createdAt: "2026-11-28T00:00:00.000Z",
      },
    ];

    expect(findRevisionContent(revisions, 1, "rev-1")).toBe("before");
    expect(findRevisionContent(revisions, 2)).toBe("after");
    expect(findRevisionContent(revisions, null)).toBeNull();
    // When a revisionId is supplied, it is authoritative and must not substitute another row sharing the same revision number.
    expect(findRevisionContent(revisions, 1, "rev-outside-window")).toBeNull();
    expect(
      resolveDreamRevisionDiff(revisions, {
        beforeRevision: 1,
        beforeRevisionId: "rev-old-r1",
        afterRevision: 2,
        revisionId: "rev-2",
      }),
    ).toEqual({
      status: "unavailable",
      reason: "missing_before",
    });
    expect(
      resolveDreamRevisionDiff(revisions, {
        beforeRevision: 1,
        beforeRevisionId: "rev-1",
        afterRevision: 2,
        revisionId: "rev-old-r2",
      }),
    ).toEqual({
      status: "unavailable",
      reason: "missing_after",
    });
  });

  it("marks dream revision diff unavailable when beforeRevision is non-null but missing from fetched history", () => {
    const projectId = ProjectId.make("proj-1");
    const historyWindow = [
      {
        id: "rev-55",
        projectId,
        relPath: "MEMORY.md",
        revision: 55,
        content: "# Memory\n- Line 1\n- Line 2",
        reason: "dream",
        actorThreadId: null,
        actorKind: "dream" as const,
        createdAt: "2026-11-28T05:00:00.000Z",
      },
    ];

    // Existing file edited (beforeRevision = 54), but r54 fell outside the fetched 50-row slice.
    const missingBefore = resolveDreamRevisionDiff(historyWindow, {
      beforeRevision: 54,
      beforeRevisionId: "rev-54",
      afterRevision: 55,
      revisionId: "rev-55",
    });
    expect(missingBefore).toEqual({
      status: "unavailable",
      reason: "missing_before",
    });

    // Newly created file (beforeRevision = null) still renders all lines as added.
    const createdFile = resolveDreamRevisionDiff(historyWindow, {
      beforeRevision: null,
      beforeRevisionId: null,
      afterRevision: 55,
      revisionId: "rev-55",
    });
    expect(createdFile.status).toBe("ready");
    if (createdFile.status === "ready") {
      expect(createdFile.lines.every((line) => line.kind === "added")).toBe(true);
    }

    // Missing afterRevision also reports unavailable cleanly.
    const missingAfter = resolveDreamRevisionDiff(historyWindow, {
      beforeRevision: 1,
      beforeRevisionId: "rev-1",
      afterRevision: 2,
      revisionId: "rev-2",
    });
    expect(missingAfter).toEqual({
      status: "unavailable",
      reason: "missing_after",
    });
  });

  it("rejects enabled quiet hours when startHour === endHour and allows valid ranges", () => {
    expect(isQuietHoursRangeValid(true, 22, 22)).toBe(false);
    expect(isQuietHoursRangeValid(true, 0, 0)).toBe(false);
    expect(isQuietHoursRangeValid(true, 22, 7)).toBe(true);
    expect(isQuietHoursRangeValid(false, 22, 22)).toBe(true);
  });

  it("treats circuit breaker as healthy once cooldownUntil is in the past", () => {
    const nowMs = Date.parse("2026-11-28T16:00:00.000Z");
    expect(
      isCircuitBreakerActivelyTripped(
        {
          wakesInWindow: 20,
          maxWakesPerHour: 20,
          tripped: true,
          cooldownUntil: "2026-11-28T16:05:00.000Z",
        },
        nowMs,
      ),
    ).toBe(true);

    expect(
      isCircuitBreakerActivelyTripped(
        {
          wakesInWindow: 20,
          maxWakesPerHour: 20,
          tripped: true,
          cooldownUntil: "2026-11-28T16:00:00.000Z",
        },
        nowMs,
      ),
    ).toBe(false);

    expect(
      isCircuitBreakerActivelyTripped(
        {
          wakesInWindow: 20,
          maxWakesPerHour: 20,
          tripped: true,
          cooldownUntil: "2026-11-28T15:55:00.000Z",
        },
        nowMs,
      ),
    ).toBe(false);
  });

  it("formats inherited coordinator model labels using provider display names when available", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("codex-default"),
      model: "gpt-5.4",
    };
    expect(
      formatCoordinatorModelLabel(selection, [
        { instanceId: "codex-default", displayName: "Codex", driverKind: "codex" },
      ]),
    ).toBe("Codex/gpt-5.4");
    expect(formatCoordinatorModelLabel(selection)).toBe("codex-default/gpt-5.4");
  });

  it("resolves server inboxCounts when present and falls back to recentInbox for older servers", () => {
    const projectId = ProjectId.make("proj-1");
    const sampleEvent: ProjectInboxEvent = {
      id: "ev-1",
      projectId,
      kind: "task_completed",
      sourceType: "board",
      sourceId: "task-1",
      dedupeKey: null,
      priority: 20,
      payload: {},
      status: "pending",
      coalescedIntoBatchId: null,
      coordinatorRunId: null,
      createdAt: "2026-11-28T15:00:00.000Z",
      processedAt: null,
    };

    const fromServer = resolveInboxStatusCounts({
      recentInbox: [sampleEvent],
      inboxCounts: { pending: 3, processing: 1, completed: 45, failed: 2, superseded: 0 },
    });
    expect(fromServer).toEqual({
      pending: 3,
      processing: 1,
      completed: 45,
      failed: 2,
      superseded: 0,
    });
    expect(totalInboxCount(fromServer)).toBe(51);

    const legacyFallback = resolveInboxStatusCounts({
      recentInbox: [sampleEvent],
    });
    expect(legacyFallback).toEqual({
      pending: 1,
      processing: 0,
      completed: 0,
      failed: 0,
      superseded: 0,
    });
  });

  it("formats quiet-hours labels and inbox payloads safely", () => {
    expect(formatHourLabel(0)).toBe("00:00");
    expect(formatHourLabel(7)).toBe("07:00");
    expect(formatHourLabel(22)).toBe("22:00");
    expect(formatInboxPayloadPreview({ reason: "Manual wake" })).toContain('"Manual wake"');
  });

  it("formats exact circuit breaker auto-resume ETAs and validates maxWakesPerHour drafts", () => {
    expect(formatCircuitBreakerRemainingDuration(500)).toBe("1s");
    expect(formatCircuitBreakerRemainingDuration(45_000)).toBe("45s");
    expect(formatCircuitBreakerRemainingDuration(5 * 60_000)).toBe("5m");
    expect(formatCircuitBreakerRemainingDuration(60 * 60_000)).toBe("1h");
    expect(formatCircuitBreakerRemainingDuration(75 * 60_000)).toBe("1h 15m");
    expect(formatCircuitBreakerRemainingDuration(26 * 60 * 60_000)).toBe("1d 2h");

    const nowMs = Date.parse("2026-11-28T16:00:00.000Z");
    const eta = formatCircuitBreakerAutoResumeEta("2026-11-28T16:05:00.000Z", nowMs);
    expect(eta).not.toBeNull();
    expect(eta!.remainingLabel).toBe("5m");
    expect(eta!.exactTimeLabel.length).toBeGreaterThan(0);

    expect(formatCircuitBreakerAutoResumeEta("2026-11-28T15:59:00.000Z", nowMs)).toBeNull();
    expect(formatCircuitBreakerAutoResumeEta(null, nowMs)).toBeNull();

    expect(parseMaxWakesPerHourDraft("5")).toBe(5);
    expect(parseMaxWakesPerHourDraft("50")).toBe(50);
    expect(parseMaxWakesPerHourDraft("200")).toBe(200);
    expect(parseMaxWakesPerHourDraft("4")).toBeNull();
    expect(parseMaxWakesPerHourDraft("201")).toBeNull();
    expect(parseMaxWakesPerHourDraft("")).toBeNull();
    expect(parseMaxWakesPerHourDraft("12.5")).toBeNull();
    expect(parseMaxWakesPerHourDraft("-10")).toBeNull();
  });
});
