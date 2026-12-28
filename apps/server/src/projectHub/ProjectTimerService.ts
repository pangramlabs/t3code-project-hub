import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isRecurringProjectHubTimer,
  PROJECT_HUB_NIGHTLY_DREAM_TIME,
  resolveSystemIanaTimezone,
  type ProjectHubTimer,
  type ProjectHubTimerKind,
  type ProjectHubTimerSchedule,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotEnabledError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import {
  decodeJson,
  encodeJson,
  isoFromEpochMs,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

const TIME_OF_DAY_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export const UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX = "[devops:upstream-sync-watchdog]";

export const isUpstreamSyncWatchdogTimer = (
  timer: Pick<ProjectHubTimer, "promptHint" | "createdByThreadId">,
): boolean =>
  timer.createdByThreadId === null &&
  timer.promptHint.trim().startsWith(UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX);

// One durable schedule identity per project, so concurrent schedule requests converge on one row.
export const upstreamSyncWatchdogTimerId = (projectId: ProjectId): string =>
  `system:upstream-sync-watchdog:${projectId}`;

export const nightlyDreamSystemTimerId = (projectId: ProjectId): string =>
  `system:nightly-dream:${projectId}`;

const isDailyDreamTimer = (timer: Pick<ProjectHubTimer, "kind" | "schedule">): boolean =>
  timer.kind === "dream" &&
  timer.schedule.type === "fixed_time" &&
  (timer.schedule.weekdays === undefined ||
    timer.schedule.weekdays.length === 0 ||
    new Set(timer.schedule.weekdays).size === 7);

const nightlyDreamSchedule = (
  timeOfDay: string,
  previous: ProjectHubTimerSchedule | undefined,
): ProjectHubTimerSchedule => ({
  type: "fixed_time",
  timeOfDay,
  ...(previous?.type === "fixed_time" && previous.timezone !== undefined
    ? { timezone: previous.timezone }
    : {}),
});

// Non-`hub_` side table, like project_hub_watchdog_runs: which timer the Dreaming switch owns.
export const ensureNightlyDreamOwnershipTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS project_hub_nightly_dreams (
    project_id TEXT PRIMARY KEY,
    timer_id TEXT NOT NULL
  )
`;

const NIGHTLY_DREAM_MANAGED_REASON =
  "This timer is the Hub's nightly dream. Move it with project_hub update_config nightlyDreamTime (HH:MM), or turn it on or off with update_config dreamConfig.enabled.";

const watchdogRunPeriodKey = (projectId: ProjectId, firedAt: string): string =>
  `watchdog:${projectId}:${firedAt}`;

interface TimerRow {
  readonly id: string;
  readonly project_id: string;
  readonly kind: ProjectHubTimerKind;
  readonly title: string;
  readonly prompt_hint: string;
  readonly schedule_json: string;
  readonly cancel_on_event_key: string | null;
  readonly enabled: number;
  readonly next_fire_at: string | null;
  readonly last_fired_at: string | null;
  readonly created_by_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeRow = (row: TimerRow): ProjectHubTimer => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  kind: row.kind,
  title: row.title,
  promptHint: row.prompt_hint,
  schedule: decodeJson<ProjectHubTimerSchedule>(row.schedule_json),
  cancelOnEventKey: row.cancel_on_event_key,
  enabled: row.enabled === 1,
  nextFireAt: row.next_fire_at,
  lastFiredAt: row.last_fired_at,
  createdByThreadId: row.created_by_thread_id as ThreadId | null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const resolveTimeZone = (candidates: ReadonlyArray<string | undefined>): DateTime.TimeZone => {
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const zone = DateTime.zoneMakeNamed(candidate);
    if (Option.isSome(zone)) return zone.value;
  }
  return DateTime.zoneMakeOffset(0);
};

const sameSchedule = (a: ProjectHubTimerSchedule, b: ProjectHubTimerSchedule): boolean => {
  const canonical = (schedule: ProjectHubTimerSchedule) =>
    JSON.stringify(schedule, Object.keys(schedule).toSorted());
  return canonical(a) === canonical(b);
};

/** `fallbackTimeZone` applies to fixed_time schedules without their own `timezone`. */
export const computeNextFireAt = (
  schedule: ProjectHubTimerSchedule,
  fromMs: number,
  fallbackTimeZone?: string | undefined,
): Effect.Effect<string, ProjectHubValidationError> => {
  switch (schedule.type) {
    case "once": {
      const parsed = parseIsoEpochMs(schedule.runAt);
      if (parsed === null) {
        return Effect.fail(
          new ProjectHubValidationError({
            field: "schedule.runAt",
            reason: "must be a valid ISO-8601 timestamp",
          }),
        );
      }
      return Effect.succeed(isoFromEpochMs(parsed));
    }
    case "interval": {
      if (schedule.everyMs < 1_000) {
        return Effect.fail(
          new ProjectHubValidationError({
            field: "schedule.everyMs",
            reason: "must be at least 1000 ms",
          }),
        );
      }
      return Effect.succeed(isoFromEpochMs(fromMs + schedule.everyMs));
    }
    case "fixed_time": {
      const match = TIME_OF_DAY_PATTERN.exec(schedule.timeOfDay.trim());
      if (match === null) {
        return Effect.fail(
          new ProjectHubValidationError({
            field: "schedule.timeOfDay",
            reason: "must match HH:MM (24-hour)",
          }),
        );
      }
      const hour = Number(match[1]);
      const minute = Number(match[2]);
      const allowedWeekdays =
        schedule.weekdays === undefined || schedule.weekdays.length === 0
          ? null
          : new Set(schedule.weekdays);
      const timeZone = resolveTimeZone([schedule.timezone, fallbackTimeZone]);
      const today = DateTime.toParts(DateTime.makeZonedUnsafe(fromMs, { timeZone }));
      // Start a day early: a DST gap can push yesterday's slot past midnight into today.
      for (let dayOffset = -1; dayOffset <= 7; dayOffset++) {
        // Calendar-day arithmetic on a UTC date so DST shifts never skip or repeat a day.
        const date = DateTime.toPartsUtc(
          DateTime.add(
            DateTime.makeUnsafe({ year: today.year, month: today.month, day: today.day }),
            { days: dayOffset },
          ),
        );
        if (allowedWeekdays !== null && !allowedWeekdays.has(date.weekDay)) continue;
        const candidate = DateTime.makeZonedUnsafe(
          { year: date.year, month: date.month, day: date.day, hour, minute },
          { timeZone, adjustForTimeZone: true },
        );
        if (DateTime.toEpochMillis(candidate) <= fromMs) continue;
        return Effect.succeed(DateTime.formatIso(candidate));
      }
      return Effect.fail(
        new ProjectHubValidationError({
          field: "schedule.weekdays",
          reason: "must include at least one valid weekday (0..6)",
        }),
      );
    }
  }
};

export class ProjectTimerService extends Context.Service<
  ProjectTimerService,
  {
    readonly create: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectHubTimerKind;
      readonly title: string;
      readonly promptHint: string;
      readonly schedule: ProjectHubTimerSchedule;
      readonly cancelOnEventKey?: string | null | undefined;
      readonly createdByThreadId?: ThreadId | null | undefined;
      readonly allowSystemWatchdog?: boolean | undefined;
    }) => Effect.Effect<ProjectHubTimer, ProjectHubValidationError | ProjectHubStorageError>;
    /** Returns the project's enabled watchdog timer, creating or re-enabling its single row. */
    readonly ensureUpstreamSyncWatchdogTimer: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectHubTimerKind;
      readonly title: string;
      readonly schedule: ProjectHubTimerSchedule;
    }) => Effect.Effect<
      { readonly timer: ProjectHubTimer; readonly created: boolean },
      ProjectHubValidationError | ProjectHubStorageError
    >;
    /**
     * Makes the Hub's one nightly dream timer match `dreamConfig.enabled`, read fresh under the
     * schedule lock, so concurrent saves and retries after a failure converge. The first time
     * Dreaming is on it adopts the oldest enabled daily dream timer, else creates a system one.
     */
    readonly reconcileNightlyDream: (input: {
      readonly projectId: ProjectId;
      readonly timeOfDay?: string | undefined;
    }) => Effect.Effect<ProjectHubTimer | null, ProjectHubValidationError | ProjectHubStorageError>;
    readonly nightlyDreamTimerId: (
      projectId: ProjectId,
    ) => Effect.Effect<string | null, ProjectHubStorageError>;
    /** Edits an enabled timer in place, keeping its id; a deadline already due stays due. */
    readonly update: (input: {
      readonly projectId: ProjectId;
      readonly timerId: string;
      readonly title?: string | undefined;
      readonly promptHint?: string | undefined;
      readonly schedule?: ProjectHubTimerSchedule | undefined;
      readonly cancelOnEventKey?: string | null | undefined;
    }) => Effect.Effect<
      ProjectHubTimer,
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    /**
     * Moves enabled fixed_time deadlines that disagree with their schedule (for example after the
     * inherited timezone changed). Deadlines already due are left to fire.
     */
    readonly reconcileFixedTimeDeadlines: (
      projectId?: ProjectId | undefined,
    ) => Effect.Effect<number, ProjectHubStorageError>;
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectHubTimer>, ProjectHubStorageError>;
    /** Refuses the nightly dream's timer while Dreaming is on; the Dreaming switch owns it. */
    readonly cancel: (
      projectId: ProjectId,
      timerId: string,
    ) => Effect.Effect<
      void,
      ProjectHubNotFoundError | ProjectHubValidationError | ProjectHubStorageError
    >;
    /** Re-enables a paused recurring timer in place, computing the next fire from now. */
    readonly resume: (
      projectId: ProjectId,
      timerId: string,
    ) => Effect.Effect<
      ProjectHubTimer,
      | ProjectHubNotFoundError
      | ProjectHubConflictError
      | ProjectHubNotEnabledError
      | ProjectHubValidationError
      | ProjectHubStorageError
    >;
    readonly cancelByEventKey: (
      projectId: ProjectId,
      eventKey: string,
    ) => Effect.Effect<number, ProjectHubStorageError>;
    readonly fireDueTimers: (
      nowIso?: string | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectHubTimer>, ProjectHubStorageError>;
  }
>()("t3/projectHub/ProjectTimerService") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inboxService = yield* ProjectInboxService.ProjectInboxService;
  const nextUuid = yield* makeUuidGenerator;
  // Serializes the ticker with edits, so an edit never races a fire of the same row.
  const scheduleMutex = Semaphore.makeUnsafe(1);

  const fallbackTimeZoneFor = (projectId: ProjectId) =>
    configService
      .get(projectId)
      .pipe(
        Effect.map(
          (config) => config?.attentionPolicy.quietHours?.timezone ?? resolveSystemIanaTimezone(),
        ),
      );

  const nextFireAtFor = (
    projectId: ProjectId,
    schedule: ProjectHubTimerSchedule,
    fromMs: number,
  ): Effect.Effect<string, ProjectHubValidationError | ProjectHubStorageError> =>
    schedule.type !== "fixed_time" || schedule.timezone !== undefined
      ? computeNextFireAt(schedule, fromMs)
      : fallbackTimeZoneFor(projectId).pipe(
          Effect.flatMap((timeZone) => computeNextFireAt(schedule, fromMs, timeZone)),
        );

  // Non-`hub_` durable handoff table keeps ProjectHubDb schema migrations untouched.
  yield* db.sql`
    CREATE TABLE IF NOT EXISTS project_hub_watchdog_runs (
      period_key TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      timer_id TEXT NOT NULL,
      fired_at TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    )
  `.pipe(
    Effect.mapError(
      (cause) => new ProjectHubStorageError({ operation: "timer.initWatchdogRunsSchema", cause }),
    ),
  );

  const create: ProjectTimerService["Service"]["create"] = Effect.fn("ProjectTimerService.create")(
    function* (input) {
      if (
        input.promptHint.trim().startsWith(UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX) &&
        (input.allowSystemWatchdog !== true || (input.createdByThreadId ?? null) !== null)
      ) {
        return yield* new ProjectHubValidationError({
          field: "promptHint",
          reason:
            "Reserved upstream sync watchdog prefix cannot be created via generic timer creation.",
        });
      }
      const nowMs = yield* nowEpochMs;
      const nextFireAt = yield* nextFireAtFor(input.projectId, input.schedule, nowMs);
      const id = yield* nextUuid();
      const currentIso = isoFromEpochMs(nowMs);
      const cancelOnEventKey = input.cancelOnEventKey ?? null;
      const createdByThreadId = input.createdByThreadId ?? null;

      yield* db.sql`
        INSERT INTO hub_timers (
          id,
          project_id,
          kind,
          title,
          prompt_hint,
          schedule_json,
          cancel_on_event_key,
          enabled,
          next_fire_at,
          last_fired_at,
          created_by_thread_id,
          created_at,
          updated_at
        ) VALUES (
          ${id},
          ${input.projectId},
          ${input.kind},
          ${input.title},
          ${input.promptHint},
          ${encodeJson(input.schedule)},
          ${cancelOnEventKey},
          1,
          ${nextFireAt},
          NULL,
          ${createdByThreadId},
          ${currentIso},
          ${currentIso}
        )
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "timer.create", cause }),
        ),
      );

      yield* configService.notifyChange({ projectId: input.projectId, area: "timers" });
      return {
        id,
        projectId: input.projectId,
        kind: input.kind,
        title: input.title,
        promptHint: input.promptHint,
        schedule: input.schedule,
        cancelOnEventKey,
        enabled: true,
        nextFireAt,
        lastFiredAt: null,
        createdByThreadId,
        createdAt: currentIso,
        updatedAt: currentIso,
      };
    },
  );

  const ensureUpstreamSyncWatchdogTimer: ProjectTimerService["Service"]["ensureUpstreamSyncWatchdogTimer"] =
    Effect.fn("ProjectTimerService.ensureUpstreamSyncWatchdogTimer")(function* (input) {
      const nowMs = yield* nowEpochMs;
      const nextFireAt = yield* nextFireAtFor(input.projectId, input.schedule, nowMs);
      const currentIso = isoFromEpochMs(nowMs);
      const id = upstreamSyncWatchdogTimerId(input.projectId);
      const prefixPattern = `${UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX}%`;

      const outcome = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const enabledRows = yield* db.sql<TimerRow>`
              SELECT * FROM hub_timers
              WHERE project_id = ${input.projectId}
                AND enabled = 1
                AND created_by_thread_id IS NULL
                AND (id = ${id} OR prompt_hint LIKE ${prefixPattern})
              ORDER BY created_at ASC
              LIMIT 1
            `;
            if (enabledRows[0] !== undefined) {
              return { row: enabledRows[0], created: false };
            }
            const upserted = yield* db.sql<TimerRow>`
              INSERT INTO hub_timers (
                id,
                project_id,
                kind,
                title,
                prompt_hint,
                schedule_json,
                cancel_on_event_key,
                enabled,
                next_fire_at,
                last_fired_at,
                created_by_thread_id,
                created_at,
                updated_at
              ) VALUES (
                ${id},
                ${input.projectId},
                ${input.kind},
                ${input.title},
                ${UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX},
                ${encodeJson(input.schedule)},
                NULL,
                1,
                ${nextFireAt},
                NULL,
                NULL,
                ${currentIso},
                ${currentIso}
              )
              ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                title = excluded.title,
                prompt_hint = excluded.prompt_hint,
                schedule_json = excluded.schedule_json,
                enabled = 1,
                next_fire_at = excluded.next_fire_at,
                updated_at = excluded.updated_at
              WHERE hub_timers.enabled = 0
              RETURNING *
            `;
            if (upserted[0] !== undefined) {
              return { row: upserted[0], created: true };
            }
            const current = yield* db.sql<TimerRow>`
              SELECT * FROM hub_timers WHERE id = ${id} LIMIT 1
            `;
            return { row: current[0]!, created: false };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectHubStorageError({ operation: "timer.ensureUpstreamSyncWatchdog", cause }),
          ),
        );

      if (outcome.created) {
        yield* configService.notifyChange({ projectId: input.projectId, area: "timers" });
      }
      return { timer: decodeRow(outcome.row), created: outcome.created };
    });

  const nightlyDreamStorageError = (cause: unknown) =>
    new ProjectHubStorageError({ operation: "timer.nightlyDream", cause });

  yield* ensureNightlyDreamOwnershipTable(db.sql).pipe(Effect.mapError(nightlyDreamStorageError));

  const ownedNightlyTimerId = (projectId: ProjectId) =>
    db.sql<{ readonly timer_id: string }>`
      SELECT timer_id FROM project_hub_nightly_dreams WHERE project_id = ${projectId}
    `.pipe(
      Effect.map((rows) => rows[0]?.timer_id ?? null),
      Effect.mapError(nightlyDreamStorageError),
    );

  const readTimer = (projectId: ProjectId, timerId: string) =>
    db.sql<TimerRow>`
      SELECT * FROM hub_timers WHERE project_id = ${projectId} AND id = ${timerId}
    `.pipe(
      Effect.map((rows) => (rows[0] === undefined ? null : decodeRow(rows[0]))),
      Effect.mapError(nightlyDreamStorageError),
    );

  const nightlyDreamTimerId: ProjectTimerService["Service"]["nightlyDreamTimerId"] = (projectId) =>
    ownedNightlyTimerId(projectId);

  const claimNightlyDreamTimer = Effect.fn("ProjectTimerService.claimNightlyDreamTimer")(function* (
    projectId: ProjectId,
    adoptLegacy: boolean,
    currentIso: string,
  ) {
    let claimed: ProjectHubTimer | null = null;
    if (adoptLegacy) {
      const enabledDreams = yield* db.sql<TimerRow>`
        SELECT * FROM hub_timers
        WHERE project_id = ${projectId} AND kind = 'dream' AND enabled = 1
        ORDER BY created_at ASC, id ASC
      `.pipe(Effect.mapError(nightlyDreamStorageError));
      claimed = enabledDreams.map(decodeRow).find(isDailyDreamTimer) ?? null;
    }
    if (claimed === null) {
      const systemId = nightlyDreamSystemTimerId(projectId);
      yield* db.sql`
        INSERT INTO hub_timers (
          id, project_id, kind, title, prompt_hint, schedule_json, cancel_on_event_key,
          enabled, next_fire_at, last_fired_at, created_by_thread_id, created_at, updated_at
        ) VALUES (
          ${systemId}, ${projectId}, 'dream', 'Nightly Dream', 'Nightly memory consolidation',
          ${encodeJson(nightlyDreamSchedule(PROJECT_HUB_NIGHTLY_DREAM_TIME, undefined))},
          NULL, 0, NULL, NULL, NULL, ${currentIso}, ${currentIso}
        )
        ON CONFLICT(id) DO NOTHING
      `.pipe(Effect.mapError(nightlyDreamStorageError));
      claimed = yield* readTimer(projectId, systemId);
    }
    if (claimed === null) return null;
    // Only the Dreaming switch turns the nightly dream off, never an event key.
    if (claimed.cancelOnEventKey !== null) {
      yield* db.sql`
        UPDATE hub_timers SET cancel_on_event_key = NULL WHERE id = ${claimed.id}
      `.pipe(Effect.mapError(nightlyDreamStorageError));
      claimed = { ...claimed, cancelOnEventKey: null };
    }
    yield* db.sql`
      INSERT INTO project_hub_nightly_dreams (project_id, timer_id)
      VALUES (${projectId}, ${claimed.id})
      ON CONFLICT(project_id) DO UPDATE SET timer_id = excluded.timer_id
    `.pipe(Effect.mapError(nightlyDreamStorageError));
    return claimed;
  });

  const reconcileNightlyDream: ProjectTimerService["Service"]["reconcileNightlyDream"] = Effect.fn(
    "ProjectTimerService.reconcileNightlyDream",
  )(
    function* (input) {
      const { projectId } = input;
      const nowMs = yield* nowEpochMs;
      const currentIso = isoFromEpochMs(nowMs);
      if (input.timeOfDay !== undefined) {
        yield* computeNextFireAt(nightlyDreamSchedule(input.timeOfDay, undefined), nowMs);
      }
      const config = yield* configService.get(projectId);
      const wanted = config?.dreamConfig.enabled === true;

      const ownedId = yield* ownedNightlyTimerId(projectId);
      let timer = ownedId === null ? null : yield* readTimer(projectId, ownedId);
      if (timer === null) {
        // Adopt a hand-made timer only when Dreaming is on; a time alone just stores a system row.
        if (!wanted && input.timeOfDay === undefined) return null;
        timer = yield* claimNightlyDreamTimer(projectId, wanted, currentIso);
        if (timer === null) return null;
      }

      const timeOfDay =
        input.timeOfDay ??
        (isDailyDreamTimer(timer) && timer.schedule.type === "fixed_time"
          ? timer.schedule.timeOfDay
          : PROJECT_HUB_NIGHTLY_DREAM_TIME);
      const schedule =
        isDailyDreamTimer(timer) && input.timeOfDay === undefined
          ? timer.schedule
          : nightlyDreamSchedule(timeOfDay, timer.schedule);
      const scheduleChanged = !sameSchedule(schedule, timer.schedule);
      if (!scheduleChanged && wanted === timer.enabled) return timer;

      const nextFireAt = !wanted
        ? null
        : !scheduleChanged && timer.enabled
          ? timer.nextFireAt
          : yield* nextFireAtFor(projectId, schedule, nowMs);
      const updated = yield* db.sql<TimerRow>`
        UPDATE hub_timers
        SET
          schedule_json = ${encodeJson(schedule)},
          enabled = ${wanted ? 1 : 0},
          next_fire_at = ${nextFireAt},
          updated_at = ${currentIso}
        WHERE id = ${timer.id}
        RETURNING *
      `.pipe(Effect.mapError(nightlyDreamStorageError));
      yield* configService.notifyChange({ projectId, area: "timers" });
      return updated[0] === undefined ? null : decodeRow(updated[0]);
    },
    (effect) => scheduleMutex.withPermits(1)(effect),
  );

  const update: ProjectTimerService["Service"]["update"] = Effect.fn("ProjectTimerService.update")(
    function* (input) {
      if (input.promptHint?.trim().startsWith(UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX)) {
        return yield* new ProjectHubValidationError({
          field: "promptHint",
          reason: "Reserved upstream sync watchdog prefix cannot be set via timer update.",
        });
      }
      const fallbackTimeZone = yield* fallbackTimeZoneFor(input.projectId);
      const nowMs = yield* nowEpochMs;
      const currentIso = isoFromEpochMs(nowMs);

      const row = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const existingRows = yield* db.sql<TimerRow>`
              SELECT * FROM hub_timers
              WHERE project_id = ${input.projectId} AND id = ${input.timerId} AND enabled = 1
            `;
            const existing = existingRows[0];
            if (existing === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectHubTimer",
                id: input.timerId,
              });
            }
            const timer = decodeRow(existing);
            if (isUpstreamSyncWatchdogTimer(timer)) {
              return yield* new ProjectHubValidationError({
                field: "timerId",
                reason:
                  "The upstream sync watchdog timer is managed by DevOps and cannot be edited.",
              });
            }
            const schedule = input.schedule ?? timer.schedule;
            const owned = (yield* ownedNightlyTimerId(input.projectId)) === timer.id;
            if (owned && !isDailyDreamTimer({ kind: timer.kind, schedule })) {
              return yield* new ProjectHubValidationError({
                field: "schedule",
                reason: NIGHTLY_DREAM_MANAGED_REASON,
              });
            }
            if (owned && input.cancelOnEventKey != null) {
              return yield* new ProjectHubValidationError({
                field: "cancelOnEventKey",
                reason: NIGHTLY_DREAM_MANAGED_REASON,
              });
            }
            const scheduleChanged =
              input.schedule !== undefined && !sameSchedule(input.schedule, timer.schedule);
            const alreadyDue = timer.nextFireAt !== null && timer.nextFireAt <= currentIso;
            const nextFireAt =
              scheduleChanged && !alreadyDue
                ? yield* computeNextFireAt(schedule, nowMs, fallbackTimeZone)
                : timer.nextFireAt;
            // An enabled one-shot has not fired yet; clearing stale last_fired_at from a prior recurring schedule preserves Fired vs Canceled classification.
            const lastFiredAt = schedule.type === "once" ? null : timer.lastFiredAt;
            const updatedRows = yield* db.sql<TimerRow>`
              UPDATE hub_timers
              SET
                title = ${input.title ?? timer.title},
                prompt_hint = ${input.promptHint ?? timer.promptHint},
                schedule_json = ${encodeJson(schedule)},
                cancel_on_event_key = ${
                  input.cancelOnEventKey === undefined
                    ? timer.cancelOnEventKey
                    : input.cancelOnEventKey
                },
                next_fire_at = ${nextFireAt},
                last_fired_at = ${lastFiredAt},
                updated_at = ${currentIso}
              WHERE id = ${timer.id}
              RETURNING *
            `;
            return updatedRows[0]!;
          }),
        )
        .pipe(
          scheduleMutex.withPermits(1),
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "timer.update", cause })),
          }),
        );

      yield* configService.notifyChange({ projectId: input.projectId, area: "timers" });
      return decodeRow(row);
    },
  );

  const reconcileFixedTimeDeadlines: ProjectTimerService["Service"]["reconcileFixedTimeDeadlines"] =
    Effect.fn("ProjectTimerService.reconcileFixedTimeDeadlines")(
      function* (projectId) {
        const currentIso = yield* nowIso;
        const nowMs = parseIsoEpochMs(currentIso) ?? (yield* nowEpochMs);
        const rows = yield* db.sql<TimerRow>`
          SELECT * FROM hub_timers
          WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at > ${currentIso}
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "timer.reconcile", cause }),
          ),
        );
        const changedProjects = new Set<ProjectId>();
        for (const row of rows) {
          const timer = decodeRow(row);
          if (timer.schedule.type !== "fixed_time") continue;
          if (projectId !== undefined && timer.projectId !== projectId) continue;
          const expected = yield* nextFireAtFor(timer.projectId, timer.schedule, nowMs).pipe(
            Effect.catchTags({ ProjectHubValidationError: () => Effect.succeed(null) }),
          );
          if (expected === null || expected === timer.nextFireAt) continue;
          yield* db.sql`
            UPDATE hub_timers
            SET next_fire_at = ${expected}, updated_at = ${currentIso}
            WHERE id = ${timer.id} AND enabled = 1 AND next_fire_at = ${timer.nextFireAt}
          `.pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "timer.reconcile", cause }),
            ),
          );
          changedProjects.add(timer.projectId);
        }
        for (const changed of changedProjects) {
          yield* configService.notifyChange({ projectId: changed, area: "timers" });
        }
        return changedProjects.size;
      },
      (effect) => scheduleMutex.withPermits(1)(effect),
    );

  const list: ProjectTimerService["Service"]["list"] = Effect.fn("ProjectTimerService.list")(
    function* (projectId) {
      const rows = yield* db.sql<TimerRow>`
        SELECT * FROM hub_timers
        WHERE project_id = ${projectId}
        ORDER BY enabled DESC, next_fire_at ASC
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "timer.list", cause })),
      );
      return rows.map(decodeRow);
    },
  );

  const cancel: ProjectTimerService["Service"]["cancel"] = Effect.fn("ProjectTimerService.cancel")(
    function* (projectId, timerId) {
      if ((yield* ownedNightlyTimerId(projectId)) === timerId) {
        const owned = yield* readTimer(projectId, timerId);
        if (owned?.enabled === true) {
          return yield* new ProjectHubValidationError({
            field: "timerId",
            reason: NIGHTLY_DREAM_MANAGED_REASON,
          });
        }
      }
      const currentIso = yield* nowIso;
      const updated = yield* db.sql<{ readonly id: string }>`
        UPDATE hub_timers
        SET enabled = 0, next_fire_at = NULL, updated_at = ${currentIso}
        WHERE project_id = ${projectId} AND id = ${timerId}
        RETURNING id
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "timer.cancel", cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* new ProjectHubNotFoundError({ entity: "ProjectHubTimer", id: timerId });
      }
      yield* configService.notifyChange({ projectId, area: "timers" });
    },
    // Same lock as reconcile, so an off-to-on Dreaming save can't land between check and write.
    (effect) => scheduleMutex.withPermits(1)(effect),
  );

  const assertHubAcceptsTimerResumeInTx = Effect.fn(
    "ProjectTimerService.assertHubAcceptsTimerResumeInTx",
  )(function* (projectId: ProjectId, timerId: string) {
    const projectRows = yield* db.sql<{
      readonly enabled: number;
      readonly handoff_tombstone_json: string | null;
    }>`
      SELECT enabled, handoff_tombstone_json FROM hub_projects
      WHERE project_id = ${projectId}
      LIMIT 1
    `;
    const projectRow = projectRows[0];
    if (
      projectRow !== undefined &&
      projectRow.handoff_tombstone_json !== null &&
      projectRow.handoff_tombstone_json.trim().length > 0
    ) {
      const tombstone = ProjectHubConfigService.decodeHandoffTombstone(
        projectRow.handoff_tombstone_json,
      );
      return yield* new ProjectHubConflictError({
        entity: "ProjectHubTimer",
        id: timerId,
        reason:
          tombstone !== null
            ? `Project Hub for '${projectId}' was handed off to '${tombstone.movedTo}' and its timers cannot be resumed here.`
            : `Project Hub for '${projectId}' has a handoff tombstone and its timers cannot be resumed here.`,
      });
    }
    if (projectRow === undefined || projectRow.enabled !== 1) {
      return yield* new ProjectHubNotEnabledError({ projectId });
    }
  });

  const resume: ProjectTimerService["Service"]["resume"] = Effect.fn("ProjectTimerService.resume")(
    function* (projectId, timerId) {
      const fallbackTimeZone = yield* fallbackTimeZoneFor(projectId);
      const nowMs = yield* nowEpochMs;
      const currentIso = isoFromEpochMs(nowMs);

      const row = yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertHubAcceptsTimerResumeInTx(projectId, timerId);
            const existingRows = yield* db.sql<TimerRow>`
              SELECT * FROM hub_timers
              WHERE project_id = ${projectId} AND id = ${timerId}
            `;
            const existing = existingRows[0];
            if (existing === undefined) {
              return yield* new ProjectHubNotFoundError({
                entity: "ProjectHubTimer",
                id: timerId,
              });
            }
            const timer = decodeRow(existing);
            if ((yield* ownedNightlyTimerId(projectId)) === timer.id) {
              return yield* new ProjectHubValidationError({
                field: "timerId",
                reason: NIGHTLY_DREAM_MANAGED_REASON,
              });
            }
            if (timer.enabled) {
              return yield* new ProjectHubValidationError({
                field: "timerId",
                reason: "Timer is already active.",
              });
            }
            if (!isRecurringProjectHubTimer(timer)) {
              return yield* new ProjectHubValidationError({
                field: "timerId",
                reason:
                  timer.lastFiredAt !== null
                    ? "One-shot timer has already fired and cannot be resumed in place."
                    : "One-shot timer was canceled and cannot be resumed in place.",
              });
            }
            const nextFireAt = yield* computeNextFireAt(timer.schedule, nowMs, fallbackTimeZone);
            const updatedRows = yield* db.sql<TimerRow>`
              UPDATE hub_timers
              SET enabled = 1, next_fire_at = ${nextFireAt}, updated_at = ${currentIso}
              WHERE project_id = ${projectId} AND id = ${timer.id} AND enabled = 0
                AND EXISTS (
                  SELECT 1 FROM hub_projects p
                  WHERE p.project_id = hub_timers.project_id
                    AND p.enabled = 1
                    AND (p.handoff_tombstone_json IS NULL OR trim(p.handoff_tombstone_json) = '')
                )
              RETURNING *
            `;
            const updated = updatedRows[0];
            if (updated === undefined) {
              yield* assertHubAcceptsTimerResumeInTx(projectId, timerId);
              return yield* new ProjectHubValidationError({
                field: "timerId",
                reason: "Timer is already active.",
              });
            }
            return updated;
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new ProjectHubStorageError({ operation: "timer.resume", cause })),
          }),
        );

      yield* configService.notifyChange({ projectId, area: "timers" });
      return decodeRow(row);
    },
    (effect) => scheduleMutex.withPermits(1)(effect),
  );

  const cancelByEventKey: ProjectTimerService["Service"]["cancelByEventKey"] = Effect.fn(
    "ProjectTimerService.cancelByEventKey",
  )(function* (projectId, eventKey) {
    const currentIso = yield* nowIso;
    const rows = yield* db.sql<{ readonly id: string }>`
      UPDATE hub_timers
      SET enabled = 0, next_fire_at = NULL, updated_at = ${currentIso}
      WHERE project_id = ${projectId} AND enabled = 1 AND cancel_on_event_key = ${eventKey}
        AND id NOT IN (
          SELECT timer_id FROM project_hub_nightly_dreams WHERE project_id = ${projectId}
        )
      RETURNING id
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "timer.cancelByEventKey", cause }),
      ),
    );
    if (rows.length > 0) {
      yield* configService.notifyChange({ projectId, area: "timers" });
    }
    return rows.length;
  }, scheduleMutex.withPermits(1));

  const fireDueTimers: ProjectTimerService["Service"]["fireDueTimers"] = Effect.fn(
    "ProjectTimerService.fireDueTimers",
  )(
    function* (overrideNowIso) {
      const currentIso = overrideNowIso ?? (yield* nowIso);
      const nowMs = parseIsoEpochMs(currentIso) ?? (yield* nowEpochMs);
      // Re-enabling a Hub fires each overdue timer once: recurring timers advance from now rather
      // than replaying missed slots, and the inbox batches the events into one Coordinator wake.
      const dueRows = yield* db.sql<TimerRow>`
      SELECT t.* FROM hub_timers t
      INNER JOIN hub_projects p ON p.project_id = t.project_id
      WHERE t.enabled = 1 AND t.next_fire_at IS NOT NULL AND t.next_fire_at <= ${currentIso}
        AND p.enabled = 1 AND p.handoff_tombstone_json IS NULL
      ORDER BY t.next_fire_at ASC
    `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "timer.fireDue", cause }),
        ),
      );

      const fired: ProjectHubTimer[] = [];
      for (const row of dueRows) {
        const timer = decodeRow(row);
        const nextAfterFire =
          timer.schedule.type === "once"
            ? null
            : yield* nextFireAtFor(timer.projectId, timer.schedule, nowMs).pipe(
                Effect.catchTags({ ProjectHubValidationError: () => Effect.succeed(null) }),
              );
        const stillEnabled = nextAfterFire !== null;

        const queuedDreamId = timer.kind === "dream" ? yield* nextUuid() : null;
        const dreamReason = timer.promptHint.trim() || timer.title;
        const isWatchdog = isUpstreamSyncWatchdogTimer(timer);
        const watchdogPeriodKey = isWatchdog
          ? watchdogRunPeriodKey(timer.projectId, timer.nextFireAt ?? currentIso)
          : null;

        // Atomically verify the Hub is still enabled and the exact due occurrence matches before
        // advancing the timer or creating durable dream/watchdog runs.
        const didFire = yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              const updated = yield* db.sql<{ readonly id: string }>`
                UPDATE hub_timers
                SET
                  enabled = ${stillEnabled ? 1 : 0},
                  last_fired_at = ${currentIso},
                  next_fire_at = ${nextAfterFire},
                  updated_at = ${currentIso}
                WHERE id = ${timer.id}
                  AND project_id = ${timer.projectId}
                  AND enabled = 1
                  AND next_fire_at = ${timer.nextFireAt}
                  AND EXISTS (
                    SELECT 1 FROM hub_projects p
                    WHERE p.project_id = hub_timers.project_id
                      AND p.enabled = 1
                      AND p.handoff_tombstone_json IS NULL
                  )
                RETURNING id
              `;
              if (updated.length === 0) {
                return false;
              }
              if (queuedDreamId !== null) {
                yield* db.sql`
                INSERT INTO hub_dream_runs (
                  id,
                  project_id,
                  trigger,
                  status,
                  model_selection_json,
                  summary,
                  changed_paths_json,
                  revisions_json,
                  error_message,
                  started_at,
                  completed_at,
                  reverted_at
                ) VALUES (
                  ${queuedDreamId},
                  ${timer.projectId},
                  'scheduled',
                  'queued',
                  NULL,
                  ${dreamReason},
                  '[]',
                  '[]',
                  NULL,
                  ${currentIso},
                  NULL,
                  NULL
                )
              `;
              }
              if (watchdogPeriodKey !== null) {
                yield* db.sql`
                INSERT OR IGNORE INTO project_hub_watchdog_runs (
                  period_key,
                  project_id,
                  timer_id,
                  fired_at,
                  status,
                  created_at,
                  completed_at
                ) VALUES (
                  ${watchdogPeriodKey},
                  ${timer.projectId},
                  ${timer.id},
                  ${currentIso},
                  'queued',
                  ${currentIso},
                  NULL
                )
              `;
              }
              return true;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new ProjectHubStorageError({ operation: "timer.fireDue.update", cause }),
            ),
          );

        if (!didFire) {
          continue;
        }

        if (timer.kind === "dream") {
          yield* configService.notifyChange({ projectId: timer.projectId, area: "dreams" });
        } else if (!isWatchdog) {
          yield* inboxService.enqueue({
            projectId: timer.projectId,
            kind: "timer_fired",
            sourceType: "timer",
            sourceId: timer.id,
            dedupeKey: `timer:${timer.id}:${timer.nextFireAt ?? currentIso}`,
            priority: timer.kind === "followup" ? 25 : 60,
            payload: {
              timerId: timer.id,
              kind: timer.kind,
              title: timer.title,
              promptHint: timer.promptHint,
            },
          });
        }

        yield* configService.notifyChange({ projectId: timer.projectId, area: "timers" });
        fired.push({
          ...timer,
          enabled: stillEnabled,
          lastFiredAt: currentIso,
          nextFireAt: nextAfterFire,
          updatedAt: currentIso,
        });
      }
      return fired;
    },
    (effect) => scheduleMutex.withPermits(1)(effect),
  );

  // Corrects deadlines stored by older builds (every fixed_time timer was due at 00:00 UTC).
  yield* reconcileFixedTimeDeadlines().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Project Hub timer deadline reconciliation failed", { cause }),
    ),
  );

  return ProjectTimerService.of({
    create,
    ensureUpstreamSyncWatchdogTimer,
    reconcileNightlyDream,
    nightlyDreamTimerId,
    update,
    reconcileFixedTimeDeadlines,
    list,
    cancel,
    resume,
    cancelByEventKey,
    fireDueTimers,
  });
});

export const layer = Layer.effect(ProjectTimerService, make);
