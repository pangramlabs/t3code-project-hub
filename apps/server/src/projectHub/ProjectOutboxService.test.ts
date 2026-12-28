import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_ATTENTION_WINDOW_MINUTES,
  ProjectHubAttentionPolicy,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import { ProjectHubStorageError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const makeTestEnv = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-outbox-${suffix}`);
      return ProjectHubLayer.layerTest(rootDir);
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("quiet hours helper handles overnight wrap, daytime spans, and IANA timezones", () =>
  Effect.sync(() => {
    const overnight = { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" } as const;
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-27T21:59:00.000Z"), overnight),
    ).toBe(false);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-27T22:00:00.000Z"), overnight),
    ).toBe(true);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-28T03:30:00.000Z"), overnight),
    ).toBe(true);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-28T06:59:00.000Z"), overnight),
    ).toBe(true);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-28T07:00:00.000Z"), overnight),
    ).toBe(false);
    expect(
      ProjectOutboxService.computeQuietHoursEndIso(
        Date.parse("2026-11-27T22:15:00.000Z"),
        overnight,
      ),
    ).toBe("2026-11-28T07:00:00.000Z");

    const daytime = { enabled: true, startHour: 9, endHour: 17, timezone: "UTC" } as const;
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-27T08:59:00.000Z"), daytime),
    ).toBe(false);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-27T12:00:00.000Z"), daytime),
    ).toBe(true);
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-27T17:00:00.000Z"), daytime),
    ).toBe(false);

    // 03:00Z on 2026-11-28 is 22:00 EST (UTC-5) in America/New_York -> inside 22..7 quiet hours.
    const estOvernight = {
      enabled: true,
      startHour: 22,
      endHour: 7,
      timezone: "America/New_York",
    } as const;
    expect(
      ProjectOutboxService.isWithinQuietHours(Date.parse("2026-11-28T03:00:00.000Z"), estOvernight),
    ).toBe(true);
    // 12:00Z on 2026-11-28 is 07:00 EST -> quiet hours end.
    expect(
      ProjectOutboxService.computeQuietHoursEndIso(
        Date.parse("2026-11-28T03:15:00.000Z"),
        estOvernight,
      ),
    ).toBe("2026-11-28T12:00:00.000Z");
  }),
);

it.effect(
  "quiet hours defers attention & digest, lets urgent break through, and flushes at end",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

      const projectId = ProjectId.make("proj-quiet-hours");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 30,
          quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
          dedupeWindowMinutes: 60,
        },
      });

      // Publish during overnight quiet hours (23:10 UTC).
      const deferredAttention = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "PR #42 ready",
        body: "All checks green",
        nowIso: "2026-11-27T23:10:00.000Z",
      });
      expect(deferredAttention.status).toBe("pending");
      expect(deferredAttention.deliveredAt).toBeNull();
      expect(deferredAttention.deliverAfter).toBe("2026-11-28T07:00:00.000Z");

      const deferredDigest = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Nightly build passed",
        body: "248 tests green",
        nowIso: "2026-11-27T23:30:00.000Z",
      });
      expect(deferredDigest.status).toBe("pending");
      expect(deferredDigest.deliverAfter).toBe("2026-11-28T07:00:00.000Z");

      // Deferred items do not inflate unread count during quiet hours.
      expect(yield* outbox.unreadCount(projectId)).toBe(0);

      // Urgent items always break through quiet hours immediately.
      const urgentAlert = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Production deploy failed",
        body: "Rollback required",
        nowIso: "2026-11-28T01:00:00.000Z",
      });
      expect(urgentAlert.status).toBe("delivered");
      expect(urgentAlert.deliveredAt).toBe("2026-11-28T01:00:00.000Z");
      expect(yield* outbox.unreadCount(projectId)).toBe(1);
      expect(yield* outbox.urgentUnreadCount(projectId)).toBe(1);

      const summariesDuringQuiet = yield* config.listSummaries();
      expect(summariesDuringQuiet[0]).toMatchObject({
        projectId,
        unreadOutboxCount: 1,
        urgentUnreadCount: 1,
      });
      expect(summariesDuringQuiet[0]?.unreadUrgentOutbox.map((item) => item.id)).toEqual([
        urgentAlert.id,
      ]);
      expect(summariesDuringQuiet[0]?.unreadAttentionOutbox).toEqual([]);

      // Sweeping while still inside quiet hours (06:30 UTC) delivers nothing.
      const midQuietSweep = yield* runtime.sweepOnce("2026-11-28T06:30:00.000Z");
      expect(midQuietSweep.flushedOutboxMessages).toBe(0);
      expect(yield* outbox.unreadCount(projectId)).toBe(1);

      // Sweeping once quiet hours end (07:00 UTC) delivers deferred attention + elapsed digest.
      const postQuietSweep = yield* runtime.sweepOnce("2026-11-28T07:00:00.000Z");
      expect(postQuietSweep.flushedOutboxMessages).toBe(2);
      expect(yield* outbox.unreadCount(projectId)).toBe(3);

      const messages = yield* outbox.list(projectId, 20);
      const flushedAttention = messages.find((m) => m.id === deferredAttention.id);
      const flushedDigest = messages.find((m) => m.id === deferredDigest.id);
      expect(flushedAttention?.status).toBe("delivered");
      expect(flushedAttention?.deliveredAt).toBe("2026-11-28T07:00:00.000Z");
      expect(flushedAttention?.deliverAfter).toBeNull();
      expect(flushedDigest?.status).toBe("delivered");
      expect(flushedDigest?.deliveredAt).toBe("2026-11-28T07:00:00.000Z");

      const summariesAfterQuiet = yield* config.listSummaries();
      expect(summariesAfterQuiet[0]?.unreadUrgentOutbox.map((item) => item.id)).toEqual([
        urgentAlert.id,
      ]);
      expect(summariesAfterQuiet[0]?.unreadAttentionOutbox?.map((item) => item.id)).toEqual([
        deferredAttention.id,
      ]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("quiet-hours"))),
);

it.effect("quiet mode suppresses digest, defers attention in quiet hours, allows urgent", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-quiet-mode");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* config.updateExisting({
      projectId,
      attentionPolicy: {
        mode: "quiet",
        digestIntervalMinutes: 30,
        quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
        dedupeWindowMinutes: 60,
      },
    });

    const digest = yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Routine sync",
      body: "No action needed",
      nowIso: "2026-11-27T14:00:00.000Z",
    });
    expect(digest.status).toBe("suppressed");

    const quietAttention = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Need review",
      body: "Deferred overnight",
      nowIso: "2026-11-27T23:00:00.000Z",
    });
    expect(quietAttention.status).toBe("pending");

    const quietUrgent = yield* outbox.publish({
      projectId,
      level: "urgent",
      title: "Circuit breaker tripped",
      body: "Immediate check needed",
      nowIso: "2026-11-27T23:05:00.000Z",
    });
    expect(quietUrgent.status).toBe("delivered");
    expect(yield* outbox.unreadCount(projectId)).toBe(1);
    expect(yield* outbox.urgentUnreadCount(projectId)).toBe(1);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("quiet-mode"))),
);

it.effect("digest batching rolls up multiple pending digests after digestIntervalMinutes", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-digest-batch");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* config.updateExisting({
      projectId,
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
        dedupeWindowMinutes: 60,
      },
    });

    const d1 = yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Task T-1 completed",
      body: "Schema added",
      dedupeKey: "digest:t1",
      nowIso: "2026-11-27T10:00:00.000Z",
    });
    const d2 = yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Task T-2 completed",
      body: "Tests passing",
      dedupeKey: "digest:t2",
      nowIso: "2026-11-27T10:25:00.000Z",
    });
    expect(d1.status).toBe("pending");
    expect(d2.status).toBe("pending");
    expect(yield* outbox.unreadCount(projectId)).toBe(0);

    // Before 60 minutes have elapsed -> still pending.
    const earlyFlush = yield* outbox.flushPendingDigests("2026-11-27T10:45:00.000Z");
    expect(earlyFlush.deliveredDigestBatches).toBe(0);
    expect(yield* outbox.unreadCount(projectId)).toBe(0);

    // At 60 minutes -> rolled up into a single delivered digest summary.
    const flush = yield* outbox.flushPendingDigests("2026-11-27T11:00:00.000Z");
    expect(flush.deliveredDigestBatches).toBe(1);
    expect(flush.rolledUpDigestItems).toBe(2);
    expect(flush.deliveredMessages).toHaveLength(1);

    const summary = flush.deliveredMessages[0]!;
    expect(summary.level).toBe("digest");
    expect(summary.status).toBe("delivered");
    expect(summary.title).toBe("Project digest (2 updates)");
    expect(summary.body).toBe(
      "- Task T-1 completed: Schema added\n- Task T-2 completed: Tests passing",
    );
    expect(summary.body).not.toContain("**");

    // Rolled-up children must not double-count as unread.
    expect(yield* outbox.unreadCount(projectId)).toBe(1);

    const allMessages = yield* outbox.list(projectId, 20);
    const child1 = allMessages.find((m) => m.id === d1.id);
    const child2 = allMessages.find((m) => m.id === d2.id);
    expect(child1?.status).toBe("suppressed");
    expect(child1?.digestBatchId).toBe(summary.id);
    expect(child2?.status).toBe("suppressed");
    expect(child2?.digestBatchId).toBe(summary.id);

    // Dedupe still honors rolled-up digest children within dedupeWindowMinutes.
    const naggedDigest = yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Task T-1 completed again",
      body: "Duplicate ping",
      dedupeKey: "digest:t1",
      nowIso: "2026-11-27T10:55:00.000Z",
    });
    expect(naggedDigest.status).toBe("suppressed");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("digest-batch"))),
);

it.effect(
  "dedupeWindowMinutes suppresses duplicates even after read or dismiss until cooldown expires",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-dedupe");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          quietHours: { enabled: false, startHour: 22, endHour: 7 },
          dedupeWindowMinutes: 60,
        },
      });

      // 1. Mark read -> still suppressed within 60-minute cooldown.
      const first = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "CI flaky test",
        body: "Retry failed",
        dedupeKey: "ci:flaky",
        nowIso: "2026-11-27T10:00:00.000Z",
      });
      expect(first.status).toBe("delivered");
      yield* outbox.markRead(projectId, first.id, "2026-11-27T10:00:00.000Z");

      const dupAfterRead = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "CI flaky test",
        body: "Still failing",
        dedupeKey: "ci:flaky",
        nowIso: "2026-11-27T10:30:00.000Z",
      });
      expect(dupAfterRead.status).toBe("suppressed");

      // Suppressed duplicate at 10:30 does not extend cooldown anchored to 10:00; 11:01 delivers again.
      const afterCooldown = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "CI flaky test",
        body: "Still failing after 1h",
        dedupeKey: "ci:flaky",
        nowIso: "2026-11-27T11:01:00.000Z",
      });
      expect(afterCooldown.status).toBe("delivered");

      // 2. Dismiss -> also suppressed within cooldown window.
      yield* outbox.dismiss(projectId, afterCooldown.id);
      const dupAfterDismiss = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "CI flaky test",
        body: "Nagged right after dismiss",
        dedupeKey: "ci:flaky",
        nowIso: "2026-11-27T11:20:00.000Z",
      });
      expect(dupAfterDismiss.status).toBe("suppressed");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("dedupe"))),
);

it.effect(
  "decodes legacy attention_policy_json rows with sensible defaults and preserves fields on partial update",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;

      const projectId = ProjectId.make("proj-legacy-policy");
      const legacyPolicyJson = JSON.stringify({ mode: "active", digestIntervalMinutes: 45 });
      const dreamJson = JSON.stringify({
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      });
      const ts = "2026-11-27T00:00:00.000Z";

      yield* db.sql`
      INSERT INTO hub_projects (
        project_id,
        enabled,
        goal,
        coordinator_thread_id,
        coordinator_model_json,
        attention_policy_json,
        dream_config_json,
        inbox_coalesce_ms,
        created_at,
        updated_at
      ) VALUES (
        ${projectId},
        1,
        'Legacy goal',
        NULL,
        NULL,
        ${legacyPolicyJson},
        ${dreamJson},
        5000,
        ${ts},
        ${ts}
      )
    `;

      const loaded = yield* config.get(projectId);
      expect(loaded).not.toBeNull();
      expect(loaded?.attentionPolicy).toEqual({
        mode: "active",
        digestIntervalMinutes: 45,
        quietHours: { enabled: false, startHour: 22, endHour: 7 },
        dedupeWindowMinutes: 60,
      });

      // Save custom quiet hours + dedupe window, then perform a legacy-shaped mode-only update.
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 30,
          quietHours: { enabled: true, startHour: 23, endHour: 6, timezone: "UTC" },
          dedupeWindowMinutes: 120,
        },
      });
      const afterPartial = yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "quiet",
          digestIntervalMinutes: 30,
        },
      });
      expect(afterPartial.attentionPolicy).toEqual({
        mode: "quiet",
        digestIntervalMinutes: 30,
        quietHours: { enabled: true, startHour: 23, endHour: 6, timezone: "UTC" },
        dedupeWindowMinutes: 120,
      });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("legacy-policy"))),
);

it.effect("concurrent overlapping sweeps publish only one digest summary", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-concurrent-sweep");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    yield* config.updateExisting({
      projectId,
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 30,
        quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
        dedupeWindowMinutes: 60,
      },
    });

    yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Worker A done",
      body: "Added schema",
      nowIso: "2026-11-27T10:00:00.000Z",
    });
    yield* outbox.publish({
      projectId,
      level: "digest",
      title: "Worker B done",
      body: "Added tests",
      nowIso: "2026-11-27T10:10:00.000Z",
    });

    const results = yield* Effect.all(
      [
        outbox.flushPendingDigests("2026-11-27T10:45:00.000Z"),
        outbox.flushPendingDigests("2026-11-27T10:45:00.000Z"),
        outbox.flushPendingDigests("2026-11-27T10:45:00.000Z"),
        outbox.flushPendingDigests("2026-11-27T10:45:00.000Z"),
      ],
      { concurrency: "unbounded" },
    );

    const totalBatches = results.reduce((sum, item) => sum + item.deliveredDigestBatches, 0);
    const totalDelivered = results.reduce((sum, item) => sum + item.deliveredMessages.length, 0);
    expect(totalBatches).toBe(1);
    expect(totalDelivered).toBe(1);
    expect(yield* outbox.unreadCount(projectId)).toBe(1);

    const deliveredSummaries = (yield* outbox.list(projectId, 20)).filter(
      (message) => message.status === "delivered" && message.level === "digest",
    );
    expect(deliveredSummaries).toHaveLength(1);
    expect(deliveredSummaries[0]?.body).toBe(
      "- Worker A done: Added schema\n- Worker B done: Added tests",
    );

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("concurrent-sweep"))),
);

it.effect(
  "concurrent publish dedupes atomically and overnight deferred alerts anchor cooldown to read/delivery",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-dedupe-overnight");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
          dedupeWindowMinutes: 60,
        },
      });

      // Concurrent publish with the same dedupeKey allows only one non-suppressed row.
      const raced = yield* Effect.all(
        [
          outbox.publish({
            projectId,
            level: "urgent",
            title: "Build broken",
            body: "Attempt 1",
            dedupeKey: "race:build",
            nowIso: "2026-11-27T14:00:00.000Z",
          }),
          outbox.publish({
            projectId,
            level: "urgent",
            title: "Build broken",
            body: "Attempt 2",
            dedupeKey: "race:build",
            nowIso: "2026-11-27T14:00:00.000Z",
          }),
          outbox.publish({
            projectId,
            level: "urgent",
            title: "Build broken",
            body: "Attempt 3",
            dedupeKey: "race:build",
            nowIso: "2026-11-27T14:00:00.000Z",
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(raced.filter((message) => message.status === "delivered")).toHaveLength(1);
      expect(raced.filter((message) => message.status === "suppressed")).toHaveLength(2);

      // Alert created at 23:00 during quiet hours is deferred until 07:00, then read at 07:10.
      const overnight = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "PR needs review",
        body: "Ready overnight",
        dedupeKey: "pr:overnight",
        nowIso: "2026-11-27T23:00:00.000Z",
      });
      expect(overnight.status).toBe("pending");

      const flushed = yield* outbox.flushPendingDigests("2026-11-28T07:00:00.000Z");
      expect(flushed.deliveredAttentionCount).toBe(1);

      yield* outbox.markRead(projectId, overnight.id, "2026-11-28T07:10:00.000Z");

      // 07:45 is >8h after created_at (23:00) but only 35m after read_at (07:10) -> still suppressed.
      const withinReadCooldown = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "PR needs review",
        body: "Still waiting",
        dedupeKey: "pr:overnight",
        nowIso: "2026-11-28T07:45:00.000Z",
      });
      expect(withinReadCooldown.status).toBe("suppressed");

      // 08:11 is 61m after read_at (07:10) -> cooldown expired, delivers again.
      const afterReadCooldown = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "PR needs review",
        body: "Reminder after cooldown",
        dedupeKey: "pr:overnight",
        nowIso: "2026-11-28T08:11:00.000Z",
      });
      expect(afterReadCooldown.status).toBe("delivered");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("dedupe-overnight"))),
);

it.effect(
  "validates attention policies at schema boundary and safely recovers malformed DB rows",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const decodePolicy = Schema.decodeUnknownOption(ProjectHubAttentionPolicy);
      expect(
        Option.isNone(
          decodePolicy({
            mode: "balanced",
            digestIntervalMinutes: MAX_ATTENTION_WINDOW_MINUTES + 1,
          }),
        ),
      ).toBe(true);
      expect(
        Option.isNone(
          decodePolicy({
            mode: "balanced",
            digestIntervalMinutes: 60,
            dedupeWindowMinutes: 999_999_999,
          }),
        ),
      ).toBe(true);
      expect(
        Option.isNone(
          decodePolicy({
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: {
              enabled: true,
              startHour: 22,
              endHour: 7,
              timezone: "Mars/Olympus",
            },
          }),
        ),
      ).toBe(true);
      expect(
        Option.isNone(
          decodePolicy({
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: {
              enabled: "false",
              startHour: 22,
              endHour: 7,
            },
          }),
        ),
      ).toBe(true);
      expect(
        Option.isSome(
          decodePolicy({
            mode: "balanced",
            digestIntervalMinutes: 60,
            dedupeWindowMinutes: MAX_ATTENTION_WINDOW_MINUTES,
            quietHours: {
              enabled: true,
              startHour: 22,
              endHour: 7,
              timezone: "America/New_York",
            },
          }),
        ),
      ).toBe(true);

      const projectId = ProjectId.make("proj-malformed-policy");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      // Corrupt JSON in DB must never throw on configService.get.
      yield* db.sql`
        UPDATE hub_projects
        SET attention_policy_json = '{not valid json'
        WHERE project_id = ${projectId}
      `;
      const recoveredFromInvalidJson = yield* config.get(projectId);
      expect(recoveredFromInvalidJson?.attentionPolicy).toEqual(
        ProjectHubConfigService.DEFAULT_ATTENTION_POLICY,
      );

      // Corrupted fields: string "false" must NOT coerce to true, huge windows clamp, invalid timezone drops to local.
      const corruptedPolicy = JSON.stringify({
        mode: "balanced",
        digestIntervalMinutes: 9_999_999_999,
        dedupeWindowMinutes: 1e15,
        quietHours: {
          enabled: "false",
          startHour: 22,
          endHour: 7,
          timezone: "Mars/Olympus",
        },
      });
      yield* db.sql`
        UPDATE hub_projects
        SET attention_policy_json = ${corruptedPolicy}
        WHERE project_id = ${projectId}
      `;
      const loaded = yield* config.get(projectId);
      expect(loaded?.attentionPolicy).toEqual({
        mode: "balanced",
        digestIntervalMinutes: MAX_ATTENTION_WINDOW_MINUTES,
        dedupeWindowMinutes: MAX_ATTENTION_WINDOW_MINUTES,
        quietHours: {
          enabled: false,
          startHour: 22,
          endHour: 7,
        },
      });

      // Publishing with bounded dedupe window succeeds without Date overflow.
      const published = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Recovered delivery",
        body: "No date overflow",
        dedupeKey: "recovered:1",
        nowIso: "2026-11-27T15:00:00.000Z",
      });
      expect(published.status).toBe("delivered");

      // Invalid timezone in quiet-hours helper falls back to local timezone, not UTC.
      const sampleMs = Date.parse("2026-11-27T15:00:00.000Z");
      const localHour = DateTime.getPart(
        DateTime.setZone(DateTime.makeUnsafe(sampleMs), DateTime.zoneMakeLocal()),
        "hour",
      );
      expect(
        ProjectOutboxService.isWithinQuietHours(sampleMs, {
          enabled: true,
          startHour: localHour,
          endHour: (localHour + 1) % 24,
          timezone: "Mars/Olympus",
        }),
      ).toBe(true);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("malformed-policy"))),
);

it.effect("getSnapshot keeps unread urgent alerts even after >50 newer suppressed rows", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-urgent-snapshot");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const urgentAlert = yield* outbox.publish({
      projectId,
      level: "urgent",
      title: "Database failover required",
      body: "Primary replica unresponsive",
      nowIso: "2026-11-27T10:00:00.000Z",
    });
    expect(urgentAlert.status).toBe("delivered");

    for (let i = 1; i <= 55; i += 1) {
      const minute = String(i).padStart(2, "0");
      yield* outbox.publish({
        projectId,
        level: "silent",
        title: `Background heartbeat ${i}`,
        body: "Suppressed telemetry",
        nowIso: `2026-11-27T11:${minute}:00.000Z`,
      });
    }

    const [snapshot, summaries] = yield* Effect.all([
      hub.getSnapshot(projectId),
      config.listSummaries(),
    ]);
    const summary = summaries.find((item) => item.projectId === projectId);
    expect(summary?.urgentUnreadCount).toBe(1);

    const snapshotUrgent = snapshot.outbox.filter(
      (item) => item.status === "delivered" && item.level === "urgent",
    );
    expect(snapshotUrgent.map((item) => item.id)).toEqual([urgentAlert.id]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("urgent-snapshot"))),
);

it.effect("getSnapshot keeps an answered question revisable after >50 newer rows", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-answered-snapshot");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const question = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Ship or hold?",
      body: "",
      options: [
        { id: "ship", label: "Ship" },
        { id: "hold", label: "Hold" },
      ],
      nowIso: "2026-11-27T10:00:00.000Z",
    });
    for (let i = 1; i <= 55; i += 1) {
      const minute = String(i).padStart(2, "0");
      yield* outbox.publish({
        projectId,
        level: "silent",
        title: `Background heartbeat ${i}`,
        body: "Suppressed telemetry",
        nowIso: `2026-11-27T11:${minute}:00.000Z`,
      });
    }

    yield* outbox.answer({ projectId, messageId: question.id, optionId: "ship" });

    const snapshot = yield* hub.getSnapshot(projectId);
    const answered = snapshot.outbox.find((item) => item.id === question.id);
    expect(answered?.status).toBe("read");
    expect(answered?.answer?.optionId).toBe("ship");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("answered-snapshot"))),
);

it.effect("getSnapshot keeps the question that leads the Coordinator's push", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-lead-snapshot");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    // Past every newest-first window: 100 attention items, 50 recent rows, 50 questions.
    for (let i = 0; i < 101; i += 1) {
      yield* outbox.publish({
        projectId,
        level: "attention",
        title: `Question ${i}`,
        body: "",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        nowIso: `2026-11-27T${String(10 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
      });
    }

    const lead = yield* outbox.unreadAttentionLead(projectId, {
      idPrefix: "none:",
      dedupeKeyPrefix: "none:",
    });
    const snapshot = yield* hub.getSnapshot(projectId);
    expect(lead?.title).toBe("Question 0");
    expect(snapshot.outbox.some((item) => item.id === lead?.id)).toBe(true);
    expect(snapshot.guardsOutboxAnswerRevision).toBe(true);
    expect(snapshot.supportsOutboxCustomAnswer).toBe(true);
    expect(snapshot.supportsOutboxOptionlessReply).toBe(true);

    // The push stays pinned to it after it is marked read, still unanswered.
    if (lead === null) return yield* Effect.die("the question should lead");
    yield* outbox.markRead(projectId, lead.id);
    const afterRead = yield* hub.getSnapshot(projectId);
    expect(afterRead.outbox.find((item) => item.id === lead.id)?.status).toBe("read");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("lead-snapshot"))),
);

