// oxlint-disable effecttsgo/global-date -- Schedule math and labels for render, outside an Effect runtime.
import {
  isValidIanaTimezone,
  type ProjectHubTimer,
  type ProjectHubTimerKind,
  type ProjectHubTimerSchedule,
} from "@t3tools/contracts/projectHub";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

export type AutomationScheduleMode = "fixed_time" | "interval" | "once";
export type AutomationIntervalUnit = "minutes" | "hours" | "days";

export const AUTOMATION_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const AUTOMATION_ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
export const AUTOMATION_BUSINESS_WEEKDAYS = [1, 2, 3, 4, 5] as const;

export const AUTOMATION_WEEKDAY_SHORT_LABELS: Readonly<Record<number, string | Msg>> = {
  0: msg({ context: "two-letter Sunday" })`Su`,
  1: msg({ context: "two-letter Monday" })`Mo`,
  2: msg({ context: "two-letter Tuesday" })`Tu`,
  3: msg({ context: "two-letter Wednesday" })`We`,
  4: msg({ context: "two-letter Thursday" })`Th`,
  5: msg({ context: "two-letter Friday" })`Fr`,
  6: msg({ context: "two-letter Saturday" })`Sa`,
};

export const AUTOMATION_INTERVAL_UNIT_LABELS: Readonly<
  Record<AutomationIntervalUnit, string | Msg>
> = {
  minutes: msg({ context: "schedule interval unit" })`Minutes`,
  hours: msg({ context: "schedule interval unit" })`Hours`,
  days: msg({ context: "schedule interval unit" })`Days`,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_AUTOMATION_INTERVAL_MS = 525_600 * MINUTE_MS;

const STRICT_POSITIVE_INT_PATTERN = /^\d+$/;
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_TIME_LOCAL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;

const UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX = "[devops:upstream-sync-watchdog]";

export function isSystemManagedHubTimer(
  timer: Pick<ProjectHubTimer, "promptHint" | "createdByThreadId">,
): boolean {
  return (
    timer.createdByThreadId === null &&
    timer.promptHint.trim().startsWith(UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX)
  );
}

function intervalUnitToMs(unit: AutomationIntervalUnit): number {
  switch (unit) {
    case "minutes":
      return MINUTE_MS;
    case "hours":
      return HOUR_MS;
    case "days":
      return DAY_MS;
  }
}

export function decomposeIntervalMs(everyMs: number): {
  readonly value: string;
  readonly count: number;
  readonly unit: AutomationIntervalUnit;
  readonly exact: boolean;
} {
  if (everyMs >= DAY_MS && everyMs % DAY_MS === 0) {
    const count = everyMs / DAY_MS;
    return { value: String(count), count, unit: "days", exact: true };
  }
  if (everyMs >= HOUR_MS && everyMs % HOUR_MS === 0) {
    const count = everyMs / HOUR_MS;
    return { value: String(count), count, unit: "hours", exact: true };
  }
  if (everyMs >= MINUTE_MS && everyMs % MINUTE_MS === 0) {
    const count = everyMs / MINUTE_MS;
    return { value: String(count), count, unit: "minutes", exact: true };
  }
  const roundedMinutes = Math.max(1, Math.round(everyMs / MINUTE_MS));
  return {
    value: String(roundedMinutes),
    count: roundedMinutes,
    unit: "minutes",
    exact: false,
  };
}

export function toDateTimeLocalInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function normalizeWeekdays(weekdays: ReadonlyArray<number>): ReadonlyArray<number> {
  return AUTOMATION_ALL_WEEKDAYS.filter((day) => weekdays.includes(day));
}

export function isEveryDaySelection(weekdays: ReadonlyArray<number>): boolean {
  const normalized = normalizeWeekdays(weekdays);
  return normalized.length === 0 || normalized.length === 7;
}

export function isWeekdaysSelection(weekdays: ReadonlyArray<number>): boolean {
  const normalized = normalizeWeekdays(weekdays);
  return normalized.length === 5 && normalized.every((day) => day >= 1 && day <= 5);
}

export function toggleWeekday(current: ReadonlyArray<number>, day: number): ReadonlyArray<number> {
  return normalizeWeekdays(
    current.includes(day) ? current.filter((entry) => entry !== day) : [...current, day],
  );
}

function resolveLocalIanaTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && isValidIanaTimezone(zone) ? zone : "";
  } catch {
    return "";
  }
}

