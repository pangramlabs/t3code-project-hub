import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { ProjectHubHomeInput, ProjectHubHomePage } from "@t3tools/contracts/projectHub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ProjectHubDb } from "./ProjectHubDb.ts";
import { homePage, questionWindow, taskWindow } from "./ProjectHubHome.ts";
import { ProjectHubNotFoundError } from "./ProjectHubErrors.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import { ProjectHubService, layerDisabled } from "./ProjectHubService.ts";

const isPage = Schema.is(ProjectHubHomePage);
const encodeInput = Schema.encodeSync(ProjectHubHomeInput);
const projectId = ProjectId.make("home");
const input = { hubs: [{ projectId }] };
const createdAt = "2025-01-01T00:00:00.000Z";
const options = [
  { id: "yes", label: "Yes", recommended: true },
  { id: "no", label: "No" },
];
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return ProjectHubLayer.layerTest(yield* fs.makeTempDirectoryScoped());
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = Effect.gen(function* () {
  const hub = yield* ProjectHubService;
  const db = yield* ProjectHubDb;
  const { sql } = db;
  yield* hub.enable({ projectId, createCoordinatorThread: false });
  const add = (id: string, status = "read", body = "", choices: unknown = options) => sql`
    INSERT INTO hub_outbox_messages(id,project_id,level,title,body,options_json,status,created_at)
    VALUES (${id},${projectId},'attention','title',${body},${JSON.stringify(choices)},${status},${createdAt})`;
  return { hub, db, sql, add };
});

it("requires read scope and rejects hops, repeated refs and invalid or oversized cursors", () => {
  expect(clientRpcRequiredScopes(WS_METHODS.projectHubHomePage, input)).toEqual([
    AuthOrchestrationReadScope,
  ]);
  const decode = Schema.decodeUnknownSync(ProjectHubHomeInput);
  expect(decode(input)).toEqual(input);
  for (const bad of [
    { ...input, environmentId: "other" },
    { hubs: [{ projectId, environmentId: "other" }] },
    { hubs: [] },
    { hubs: [{ projectId: "🔥".repeat(64) }] },
    { ...input, padding: "x".repeat(8192) },
    { hubs: Array.from({ length: 9 }, (_, i) => ({ projectId: String(i) })) },
    { hubs: [...input.hubs, ...input.hubs] },
    { hubs: [{ projectId, afterT: { seq: 0, priority: 1 } }] },
    ...["", " ", " padded", "🔥".repeat(64), "\n".repeat(45)].map((id) => ({
      hubs: [{ projectId, afterQ: { createdAt, id } }],
    })),
  ]) {
    expect(() => decode(bad), JSON.stringify(bad)).toThrow();
  }
});

it("a .40 server strips the inline opt-in from a new client's encoded request", () => {
  const { environmentId, hubs } = ProjectHubHomeInput.to.fields;
  const legacy = ProjectHubHomeInput.from.pipe(
    Schema.decodeTo(Schema.Struct({ environmentId, hubs })),
  );
  const request = { ...input, inlineTruncated: true };
  const wire = encodeInput(request);
  expect(wire).toEqual(request);
  expect(Schema.decodeUnknownSync(legacy)(wire)).toEqual(input);
});

