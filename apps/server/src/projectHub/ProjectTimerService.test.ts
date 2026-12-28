import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { computeNextFireAt, UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX } from "./ProjectTimerService.ts";

const nextFire = (
  schedule: { timeOfDay: string; weekdays?: number[]; timezone?: string },
  fromIso: string,
  fallbackTimeZone?: string,
) => computeNextFireAt({ type: "fixed_time", ...schedule }, Date.parse(fromIso), fallbackTimeZone);

it.effect("fixed_time fires at its time of day in the schedule's zone, across DST", () =>
  Effect.gen(function* () {
    expect(yield* nextFire({ timeOfDay: "03:00" }, "2026-11-30T01:00:00.000Z", "UTC")).toBe(
      "2026-11-30T03:00:00.000Z",
    );
    expect(yield* nextFire({ timeOfDay: "03:00" }, "2026-11-30T05:00:00.000Z", "UTC")).toBe(
      "2026-12-01T03:00:00.000Z",
    );

    // Schedule zone wins over the fallback; New York leaves EDT (UTC-4) for EST (UTC-5) on 2026-11-01.
    const newYork = { timeOfDay: "03:00", timezone: "America/New_York" };
    expect(yield* nextFire(newYork, "2026-10-31T12:00:00.000Z", "Asia/Tokyo")).toBe(
      "2026-11-01T08:00:00.000Z",
    );
    expect(yield* nextFire(newYork, "2026-10-30T12:00:00.000Z", "Asia/Tokyo")).toBe(
      "2026-10-31T07:00:00.000Z",
    );
    // 02:30 does not exist on 2026-03-08 in New York; it resolves to 03:30 EDT.
    expect(
      yield* nextFire(
        { timeOfDay: "02:30", timezone: "America/New_York" },
        "2026-03-08T05:00:00.000Z",
      ),
    ).toBe("2026-03-08T07:30:00.000Z");

    // Weekdays are the schedule zone's calendar days: Monday 2026-11-30 07:00 in Tokyo is Sunday in UTC.
    expect(
      yield* nextFire(
        { timeOfDay: "07:00", weekdays: [1] },
        "2026-11-28T00:00:00.000Z",
        "Asia/Tokyo",
      ),
    ).toBe("2026-11-29T22:00:00.000Z");
  }),
);

it.effect("fixed_time keeps a weekly slot that a DST gap pushes past midnight", () =>
  Effect.gen(function* () {
    // Nuuk skips Saturday 23:00-24:00 on 2026-03-28, so Saturday 23:30 lands on Sunday 00:30 (01:30Z).
    expect(
      yield* nextFire(
        { timeOfDay: "23:30", weekdays: [6], timezone: "America/Nuuk" },
        "2026-03-29T01:00:00.000Z",
      ),
    ).toBe("2026-03-29T01:30:00.000Z");
  }),
);