export interface AutomationEditorDraft {
  readonly title: string;
  readonly promptHint: string;
  readonly mode: AutomationScheduleMode;
  readonly timeOfDay: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly timezone: string;
  readonly intervalValue: string;
  readonly intervalUnit: AutomationIntervalUnit;
  readonly initialIntervalValue: string;
  readonly initialIntervalUnit: AutomationIntervalUnit;
  readonly initialEveryMs: number | null;
  readonly runAtLocal: string;
  readonly savedRunAtIso: string;
  readonly cancelOnEventKey: string;
}

export function createEmptyAutomationDraft(options?: {
  readonly defaultTimeZone?: string | undefined;
  readonly nowMs?: number | undefined;
}): AutomationEditorDraft {
  const nextWholeHour = new Date(
    (Math.floor((options?.nowMs ?? Date.now()) / HOUR_MS) + 1) * HOUR_MS,
  );
  return {
    title: "",
    promptHint: "",
    mode: "fixed_time",
    timeOfDay: "09:00",
    weekdays: [...AUTOMATION_ALL_WEEKDAYS],
    timezone: options?.defaultTimeZone?.trim() || resolveLocalIanaTimeZone(),
    intervalValue: "30",
    intervalUnit: "minutes",
    initialIntervalValue: "30",
    initialIntervalUnit: "minutes",
    initialEveryMs: null,
    runAtLocal: toDateTimeLocalInputValue(nextWholeHour),
    savedRunAtIso: nextWholeHour.toISOString(),
    cancelOnEventKey: "",
  };
}

export function timerToAutomationDraft(
  timer: ProjectHubTimer,
  options?: { readonly nowMs?: number | undefined },
): AutomationEditorDraft {
  const base: AutomationEditorDraft = {
    ...createEmptyAutomationDraft(options),
    title: timer.title,
    promptHint: timer.promptHint,
    cancelOnEventKey: timer.cancelOnEventKey ?? "",
    mode: timer.schedule.type,
    // An edit keeps a timer that inherits the Hub's zone inheriting it.
    timezone: "",
  };
  const schedule = timer.schedule;

  if (schedule.type === "fixed_time") {
    const weekdays = normalizeWeekdays(schedule.weekdays ?? []);
    return {
      ...base,
      timeOfDay: schedule.timeOfDay.trim().padStart(5, "0"),
      weekdays: weekdays.length > 0 ? weekdays : [...AUTOMATION_ALL_WEEKDAYS],
      timezone: schedule.timezone ?? "",
    };
  }

  if (schedule.type === "interval") {
    const decomposed = decomposeIntervalMs(schedule.everyMs);
    return {
      ...base,
      intervalValue: decomposed.value,
      intervalUnit: decomposed.unit,
      initialIntervalValue: decomposed.value,
      initialIntervalUnit: decomposed.unit,
      initialEveryMs: schedule.everyMs,
    };
  }

  const parsedRunAt = new Date(schedule.runAt);
  const validRunAt = !Number.isNaN(parsedRunAt.getTime());
  return {
    ...base,
    runAtLocal: validRunAt ? toDateTimeLocalInputValue(parsedRunAt) : base.runAtLocal,
    savedRunAtIso: validRunAt ? schedule.runAt : "",
  };
}

export type AutomationScheduleValidationError =
  | "invalid_time_of_day"
  | "invalid_timezone"
  | "invalid_interval_value"
  | "interval_out_of_range"
  | "invalid_run_at"
  | "run_at_in_past";

export type AutomationScheduleBuildResult =
  | { readonly ok: true; readonly schedule: ProjectHubTimerSchedule }
  | { readonly ok: false; readonly error: AutomationScheduleValidationError };