it.effect(
  "computeQuietHoursEndIso resolves 46-hour DST spring-forward quiet schedules (03->02)",
  () =>
    Effect.sync(() => {
      // On 2026-03-08 America/New_York springs forward 01:59 EST -> 03:00 EDT (skipping hour 02).
      // Quiet hours 03->02 starting 2026-03-07 03:00 EST (08:00Z) stay quiet for 46 hours until
      // 2026-03-09 02:00 EDT (06:00Z).
      const springForwardQuiet = {
        enabled: true,
        startHour: 3,
        endHour: 2,
        timezone: "America/New_York",
      } as const;
      expect(
        ProjectOutboxService.computeQuietHoursEndIso(
          Date.parse("2026-03-07T08:00:00.000Z"),
          springForwardQuiet,
        ),
      ).toBe("2026-03-09T06:00:00.000Z");
    }),
);

it.effect(
  "unread delivered alerts expire after dedupeWindowMinutes while pending rows still suppress unconditionally",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-dedupe-unread-delivered");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
          dedupeWindowMinutes: 60,
        },
      });

      // Unread delivered alert from one month ago.
      const original = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Disk usage high",
        body: "90% full",
        dedupeKey: "disk:high",
        nowIso: "2026-10-27T10:00:00.000Z",
      });
      expect(original.status).toBe("delivered");
      expect(original.readAt).toBeNull();

      // Within 60-minute cooldown -> suppressed while unread delivered.
      const withinCooldown = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Disk usage high",
        body: "91% full",
        dedupeKey: "disk:high",
        nowIso: "2026-10-27T10:45:00.000Z",
      });
      expect(withinCooldown.status).toBe("suppressed");

      // One month later (still unread delivered) -> cooldown expired, allows new alert!
      const oneMonthLater = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Disk usage high",
        body: "95% full",
        dedupeKey: "disk:high",
        nowIso: "2026-11-27T10:00:00.000Z",
      });
      expect(oneMonthLater.status).toBe("delivered");

      // Within 60 minutes of the new unread delivered alert -> suppressed again.
      const afterSecondWithinWindow = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Disk usage high",
        body: "96% full",
        dedupeKey: "disk:high",
        nowIso: "2026-11-27T10:20:00.000Z",
      });
      expect(afterSecondWithinWindow.status).toBe("suppressed");

      // Pending row still suppresses unconditionally even past dedupeWindowMinutes.
      const pendingDigest = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Dependency update",
        body: "Pending in digest queue",
        dedupeKey: "deps:outdated",
        nowIso: "2026-11-27T08:00:00.000Z",
      });
      expect(pendingDigest.status).toBe("pending");

      const dupWhilePending = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Dependency update",
        body: "Still pending 3 hours later",
        dedupeKey: "deps:outdated",
        nowIso: "2026-11-27T11:00:00.000Z",
      });
      expect(dupWhilePending.status).toBe("suppressed");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("dedupe-unread-delivered"))),
);