it.effect(
  "fireDueTimers rechecks Hub enabled state atomically inside the write transaction when disable races selection",
  () =>
    Effect.gen(function* () {
      const rootDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "t3-timer-disable-race-" });
      }).pipe(Effect.provide(NodeServices.layer));

      let armGate = false;
      const reachedWriteTx = yield* Deferred.make<void>();
      const releaseWriteTx = yield* Deferred.make<void>();

      const dbLayer = ProjectHubDb.layerAtDir(rootDir);
      const baseLayer = ProjectInboxService.layer.pipe(
        Layer.provideMerge(ProjectHubConfigService.layer),
        Layer.provideMerge(dbLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const gatedTimerDbLayer = Layer.effect(
        ProjectHubDb.ProjectHubDb,
        Effect.gen(function* () {
          const realDb = yield* ProjectHubDb.ProjectHubDb;
          const gatedSql = new Proxy(realDb.sql, {
            get(target, prop, receiver) {
              if (prop === "withTransaction") {
                return <A, E, R>(effect: Effect.Effect<A, E, R>) => {
                  if (!armGate) {
                    return target.withTransaction(effect);
                  }
                  armGate = false;
                  return Deferred.succeed(reachedWriteTx, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseWriteTx)),
                    Effect.andThen(target.withTransaction(effect)),
                  );
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return ProjectHubDb.ProjectHubDb.of({
            ...realDb,
            sql: gatedSql,
          });
        }),
      ).pipe(Layer.provide(dbLayer));

      const timersLayer = ProjectTimerService.layer.pipe(
        Layer.provide(gatedTimerDbLayer),
        Layer.provide(baseLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const env = Layer.mergeAll(baseLayer, timersLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const db = yield* ProjectHubDb.ProjectHubDb;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const timers = yield* ProjectTimerService.ProjectTimerService;
          const projectId = ProjectId.make("proj-timer-disable-race");

          yield* config.upsert({
            projectId,
            enabled: true,
            goal: "Test atomic timer fire vs disable",
          });

          const oneShot = yield* timers.create({
            projectId,
            kind: "followup",
            title: "One-shot followup",
            promptHint: "Check status once",
            schedule: { type: "once", runAt: "2020-01-01T00:01:00.000Z" },
          });
          const dreamTimer = yield* timers.create({
            projectId,
            kind: "dream",
            title: "Recurring dream",
            promptHint: "Consolidate memory",
            schedule: { type: "interval", everyMs: 60_000 },
          });
          const watchdogTimer = yield* timers.create({
            projectId,
            kind: "interval",
            title: "Upstream watchdog",
            promptHint: `${UPSTREAM_SYNC_WATCHDOG_TIMER_PREFIX} sync check`,
            schedule: { type: "interval", everyMs: 60_000 },
            createdByThreadId: null,
            allowSystemWatchdog: true,
          });

          // Force all three timers to be due at the same deterministic instant.
          const dueAt = "2020-01-01T00:01:00.000Z";
          yield* db.sql`
            UPDATE hub_timers
            SET next_fire_at = ${dueAt}, last_fired_at = NULL
            WHERE id IN (${oneShot.id}, ${dreamTimer.id}, ${watchdogTimer.id})
          `;

          armGate = true;
          const fireFiber = yield* Effect.forkChild(
            timers.fireDueTimers("2020-01-01T00:05:00.000Z"),
          );
          yield* Deferred.await(reachedWriteTx);

          // Disable the Hub AFTER fireDueTimers selected the due rows, BEFORE the write tx commits.
          yield* config.updateExisting({ projectId, enabled: false });
          yield* Deferred.succeed(releaseWriteTx, undefined);

          const fired = yield* Fiber.join(fireFiber);
          expect(fired).toHaveLength(0);

          const afterTimers = yield* timers.list(projectId);
          const afterOneShot = afterTimers.find((t) => t.id === oneShot.id)!;
          const afterDream = afterTimers.find((t) => t.id === dreamTimer.id)!;
          const afterWatchdog = afterTimers.find((t) => t.id === watchdogTimer.id)!;

          expect(afterOneShot.enabled).toBe(true);
          expect(afterOneShot.nextFireAt).toBe(dueAt);
          expect(afterOneShot.lastFiredAt).toBeNull();
          expect(afterDream.enabled).toBe(true);
          expect(afterDream.nextFireAt).toBe(dueAt);
          expect(afterDream.lastFiredAt).toBeNull();
          expect(afterWatchdog.enabled).toBe(true);
          expect(afterWatchdog.nextFireAt).toBe(dueAt);
          expect(afterWatchdog.lastFiredAt).toBeNull();

          const [dreamRuns] = yield* db.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM hub_dream_runs WHERE project_id = ${projectId}
          `;
          const [watchdogRuns] = yield* db.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM project_hub_watchdog_runs WHERE project_id = ${projectId}
          `;
          const [inboxEvents] = yield* db.sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM hub_inbox_events WHERE project_id = ${projectId}
          `;
          expect(Number(dreamRuns?.count ?? 0)).toBe(0);
          expect(Number(watchdogRuns?.count ?? 0)).toBe(0);
          expect(Number(inboxEvents?.count ?? 0)).toBe(0);
        }).pipe(Effect.provide(env)),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(rootDir, { recursive: true, force: true });
        }).pipe(Effect.provide(NodeServices.layer), Effect.ignore),
      );
    }),
);