it.effect("allows inline choices on long previews only for clients that opt in", () =>
  Effect.gen(function* () {
    const { hub, add } = yield* setup;
    yield* add("long", "read", "x".repeat(1200));
    for (const request of [input, { ...input, inlineTruncated: false }]) {
      const page = yield* hub.homePage(request);
      expect(page.hubs[0]?.needs[0]).toMatchObject({
        truncated: true,
        action: { kind: "openHub" },
      });
    }
    const page = yield* hub.homePage({ ...input, inlineTruncated: true });
    expect(isPage(page)).toBe(true);
    expect(page.hubs[0]?.needs[0]).toMatchObject({
      truncated: true,
      bodyPreview: "x".repeat(382),
      action: { kind: "inline", options },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("the disabled service returns no data", () =>
  Effect.gen(function* () {
    expect((yield* (yield* ProjectHubService).homePage(input)).hubs).toEqual([]);
  }).pipe(Effect.provide(layerDisabled)),
);

it.effect("checks project access, enablement and handoff on each read", () =>
  Effect.gen(function* () {
    const { hub, db, sql } = yield* setup;
    expect((yield* hub.homePage(input)).hubs).toHaveLength(1);
    const denied = yield* homePage(db, input, () =>
      Effect.fail(new ProjectHubNotFoundError({ entity: "Project", id: projectId })),
    );
    expect(denied.hubs).toEqual([]);
    yield* sql`UPDATE hub_projects SET enabled=0`;
    expect((yield* hub.homePage(input)).hubs).toEqual([]);
    yield* sql`UPDATE hub_projects SET enabled=1,handoff_tombstone_json='{}'`;
    expect((yield* hub.homePage(input)).hubs).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("merges tied timestamps across statuses, skipping closed and answered questions", () =>
  Effect.gen(function* () {
    const { hub, sql, add } = yield* setup;
    for (const [n, status] of [
      "read",
      "pending",
      "delivered",
      "read",
      "dismissed",
      "suppressed",
      "pending",
    ].entries()) {
      yield* add(String(n), status);
    }
    yield* add("7", "pending", "", []);
    yield* sql`UPDATE hub_outbox_messages SET answer_option_id='yes',answer_revision=1 WHERE id='6'`;
    const first = (yield* hub.homePage(input)).hubs[0]!;
    expect(first.needs.map((q) => q.id)).toEqual(["3", "2", "1"]);
    const second = yield* hub.homePage({ hubs: [{ projectId, afterQ: first.nextQ! }] });
    expect(second.hubs[0]?.needs.map((q) => q.id)).toEqual(["0"]);
    expect(second.hubs[0]?.nextQ).toBeNull();
    yield* add("z".repeat(10000));
    expect((yield* hub.homePage(input)).hubs).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "skips answered read rows and inactive tasks in SQL while keeping the index plans and open-question paging",
  () =>
    Effect.gen(function* () {
      const { sql, hub, add } = yield* setup;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<30)
      INSERT INTO hub_outbox_messages(
        id,project_id,level,title,body,options_json,answer_option_id,answered_at,status,created_at
      )
      SELECT printf('ans-%02d',i),${projectId},'attention','answered','',${JSON.stringify(options)},
        'yes',${createdAt},'read',${createdAt} FROM n`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<30)
      INSERT INTO hub_tasks(
        id,project_id,channel_id,seq,title,status,priority,lease_expires_at,review_json,created_at,updated_at
      )
      SELECT printf('inactive-%02d',i),${projectId},(SELECT id FROM hub_channels LIMIT 1),i,'done',
        'claimed',1,
        CASE WHEN i % 2 = 0 THEN '1969-01-01T00:00:00.000Z' ELSE '2099-01-01T00:00:00.000Z' END,
        CASE WHEN i % 2 = 0 THEN NULL ELSE '{}' END,${createdAt},${createdAt} FROM n`;
      const empty = (yield* hub.homePage(input)).hubs[0]!;
      expect(empty.needs).toEqual([]);
      expect(empty.nextQ).toBeNull();
      expect(empty.motion).toEqual([]);
      expect(empty.nextT).toBeNull();

      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
      INSERT INTO hub_outbox_messages(id,project_id,level,title,body,status,created_at)
      SELECT printf('%05d',i),${projectId},'digest','notice','','read',${createdAt} FROM n`;
      yield* add("00975a", "delivered");
      const found = (yield* hub.homePage(input)).hubs[0]!;
      expect(found.needs.map((q) => q.id)).toEqual(["00975a"]);
      expect(found.nextQ).toBeNull();

      for (let i = 1; i <= 26; i++) {
        yield* add(`open-${String(i).padStart(2, "0")}`, "read");
      }
      const page1 = (yield* hub.homePage(input)).hubs[0]!;
      expect(page1.needs.map((q) => q.id)).toEqual(["open-26", "open-25", "open-24"]);
      expect(page1.nextQ?.id).toBe("open-24");
      const ref = { projectId, afterQ: page1.nextQ!, afterT: { priority: 1, seq: 20 } };
      const page2 = (yield* hub.homePage({ hubs: [ref] })).hubs[0]!;
      expect(page2.needs.map((q) => q.id)).toEqual(["open-23", "open-22", "open-21"]);

      for (const [statement, index] of [
        [questionWindow(sql, ref, "read"), "outbox"],
        [taskWindow(sql, ref, createdAt), "tasks"],
      ] as const) {
        const [query, args] = statement.compile();
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, args);
        expect(
          plan.some(
            (row) =>
              row.detail.includes(`SEARCH hub_${index}`) &&
              row.detail.includes(`idx_hub_${index}_project_status`),
          ),
        ).toBe(true);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps NUL text, oversized choices and maintainer actions out of inline answers even with opt-in",
  () =>
    Effect.gen(function* () {
      const { hub, add } = yield* setup;
      yield* add("3", "read", '🔥"\\'.repeat(10000) + "\0");
      yield* add("2", "pending", "", [{ id: "a", label: "x".repeat(100000) }, options[1]]);
      yield* add("1", "read", "", [{ id: "approve_maintainer_review", label: "Yes" }, options[1]]);
      const page = yield* hub.homePage({ ...input, inlineTruncated: true });
      expect(isPage(page)).toBe(true);
      const needs = page.hubs[0]!.needs;
      expect(needs.map((q) => q.action.kind)).toEqual(["openHub", "openHub", "openHub"]);
      expect(needs[0]?.bodyPreview.isWellFormed()).toBe(true);
      expect(needs[0]?.truncated).toBe(true);
      expect(needs[1]?.answerRevision).toBe(0);
    }).pipe(Effect.provide(layer)),
);

it.effect("defers an entire large inline question and retains both active task slots", () =>
  Effect.gen(function* () {
    const { sql, hub, add } = yield* setup;
    const choices = Array.from({ length: 6 }, (_, i) => ({
      id: String(i),
      label: "漢".repeat(191),
    }));
    for (const id of ["a", "b"]) yield* add(id, "read", "", choices);
    yield* sql`INSERT INTO hub_tasks(id, project_id,channel_id,seq,title,status,priority,lease_expires_at,review_json,created_at,updated_at)
    SELECT 't'||n,${projectId},(SELECT id FROM hub_channels LIMIT 1),n,'task','claimed',1,
      CASE n WHEN 1 THEN '1969-01-01T00:00:00.000Z' ELSE '2099-01-01T00:00:00.000Z' END,
      CASE n WHEN 2 THEN '{}' END,${createdAt},${createdAt}
    FROM (SELECT 1 n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5)`;
    const page = yield* hub.homePage(input);
    expect(isPage(page)).toBe(true);
    const first = page.hubs[0]!;
    expect(first.needs.map((q) => q.action)).toEqual([{ kind: "inline", options: choices }]);
    expect(first.nextQ?.id).toBe("b");
    expect(first.motion.map((t) => t.seq)).toEqual([3, 4]);
    const second = yield* hub.homePage({
      hubs: [{ projectId, afterQ: first.nextQ!, afterT: first.nextT! }],
    });
    expect(second.hubs[0]?.needs[0]?.id).toBe("a");
    expect(second.hubs[0]?.motion.map((t) => t.seq)).toEqual([5]);
    yield* add("c", "read", "x".repeat(1200), choices);
    const oversized = yield* hub.homePage({ ...input, inlineTruncated: true });
    expect(oversized.hubs[0]?.needs[0]).toMatchObject({ id: "c", action: { kind: "openHub" } });
  }).pipe(Effect.provide(layer)),
);