it.effect(
  "listSummaries returns all unread urgent alerts (>10 bursts) ordered by delivery time and monotonic seq",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-urgent-burst");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const publishedIds: Array<string> = [];
      for (let i = 1; i <= 15; i += 1) {
        // First 11 share the exact same millisecond; next 4 advance by 1s each.
        const ts = i <= 11 ? "2026-11-27T12:00:00.000Z" : `2026-11-27T12:00:0${i - 11}.000Z`;
        const msg = yield* outbox.publish({
          projectId,
          level: "urgent",
          title: `Urgent burst #${i}`,
          body: `Alert payload ${i}`,
          nowIso: ts,
        });
        expect(msg.status).toBe("delivered");
        publishedIds.push(msg.id);
      }

      const summaries = yield* config.listSummaries();
      const summary = summaries.find((item) => item.projectId === projectId);
      expect(summary?.urgentUnreadCount).toBe(15);
      expect(summary?.unreadUrgentOutbox).toHaveLength(15);
      expect(summary?.unreadUrgentOutbox.map((alert) => alert.id)).toEqual(publishedIds);

      const seqs = summary?.unreadUrgentOutbox.map((alert) => alert.seq) ?? [];
      for (let i = 0; i < seqs.length; i += 1) {
        const current = seqs[i];
        expect(typeof current).toBe("number");
        expect(current!).toBeGreaterThan(0);
        if (i > 0) {
          expect(current!).toBeGreaterThan(seqs[i - 1]!);
        }
      }

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("urgent-burst"))),
);

it.effect(
  "listSummaries previews only the newest 10 attention alerts per Hub, clipped, with an exact count",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-attention-cap");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const publishedIds: Array<string> = [];
      for (let i = 1; i <= 15; i += 1) {
        const second = String(i).padStart(2, "0");
        const message = yield* outbox.publish({
          projectId,
          level: "attention",
          title: `Question ${i} ${"t".repeat(300)}`,
          body: "😀".repeat(800),
          nowIso: `2026-11-27T12:00:${second}.000Z`,
        });
        expect(message.status).toBe("delivered");
        publishedIds.push(message.id);
      }
      const urgent = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Deploy failed",
        body: "Rollback",
        nowIso: "2026-11-27T12:01:00.000Z",
      });

      const summary = (yield* config.listSummaries()).find((item) => item.projectId === projectId);
      expect(summary?.attentionUnreadCount).toBe(15);
      expect(summary?.unreadAttentionOutbox?.map((alert) => alert.id)).toEqual(
        publishedIds.slice(5),
      );
      const preview = summary?.unreadAttentionOutbox?.[0];
      expect(Array.from(preview?.title ?? "")).toHaveLength(161);
      expect(preview?.title.endsWith("…")).toBe(true);
      expect(preview?.body).toBe(`${"😀".repeat(500)}…`);
      expect(summary?.unreadUrgentOutbox.map((alert) => alert.id)).toEqual([urgent.id]);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("attention-cap"))),
);

it.effect(
  "answering an attention question clears it from Hub summaries, and revising it does not bring it back",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-attention-answered");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const question = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Ship or hold?",
        body: "",
        options: [
          { id: "ship", label: "Ship" },
          { id: "hold", label: "Hold" },
        ],
      });
      const attentionIds = Effect.map(config.listSummaries(), (summaries) => {
        const summary = summaries.find((item) => item.projectId === projectId);
        return {
          count: summary?.attentionUnreadCount,
          ids: summary?.unreadAttentionOutbox?.map((alert) => alert.id),
        };
      });
      expect(yield* attentionIds).toEqual({ count: 1, ids: [question.id] });

      yield* outbox.answer({ projectId, messageId: question.id, optionId: "ship" });
      expect(yield* attentionIds).toEqual({ count: 0, ids: [] });

      yield* outbox.answer({ projectId, messageId: question.id, optionId: "hold" });
      expect(yield* attentionIds).toEqual({ count: 0, ids: [] });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("attention-answered"))),
);