function parseDateTimeLocalToIso(runAtLocal: string, savedRunAtIso: string): string | null {
  const trimmed = runAtLocal.trim();
  const match = DATE_TIME_LOCAL_PATTERN.exec(trimmed);
  if (match === null) return null;
  const normalizedLocal = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`;
  const parsed = new Date(normalizedLocal);
  if (Number.isNaN(parsed.getTime())) return null;
  // Reject invalid calendar dates (e.g. Feb 30) and clock times skipped by DST spring-forward.
  if (toDateTimeLocalInputValue(parsed) !== normalizedLocal) return null;

  const saved = savedRunAtIso ? new Date(savedRunAtIso) : null;
  if (saved !== null && !Number.isNaN(saved.getTime())) {
    if (toDateTimeLocalInputValue(saved) === normalizedLocal) {
      return savedRunAtIso;
    }
    const withSavedOffset = new Date(
      Date.parse(`${normalizedLocal}Z`) + saved.getTimezoneOffset() * MINUTE_MS,
    );
    if (toDateTimeLocalInputValue(withSavedOffset) === normalizedLocal) {
      return withSavedOffset.toISOString();
    }
  }
  return parsed.toISOString();
}

/** The instant a one-time draft runs at, which is the saved instant until its date or minute moves. */
export function automationDraftRunAt(draft: AutomationEditorDraft): Date | null {
  const runAtIso = parseDateTimeLocalToIso(draft.runAtLocal, draft.savedRunAtIso);
  return runAtIso === null ? null : new Date(runAtIso);
}

export function buildAutomationScheduleFromDraft(
  draft: AutomationEditorDraft,
): AutomationScheduleBuildResult {
  if (draft.mode === "fixed_time") {
    const trimmedTime = draft.timeOfDay.trim();
    if (!TIME_OF_DAY_PATTERN.test(trimmedTime)) {
      return { ok: false, error: "invalid_time_of_day" };
    }
    const trimmedTimezone = draft.timezone.trim();
    if (trimmedTimezone.length > 0 && !isValidIanaTimezone(trimmedTimezone)) {
      return { ok: false, error: "invalid_timezone" };
    }
    return {
      ok: true,
      schedule: {
        type: "fixed_time",
        timeOfDay: trimmedTime,
        ...(isEveryDaySelection(draft.weekdays)
          ? {}
          : { weekdays: normalizeWeekdays(draft.weekdays) }),
        ...(trimmedTimezone.length > 0 ? { timezone: trimmedTimezone } : {}),
      },
    };
  }

  if (draft.mode === "interval") {
    const trimmedValue = draft.intervalValue.trim();
    if (
      draft.initialEveryMs !== null &&
      trimmedValue === draft.initialIntervalValue &&
      draft.intervalUnit === draft.initialIntervalUnit
    ) {
      return {
        ok: true,
        schedule: {
          type: "interval",
          everyMs: draft.initialEveryMs,
        },
      };
    }
    if (!STRICT_POSITIVE_INT_PATTERN.test(trimmedValue)) {
      return { ok: false, error: "invalid_interval_value" };
    }
    const count = Number(trimmedValue);
    if (!Number.isSafeInteger(count) || count < 1) {
      return { ok: false, error: "interval_out_of_range" };
    }
    const everyMs = count * intervalUnitToMs(draft.intervalUnit);
    if (
      !Number.isSafeInteger(everyMs) ||
      everyMs < MINUTE_MS ||
      everyMs > MAX_AUTOMATION_INTERVAL_MS
    ) {
      return { ok: false, error: "interval_out_of_range" };
    }
    return {
      ok: true,
      schedule: {
        type: "interval",
        everyMs,
      },
    };
  }

  const runAtIso = parseDateTimeLocalToIso(draft.runAtLocal, draft.savedRunAtIso);
  if (runAtIso === null) {
    return { ok: false, error: "invalid_run_at" };
  }
  return {
    ok: true,
    schedule: {
      type: "once",
      runAt: runAtIso,
    },
  };
}

export function automationTimerKindForMode(mode: AutomationScheduleMode): ProjectHubTimerKind {
  switch (mode) {
    case "fixed_time":
      return "fixed_time";
    case "interval":
      return "interval";
    case "once":
      return "followup";
  }
}

export type AutomationSavePlan =
  | {
      readonly type: "create";
      readonly input: {
        readonly kind: ProjectHubTimerKind;
        readonly title: string;
        readonly promptHint: string;
        readonly schedule: ProjectHubTimerSchedule;
        readonly cancelOnEventKey?: string;
      };
    }
  | {
      readonly type: "update";
      readonly timerId: string;
      readonly changes: {
        readonly title?: string;
        readonly promptHint?: string;
        readonly schedule?: ProjectHubTimerSchedule;
        readonly cancelOnEventKey?: string | null;
      };
    }
  | { readonly type: "unchanged" }
  | { readonly type: "rejected"; readonly error: "run_at_in_past" };

/**
 * What saving a valid draft sends. An edit sends only the fields the form changed, so the server
 * keeps what another client changed meanwhile, and a one-time run must still be ahead when it is
 * scheduled or moved.
 */
export function planAutomationSave(args: {
  readonly timer: ProjectHubTimer | null;
  readonly draft: AutomationEditorDraft;
  readonly schedule: ProjectHubTimerSchedule;
  readonly nowMs?: number | undefined;
}): AutomationSavePlan {
  const { timer, draft, schedule, nowMs = Date.now() } = args;
  const title = draft.title.trim();
  const promptHint = draft.promptHint.trim();
  const cancelOnEventKey = draft.cancelOnEventKey.trim();
  const inPast = schedule.type === "once" && Date.parse(schedule.runAt) <= nowMs;

  if (timer === null) {
    if (inPast) return { type: "rejected", error: "run_at_in_past" };
    return {
      type: "create",
      input: {
        kind: automationTimerKindForMode(draft.mode),
        title,
        promptHint,
        schedule,
        ...(cancelOnEventKey ? { cancelOnEventKey } : {}),
      },
    };
  }

  const opened = buildAutomationScheduleFromDraft(timerToAutomationDraft(timer));
  const scheduleChanged =
    !opened.ok || JSON.stringify(opened.schedule) !== JSON.stringify(schedule);
  if (scheduleChanged && inPast) return { type: "rejected", error: "run_at_in_past" };
  const changes = {
    ...(title !== timer.title.trim() ? { title } : {}),
    ...(promptHint !== timer.promptHint.trim() ? { promptHint } : {}),
    ...(scheduleChanged ? { schedule } : {}),
    ...(cancelOnEventKey !== (timer.cancelOnEventKey ?? "").trim()
      ? { cancelOnEventKey: cancelOnEventKey || null }
      : {}),
  };
  return Object.keys(changes).length === 0
    ? { type: "unchanged" }
    : { type: "update", timerId: timer.id, changes };
}

export function formatAutomationScheduleError(
  error: AutomationScheduleValidationError,
  resolve: M = mSource,
): string {
  switch (error) {
    case "invalid_time_of_day":
      return resolve(msg("Enter a valid 24-hour time in HH:MM format (00:00-23:59)."));
    case "invalid_timezone":
      return resolve(msg("Enter a valid IANA timezone (for example, America/New_York or UTC)."));
    case "invalid_interval_value":
      return resolve(msg("Enter a positive whole number."));
    case "interval_out_of_range":
      return resolve(msg("Enter an interval between 1 minute and 365 days."));
    case "invalid_run_at":
      return resolve(msg("Pick a valid date and time."));
    case "run_at_in_past":
      return resolve(msg("Pick a date and time in the future."));
  }
}

export function formatAutomationWeekdayShort(day: number, locale?: string): string {
  // 2024-01-07 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(2024, 0, 7 + day)),
  );
}

/**
 * How schedule times are written. `hour12` is the clock the user or their device chose; leave it
 * out to follow `locale`, which names the days and months.
 */
export interface AutomationTimeFormat {
  readonly hour12?: boolean | undefined;
  readonly locale?: string | undefined;
}

function timeFormatOptions(format: AutomationTimeFormat | undefined): Intl.DateTimeFormatOptions {
  return {
    hour: "numeric",
    minute: "2-digit",
    ...(format?.hour12 === undefined ? {} : { hourCycle: format.hour12 ? "h12" : "h23" }),
  };
}

/** A local instant's time of day, as the pickers and the once summary show it. */
export function formatAutomationTime(date: Date, format?: AutomationTimeFormat): string {
  return new Intl.DateTimeFormat(format?.locale, timeFormatOptions(format)).format(date);
}

export function formatWallClockTime(timeOfDay: string, format?: AutomationTimeFormat): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay.trim());
  if (match === null) return timeOfDay;
  // A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
  return new Intl.DateTimeFormat(format?.locale, {
    ...timeFormatOptions(format),
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
}

export function formatAutomationScheduleSummary(
  schedule: ProjectHubTimerSchedule,
  options?: AutomationTimeFormat & { readonly resolve?: M | undefined },
): string {
  const resolve = options?.resolve ?? mSource;
  const locale = options?.locale;

  if (schedule.type === "once") {
    const runAt = new Date(schedule.runAt);
    if (Number.isNaN(runAt.getTime())) return resolve(msg`Once · ${{ when: schedule.runAt }}`);
    const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(runAt);
    return resolve(msg`Once · ${{ date }} at ${{ time: formatAutomationTime(runAt, options) }}`);
  }

  if (schedule.type === "interval") {
    const decomposed = decomposeIntervalMs(schedule.everyMs);
    if (!decomposed.exact) {
      const seconds = Math.max(1, Math.round(schedule.everyMs / 1_000));
      return resolve(
        msg`${plural(
          { count: seconds },
          {
            one: part`Every ${{ count: seconds }} second`,
            other: part`Every ${{ count: seconds }} seconds`,
          },
        )}`,
      );
    }
    if (decomposed.unit === "days") {
      return resolve(
        msg`${plural(
          { count: decomposed.count },
          {
            one: part`Every ${{ count: decomposed.count }} day`,
            other: part`Every ${{ count: decomposed.count }} days`,
          },
        )}`,
      );
    }
    if (decomposed.unit === "hours") {
      return resolve(
        msg`${plural(
          { count: decomposed.count },
          {
            one: part`Every ${{ count: decomposed.count }} hour`,
            other: part`Every ${{ count: decomposed.count }} hours`,
          },
        )}`,
      );
    }
    return resolve(
      msg`${plural(
        { count: decomposed.count },
        {
          one: part`Every ${{ count: decomposed.count }} minute`,
          other: part`Every ${{ count: decomposed.count }} minutes`,
        },
      )}`,
    );
  }

  const time = formatWallClockTime(schedule.timeOfDay, options);
  const timezone = schedule.timezone?.trim();
  const weekdays = schedule.weekdays ?? [];

  if (isEveryDaySelection(weekdays)) {
    return timezone
      ? resolve(msg`Daily at ${{ time }} (${{ timezone }})`)
      : resolve(msg`Daily at ${{ time }}`);
  }
  if (isWeekdaysSelection(weekdays)) {
    return timezone
      ? resolve(msg`Weekdays at ${{ time }} (${{ timezone }})`)
      : resolve(msg`Weekdays at ${{ time }}`);
  }
  const orderedDays = AUTOMATION_WEEKDAY_ORDER.filter((day) => weekdays.includes(day));
  const days = orderedDays.map((day) => formatAutomationWeekdayShort(day, locale)).join(", ");
  return timezone
    ? resolve(msg`${{ days }} at ${{ time }} (${{ timezone }})`)
    : resolve(msg`${{ days }} at ${{ time }}`);
}

export function formatNextFireRelative(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
  resolve: M = mSource,
): string {
  if (!iso) return "";
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return "";
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return resolve(msg("due now"));
  }
  const minutes = Math.ceil(diffMs / MINUTE_MS);
  if (minutes < 2) {
    return resolve(msg("in under a minute"));
  }
  if (minutes < 60) {
    return resolve(msg`in ${{ minutes }}m`);
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return resolve(msg`in ${{ hours }}h`);
  }
  const days = Math.round(hours / 24);
  return resolve(msg`in ${{ days }}d`);
}
