import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectHubTimer } from "@t3tools/contracts/projectHub";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  AUTOMATION_ALL_WEEKDAYS,
  AUTOMATION_BUSINESS_WEEKDAYS,
  automationDraftRunAt,
  automationTimerKindForMode,
  buildAutomationScheduleFromDraft,
  createEmptyAutomationDraft,
  decomposeIntervalMs,
  formatAutomationScheduleError,
  formatAutomationScheduleSummary,
  formatNextFireRelative,
  formatWallClockTime,
  isEveryDaySelection,
  isSystemManagedHubTimer,
  isWeekdaysSelection,
  planAutomationSave,
  timerToAutomationDraft,
  toDateTimeLocalInputValue,
  toggleWeekday,
} from "./projectHubAutomationSchedule.ts";

const PROJECT_ID = ProjectId.make("proj-sched-test");

function makeTimer(overrides: Partial<ProjectHubTimer>): ProjectHubTimer {
  return {
    id: "timer-1",
    projectId: PROJECT_ID,
    kind: "fixed_time",
    title: "Daily summary",
    promptHint: "Summarize recent changes",
    schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "America/New_York" },
    cancelOnEventKey: null,
    enabled: true,
    nextFireAt: "2026-12-04T14:00:00.000Z",
    lastFiredAt: null,
    createdByThreadId: null,
    createdAt: "2026-12-03T12:00:00.000Z",
    updatedAt: "2026-12-03T12:00:00.000Z",
    ...overrides,
  };
}