it.effect(
  "acknowledgeUserVisit auto-pauses overnight quiet hours, builds bounded catch-up brief, is idempotent, and supports one-click re-enable",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      // Start at 23:00 EST (2026-11-28T04:00:00Z), inside 22:00-07:00 America/New_York quiet hours.
      yield* TestClock.setTime(Date.parse("2026-11-28T03:00:00.000Z"));
      const projectId = ProjectId.make("proj-visit-quiet-hours");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      yield* config.updateExisting({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 30,
          quietHours: {
            enabled: true,
            startHour: 22,
            endHour: 7,
            timezone: "America/New_York",
          },
          dedupeWindowMinutes: 60,
        },
      });

      // Seed overnight activity during quiet hours.
      const completedTask = yield* hub.createTask({
        projectId,
        title: "Ship catch-up brief endpoint",
        description: "Implement visit resume logic",
      });
      yield* hub.completeTask({
        projectId,
        taskId: completedTask.id,
        resultSummary: "Implemented and verified",
      });

      const blockedTask = yield* hub.createTask({
        projectId,
        title: "Investigate flaky webhook retry",
      });
      yield* hub.updateTask({
        projectId,
        taskId: blockedTask.id,
        status: "blocked",
      });

      const failedTask = yield* hub.createTask({
        projectId,
        title: "Run nightly benchmark",
      });
      yield* hub.failTask({
        projectId,
        taskId: failedTask.id,
        resultSummary: "Timeout on runner",
      });

      yield* hub.createPost({
        projectId,
        authorKind: "coordinator",
        authorLabel: "Coordinator",
        kind: "decision",
        body: "Use Effect TestClock for quiet-hours catch-up tests.",
      });
      yield* hub.createPost({
        projectId,
        authorKind: "worker",
        authorLabel: "Reviewer",
        kind: "review",
        body: "Approved PR #311 with no blocking comments.",
      });
      // Regular note should NOT appear in recentDecisionsAndReviews.
      yield* hub.createPost({
        projectId,
        authorKind: "worker",
        authorLabel: "Worker",
        kind: "note",
        body: "Routine scratch note",
      });

      const deferredAttention = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "PR #311 ready for review",
        body: "All checks passed",
      });
      expect(deferredAttention.status).toBe("pending");
      expect(deferredAttention.deliverAfter).toBe("2026-11-28T12:00:00.000Z");

      const urgentAlert = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Worker lease expired",
        body: "Task #2 needs attention",
      });
      expect(urgentAlert.status).toBe("delivered");

      // Advance clock to 23:30 EST (04:30 UTC) and open Project Hub.
      yield* TestClock.setTime(Date.parse("2026-11-28T04:30:00.000Z"));
      const firstVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(firstVisit.wasSuppressed).toBe(true);
      expect(firstVisit.dndPaused).toBe(true);
      expect(firstVisit.pausedUntil).toBe("2026-11-28T12:00:00.000Z");
      expect(firstVisit.previousVisitAt).toBeNull();
      expect(firstVisit.lastUserVisitAt).toBe("2026-11-28T04:30:00.000Z");
      expect(firstVisit.config.attentionPolicy.dndPausedUntil).toBe("2026-11-28T12:00:00.000Z");

      // Catch-up brief covers all 4 sections with 12h fallback window on first visit.
      expect(firstVisit.brief).not.toBeNull();
      expect(firstVisit.brief?.triggeredBy).toBe("quiet_hours");
      expect(firstVisit.brief?.since).toBe("2026-11-27T16:30:00.000Z");
      expect(firstVisit.brief?.completedTasksTotal).toBe(1);
      expect(firstVisit.brief?.completedTasks.map((t) => t.title)).toEqual([
        "Ship catch-up brief endpoint",
      ]);
      expect(firstVisit.brief?.blockedOrFailedTasksTotal).toBe(2);
      expect(firstVisit.brief?.blockedOrFailedTasks.map((t) => t.status)).toEqual([
        "blocked",
        "failed",
      ]);
      expect(firstVisit.brief?.unreadOutboxTotal).toBe(2);
      expect(firstVisit.brief?.unreadOutbox.map((m) => m.level)).toEqual(["urgent", "attention"]);
      expect(firstVisit.brief?.recentDecisionsAndReviewsTotal).toBe(2);
      expect(firstVisit.brief?.recentDecisionsAndReviews.map((p) => p.kind)).toEqual([
        "review",
        "decision",
      ]);

      // Deferred attention item was promoted to delivered upon pausing quiet hours.
      const outboxAfterVisit = yield* outbox.list(projectId, 10);
      expect(outboxAfterVisit.find((m) => m.id === deferredAttention.id)?.status).toBe("delivered");

      // Repeated visit 10s later before dismissal replays the persisted brief without churning lastUserVisitAt.
      yield* TestClock.adjust("10 seconds");
      const repeatVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(repeatVisit.wasSuppressed).toBe(false);
      expect(repeatVisit.dndPaused).toBe(true);
      expect(repeatVisit.brief).toEqual(firstVisit.brief);
      expect(repeatVisit.lastUserVisitAt).toBe("2026-11-28T04:30:00.000Z");

      // Explicit dismissal clears the replayable brief while keeping the session pause active.
      const dismissedVisit = yield* hub.acknowledgeUserVisit({ projectId, dismissBrief: true });
      expect(dismissedVisit.dndPaused).toBe(true);
      expect(dismissedVisit.brief).toBeNull();
      const afterDismissVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(afterDismissVisit.dndPaused).toBe(true);
      expect(afterDismissVisit.brief).toBeNull();

      // Alerts published while session pause is active deliver immediately.
      const liveAlert = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Follow-up check passed",
        body: "Delivered during paused quiet hours",
      });
      expect(liveAlert.status).toBe("delivered");

      // One-click reverse action re-enables quiet hours immediately.
      const resumed = yield* hub.resumeAttentionSuppression({ projectId });
      expect(resumed.attentionPolicy.dndPausedUntil).toBeUndefined();

      const deferredAgain = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Deferred after re-enable",
        body: "Should wait until 07:00 EST",
      });
      expect(deferredAgain.status).toBe("pending");
      expect(deferredAgain.deliverAfter).toBe("2026-11-28T12:00:00.000Z");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("visit-quiet-hours"))),
);

it.effect(
  "acknowledgeUserVisit handles manual DND auto-pause, incremental lastUserVisitAt window, section bounding, and updateConfig re-enable",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      // Daytime visit at 12:00 UTC with no suppression active.
      yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
      const projectId = ProjectId.make("proj-visit-manual-dnd");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const preVisitTask = yield* hub.createTask({
        projectId,
        title: "Pre-visit completed task",
      });
      yield* hub.completeTask({ projectId, taskId: preVisitTask.id });

      yield* TestClock.setTime(Date.parse("2026-11-28T12:05:00.000Z"));
      const daytimeVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(daytimeVisit.wasSuppressed).toBe(false);
      expect(daytimeVisit.dndPaused).toBe(false);
      expect(daytimeVisit.brief).toBeNull();
      expect(daytimeVisit.lastUserVisitAt).toBe("2026-11-28T12:05:00.000Z");

      // Enable manual DND via updateConfig.
      const withDnd = yield* hub.updateConfig({
        projectId,
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          dndEnabled: true,
        },
      });
      expect(withDnd.attentionPolicy.dndEnabled).toBe(true);

      // Advance clock and create 10 completed tasks + 1 DND-deferred attention message.
      yield* TestClock.setTime(Date.parse("2026-11-28T13:00:00.000Z"));
      for (let i = 1; i <= 10; i += 1) {
        const task = yield* hub.createTask({
          projectId,
          title: `Completed during DND #${i}`,
        });
        yield* hub.completeTask({ projectId, taskId: task.id });
      }
      const dndDeferred = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Deferred by manual DND",
        body: "No fixed deliverAfter until DND clears",
      });
      expect(dndDeferred.status).toBe("pending");
      expect(dndDeferred.deliverAfter).toBeNull();

      // Open Project Hub at 14:00 UTC -> manual DND auto-pauses for 4 hours (until 18:00 UTC).
      yield* TestClock.setTime(Date.parse("2026-11-28T14:00:00.000Z"));
      const dndVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(dndVisit.wasSuppressed).toBe(true);
      expect(dndVisit.dndPaused).toBe(true);
      expect(dndVisit.pausedUntil).toBe("2026-11-28T18:00:00.000Z");
      expect(dndVisit.previousVisitAt).toBe("2026-11-28T12:05:00.000Z");
      expect(dndVisit.brief?.triggeredBy).toBe("dnd");
      expect(dndVisit.brief?.since).toBe("2026-11-28T12:05:00.000Z");
      // Pre-visit task excluded; 10 post-visit tasks bounded to 8 items with total=10.
      expect(dndVisit.brief?.completedTasksTotal).toBe(10);
      expect(dndVisit.brief?.completedTasks).toHaveLength(8);
      expect(
        dndVisit.brief?.completedTasks.some((t) => t.title === "Pre-visit completed task"),
      ).toBe(false);

      // Re-enable DND via updateConfig partial patch (dndPausedUntil: null) — same path UI uses.
      const reEnabled = yield* hub.updateConfig({
        projectId,
        attentionPolicy: {
          dndPausedUntil: null,
        },
      });
      expect(reEnabled.attentionPolicy.dndEnabled).toBe(true);
      expect(reEnabled.attentionPolicy.dndPausedUntil).toBeUndefined();

      const deferredAfterReEnable = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Deferred again by manual DND",
        body: "Manual DND active once more",
      });
      expect(deferredAfterReEnable.status).toBe("pending");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("visit-manual-dnd"))),
);

