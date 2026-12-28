import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_OUTBOX_OTHER_OPTION_ID } from "@t3tools/contracts/projectHub";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProjectHubDb } from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubService } from "./ProjectHubService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return ProjectHubLayer.layerTest(yield* fs.makeTempDirectoryScoped());
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const question = Effect.gen(function* () {
  const projectId = ProjectId.make("answers");
  const hub = yield* ProjectHubService;
  const { sql } = yield* ProjectHubDb;
  yield* hub.enable({ projectId, createCoordinatorThread: false });
  const { id: messageId } = yield* hub.outbox.publish({
    projectId,
    level: "attention",
    title: "Ship?",
    body: "",
    options: [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ],
  });
  return { sql, hub, input: { projectId, messageId, optionId: "yes", expectedRevision: 0 } };
});

it.effect(
  "rejects stale one-tap revisions but allows guarded push, idempotent repeats and current in-Hub edits",
  () =>
    Effect.gen(function* () {
      const { sql, hub, input } = yield* question;
      yield* hub.answerOutbox({ ...input, answerChannel: "push_button" });
      yield* hub.answerOutbox(input);
      const edit = { ...input, optionId: "no" };
      expect((yield* Effect.flip(hub.answerOutbox(edit)))._tag).toBe("ProjectHubConflictError");
      expect((yield* hub.answerOutbox({ ...edit, expectedRevision: 1 })).answerRevision).toBe(2);
      expect(yield* sql`SELECT id FROM hub_inbox_events WHERE kind='user_message'`).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "guarded answers recheck suppression, dismissal, disable and handoff before enqueue",
  () =>
    Effect.gen(function* () {
      const { sql, hub, input } = yield* question;
      for (const change of [
        sql`UPDATE hub_outbox_messages SET status='suppressed'`,
        sql`UPDATE hub_outbox_messages SET status='dismissed'`,
        sql`UPDATE hub_projects SET enabled=0`,
        sql`UPDATE hub_projects SET enabled=1,handoff_tombstone_json='{}'`,
      ]) {
        yield* sql`UPDATE hub_outbox_messages SET status='read'`;
        yield* change;
        expect((yield* Effect.flip(hub.answerOutbox(input)))._tag).toBe("ProjectHubNotFoundError");
      }
      expect(yield* sql`SELECT id FROM hub_inbox_events WHERE kind='user_message'`).toHaveLength(0);
      yield* sql`UPDATE hub_projects SET handoff_tombstone_json=NULL`;
      expect(
        (yield* hub.answerOutbox({ ...input, expectedRevision: undefined })).answerRevision,
      ).toBe(1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "accepts direct inline __other__ replies on optionless outbox messages with revision updates and excludes them from listUnansweredQuestions",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("optionless-replies");
      const hub = yield* ProjectHubService;
      const { sql } = yield* ProjectHubDb;
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const notice = yield* hub.outbox.publish({
        projectId,
        level: "attention",
        title: "Artifact ready for review",
        body: "Published the updated rollout plan.",
      });
      expect(notice.options).toBeUndefined();
      expect(notice.answer).toBeUndefined();

      // Optionless cards never appear in voice/single-question staging.
      expect(yield* hub.outbox.listUnansweredQuestions(projectId, 10)).toEqual([]);

      // First inline reply persists, decodes cleanly, marks read, and enqueues user_message with card context.
      const replied = yield* hub.answerOutbox({
        projectId,
        messageId: notice.id,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "  Looks great, please proceed with stage 2  ",
        expectedRevision: 0,
      });
      expect(replied.options).toBeUndefined();
      expect(replied.status).toBe("read");
      expect(replied.answerRevision).toBe(1);
      expect(replied.answer).toMatchObject({
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        label: "Looks great, please proceed with stage 2",
        isCustom: true,
      });

      const listed = yield* hub.outbox.list(projectId, 10);
      expect(listed[0]).toMatchObject({
        id: notice.id,
        answerRevision: 1,
        answer: {
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          label: "Looks great, please proceed with stage 2",
          isCustom: true,
        },
      });
      expect(listed[0]?.options).toBeUndefined();

      // Revision-guarded edit rejects stale revision and accepts matching revision.
      const conflict = yield* Effect.flip(
        hub.answerOutbox({
          projectId,
          messageId: notice.id,
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          customText: "Actually wait until tomorrow",
          expectedRevision: 0,
        }),
      );
      expect(conflict._tag).toBe("ProjectHubConflictError");

      const updated = yield* hub.answerOutbox({
        projectId,
        messageId: notice.id,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        customText: "Actually wait until tomorrow",
        expectedRevision: 1,
      });
      expect(updated.answerRevision).toBe(2);
      expect(updated.answer).toMatchObject({
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        label: "Actually wait until tomorrow",
        isCustom: true,
      });

      const events = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM hub_inbox_events
        WHERE project_id = ${projectId} AND kind = 'user_message'
      `;
      expect(events).toHaveLength(2);
      const payloads = events
        .map((row) => ProjectOutboxService.readOutboxAnswer(JSON.parse(row.payload_json)))
        .toSorted((left, right) => (left?.revision ?? 0) - (right?.revision ?? 0));
      expect(payloads[0]).toMatchObject({
        messageId: notice.id,
        revision: 1,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        label: "Looks great, please proceed with stage 2",
        isCustom: true,
        question: "Artifact ready for review",
        detail: "Published the updated rollout plan.",
      });
      expect(payloads[1]).toMatchObject({
        messageId: notice.id,
        revision: 2,
        optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        label: "Actually wait until tomorrow",
        isCustom: true,
        previousOptionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
        previousLabel: "Looks great, please proceed with stage 2",
        previousIsCustom: true,
      });

      // Stored custom replies on optionless rows pass bundle answer validation.
      expect(
        ProjectOutboxService.outboxAnswerProblem(undefined, {
          answerOptionId: " __other__:Looks great",
          answeredAt: "2026-12-15T10:00:00.000Z",
          answerRevision: 1,
        }),
      ).toBeNull();
      expect(
        ProjectOutboxService.outboxAnswerProblem(undefined, {
          answerOptionId: "canned-option",
          answeredAt: "2026-12-15T10:00:00.000Z",
          answerRevision: 1,
        }),
      ).toMatch(/not one of the options/);

      // Still excluded from unanswered choice questions.
      expect(yield* hub.outbox.listUnansweredQuestions(projectId, 10)).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects non-__other__ option IDs and empty customText on optionless outbox messages",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("optionless-rejections");
      const hub = yield* ProjectHubService;
      const { sql } = yield* ProjectHubDb;
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const notice = yield* hub.outbox.publish({
        projectId,
        level: "digest",
        title: "Daily summary",
        body: "All checks green.",
      });

      const badOption = yield* Effect.flip(
        hub.answerOutbox({
          projectId,
          messageId: notice.id,
          optionId: "approve",
          expectedRevision: 0,
        }),
      );
      expect(badOption._tag).toBe("ProjectHubValidationError");

      const emptyCustom = yield* Effect.flip(
        hub.answerOutbox({
          projectId,
          messageId: notice.id,
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          customText: "   ",
          expectedRevision: 0,
        }),
      );
      expect(emptyCustom._tag).toBe("ProjectHubValidationError");

      const missingCustom = yield* Effect.flip(
        hub.answerOutbox({
          projectId,
          messageId: notice.id,
          optionId: PROJECT_OUTBOX_OTHER_OPTION_ID,
          expectedRevision: 0,
        }),
      );
      expect(missingCustom._tag).toBe("ProjectHubValidationError");

      expect(yield* sql`SELECT id FROM hub_inbox_events WHERE kind = 'user_message'`).toHaveLength(
        0,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "replaceUnread refreshes an existing unread Outbox card in place and creates a fresh card only after read + dedupe window",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("replace-unread");
      const hub = yield* ProjectHubService;
      yield* hub.enable({ projectId, createCoordinatorThread: false });

      const first = yield* hub.outbox.publish({
        projectId,
        level: "attention",
        title: "Coordinator paused (loop protection)",
        body: "Auto-resumes at 10:05",
        dedupeKey: `circuit-breaker:${projectId}:hourly_budget`,
        dedupeWindowMinutes: 60,
        replaceUnread: true,
        nowIso: "2026-12-24T10:00:00.000Z",
      });
      expect(first.status).toBe("delivered");

      const refreshed = yield* hub.outbox.publish({
        projectId,
        level: "attention",
        title: "Coordinator paused (loop protection)",
        body: "Auto-resumes at 10:15",
        dedupeKey: `circuit-breaker:${projectId}:hourly_budget`,
        dedupeWindowMinutes: 60,
        replaceUnread: true,
        nowIso: "2026-12-24T10:10:00.000Z",
      });
      expect(refreshed.id).toBe(first.id);
      expect(refreshed.body).toBe("Auto-resumes at 10:15");
      expect(yield* hub.outbox.list(projectId, 10)).toHaveLength(1);

      yield* hub.outbox.markRead(projectId, first.id, "2026-12-24T10:12:00.000Z");

      // Within 60m after read: suppressed rather than reopening or spamming.
      const suppressed = yield* hub.outbox.publish({
        projectId,
        level: "attention",
        title: "Coordinator paused (loop protection)",
        body: "Auto-resumes at 10:35",
        dedupeKey: `circuit-breaker:${projectId}:hourly_budget`,
        dedupeWindowMinutes: 60,
        replaceUnread: true,
        nowIso: "2026-12-24T10:30:00.000Z",
      });
      expect(suppressed.status).toBe("suppressed");

      // Past 60m after read: inserts a fresh card for the new incident.
      const fresh = yield* hub.outbox.publish({
        projectId,
        level: "attention",
        title: "Coordinator paused (loop protection)",
        body: "Auto-resumes at 11:25",
        dedupeKey: `circuit-breaker:${projectId}:hourly_budget`,
        dedupeWindowMinutes: 60,
        replaceUnread: true,
        nowIso: "2026-12-24T11:20:00.000Z",
      });
      expect(fresh.status).toBe("delivered");
      expect(fresh.id).not.toBe(first.id);

      // Past 60m while still UNREAD: inserts a fresh card rather than silently overwriting the stale card.
      const afterUnreadWindow = yield* hub.outbox.publish({
        projectId,
        level: "urgent",
        title: "Coordinator paused (loop protection)",
        body: "New incident after 60m window",
        dedupeKey: `circuit-breaker:${projectId}:hourly_budget`,
        dedupeWindowMinutes: 60,
        replaceUnread: true,
        nowIso: "2026-12-24T12:25:00.000Z",
      });
      expect(afterUnreadWindow.status).toBe("delivered");
      expect(afterUnreadWindow.id).not.toBe(fresh.id);
      const allCards = yield* hub.outbox.list(projectId, 10);
      expect(allCards.filter((card) => card.status === "delivered")).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
);