describe("projectHubAutomationSchedule", () => {
  it("decomposes intervals cleanly into days, hours, minutes, and non-exact ms", () => {
    expect(decomposeIntervalMs(7_200_000)).toEqual({
      value: "2",
      count: 2,
      unit: "hours",
      exact: true,
    });
    expect(decomposeIntervalMs(86_400_000)).toEqual({
      value: "1",
      count: 1,
      unit: "days",
      exact: true,
    });
    expect(decomposeIntervalMs(3 * 86_400_000)).toEqual({
      value: "3",
      count: 3,
      unit: "days",
      exact: true,
    });
    expect(decomposeIntervalMs(45 * 60_000)).toEqual({
      value: "45",
      count: 45,
      unit: "minutes",
      exact: true,
    });
    expect(decomposeIntervalMs(90_000)).toEqual({
      value: "2",
      count: 2,
      unit: "minutes",
      exact: false,
    });
  });

  it("loads an existing 7200000ms timer into 2 hours and preserves non-exact ms when unchanged", () => {
    const twoHourTimer = makeTimer({
      kind: "interval",
      schedule: { type: "interval", everyMs: 7_200_000 },
    });
    const draft = timerToAutomationDraft(twoHourTimer);
    expect(draft.mode).toBe("interval");
    expect(draft.intervalValue).toBe("2");
    expect(draft.intervalUnit).toBe("hours");
    expect(buildAutomationScheduleFromDraft(draft)).toEqual({
      ok: true,
      schedule: { type: "interval", everyMs: 7_200_000 },
    });

    const editedToDays = buildAutomationScheduleFromDraft({
      ...draft,
      intervalValue: "3",
      intervalUnit: "days",
    });
    expect(editedToDays).toEqual({
      ok: true,
      schedule: { type: "interval", everyMs: 3 * 86_400_000 },
    });

    // Non-exact 90_000 ms timer stays exact if user does not edit the interval fields.
    const subMinuteTimer = makeTimer({
      kind: "dream",
      schedule: { type: "interval", everyMs: 90_000 },
    });
    const subMinuteDraft = timerToAutomationDraft(subMinuteTimer);
    expect(buildAutomationScheduleFromDraft(subMinuteDraft)).toEqual({
      ok: true,
      schedule: { type: "interval", everyMs: 90_000 },
    });
  });

  it("handles fixed_time weekdays (every day, weekdays, custom) and timezone validation", () => {
    const base = createEmptyAutomationDraft({ defaultTimeZone: "America/New_York" });
    expect(isEveryDaySelection(base.weekdays)).toBe(true);
    expect(isWeekdaysSelection(AUTOMATION_BUSINESS_WEEKDAYS)).toBe(true);

    // All 7 days or 0 days omit weekdays (meaning every day).
    expect(buildAutomationScheduleFromDraft(base)).toEqual({
      ok: true,
      schedule: {
        type: "fixed_time",
        timeOfDay: "09:00",
        timezone: "America/New_York",
      },
    });
    expect(buildAutomationScheduleFromDraft({ ...base, weekdays: [] })).toEqual({
      ok: true,
      schedule: {
        type: "fixed_time",
        timeOfDay: "09:00",
        timezone: "America/New_York",
      },
    });

    // Business weekdays include sorted weekdays array.
    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        timeOfDay: "02:30",
        weekdays: AUTOMATION_BUSINESS_WEEKDAYS,
      }),
    ).toEqual({
      ok: true,
      schedule: {
        type: "fixed_time",
        timeOfDay: "02:30",
        weekdays: [1, 2, 3, 4, 5],
        timezone: "America/New_York",
      },
    });

    // Toggle weekday helper toggles cleanly.
    expect(toggleWeekday([1, 3], 5)).toEqual([1, 3, 5]);
    expect(toggleWeekday([1, 3, 5], 3)).toEqual([1, 5]);
    expect(isEveryDaySelection(AUTOMATION_ALL_WEEKDAYS)).toBe(true);

    // Rejects invalid time and invalid timezone.
    expect(buildAutomationScheduleFromDraft({ ...base, timeOfDay: "25:00" })).toEqual({
      ok: false,
      error: "invalid_time_of_day",
    });
    expect(buildAutomationScheduleFromDraft({ ...base, timezone: "Mars/Olympus" })).toEqual({
      ok: false,
      error: "invalid_timezone",
    });
  });

  it("keeps an edited timer's weekdays and leaves an inherited timezone unset", () => {
    const inherited = timerToAutomationDraft(
      makeTimer({ schedule: { type: "fixed_time", timeOfDay: "9:05", weekdays: [3, 1] } }),
    );
    expect(inherited.timezone).toBe("");
    expect(buildAutomationScheduleFromDraft(inherited)).toEqual({
      ok: true,
      schedule: { type: "fixed_time", timeOfDay: "09:05", weekdays: [1, 3] },
    });

    const pinned = timerToAutomationDraft(makeTimer({}));
    expect(isEveryDaySelection(pinned.weekdays)).toBe(true);
    expect(buildAutomationScheduleFromDraft({ ...pinned, timezone: "  Europe/Paris " })).toEqual({
      ok: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00", timezone: "Europe/Paris" },
    });

    // A one-time timer saved untouched keeps its exact instant.
    const once = timerToAutomationDraft(
      makeTimer({
        kind: "followup",
        schedule: { type: "once", runAt: "2026-12-04T15:00:30.500Z" },
      }),
    );
    expect(once.mode).toBe("once");
    expect(buildAutomationScheduleFromDraft(once)).toEqual({
      ok: true,
      schedule: { type: "once", runAt: "2026-12-04T15:00:30.500Z" },
    });
  });

  it("rejects interval counts and times of day that are not plain values", () => {
    const base = createEmptyAutomationDraft({ defaultTimeZone: "UTC" });
    for (const intervalValue of ["", " ", "1e2", "-5", "1.5", "0x10"]) {
      expect(
        buildAutomationScheduleFromDraft({ ...base, mode: "interval", intervalValue }),
      ).toEqual({ ok: false, error: "invalid_interval_value" });
    }
    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "interval",
        intervalValue: "99999999999999999999",
      }),
    ).toEqual({ ok: false, error: "interval_out_of_range" });
    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "interval",
        intervalValue: "365",
        intervalUnit: "days",
      }),
    ).toEqual({ ok: true, schedule: { type: "interval", everyMs: 365 * 86_400_000 } });

    for (const timeOfDay of ["", "24:00", "9:60", "noon"]) {
      expect(buildAutomationScheduleFromDraft({ ...base, timeOfDay })).toEqual({
        ok: false,
        error: "invalid_time_of_day",
      });
    }
  });

  it("validates once datetime-local values and rejects invalid dates or out-of-range intervals", () => {
    const base = createEmptyAutomationDraft({ nowMs: Date.parse("2026-12-03T15:20:00.000Z") });
    const builtOnce = buildAutomationScheduleFromDraft({
      ...base,
      mode: "once",
      runAtLocal: "2026-12-04T15:00",
      savedRunAtIso: "",
    });
    expect(builtOnce.ok).toBe(true);
    if (builtOnce.ok) {
      expect(builtOnce.schedule.type).toBe("once");
    }

    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "once",
        runAtLocal: "2026-02-30T15:00",
        savedRunAtIso: "",
      }),
    ).toEqual({ ok: false, error: "invalid_run_at" });

    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "interval",
        intervalValue: "0",
        intervalUnit: "minutes",
      }),
    ).toEqual({ ok: false, error: "interval_out_of_range" });

    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "interval",
        intervalValue: "400",
        intervalUnit: "days",
      }),
    ).toEqual({ ok: false, error: "interval_out_of_range" });

    expect(
      buildAutomationScheduleFromDraft({
        ...base,
        mode: "interval",
        intervalValue: "abc",
        intervalUnit: "hours",
      }),
    ).toEqual({ ok: false, error: "invalid_interval_value" });

    expect(formatAutomationScheduleError("invalid_timezone")).toContain("IANA");
    expect(automationTimerKindForMode("fixed_time")).toBe("fixed_time");
    expect(automationTimerKindForMode("interval")).toBe("interval");
    expect(automationTimerKindForMode("once")).toBe("followup");
  });

  it("formats human-readable schedule summaries and relative next-fire indicators", () => {
    expect(
      formatAutomationScheduleSummary(
        { type: "fixed_time", timeOfDay: "02:30", timezone: "America/New_York" },
        { hour12: true, locale: "en-US" },
      ),
    ).toBe("Daily at 2:30 AM (America/New_York)");

    expect(
      formatAutomationScheduleSummary(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
        { hour12: true, locale: "en-US" },
      ),
    ).toBe("Weekdays at 9:00 AM");

    expect(
      formatAutomationScheduleSummary(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3, 5], timezone: "Europe/Paris" },
        { hour12: false, locale: "en-US" },
      ),
    ).toBe("Mon, Wed, Fri at 09:00 (Europe/Paris)");

    expect(formatAutomationScheduleSummary({ type: "interval", everyMs: 7_200_000 })).toBe(
      "Every 2 hours",
    );
    expect(formatAutomationScheduleSummary({ type: "interval", everyMs: 60_000 })).toBe(
      "Every 1 minute",
    );
    expect(formatAutomationScheduleSummary({ type: "interval", everyMs: 86_400_000 })).toBe(
      "Every 1 day",
    );
    expect(formatAutomationScheduleSummary({ type: "interval", everyMs: 90_000 })).toBe(
      "Every 90 seconds",
    );

    const onceLabel = formatAutomationScheduleSummary(
      { type: "once", runAt: "2026-12-04T15:00:00.000Z" },
      { hour12: true, locale: "en-US" },
    );
    expect(onceLabel).toMatch(/^Once · Dec 4 at /);

    const nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    expect(formatNextFireRelative("2026-12-03T12:00:30.000Z", nowMs)).toBe("in under a minute");
    expect(formatNextFireRelative("2026-12-03T12:30:00.000Z", nowMs)).toBe("in 30m");
    expect(formatNextFireRelative("2026-12-03T16:00:00.000Z", nowMs)).toBe("in 4h");
    expect(formatNextFireRelative("2026-12-05T12:00:00.000Z", nowMs)).toBe("in 2d");
    expect(formatNextFireRelative("2026-12-03T11:59:00.000Z", nowMs)).toBe("due now");
  });

  it("writes times in the caller's clock and otherwise follows the locale", () => {
    expect(formatWallClockTime("14:30", { locale: "en-US" })).toBe("2:30 PM");
    expect(formatWallClockTime("14:30", { locale: "en-GB" })).toBe("14:30");
    // The device clock wins over the language on screen.
    expect(formatWallClockTime("14:30", { locale: "en-US", hour12: false })).toBe("14:30");
    expect(formatWallClockTime("00:05", { locale: "en-US", hour12: false })).toBe("00:05");
    expect(formatWallClockTime("14:30", { locale: "en-GB", hour12: true })).toMatch(/^2:30\s?pm$/i);
    expect(
      formatAutomationScheduleSummary(
        { type: "fixed_time", timeOfDay: "14:30" },
        { locale: "en-US", hour12: false },
      ),
    ).toBe("Daily at 14:30");
  });

  it("plans an edit as only the fields the form changed", () => {
    const timer = makeTimer({
      title: "Daily summary",
      promptHint: "Summarize recent changes \n",
      cancelOnEventKey: "ci:green",
      schedule: { type: "fixed_time", timeOfDay: "9:00", weekdays: [3, 1] },
    });
    const opened = timerToAutomationDraft(timer);
    const plan = (draft: typeof opened, nowMs = 0) => {
      const built = buildAutomationScheduleFromDraft(draft);
      if (!built.ok) throw new Error(built.error);
      return planAutomationSave({ timer, draft, schedule: built.schedule, nowMs });
    };

    // Untouched, the stored whitespace and unpadded hour are left for the server to keep.
    expect(plan(opened)).toEqual({ type: "unchanged" });
    expect(plan({ ...opened, title: " Daily summary " })).toEqual({ type: "unchanged" });

    expect(plan({ ...opened, title: "Morning summary " })).toEqual({
      type: "update",
      timerId: "timer-1",
      changes: { title: "Morning summary" },
    });
    expect(plan({ ...opened, promptHint: "Summarize merges" })).toEqual({
      type: "update",
      timerId: "timer-1",
      changes: { promptHint: "Summarize merges" },
    });
    expect(plan({ ...opened, cancelOnEventKey: " " })).toEqual({
      type: "update",
      timerId: "timer-1",
      changes: { cancelOnEventKey: null },
    });
    expect(plan({ ...opened, timeOfDay: "10:15" })).toEqual({
      type: "update",
      timerId: "timer-1",
      changes: { schedule: { type: "fixed_time", timeOfDay: "10:15", weekdays: [1, 3] } },
    });
  });

  it("rejects a one-time run in the past when it is created or moved, not when it is renamed", () => {
    const nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const base = createEmptyAutomationDraft({ nowMs });
    const pastDraft = { ...base, title: "Release check", mode: "once" as const };
    const past = { type: "once" as const, runAt: "2026-12-03T11:59:00.000Z" };
    const future = { type: "once" as const, runAt: "2026-12-03T12:01:00.000Z" };

    expect(planAutomationSave({ timer: null, draft: pastDraft, schedule: past, nowMs })).toEqual({
      type: "rejected",
      error: "run_at_in_past",
    });
    expect(planAutomationSave({ timer: null, draft: pastDraft, schedule: future, nowMs })).toEqual({
      type: "create",
      input: { kind: "followup", title: "Release check", promptHint: "", schedule: future },
    });
    expect(formatAutomationScheduleError("run_at_in_past")).toBe(
      "Pick a date and time in the future.",
    );

    // An overdue timer can still be renamed, but not moved to another past time.
    const overdue = makeTimer({ kind: "followup", schedule: past });
    const opened = timerToAutomationDraft(overdue);
    expect(
      planAutomationSave({
        timer: overdue,
        draft: { ...opened, title: "Renamed" },
        schedule: past,
        nowMs,
      }),
    ).toEqual({ type: "update", timerId: "timer-1", changes: { title: "Renamed" } });
    expect(
      planAutomationSave({
        timer: overdue,
        draft: opened,
        schedule: { type: "once", runAt: "2026-12-03T10:00:00.000Z" },
        nowMs,
      }),
    ).toEqual({ type: "rejected", error: "run_at_in_past" });
    expect(planAutomationSave({ timer: overdue, draft: opened, schedule: future, nowMs })).toEqual({
      type: "update",
      timerId: "timer-1",
      changes: { schedule: future },
    });
  });

  it("keeps a one-time instant in the repeated DST fall-back hour when a picker confirms the same minute", () => {
    vi.stubEnv("TZ", "America/New_York");
    try {
      // 01:30 EST, the second 01:30 of the night clocks go back.
      const original = "2027-11-07T06:30:45.123Z";
      const timer = makeTimer({ kind: "followup", schedule: { type: "once", runAt: original } });
      const opened = timerToAutomationDraft(timer);
      expect(opened.runAtLocal).toBe("2027-11-07T01:30");
      expect(automationDraftRunAt(opened)?.toISOString()).toBe(original);

      // A picker builds its date from the wall clock, which reads as the first 01:30 (EDT).
      // oxlint-disable-next-line effecttsgo/global-date -- Stands in for the Date a native picker returns.
      const confirmed = new Date(2027, 10, 7, 1, 30);
      expect(confirmed.toISOString()).toBe("2027-11-07T05:30:00.000Z");
      const sameMinute = { ...opened, runAtLocal: toDateTimeLocalInputValue(confirmed) };
      expect(automationDraftRunAt(sameMinute)?.toISOString()).toBe(original);
      expect(buildAutomationScheduleFromDraft(sameMinute)).toEqual({
        ok: true,
        schedule: { type: "once", runAt: original },
      });
      expect(
        planAutomationSave({
          timer,
          draft: sameMinute,
          schedule: { type: "once", runAt: original },
          nowMs: 0,
        }),
      ).toEqual({ type: "unchanged" });

      // Another minute is a real move.
      const moved = { ...opened, runAtLocal: "2027-11-07T03:45" };
      expect(buildAutomationScheduleFromDraft(moved)).toEqual({
        ok: true,
        schedule: { type: "once", runAt: "2027-11-07T08:45:00.000Z" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("identifies system-managed upstream sync watchdog timers", () => {
    expect(
      isSystemManagedHubTimer({
        createdByThreadId: null,
        promptHint: "[devops:upstream-sync-watchdog] check upstream",
      }),
    ).toBe(true);
    expect(
      isSystemManagedHubTimer({
        createdByThreadId: null,
        promptHint: "Check CI status",
      }),
    ).toBe(false);
  });
});