it.effect(
  "acknowledgeUserVisit includes merged PRs, excludes stale pre-visit outbox items, merges partial attentionPolicy patches, and exposes serverTimeZone",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const inbox = yield* ProjectInboxService.ProjectInboxService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-visit-merges-and-patches");
      yield* TestClock.setTime(Date.parse("2026-11-25T10:00:00.000Z"));
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      // Publish an old unread outbox message 3 days before the visit window.
      const staleOutbox = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Stale alert from 3 days ago",
        body: "Should not crowd out fresh catch-up brief items",
      });
      expect(staleOutbox.status).toBe("delivered");

      // Record an explicit prior daytime visit at 2026-11-27T20:00:00Z.
      yield* TestClock.setTime(Date.parse("2026-11-27T20:00:00.000Z"));
      const priorVisit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(priorVisit.brief).toBeNull();
      expect(priorVisit.lastUserVisitAt).toBe("2026-11-27T20:00:00.000Z");

      // Enable manual DND + quiet hours with timezone via partial patch.
      yield* hub.updateConfig({
        projectId,
        attentionPolicy: {
          dndEnabled: true,
          quietHours: {
            enabled: true,
            startHour: 22,
            endHour: 7,
            timezone: "America/New_York",
          },
        },
      });

      // Overnight activity inside the visit window:
      // 1. Completed task with linkedPrUrl.
      yield* TestClock.setTime(Date.parse("2026-11-28T03:00:00.000Z"));
      const task = yield* hub.createTask({
        projectId,
        title: "Land PR #412",
      });
      yield* hub.updateTask({
        projectId,
        taskId: task.id,
        linkedPrUrl: "https://github.com/t3code/t3code/pull/412",
      });
      yield* hub.completeTask({
        projectId,
        taskId: task.id,
        resultSummary: "Merged cleanly",
      });

      // 2. Merged PR event + closed PR event + internal track-state marker.
      yield* inbox.enqueueTrackTransitionIfChanged({
        projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: "github:t3code/t3code#412",
        trackPrefix: "pr:github:t3code/t3code#412:ended:",
        stateSignature: "merged",
        priority: 25,
        payload: {
          prKey: "github:t3code/t3code#412",
          number: 412,
          repository: "t3code/t3code",
          url: "https://github.com/t3code/t3code/pull/412",
          title: "Fix catch-up brief merges",
          state: "merged",
          baseBranch: "main",
          mergedBy: "octocat",
        },
      });
      yield* inbox.enqueueTrackTransitionIfChanged({
        projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: "github:t3code/t3code#413",
        trackPrefix: "pr:github:t3code/t3code#413:ended:",
        stateSignature: "closed",
        priority: 35,
        payload: {
          prKey: "github:t3code/t3code#413",
          number: 413,
          repository: "t3code/t3code",
          url: "https://github.com/t3code/t3code/pull/413",
          title: "Closed draft PR",
          state: "closed",
          baseBranch: "main",
        },
      });
      yield* inbox.recordTrackState({
        projectId,
        kind: "pr_status_changed",
        sourceType: "system",
        sourceId: "github:t3code/t3code#412",
        trackPrefix: "pr:github:t3code/t3code#412:ended:",
        stateSignature: "open",
      });

      // 3. Fresh deferred attention outbox item during the visit window.
      const freshDeferred = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Fresh overnight update",
        body: "Deferred until visit",
      });
      expect(freshDeferred.status).toBe("pending");

      yield* TestClock.setTime(Date.parse("2026-11-28T04:00:00.000Z"));
      const visit = yield* hub.acknowledgeUserVisit({ projectId });
      expect(visit.wasSuppressed).toBe(true);
      expect(visit.brief).not.toBeNull();
      expect(visit.brief?.completedTasks[0]?.linkedPrUrl).toBe(
        "https://github.com/t3code/t3code/pull/412",
      );
      expect(visit.brief?.mergedPullRequestsTotal).toBe(1);
      expect(visit.brief?.mergedPullRequests).toHaveLength(1);
      expect(visit.brief?.mergedPullRequests[0]).toMatchObject({
        prKey: "github:t3code/t3code#412",
        number: 412,
        title: "Fix catch-up brief merges",
        url: "https://github.com/t3code/t3code/pull/412",
        baseBranch: "main",
        mergedBy: "octocat",
      });
      // Stale 3-day-old unread outbox item excluded; fresh deferred item promoted & included.
      expect(visit.brief?.unreadOutboxTotal).toBe(1);
      expect(visit.brief?.unreadOutbox.map((item) => item.id)).toEqual([freshDeferred.id]);

      // Partial patch: changing mode preserves dndPausedUntil, dndEnabled, and quietHours.timezone!
      const modePatched = yield* hub.updateConfig({
        projectId,
        attentionPolicy: { mode: "quiet" },
      });
      expect(modePatched.attentionPolicy).toMatchObject({
        mode: "quiet",
        dndEnabled: true,
        dndPausedUntil: visit.pausedUntil,
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 7,
          timezone: "America/New_York",
        },
      });

      // Partial quietHours patch omitting timezone preserves timezone & hours.
      const quietToggled = yield* hub.updateConfig({
        projectId,
        attentionPolicy: { quietHours: { enabled: false } },
      });
      expect(quietToggled.attentionPolicy.quietHours).toEqual({
        enabled: false,
        startHour: 22,
        endHour: 7,
        timezone: "America/New_York",
      });
      expect(quietToggled.attentionPolicy.dndPausedUntil).toBe(visit.pausedUntil);

      // Explicit timezone: null clears timezone without touching mode or dndEnabled.
      const tzCleared = yield* hub.updateConfig({
        projectId,
        attentionPolicy: {
          quietHours: { enabled: true, startHour: 23, endHour: 6, timezone: null },
        },
      });
      expect(tzCleared.attentionPolicy.quietHours).toEqual({
        enabled: true,
        startHour: 23,
        endHour: 6,
      });
      expect(tzCleared.attentionPolicy.mode).toBe("quiet");
      expect(tzCleared.attentionPolicy.dndEnabled).toBe(true);

      // Snapshot exposes resolved serverTimeZone.
      const snapshot = yield* hub.getSnapshot(projectId);
      expect(typeof snapshot.serverTimeZone).toBe("string");
      expect(snapshot.serverTimeZone!.length).toBeGreaterThan(0);

      // Partial patch clearing dndPausedUntil also clears the replayable brief.
      const resumed = yield* hub.updateConfig({
        projectId,
        attentionPolicy: { dndPausedUntil: null },
      });
      expect(resumed.attentionPolicy.dndPausedUntil).toBeUndefined();
      expect(resumed.attentionPolicy.mode).toBe("quiet");

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("visit-merges-and-patches"))),
);

