import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProjectHubDb } from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubService } from "./ProjectHubService.ts";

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
