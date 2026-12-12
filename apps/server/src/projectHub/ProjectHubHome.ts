import {
  isProjectHubMaintainerReviewOutboxMessage,
  ProjectHubHomeInput,
  ProjectHubHomeMotion,
  type ProjectHubHomePage,
  ProjectHubHomeQCursor,
  ProjectHubHomeQuestion,
  ProjectHubHomeTCursor,
  type ProjectId,
  type ProjectOutboxLevel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProjectHubDb } from "./ProjectHubDb.ts";
import {
  type ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import { decodeOutboxOptions, outboxOptionsProblem } from "./ProjectOutboxService.ts";
import { nowIso } from "./projectHubUtils.ts";

type Ref = ProjectHubHomeInput["hubs"][number];
type Hub = ProjectHubHomePage["hubs"][number];
type Sql = ProjectHubDb["Service"]["sql"];

const windowSize = 24;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function preview(text: string, limit: number) {
  if (bytes(text) <= limit) return text;
  let result = "";
  for (const char of text) {
    limit -= bytes(char) - 2;
    if (limit < 2) break;
    result += char;
  }
  return result;
}

interface Candidate {
  id: string;
  createdAt: string;
  level: ProjectOutboxLevel;
  answerRevision: number;
  title: string;
  body: string;
  clipped: number;
  hasNul: number;
  review: number;
  open: number;
  options: string | null;
}

export function questionWindow(sql: Sql, { projectId, afterQ }: Ref, status: string) {
  return sql<Candidate>`
    SELECT CASE WHEN length(CAST(id AS BLOB)) <= 254 AND NOT instr(id, char(0)) THEN id ELSE '' END AS id,
      created_at AS createdAt, level, coalesce(answer_revision, 0) AS answerRevision,
      substr(title, 1, 160) AS title, substr(body, 1, 384) AS body,
      length(title) > 160 OR length(body) > 384 AS clipped,
      instr(CAST(title AS BLOB), x'00') OR instr(CAST(body AS BLOB), x'00') AS hasNul,
      instr(dedupe_key, ':maintainer-review:') AS review,
      options_json IS NOT NULL AND options_json != '[]'
        AND answer_option_id IS NULL AND answered_at IS NULL AS open,
      CASE WHEN length(CAST(options_json AS BLOB)) <= 4096 THEN options_json END AS options
    FROM hub_outbox_messages INDEXED BY idx_hub_outbox_project_status
    WHERE project_id = ${projectId} AND status = ${status}
      ${afterQ ? sql`AND (created_at, id) < (${afterQ.createdAt}, ${afterQ.id})` : sql``}
    ORDER BY created_at DESC, hub_outbox_messages.id DESC LIMIT ${windowSize + 1}
  `;
}

export function taskWindow(sql: Sql, { projectId, afterT }: Ref, asOf: string) {
  return sql<{
    id: string;
    seq: number;
    priority: number;
    title: string;
    updatedAt: string;
    leaseExpiresAt: string;
    active: number;
  }>`
    SELECT CASE WHEN length(CAST(id AS BLOB)) <= 254 AND NOT instr(id, char(0)) THEN id ELSE '' END AS id,
      seq, priority, substr(title, 1, 160) AS title, updated_at AS updatedAt,
      lease_expires_at AS leaseExpiresAt, lease_expires_at > ${asOf} AND review_json IS NULL AS active
    FROM hub_tasks INDEXED BY idx_hub_tasks_project_status
    WHERE project_id = ${projectId} AND status = 'claimed'
      ${afterT ? sql`AND (priority, seq) > (${afterT.priority}, ${afterT.seq})` : sql``}
    ORDER BY priority, seq LIMIT ${windowSize + 1}
  `;
}

const isInput = Schema.is(ProjectHubHomeInput);
const isMotion = Schema.is(ProjectHubHomeMotion);
const isTaskCursor = Schema.is(ProjectHubHomeTCursor);
const isQuestionCursor = Schema.is(ProjectHubHomeQCursor);
const isQuestion = Schema.is(ProjectHubHomeQuestion);
function question(row: Candidate, inlineTruncated: boolean): ProjectHubHomeQuestion {
  const title = preview(row.title, 160);
  const bodyPreview = preview(row.body, 384);
  const truncated =
    Boolean(row.clipped || row.hasNul) || title !== row.title || bodyPreview !== row.body;
  const { id, createdAt, level, answerRevision } = row;
  const base = { id, createdAt, level, answerRevision, title, bodyPreview, truncated };
  if (!row.hasNul && (!truncated || inlineTruncated)) {
    const options = decodeOutboxOptions(row.options);
    if (
      !outboxOptionsProblem(options) &&
      !isProjectHubMaintainerReviewOutboxMessage({
        id,
        options,
        dedupeKey: row.review ? ":maintainer-review:" : null,
      })
    ) {
      const inline = { ...base, action: { kind: "inline", options } };
      if (isQuestion(inline)) return inline;
    }
  }
  return { ...base, action: { kind: "openHub" } };
}

const readHub = Effect.fnUntraced(function* (
  sql: Sql,
  ref: Ref,
  asOf: string,
  inlineTruncated: boolean,
) {
  const { projectId } = ref;
  const enabled = yield* sql`SELECT 1 FROM hub_projects WHERE project_id = ${projectId}
    AND enabled = 1 AND handoff_tombstone_json IS NULL`;
  if (!enabled.length) return;

  const motion: Hub["motion"][number][] = [];
  let nextT: Hub["nextT"] = null;
  const tasks = yield* taskWindow(sql, ref, asOf);
  for (const [index, row] of tasks.entries()) {
    if (index === windowSize || motion.length === 2) break;
    const { id, seq, priority, updatedAt, leaseExpiresAt } = row;
    const cursor = { seq, priority };
    if (!isTaskCursor(cursor)) return;
    if (row.active) {
      const title = preview(row.title, 160);
      const task = { id, seq, updatedAt, leaseExpiresAt, title, truncated: title !== row.title };
      if (!isMotion(task)) return;
      motion.push(task);
    }
    nextT = index + 1 === tasks.length ? null : cursor;
  }

  const streams = yield* Effect.forEach(["pending", "delivered", "read"], (status) =>
    questionWindow(sql, ref, status),
  );
  if (streams.some((stream) => stream.some((row) => !row.id))) return;
  // Never cross a stream's lookahead: its unseen tail could precede the other streams.
  const rows = streams
    .flatMap((stream) => stream.map((row, index) => ({ row, index })))
    .sort(({ row: a }, { row: b }) =>
      a.createdAt === b.createdAt
        ? Buffer.compare(Buffer.from(b.id), Buffer.from(a.id))
        : a.createdAt < b.createdAt
          ? 1
          : -1,
    );
  const needs: ProjectHubHomeQuestion[] = [];
  let nextQ: Hub["nextQ"] = null;
  // Reserve the largest possible nextQ (256-byte id, ISO time and JSON keys).
  let remaining = 7 * 1024 - bytes({ projectId, needs, motion, nextT, nextQ }) - 352;
  for (const [position, { row, index }] of rows.entries()) {
    if (index === windowSize || needs.length === 3) break;
    const cursor = { id: row.id, createdAt: row.createdAt };
    // A partial identifier must never become a target. Leave this Hub to its ordinary link.
    if (!isQuestionCursor(cursor)) return;
    if (row.open) {
      const item = question(row, inlineTruncated);
      if (!isQuestion(item)) return;
      remaining -= bytes(item) + 1;
      if (remaining < 0) break;
      needs.push(item);
    }
    nextQ = position + 1 === rows.length ? null : cursor;
  }
  return { projectId, needs, motion, nextQ, nextT };
});

export const homePage = Effect.fn("ProjectHubHome.homePage")(function* (
  { sql }: ProjectHubDb["Service"],
  input: ProjectHubHomeInput,
  assertLive: (
    id: ProjectId,
  ) => Effect.Effect<void, ProjectHubNotFoundError | ProjectHubStorageError>,
) {
  if (!isInput(input)) {
    return yield* new ProjectHubValidationError({ field: "hubs", reason: "Invalid Hub page" });
  }
  const asOf = yield* nowIso;
  const hubs: Hub[] = [];
  for (const ref of input.hubs) {
    const live = yield* assertLive(ref.projectId).pipe(
      Effect.as(true),
      Effect.catchTags({ ProjectHubNotFoundError: () => Effect.succeed(false) }),
    );
    if (!live) continue;
    const hub = yield* sql
      .withTransaction(readHub(sql, ref, asOf, input.inlineTruncated === true))
      .pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "homePage", cause })),
      );
    if (hub) hubs.push(hub);
  }
  return { asOf, hubs };
});