it.effect(
  "acknowledgeUserVisit does not consume catch-up window or pause when flush fails, and succeeds cleanly on retry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-visit-retry-",
        });
        let failOnce = true;

        const baseEnv = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const realOutbox = yield* ProjectOutboxService.ProjectOutboxService;
          const flakyOutbox = ProjectOutboxService.ProjectOutboxService.of({
            ...realOutbox,
            flushPendingDigests: (overrideNowIso, filterProjectId, options) =>
              Effect.gen(function* () {
                if (failOnce) {
                  failOnce = false;
                  return yield* new ProjectHubStorageError({
                    operation: "outbox.flush.injectedFailure",
                    cause: new Error("transient sqlite busy"),
                  });
                }
                return yield* realOutbox.flushPendingDigests(
                  overrideNowIso,
                  filterProjectId,
                  options,
                );
              }),
          });
          const hubCtx = yield* Layer.build(
            Layer.fresh(ProjectHubService.layer).pipe(
              Layer.provide(Layer.succeed(ProjectOutboxService.ProjectOutboxService, flakyOutbox)),
            ),
          );
          const hub = Context.get(hubCtx, ProjectHubService.ProjectHubService);
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;

          const projectId = ProjectId.make("proj-visit-retry");
          yield* TestClock.setTime(Date.parse("2026-11-28T10:00:00.000Z"));
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            attentionPolicy: { dndEnabled: true },
          });

          const task = yield* hub.createTask({
            projectId,
            title: "Completed while DND active",
          });
          yield* hub.completeTask({ projectId, taskId: task.id });

          yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
          const failedExit = yield* Effect.exit(hub.acknowledgeUserVisit({ projectId }));
          expect(failedExit._tag).toBe("Failure");

          // Pause and visit cursor must NOT have been committed on failure.
          const afterFailureConfig = yield* config.get(projectId);
          expect(afterFailureConfig?.attentionPolicy.dndPausedUntil).toBeUndefined();

          // Retry succeeds and returns the complete brief!
          const retried = yield* hub.acknowledgeUserVisit({ projectId });
          expect(retried.wasSuppressed).toBe(true);
          expect(retried.dndPaused).toBe(true);
          expect(retried.brief).not.toBeNull();
          expect(retried.brief?.completedTasksTotal).toBe(1);
          expect(retried.brief?.completedTasks[0]?.title).toBe("Completed while DND active");

          // Simulated dropped response: calling acknowledgeUserVisit again replays the persisted brief.
          const replayed = yield* hub.acknowledgeUserVisit({ projectId });
          expect(replayed.wasSuppressed).toBe(false);
          expect(replayed.dndPaused).toBe(true);
          expect(replayed.brief).toEqual(retried.brief);
        }).pipe(Effect.provide(baseEnv));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "acknowledgeUserVisit recomputes pause deadline and brief reason atomically when attentionPolicy changes during flush",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-project-hub-visit-concurrent-policy-",
        });
        let flushStep = 0;

        const baseEnv = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const realOutbox = yield* ProjectOutboxService.ProjectOutboxService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const projectId = ProjectId.make("proj-visit-concurrent-policy");

          const interceptingOutbox = ProjectOutboxService.ProjectOutboxService.of({
            ...realOutbox,
            flushPendingDigests: (overrideNowIso, filterProjectId, options) =>
              Effect.gen(function* () {
                if (filterProjectId === projectId) {
                  flushStep += 1;
                  if (flushStep === 1) {
                    // Concurrent edit extends Quiet Hours from 03:00 -> 05:00 UTC mid-flush.
                    yield* config
                      .updateExisting({
                        projectId,
                        attentionPolicy: {
                          quietHours: { endHour: 5 },
                        },
                      })
                      .pipe(Effect.orDie);
                  } else if (flushStep === 2) {
                    // Concurrent edit enables manual DND mid-flush (changing reason quiet_hours -> both
                    // and extending pause deadline to 4h fallback = 05:30 UTC).
                    yield* config
                      .updateExisting({
                        projectId,
                        attentionPolicy: {
                          dndEnabled: true,
                        },
                      })
                      .pipe(Effect.orDie);
                  }
                }
                return yield* realOutbox.flushPendingDigests(
                  overrideNowIso,
                  filterProjectId,
                  options,
                );
              }),
          });
          const hubCtx = yield* Layer.build(
            Layer.fresh(ProjectHubService.layer).pipe(
              Layer.provide(
                Layer.succeed(ProjectOutboxService.ProjectOutboxService, interceptingOutbox),
              ),
            ),
          );
          const hub = Context.get(hubCtx, ProjectHubService.ProjectHubService);

          // 01:00 UTC is inside Quiet Hours 22:00 -> 03:00 UTC.
          yield* TestClock.setTime(Date.parse("2026-11-28T01:00:00.000Z"));
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* hub.updateConfig({
            projectId,
            attentionPolicy: {
              quietHours: {
                enabled: true,
                startHour: 22,
                endHour: 3,
                timezone: "UTC",
              },
            },
          });

          const task = yield* hub.createTask({
            projectId,
            title: "Overnight task before concurrent schedule edit",
          });
          yield* hub.completeTask({ projectId, taskId: task.id });

          const visit = yield* hub.acknowledgeUserVisit({ projectId });
          expect(visit.wasSuppressed).toBe(true);
          expect(visit.dndPaused).toBe(true);
          // Reconciled against freshly reread 22:00 -> 05:00 schedule, NOT stale 03:00!
          expect(visit.pausedUntil).toBe("2026-11-28T05:00:00.000Z");
          expect(visit.config.attentionPolicy.quietHours?.endHour).toBe(5);
          expect(visit.config.attentionPolicy.dndPausedUntil).toBe("2026-11-28T05:00:00.000Z");
          expect(visit.brief?.pausedUntil).toBe("2026-11-28T05:00:00.000Z");
          expect(visit.brief?.triggeredBy).toBe("quiet_hours");

          // Persisted config & replayable brief both reflect 05:00 UTC.
          const persisted = yield* config.get(projectId);
          expect(persisted?.attentionPolicy.dndPausedUntil).toBe("2026-11-28T05:00:00.000Z");
          const replayed = yield* hub.acknowledgeUserVisit({ projectId });
          expect(replayed.pausedUntil).toBe("2026-11-28T05:00:00.000Z");
          expect(replayed.brief?.pausedUntil).toBe("2026-11-28T05:00:00.000Z");
          expect(replayed.brief).toEqual(visit.brief);

          // Re-enable suppression and advance to 01:30 UTC; concurrent manual DND edit mid-flush
          // reconciles both triggeredBy ("quiet_hours" -> "both") and pausedUntil (05:00 -> 05:30).
          yield* hub.resumeAttentionSuppression({ projectId });
          yield* TestClock.setTime(Date.parse("2026-11-28T01:30:00.000Z"));
          const secondVisit = yield* hub.acknowledgeUserVisit({ projectId });
          expect(secondVisit.wasSuppressed).toBe(true);
          expect(secondVisit.pausedUntil).toBe("2026-11-28T05:30:00.000Z");
          expect(secondVisit.config.attentionPolicy.dndPausedUntil).toBe(
            "2026-11-28T05:30:00.000Z",
          );
          expect(secondVisit.brief?.triggeredBy).toBe("both");
          expect(secondVisit.brief?.pausedUntil).toBe("2026-11-28T05:30:00.000Z");

          const secondReplay = yield* hub.acknowledgeUserVisit({ projectId });
          expect(secondReplay.brief).toEqual(secondVisit.brief);
        }).pipe(Effect.provide(baseEnv));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306: coalescePending updates pending digest body with latest findings and custom dedupeWindowMinutes suppresses post-60m same-day repeats",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-outbox-coalesce-daily-",
        });
        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;

          const projectId = ProjectId.make("proj-outbox-coalesce");
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            attentionPolicy: {
              mode: "balanced",
              digestIntervalMinutes: 60,
              dedupeWindowMinutes: 60,
              quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
            },
          });

          const first = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Nightly Dream Brief",
            body: "Run 1 finding: updated decisions.md",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
            nowIso: "2026-11-28T03:00:00.000Z",
          });
          expect(first.status).toBe("pending");

          const coalesced = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Dream Brief",
            body: "Run 2 finding: detected stale path apps/server/src/old.ts",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
            nowIso: "2026-11-28T03:30:00.000Z",
          });
          expect(coalesced.id).toBe(first.id);
          expect(coalesced.status).toBe("pending");
          expect(coalesced.title).toBe("Nightly Dream Brief");
          expect(coalesced.body).toContain("Run 1 finding: updated decisions.md");
          expect(coalesced.body).toContain(
            "Run 2 finding: detected stale path apps/server/src/old.ts",
          );
          expect(yield* outbox.list(projectId)).toHaveLength(1);

          // Deliver after quiet hours end at 07:30 UTC.
          const flushed = yield* outbox.flushPendingDigests("2026-11-28T07:30:00.000Z", projectId);
          expect(flushed.deliveredMessages).toHaveLength(1);
          expect(flushed.deliveredMessages[0]?.body).toContain("Run 2 finding:");

          // 3 hours later (> 60m policy dedupeWindowMinutes) on the same UTC date -> still suppressed!
          const sameDayRepeat = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Dream Brief",
            body: "Run 3 finding: later same day",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
            nowIso: "2026-11-28T10:30:00.000Z",
          });
          expect(sameDayRepeat.status).toBe("suppressed");

          // Next day with new day key -> allowed cleanly.
          const nextDay = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Nightly Dream Brief",
            body: "Next day finding",
            dedupeKey: "dream:brief:2026-11-29",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
            nowIso: "2026-11-29T03:00:00.000Z",
          });
          expect(nextDay.status).toBe("pending");
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "T-306 Round 2 (#4): coalescing into a pending Dream brief updates createdAt so it surfaces in Catch-Up after an intervening visit while preserving deliverAfter and same-day dedupe",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-outbox-coalesce-catchup-",
        });
        const stack = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const outbox = yield* ProjectOutboxService.ProjectOutboxService;

          const projectId = ProjectId.make("proj-outbox-coalesce-catchup");

          // 12:00 UTC inside daytime quiet hours (11:00 -> 15:00 UTC) so deliverAfter = 15:00 UTC.
          yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({
            projectId,
            attentionPolicy: {
              mode: "balanced",
              digestIntervalMinutes: 60,
              dedupeWindowMinutes: 60,
              quietHours: { enabled: true, startHour: 11, endHour: 15, timezone: "UTC" },
            },
          });

          // 12:00 UTC: initial pending Dream brief.
          const initialBrief = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Morning Dream Brief",
            body: "12:00 finding: consolidated decisions.md",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
          });
          expect(initialBrief.status).toBe("pending");
          expect(initialBrief.createdAt).toBe("2026-11-28T12:00:00.000Z");
          expect(initialBrief.deliverAfter).toBe("2026-11-28T15:00:00.000Z");

          // 12:05 UTC: intervening user visit records lastUserVisitAt = 12:05, then resumes suppression.
          yield* TestClock.setTime(Date.parse("2026-11-28T12:05:00.000Z"));
          const visit1205 = yield* hub.acknowledgeUserVisit({ projectId });
          expect(visit1205.wasSuppressed).toBe(true);
          expect(visit1205.lastUserVisitAt).toBe("2026-11-28T12:05:00.000Z");
          expect(visit1205.brief?.unreadOutbox.map((item) => item.id)).toContain(initialBrief.id);
          yield* hub.resumeAttentionSuppression({ projectId });

          // 12:10 UTC: second Dream run coalesces a new finding into the existing pending brief.
          yield* TestClock.setTime(Date.parse("2026-11-28T12:10:00.000Z"));
          const coalescedBrief = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Dream Brief",
            body: "12:10 finding: stale path bootstrap.js detected",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
          });
          expect(coalescedBrief.id).toBe(initialBrief.id);
          expect(coalescedBrief.status).toBe("pending");
          expect(coalescedBrief.createdAt).toBe("2026-11-28T12:10:00.000Z");
          expect(coalescedBrief.deliverAfter).toBe("2026-11-28T15:00:00.000Z");
          expect(coalescedBrief.dedupeKey).toBe("dream:brief:2026-11-28");
          expect(coalescedBrief.body).toContain("12:00 finding: consolidated decisions.md");
          expect(coalescedBrief.body).toContain("12:10 finding: stale path bootstrap.js detected");

          // 12:15 UTC: user returns -> Catch-Up Brief (since 12:05) MUST include the coalesced brief!
          yield* TestClock.setTime(Date.parse("2026-11-28T12:15:00.000Z"));
          const visit1215 = yield* hub.acknowledgeUserVisit({ projectId });
          expect(visit1215.wasSuppressed).toBe(true);
          expect(visit1215.brief).not.toBeNull();
          expect(visit1215.brief?.since).toBe("2026-11-28T12:05:00.000Z");
          const catchUpItem = visit1215.brief?.unreadOutbox.find(
            (item) => item.id === initialBrief.id,
          );
          expect(catchUpItem).toBeDefined();
          expect(catchUpItem?.createdAt).toBe("2026-11-28T12:10:00.000Z");
          expect(catchUpItem?.body).toContain("12:10 finding: stale path bootstrap.js detected");

          // Original quiet-hours deliverAfter schedule remains intact while pending.
          const listedBeforeFlush = yield* outbox.list(projectId);
          expect(listedBeforeFlush).toHaveLength(1);
          expect(listedBeforeFlush[0]?.deliverAfter).toBe("2026-11-28T15:00:00.000Z");

          // 15:00 UTC: quiet hours end -> flush delivers the coalesced brief.
          yield* TestClock.setTime(Date.parse("2026-11-28T15:00:00.000Z"));
          const flushed = yield* outbox.flushPendingDigests(undefined, projectId);
          expect(flushed.deliveredMessages).toHaveLength(1);
          expect(flushed.deliveredMessages[0]?.id).toBe(initialBrief.id);
          expect(flushed.deliveredMessages[0]?.body).toContain(
            "12:10 finding: stale path bootstrap.js detected",
          );

          // 16:30 UTC: same-day repeat with the same dedupeKey stays suppressed!
          yield* TestClock.setTime(Date.parse("2026-11-28T16:30:00.000Z"));
          const sameDayRepeat = yield* outbox.publish({
            projectId,
            level: "digest",
            title: "Dream Brief",
            body: "16:30 duplicate same-day finding",
            dedupeKey: "dream:brief:2026-11-28",
            dedupeWindowMinutes: 24 * 60,
            coalescePending: true,
            coalesceBodyMaxChars: 900,
          });
          expect(sameDayRepeat.status).toBe("suppressed");
        }).pipe(Effect.provide(stack));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publish with permanentDedupe atomically returns the exact existing row regardless of dedupeWindowMinutes or age",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;

      const projectId = ProjectId.make("proj-outbox-permanent-dedupe");
      yield* config.upsert({
        projectId,
        enabled: true,
        goal: "Permanent dedupe atomicity",
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          dedupeWindowMinutes: 5,
        },
      });

      const first = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Approval needed: fix #1",
        body: "First urgent alert",
        dedupeKey: "devops-loop:abc123:urgent:approval",
        permanentDedupe: { producer: "devops-loops" },
        nowIso: "2026-11-01T00:00:00.000Z",
      });
      expect(first.status).toBe("delivered");

      // Replay 14 days later (far beyond dedupeWindowMinutes=5) returns exact existing row with zero duplicate rows.
      const replay = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Approval needed: fix #1 (replayed)",
        body: "Should not insert a second urgent alert",
        dedupeKey: "devops-loop:abc123:urgent:approval",
        permanentDedupe: { producer: "devops-loops" },
        nowIso: "2026-11-15T00:00:00.000Z",
      });
      expect(replay.id).toBe(first.id);
      expect(replay.createdAt).toBe(first.createdAt);
      expect(replay.title).toBe(first.title);

      const all = yield* outbox.list(projectId, 20);
      expect(all.length).toBe(1);
      expect(yield* outbox.urgentUnreadCount(projectId)).toBe(1);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("permanent-dedupe"))),
);

it.effect("ordinary publishes never occupy or replace a system producer's durable identity", () =>
  Effect.gen(function* () {
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;

    const projectId = ProjectId.make("proj-outbox-system-identity");
    yield* config.upsert({ projectId, enabled: true, goal: "System identity isolation" });
    const key = "devops-loop:abc123:urgent:approval";

    // A Coordinator-authored row squats on the same key first, and is then dismissed.
    const squatter = yield* outbox.publish({
      projectId,
      level: "silent",
      title: "Squatter",
      body: "Ordinary row with a system-looking key",
      dedupeKey: key,
    });
    yield* outbox.dismiss(projectId, squatter.id);
    // A recent delivered ordinary row with the same key does not suppress the system alert.
    yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Ordinary attention",
      body: "Same key, inside the dedupe window",
      dedupeKey: key,
    });
    // R3: rows from before the upgrade stored any caller key verbatim, including the reserved
    // namespace an earlier build used; none of them can stand in for the system identity.
    for (const legacyKey of [key, `t3-system:devops-loops/${key}`]) {
      yield* db.sql`
        INSERT INTO hub_outbox_messages (
          id, project_id, level, title, body, dedupe_key, status, created_at
        ) VALUES (
          ${`legacy-${legacyKey.length}`}, ${projectId}, 'silent', 'Legacy', 'Legacy',
          ${legacyKey}, 'dismissed', '2026-01-01T00:00:00.000Z'
        )
      `;
    }

    const urgent = yield* outbox.publish({
      projectId,
      level: "urgent",
      title: "Approval needed",
      body: "Verified candidate fix",
      dedupeKey: key,
      permanentDedupe: { producer: "devops-loops" },
    });
    expect(urgent.id).not.toBe(squatter.id);
    expect(urgent.id.startsWith("legacy-")).toBe(false);
    expect(urgent.level).toBe("urgent");
    expect(urgent.status).toBe("delivered");
    expect(urgent.dedupeKey).toBe(key);

    const replay = yield* outbox.publish({
      projectId,
      level: "urgent",
      title: "Approval needed (replayed)",
      body: "Replay",
      dedupeKey: key,
      permanentDedupe: { producer: "devops-loops" },
    });
    expect(replay.id).toBe(urgent.id);

    // Another producer's identity with the same logical key is distinct.
    const otherProducer = yield* outbox.publish({
      projectId,
      level: "silent",
      title: "Watchdog",
      body: "Different producer",
      dedupeKey: key,
      permanentDedupe: { producer: "upstream-sync-watchdog" },
    });
    expect(otherProducer.id).not.toBe(urgent.id);
    expect(yield* outbox.urgentUnreadCount(projectId)).toBe(1);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("system-identity"))),
);

it.effect("a question's answer is stored, wakes the Coordinator once, and can be changed", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;

    const projectId = ProjectId.make("proj-outbox-question");
    yield* hub.enable({ projectId, createCoordinatorThread: false });

    const question = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Ship the migration now or after the freeze?",
      body: "",
      options: [
        { id: "now", label: "Ship now", recommended: true },
        { id: "later", label: "After the freeze" },
      ],
    });
    expect(question.options?.map((option) => option.id)).toEqual(["now", "later"]);
    expect(question.answer).toBeNull();

    const answerEvents = Effect.map(inbox.listRecent(projectId, 50), (events) =>
      events.filter(
        (event) =>
          event.kind === "user_message" &&
          (event.payload as { readonly outboxAnswer?: unknown }).outboxAnswer !== undefined,
      ),
    );

    const answered = yield* outbox.answer({ projectId, messageId: question.id, optionId: "now" });
    expect(answered.answer).toMatchObject({ optionId: "now", label: "Ship now" });
    expect(answered.status).toBe("read");
    expect((yield* outbox.list(projectId, 10))[0]?.answer?.optionId).toBe("now");
    const [first] = yield* answerEvents;
    expect(first).toMatchObject({
      sourceType: "user",
      payload: {
        outboxAnswer: { messageId: question.id, revision: 1, optionId: "now", label: "Ship now" },
      },
    });

    yield* outbox.answer({ projectId, messageId: question.id, optionId: "now" });
    expect(yield* answerEvents).toHaveLength(1);

    const changed = yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "later",
    });
    expect(changed.answer?.optionId).toBe("later");
    const events = yield* answerEvents;
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.payload)).toContainEqual({
      outboxAnswer: {
        messageId: question.id,
        revision: 2,
        question: question.title,
        optionId: "later",
        label: "After the freeze",
        isCustom: false,
        previousOptionId: "now",
        previousLabel: "Ship now",
        previousIsCustom: false,
      },
    });

    // The test clock never advanced, so A → B → A lands on one tick and must still record.
    const reverted = yield* outbox.answer({ projectId, messageId: question.id, optionId: "now" });
    expect(reverted.answer?.optionId).toBe("now");
    const revisions = (yield* answerEvents).map(
      (event) => ProjectOutboxService.readOutboxAnswer(event.payload)?.revision,
    );
    expect(revisions.toSorted()).toEqual([1, 2, 3]);

    const unknown = yield* Effect.flip(
      outbox.answer({ projectId, messageId: question.id, optionId: "maybe" }),
    );
    expect(unknown._tag).toBe("ProjectHubValidationError");

    const plain = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "FYI",
      body: "No choice here",
    });
    expect(plain.options).toBeUndefined();
    const noOptions = yield* Effect.flip(
      outbox.answer({ projectId, messageId: plain.id, optionId: "now" }),
    );
    expect(noOptions._tag).toBe("ProjectHubValidationError");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("question-answer"))),
);

it.effect("an answer sent against an older revision cannot overwrite a newer one", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;

    const projectId = ProjectId.make("proj-outbox-stale-answer");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const question = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Ship now?",
      body: "",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
    });
    const lead = yield* outbox.unreadAttentionLead(projectId, {
      idPrefix: "none:",
      dedupeKeyPrefix: "none:",
    });
    expect(lead?.question).toEqual({ options: question.options, revision: 0 });

    // The push was sent at revision 0; the question was answered in the app before the tap.
    yield* outbox.answer({ projectId, messageId: question.id, optionId: "yes" });
    const stale = yield* Effect.flip(
      outbox.answer({ projectId, messageId: question.id, optionId: "no", expectedRevision: 0 }),
    );
    expect(stale._tag).toBe("ProjectHubConflictError");
    expect((yield* outbox.list(projectId, 10))[0]?.answer?.optionId).toBe("yes");

    // Repeating the standing answer is not a change, so it still succeeds.
    const same = yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "yes",
      expectedRevision: 0,
    });
    expect(same.answer?.optionId).toBe("yes");
    const current = yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "no",
      expectedRevision: 1,
    });
    expect(current.answer?.optionId).toBe("no");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("question-stale-answer"))),
);

it.effect("a push's guarded answer cannot reach a question dismissed before the tap", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;

    const projectId = ProjectId.make("proj-outbox-dismissed-answer");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const question = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Ship now?",
      body: "",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
    });
    yield* outbox.dismiss(projectId, question.id);

    const refused = yield* Effect.flip(
      outbox.answer({ projectId, messageId: question.id, optionId: "yes", expectedRevision: 0 }),
    );
    expect(refused._tag).toBe("ProjectHubNotFoundError");
    const [row] = yield* outbox.list(projectId, 10);
    expect(row?.status).toBe("dismissed");
    expect(row?.answer).toBeNull();
    const answerEvents = (yield* inbox.listRecent(projectId, 50)).filter(
      (event) => (event.payload as { readonly outboxAnswer?: unknown }).outboxAnswer !== undefined,
    );
    expect(answerEvents).toEqual([]);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("question-dismissed-answer"))),
);

it.effect("outboxOptionsProblem rejects option sets the UI cannot offer as one tap", () =>
  Effect.sync(() => {
    const a = { id: "a", label: "A" };
    const b = { id: "b", label: "B" };
    expect(ProjectOutboxService.outboxOptionsProblem([a, b])).toBeNull();
    expect(ProjectOutboxService.outboxOptionsProblem([a])).toMatch(/between 2 and 6/);
    expect(ProjectOutboxService.outboxOptionsProblem([a, { ...a, label: "again" }])).toMatch(
      /unique/,
    );
    expect(
      ProjectOutboxService.outboxOptionsProblem([a, { id: "__other__", label: "Custom" }]),
    ).toMatch(/reserved/);
    expect(
      ProjectOutboxService.outboxOptionsProblem([a, { id: "__other__:archive", label: "Archive" }]),
    ).toMatch(/reserved/);
    expect(
      ProjectOutboxService.outboxOptionsProblem(
        [a, { id: "__other__:archive", label: "Archive" }],
        { allowReservedIds: true },
      ),
    ).toBeNull();
    expect(
      ProjectOutboxService.outboxOptionsProblem([
        { ...a, recommended: true },
        { ...b, recommended: true },
      ]),
    ).toMatch(/at most one/);
  }),
);

it.effect("free-form Other reply records custom answer, supports edits, and validates input", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const hub = yield* ProjectHubService.ProjectHubService;
    const outbox = yield* ProjectOutboxService.ProjectOutboxService;
    const inbox = yield* ProjectInboxService.ProjectInboxService;

    const projectId = ProjectId.make("proj-outbox-other-answer");
    yield* hub.enable({ projectId, createCoordinatorThread: false });
    const question = yield* outbox.publish({
      projectId,
      level: "attention",
      title: "Which cache strategy?",
      body: "Pick Redis or in-memory LRU.",
      options: [
        { id: "redis", label: "Use Redis" },
        { id: "lru", label: "Use in-memory LRU", recommended: true },
      ],
    });

    const answerEvents = Effect.map(inbox.listRecent(projectId, 50), (events) =>
      events.filter(
        (event) =>
          event.kind === "user_message" &&
          ProjectOutboxService.readOutboxAnswer(event.payload) !== null,
      ),
    );

    const missingCustom = yield* Effect.flip(
      outbox.answer({ projectId, messageId: question.id, optionId: "__other__" }),
    );
    expect(missingCustom._tag).toBe("ProjectHubValidationError");

    const customOnCanned = yield* Effect.flip(
      outbox.answer({
        projectId,
        messageId: question.id,
        optionId: "redis",
        customText: "not allowed here",
      }),
    );
    expect(customOnCanned._tag).toBe("ProjectHubValidationError");

    const customReply = yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "__other__",
      customText: "  Let's discuss SQLite cache before committing  ",
    });
    expect(customReply.status).toBe("read");
    expect(customReply.answer).toMatchObject({
      optionId: "__other__",
      label: "Let's discuss SQLite cache before committing",
    });
    expect((yield* outbox.list(projectId, 10))[0]?.answer).toMatchObject({
      optionId: "__other__",
      label: "Let's discuss SQLite cache before committing",
    });
    expect(yield* answerEvents).toHaveLength(1);
    expect((yield* answerEvents)[0]?.payload).toEqual({
      outboxAnswer: {
        messageId: question.id,
        revision: 1,
        optionId: "__other__",
        label: "Let's discuss SQLite cache before committing",
        isCustom: true,
        question: question.title,
        detail: question.body,
      },
    });

    // Repeating the exact same custom text is idempotent.
    yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "__other__",
      customText: "Let's discuss SQLite cache before committing",
    });
    expect(yield* answerEvents).toHaveLength(1);

    // Updating to a canned option records previous custom answer.
    const switched = yield* outbox.answer({
      projectId,
      messageId: question.id,
      optionId: "lru",
    });
    expect(switched.answer).toMatchObject({ optionId: "lru", label: "Use in-memory LRU" });
    const events = yield* answerEvents;
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.payload)).toContainEqual({
      outboxAnswer: {
        messageId: question.id,
        revision: 2,
        optionId: "lru",
        label: "Use in-memory LRU",
        isCustom: false,
        previousOptionId: "__other__",
        previousLabel: "Let's discuss SQLite cache before committing",
        previousIsCustom: true,
        question: question.title,
        detail: question.body,
      },
    });

    // Stored custom answer validates cleanly for hub transfer bundles.
    expect(
      ProjectOutboxService.outboxAnswerProblem(question.options, {
        answerOptionId: " __other__:Let's discuss SQLite cache",
        answeredAt: "2026-12-01T00:00:00.000Z",
        answerRevision: 1,
      }),
    ).toBeNull();
    expect(
      ProjectOutboxService.outboxAnswerProblem(question.options, {
        answerOptionId: "__other__:Let's discuss SQLite cache",
        answeredAt: "2026-12-01T00:00:00.000Z",
        answerRevision: 1,
      }),
    ).toBeNull();
    expect(
      ProjectOutboxService.outboxAnswerProblem(question.options, {
        answerOptionId: "__other__:   ",
        answeredAt: "2026-12-01T00:00:00.000Z",
        answerRevision: 1,
      }),
    ).toMatch(/not one of the options/);

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestEnv("question-other-answer"))),
);

it.effect(
  "preserves legacy __other__: canned option IDs without colliding with free-form custom replies and exposes answerRevision",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-outbox-legacy-prefix");
      yield* hub.enable({ projectId, createCoordinatorThread: false });
      const legacyQuestion = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "What should happen to stale artifacts?",
        body: "Choose how to handle them.",
        options: [
          { id: "__other__:archive", label: "Archive for review" },
          { id: "delete", label: "Delete immediately" },
        ],
      });
      expect(legacyQuestion.answerRevision).toBe(0);

      // Selecting the legacy canned option preserves its id and displays "Archive for review".
      const pickedLegacy = yield* outbox.answer({
        projectId,
        messageId: legacyQuestion.id,
        optionId: "__other__:archive",
        expectedRevision: 0,
      });
      expect(pickedLegacy.answerRevision).toBe(1);
      expect(pickedLegacy.answer).toMatchObject({
        optionId: "__other__:archive",
        label: "Archive for review",
      });
      expect((yield* outbox.list(projectId, 10))[0]).toMatchObject({
        answerRevision: 1,
        answer: {
          optionId: "__other__:archive",
          label: "Archive for review",
        },
      });

      // Submitting a free-form Other reply whose text is literally "archive" does not collide.
      const customReply = yield* outbox.answer({
        projectId,
        messageId: legacyQuestion.id,
        optionId: "__other__",
        customText: "archive",
        expectedRevision: 1,
      });
      expect(customReply.answerRevision).toBe(2);
      expect(customReply.answer).toMatchObject({
        optionId: "__other__",
        label: "archive",
      });
      expect((yield* outbox.list(projectId, 10))[0]).toMatchObject({
        answerRevision: 2,
        answer: {
          optionId: "__other__",
          label: "archive",
        },
      });

      // Stale expectedRevision fails with a conflict instead of overwriting the newer answer.
      const conflict = yield* Effect.flip(
        outbox.answer({
          projectId,
          messageId: legacyQuestion.id,
          optionId: "__other__",
          customText: "late reply from another device",
          expectedRevision: 1,
        }),
      );
      expect(conflict._tag).toBe("ProjectHubConflictError");

      // A legacy canned option with exact id "__other__" carries isCustom=false and stays distinct
      // from a free-form custom reply (isCustom=true).
      const exactLegacy = yield* outbox.publish({
        projectId,
        level: "attention",
        title: "Legacy exact __other__ option",
        body: "Pick an option.",
        options: [
          { id: "__other__", label: "Legacy other canned choice" },
          { id: "keep", label: "Keep as is" },
        ],
      });
      const pickedExactLegacy = yield* outbox.answer({
        projectId,
        messageId: exactLegacy.id,
        optionId: "__other__",
        expectedRevision: 0,
      });
      expect(pickedExactLegacy.answer).toMatchObject({
        optionId: "__other__",
        label: "Legacy other canned choice",
        isCustom: false,
      });
      const switchedToCustom = yield* outbox.answer({
        projectId,
        messageId: exactLegacy.id,
        optionId: "__other__",
        customText: "Actually let's discuss first",
        expectedRevision: 1,
      });
      expect(switchedToCustom.answer).toMatchObject({
        optionId: "__other__",
        label: "Actually let's discuss first",
        isCustom: true,
      });

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("question-legacy-prefix"))),
);

it.effect(
  "publish with permanentDedupe.replacePending updates a still-pending row in place and stays idempotent once delivered",
  () =>
    Effect.gen(function* () {
      const config = yield* ProjectHubConfigService.ProjectHubConfigService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;

      const projectId = ProjectId.make("proj-outbox-permanent-replace-pending");
      yield* config.upsert({
        projectId,
        enabled: true,
        goal: "Permanent dedupe replacePending",
        attentionPolicy: {
          mode: "balanced",
          digestIntervalMinutes: 60,
          dedupeWindowMinutes: 5,
        },
      });

      const initial = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Dream Brief",
        body: "The dream stopped before finishing.",
        dedupeKey: "dream:brief:run-1",
        permanentDedupe: { producer: "dream-brief" },
        nowIso: "2026-11-30T16:00:00.000Z",
      });
      expect(initial.status).toBe("pending");

      // While pending, replacePending=true updates title/body in place with the same ID and preserves createdAt
      // so the digest delivery clock is not reset.
      const replaced = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Dream Brief",
        body: "Completed summary with proposed follow-ups.",
        dedupeKey: "dream:brief:run-1",
        permanentDedupe: { producer: "dream-brief", replacePending: true },
        nowIso: "2026-11-30T16:59:00.000Z",
      });
      expect(replaced.id).toBe(initial.id);
      expect(replaced.status).toBe("pending");
      expect(replaced.createdAt).toBe("2026-11-30T16:00:00.000Z");
      expect(replaced.body).toBe("Completed summary with proposed follow-ups.");

      // Flush at 17:00 (60m after original 16:00 queue time, NOT delayed to 17:59); subsequent replacePending leaves delivered row unchanged.
      const flushed = yield* outbox.flushPendingDigests("2026-11-30T17:00:00.000Z", projectId);
      expect(flushed.deliveredMessages).toHaveLength(1);
      expect(flushed.deliveredMessages[0]?.body).toBe(
        "Completed summary with proposed follow-ups.",
      );

      const afterDelivered = yield* outbox.publish({
        projectId,
        level: "digest",
        title: "Dream Brief",
        body: "Late overwrite attempt after delivery.",
        dedupeKey: "dream:brief:run-1",
        permanentDedupe: { producer: "dream-brief", replacePending: true },
        nowIso: "2026-11-30T18:00:00.000Z",
      });
      expect(afterDelivered.id).toBe(initial.id);
      expect(afterDelivered.status).toBe("delivered");
      expect(afterDelivered.body).toBe("Completed summary with proposed follow-ups.");
      expect(yield* outbox.list(projectId, 20)).toHaveLength(1);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("permanent-replace-pending"))),
);

it.effect(
  "Task #96 R2 P2-7: authenticated re-confirmation repairs a legacy actorless answer while preserving idempotency and rejecting unauthorized callers",
  () =>
    Effect.gen(function* () {
      const db = yield* ProjectHubDb.ProjectHubDb;
      const fs = yield* FileSystem.FileSystem;
      const hub = yield* ProjectHubService.ProjectHubService;
      const outbox = yield* ProjectOutboxService.ProjectOutboxService;

      const projectId = ProjectId.make("proj-outbox-actor-repair");
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const reviewCard = yield* outbox.publish({
        projectId,
        level: "urgent",
        title: "Maintainer review needed",
        body: "Sensitive release path touched.",
        dedupeKey: "devops-loop:loop123:urgent:maintainer-review:verify",
        permanentDedupe: { producer: "devops-loops" },
        options: [
          { id: "approve_maintainer_review", label: "Approve sensitive fork change" },
          { id: "reject_maintainer_review", label: "Reject / keep blocked" },
        ],
      });

      // Seed a legacy actorless answer (answer_option_id + answer_revision=1 with no actor row).
      yield* db.sql`
        UPDATE hub_outbox_messages
        SET
          answer_option_id = 'approve_maintainer_review',
          answered_at = '2026-12-01T10:00:00.000Z',
          answer_revision = 1,
          status = 'read',
          read_at = '2026-12-01T10:00:00.000Z'
        WHERE project_id = ${projectId} AND id = ${reviewCard.id}
      `;

      const [beforeRepair] = yield* outbox.list(projectId, 10);
      expect(beforeRepair?.answer?.optionId).toBe("approve_maintainer_review");
      expect(beforeRepair?.answer?.answeredBy).toBeUndefined();

      // Unauthenticated and operator callers cannot forge an actor by re-selecting.
      const unauthErr = yield* Effect.flip(
        outbox.answer({
          projectId,
          messageId: reviewCard.id,
          optionId: "approve_maintainer_review",
        }),
      );
      expect(unauthErr._tag).toBe("ProjectHubValidationError");

      const operatorErr = yield* Effect.flip(
        outbox.answer({
          projectId,
          messageId: reviewCard.id,
          optionId: "approve_maintainer_review",
          actor: {
            sessionId: "sess-op",
            subject: "scoped-operator",
            method: "bearer-token",
            role: "operator",
          },
        }),
      );
      expect(operatorErr._tag).toBe("ProjectHubValidationError");

      // Stale expectedRevision MUST fail with conflict before stamping an actor on the legacy answer.
      const ownerActor = {
        sessionId: "sess-owner-1",
        subject: "desktop-bootstrap",
        method: "desktop-bootstrap",
        role: "owner" as const,
      };
      const staleErr = yield* Effect.flip(
        outbox.answer({
          projectId,
          messageId: reviewCard.id,
          optionId: "approve_maintainer_review",
          expectedRevision: 0,
          actor: ownerActor,
        }),
      );
      expect(staleErr._tag).toBe("ProjectHubConflictError");
      const [stillActorless] = yield* outbox.list(projectId, 10);
      expect(stillActorless?.answer?.answeredBy).toBeUndefined();

      // Authenticated maintainer re-confirming the same answer with current revision repairs the missing actor row.
      const repaired = yield* outbox.answer({
        projectId,
        messageId: reviewCard.id,
        optionId: "approve_maintainer_review",
        expectedRevision: 1,
        actor: ownerActor,
      });
      expect(repaired.answerRevision).toBe(1);
      expect(repaired.answer?.answeredBy).toEqual(ownerActor);

      // Subsequent re-confirmation by another maintainer stays idempotent and keeps the recorded actor.
      const secondActor = {
        sessionId: "sess-owner-2",
        subject: "browser",
        method: "browser-session",
        role: "maintainer" as const,
      };
      const idempotent = yield* outbox.answer({
        projectId,
        messageId: reviewCard.id,
        optionId: "approve_maintainer_review",
        actor: secondActor,
      });
      expect(idempotent.answerRevision).toBe(1);
      expect(idempotent.answer?.answeredBy).toEqual(ownerActor);

      yield* fs.remove(db.rootDir, { recursive: true, force: true });
    }).pipe(Effect.provide(makeTestEnv("outbox-actor-repair"))),
);
