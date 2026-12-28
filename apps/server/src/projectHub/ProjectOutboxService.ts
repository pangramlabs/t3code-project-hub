import { type ProjectId, PositiveInt, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  computeQuietHoursEndIso,
  evaluateAttentionSuppression,
  isAuthorizedProjectHubMaintainerActor,
  isProjectHubMaintainerReviewOutboxMessage,
  isWithinQuietHours,
  MAX_ATTENTION_WINDOW_MINUTES,
  MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS,
  ProjectOutboxAnswerActor,
  type ProjectOutboxAnswerChannel,
  type ProjectOutboxLevel,
  MAX_PROJECT_OUTBOX_OPTIONS,
  MIN_PROJECT_OUTBOX_OPTIONS,
  PROJECT_OUTBOX_OTHER_OPTION_ID,
  type ProjectOutboxCounts,
  type ProjectOutboxMessage,
  ProjectOutboxOption,
  type ProjectOutboxStatus,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import {
  ProjectHubConflictError,
  ProjectHubNotFoundError,
  ProjectHubStorageError,
  ProjectHubValidationError,
} from "./ProjectHubErrors.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import {
  decodeJson,
  decodeOutboxCursor,
  encodeJson,
  encodeOutboxCursor,
  isoFromEpochMs,
  makeUuidGenerator,
  nowEpochMs,
  nowIso,
  parseIsoEpochMs,
} from "./projectHubUtils.ts";

export { computeQuietHoursEndIso, isWithinQuietHours };

const isProjectHubStorageError = Schema.is(ProjectHubStorageError);

const clampAttentionMinutes = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < 1) return fallback;
  return Math.min(truncated, MAX_ATTENTION_WINDOW_MINUTES);
};

interface OutboxRow {
  readonly id: string;
  readonly project_id: string;
  readonly level: ProjectOutboxLevel;
  readonly title: string;
  readonly body: string;
  readonly dedupe_key: string | null;
  readonly source_run_id: string | null;
  readonly reply_to_inbox_event_id?: string | null;
  readonly slack_reply_eligible?: number | null;
  readonly slack_delivery_status?: string | null;
  readonly slack_sent_ts?: string | null;
  readonly related_task_id: string | null;
  readonly related_artifact_id: string | null;
  readonly status: ProjectOutboxStatus;
  readonly deliver_after: string | null;
  readonly digest_batch_id: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly read_at: string | null;
  readonly options_json?: string | null;
  readonly answer_option_id?: string | null;
  readonly answered_at?: string | null;
  readonly answer_revision?: number | null;
}

export interface ProjectOutboxPage {
  readonly messages: ReadonlyArray<ProjectOutboxMessage>;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly totalCount: number;
  readonly unreadCount: number;
  readonly urgentUnreadCount: number;
}

const isOutboxOptions = Schema.is(Schema.Array(ProjectOutboxOption));

export const decodeOutboxOptions = (
  raw: string | null | undefined,
): ReadonlyArray<ProjectOutboxOption> => {
  if (raw == null) return [];
  try {
    const parsed: unknown = decodeJson(raw);
    return isOutboxOptions(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// Leading space cannot occur in a trimmed `ProjectOutboxOption.id`, so custom replies never collide with legacy `__other__:` ids.
const CUSTOM_ANSWER_STORAGE_PREFIX = ` ${PROJECT_OUTBOX_OTHER_OPTION_ID}:`;
const LEGACY_CUSTOM_ANSWER_STORAGE_PREFIX = `${PROJECT_OUTBOX_OTHER_OPTION_ID}:`;

const encodeStoredCustomAnswer = (customText: string): string =>
  `${CUSTOM_ANSWER_STORAGE_PREFIX}${customText}`;

const decodeStoredCustomAnswer = (raw: string | null | undefined): string | null => {
  if (typeof raw !== "string") return null;
  const prefix = raw.startsWith(CUSTOM_ANSWER_STORAGE_PREFIX)
    ? CUSTOM_ANSWER_STORAGE_PREFIX
    : raw.startsWith(LEGACY_CUSTOM_ANSWER_STORAGE_PREFIX)
      ? LEGACY_CUSTOM_ANSWER_STORAGE_PREFIX
      : null;
  if (prefix === null) return null;
  const text = raw.slice(prefix.length).trim();
  return text.length > 0 && text.length <= MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS ? text : null;
};

const decodeStoredAnswerChoice = (
  options: ReadonlyArray<ProjectOutboxOption>,
  raw: string | null | undefined,
): { readonly id: string; readonly label: string; readonly isCustom: boolean } | undefined => {
  if (raw == null) return undefined;
  // Check canned option ids first so legacy ids like `__other__:archive` are never misread as custom replies.
  const chosen = options.find((option) => option.id === raw);
  if (chosen !== undefined) {
    return { id: chosen.id, label: chosen.label, isCustom: false };
  }
  const customText = decodeStoredCustomAnswer(raw);
  return customText === null
    ? undefined
    : { id: PROJECT_OUTBOX_OTHER_OPTION_ID, label: customText, isCustom: true };
};

/** Why `options` cannot be offered as one-tap choices, or null when they can. */
export const outboxOptionsProblem = (
  options: ReadonlyArray<ProjectOutboxOption>,
  config?: { readonly allowReservedIds?: boolean | undefined },
): string | null => {
  if (options.length < MIN_PROJECT_OUTBOX_OPTIONS || options.length > MAX_PROJECT_OUTBOX_OPTIONS) {
    return `give between ${MIN_PROJECT_OUTBOX_OPTIONS} and ${MAX_PROJECT_OUTBOX_OPTIONS} options`;
  }
  if (
    config?.allowReservedIds !== true &&
    options.some(
      (option) =>
        option.id === PROJECT_OUTBOX_OTHER_OPTION_ID ||
        option.id.startsWith(LEGACY_CUSTOM_ANSWER_STORAGE_PREFIX),
    )
  ) {
    return `option id '${PROJECT_OUTBOX_OTHER_OPTION_ID}' is reserved`;
  }
  if (new Set(options.map((option) => option.id)).size !== options.length) {
    return "option ids must be unique";
  }
  if (options.filter((option) => option.recommended === true).length > 1) {
    return "mark at most one option as recommended";
  }
  return null;
};

/** Why a stored answer is incomplete or cannot belong to these options, or null when it can. */
export const outboxAnswerProblem = (
  options: ReadonlyArray<ProjectOutboxOption> | undefined,
  stored: {
    readonly answerOptionId?: string | null | undefined;
    readonly answeredAt?: string | null | undefined;
    readonly answerRevision?: number | null | undefined;
  },
): string | null => {
  const parts = [stored.answerOptionId, stored.answeredAt, stored.answerRevision];
  if (parts.every((part) => part == null)) return null;
  if (parts.some((part) => part == null)) {
    return "an answer needs answerOptionId, answeredAt and answerRevision together";
  }
  if (options !== undefined && options.some((option) => option.id === stored.answerOptionId)) {
    return null;
  }
  if (decodeStoredCustomAnswer(stored.answerOptionId) !== null) {
    return null;
  }
  return `answer '${stored.answerOptionId}' is not one of the options`;
};

const OUTBOX_ANSWER_QUESTION_CHARS = 300;
const OUTBOX_ANSWER_DETAIL_CHARS = 500;

const OutboxAnswerPayload = Schema.Struct({
  messageId: Schema.String,
  /** Per-message answer order, 1 for the first answer; the highest revision is the one that stands. */
  revision: PositiveInt,
  optionId: Schema.String,
  label: Schema.String,
  isCustom: Schema.optional(Schema.Boolean),
  answerChannel: Schema.optional(Schema.String),
  answeredBy: Schema.optional(ProjectOutboxAnswerActor),
  previousOptionId: Schema.optional(Schema.String),
  previousLabel: Schema.optional(Schema.String),
  previousIsCustom: Schema.optional(Schema.Boolean),
  question: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type OutboxAnswerPayload = typeof OutboxAnswerPayload.Type;
const isOutboxAnswerPayload = Schema.is(OutboxAnswerPayload);

/** The `outboxAnswer` an inbox event carries, when it is the user's answer to an Outbox question. */
export const readOutboxAnswer = (payload: unknown): OutboxAnswerPayload | null => {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const answer = (payload as { readonly outboxAnswer?: unknown }).outboxAnswer;
  return isOutboxAnswerPayload(answer) ? answer : null;
};

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

// A system producer's row id is derived from its identity. Every other row, legacy ones
// included, has a server-generated UUID id, so no ordinary publish can occupy or match it.
const SYSTEM_PRODUCER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const systemMessageId = (producer: string, projectId: ProjectId, key: string): string =>
  `system:${producer}:${projectId}:${key}`;

const decodeQuestion = (
  row: OutboxRow,
): Pick<ProjectOutboxMessage, "options" | "answer" | "answerRevision"> => {
  const options = decodeOutboxOptions(row.options_json);
  const chosen = decodeStoredAnswerChoice(options, row.answer_option_id);
  const answer =
    chosen !== undefined && row.answered_at != null
      ? {
          optionId: chosen.id,
          label: chosen.label,
          answeredAt: row.answered_at,
          isCustom: chosen.isCustom,
        }
      : null;
  if (options.length === 0) {
    if (answer === null) return {};
    return {
      answer,
      answerRevision: row.answer_revision ?? 0,
    };
  }
  return {
    options,
    answer,
    answerRevision: row.answer_revision ?? 0,
  };
};

const decodeRow = (row: OutboxRow): ProjectOutboxMessage => ({
  id: row.id,
  projectId: row.project_id as ProjectId,
  level: row.level,
  title: row.title,
  body: row.body,
  dedupeKey: row.dedupe_key,
  sourceRunId: row.source_run_id as RunId | null,
  ...(row.reply_to_inbox_event_id != null
    ? { replyToInboxEventId: row.reply_to_inbox_event_id }
    : {}),
  relatedTaskId: row.related_task_id,
  relatedArtifactId: row.related_artifact_id,
  status: row.status,
  deliverAfter: row.deliver_after ?? null,
  digestBatchId: row.digest_batch_id ?? null,
  ...decodeQuestion(row),
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  readAt: row.read_at,
});

const formatDigestSummaryBody = (items: ReadonlyArray<OutboxRow>): string =>
  items
    .map((item) => {
      const trimmedBody = item.body.trim();
      return trimmedBody.length > 0 ? `- ${item.title}: ${trimmedBody}` : `- ${item.title}`;
    })
    .join("\n");

const coalesceOutboxBody = (
  existingBody: string,
  incomingBody: string,
  maxChars?: number | undefined,
): string => {
  const prevLines = existingBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const nextLines = incomingBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nextLines.length === 0) return existingBody.trim();
  if (prevLines.length === 0) return incomingBody.trim();

  const seen = new Set<string>();
  const merged: Array<string> = [];
  for (const line of [...prevLines, ...nextLines]) {
    if (seen.has(line)) continue;
    seen.add(line);
    merged.push(line);
  }
  const joined = merged.join("\n");
  if (maxChars === undefined || joined.length <= maxChars) {
    return joined;
  }

  const nextJoined = nextLines.join("\n");
  if (nextJoined.length >= maxChars) {
    return maxChars <= 3
      ? nextJoined.slice(0, maxChars)
      : `${nextJoined.slice(0, maxChars - 3).trimEnd()}...`;
  }
  const keptPrev: Array<string> = [];
  let used = nextJoined.length;
  const nextSet = new Set(nextLines);
  for (const line of prevLines) {
    if (nextSet.has(line)) continue;
    const cost = line.length + 1;
    if (used + cost > maxChars) break;
    keptPrev.push(line);
    used += cost;
  }
  return keptPrev.length > 0 ? `${keptPrev.join("\n")}\n${nextJoined}` : nextJoined;
};

export interface OutboxFlushResult {
  readonly deliveredMessages: ReadonlyArray<ProjectOutboxMessage>;
  readonly deliveredAttentionCount: number;
  readonly deliveredDigestBatches: number;
  readonly rolledUpDigestItems: number;
}

export interface UnreadAttentionLead {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly failure: boolean;
  readonly sentAt: string;
  /** Present only while the lead is an unanswered question. */
  readonly question: {
    readonly options: ReadonlyArray<ProjectOutboxOption>;
    readonly revision: number;
  } | null;
}

export interface PublishedOutboxEvent {
  readonly message: ProjectOutboxMessage;
  readonly slackReplyEligible: boolean;
}

export type ProjectOutboxStateChangedEvent =
  | { readonly kind: "answered"; readonly message: ProjectOutboxMessage }
  | { readonly kind: "dismissed"; readonly message: ProjectOutboxMessage }
  | {
      readonly kind: "promoted";
      readonly message: ProjectOutboxMessage;
      readonly slackReplyEligible: boolean;
    };

export class ProjectOutboxService extends Context.Service<
  ProjectOutboxService,
  {
    readonly publish: (input: {
      readonly projectId: ProjectId;
      readonly level: ProjectOutboxLevel;
      readonly title: string;
      readonly body: string;
      readonly dedupeKey?: string | null | undefined;
      readonly dedupeWindowMinutes?: number | undefined;
      readonly coalescePending?: boolean | undefined;
      readonly coalesceBodyMaxChars?: number | undefined;
      /** Updates an existing pending or unread delivered row with the same dedupeKey in place. */
      readonly replaceUnread?: boolean | undefined;
      /**
       * A system producer's durable identity: the first row for `(producer, dedupeKey)` is returned
       * forever after. Ordinary publishes cannot occupy or match it. Set `replacePending: true` to
       * update the row's title/body in place only while it is still `pending`.
       */
      readonly permanentDedupe?:
        | {
            readonly producer: string;
            readonly replacePending?: boolean | undefined;
          }
        | undefined;
      readonly sourceRunId?: RunId | null | undefined;
      readonly replyToInboxEventId?: string | null | undefined;
      /** True only for explicit own-Coordinator replies (`notify_user`); never for system failure alerts. */
      readonly slackReplyEligible?: boolean | undefined;
      readonly relatedTaskId?: string | null | undefined;
      readonly relatedArtifactId?: string | null | undefined;
      /** One-tap choices; callers validate them with `outboxOptionsProblem` first. */
      readonly options?: ReadonlyArray<ProjectOutboxOption> | undefined;
      readonly nowIso?: string | undefined;
    }) => Effect.Effect<ProjectOutboxMessage, ProjectHubStorageError>;
    readonly flushPendingDigests: (
      nowIso?: string | undefined,
      projectId?: ProjectId | undefined,
      options?: { readonly ignoreSuppression?: boolean | undefined } | undefined,
    ) => Effect.Effect<OutboxFlushResult, ProjectHubStorageError>;
    readonly list: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectOutboxMessage>, ProjectHubStorageError>;
    readonly listPage: (
      projectId: ProjectId,
      options?: {
        readonly messageId?: string | undefined;
        readonly status?: ProjectOutboxStatus | undefined;
        readonly level?: ProjectOutboxLevel | undefined;
        readonly unreadOnly?: boolean | undefined;
        readonly urgentOnly?: boolean | undefined;
        readonly cursor?: string | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ProjectOutboxPage, ProjectHubValidationError | ProjectHubStorageError>;
    readonly listForSnapshot: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectOutboxMessage>, ProjectHubStorageError>;
    readonly listUnansweredQuestions: (
      projectId: ProjectId,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<ProjectOutboxMessage>, ProjectHubStorageError>;
    readonly counts: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectOutboxCounts, ProjectHubStorageError>;
    readonly markRead: (
      projectId: ProjectId,
      messageId: string,
      nowIso?: string | undefined,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubNotFoundError | ProjectHubStorageError>;
    readonly markAllRead: (
      projectId: ProjectId,
      nowIso?: string | undefined,
    ) => Effect.Effect<{ readonly markedCount: number }, ProjectHubStorageError>;
    readonly dismiss: (
      projectId: ProjectId,
      messageId: string,
    ) => Effect.Effect<ProjectOutboxMessage, ProjectHubNotFoundError | ProjectHubStorageError>;
    /**
     * Records the user's choice, marks the message read, and wakes the Coordinator with a
     * `user_message` inbox event. Choosing the current answer again changes nothing.
     */
    readonly answer: (input: {
      readonly projectId: ProjectId;
      readonly messageId: string;
      readonly optionId: string;
      readonly customText?: string | undefined;
      readonly expectedRevision?: number | undefined;
      readonly answerChannel?: ProjectOutboxAnswerChannel | undefined;
      /** Authenticated session actor derived server-side; required for maintainer-review cards. */
      readonly actor?: ProjectOutboxAnswerActor | undefined;
    }) => Effect.Effect<
      ProjectOutboxMessage,
      | ProjectHubNotFoundError
      | ProjectHubValidationError
      | ProjectHubConflictError
      | ProjectHubStorageError
    >;
    readonly unreadCount: (projectId: ProjectId) => Effect.Effect<number, ProjectHubStorageError>;
    /**
     * The delivered, unread attention or urgent message that leads: a failure alert (matched by
     * id or dedupe-key prefix), then an unanswered question, then a notice; oldest first within each.
     */
    readonly unreadAttentionLead: (
      projectId: ProjectId,
      failure: { readonly idPrefix: string; readonly dedupeKeyPrefix: string },
    ) => Effect.Effect<UnreadAttentionLead | null, ProjectHubStorageError>;
    readonly urgentUnreadCount: (
      projectId: ProjectId,
    ) => Effect.Effect<number, ProjectHubStorageError>;
    readonly subscribePublished: Stream.Stream<PublishedOutboxEvent>;
    readonly subscribeStateChanged: Stream.Stream<ProjectOutboxStateChangedEvent>;
  }
>()("t3/projectHub/ProjectOutboxService") {}

const decodeAnswerActorRole = Schema.decodeUnknownOption(ProjectOutboxAnswerActor.fields.role);

interface OutboxAnswerActorRow {
  readonly message_id: string;
  readonly answer_revision: number;
  readonly session_id: string;
  readonly subject: string;
  readonly method: string;
  readonly role: string;
}

const make = Effect.gen(function* () {
  const analyticsOpt = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const inbox = yield* ProjectInboxService.ProjectInboxService;
  const nextUuid = yield* makeUuidGenerator;
  const writeMutex = Semaphore.makeUnsafe(1);
  const publishedPubSub = yield* PubSub.unbounded<PublishedOutboxEvent>();
  const stateChangedPubSub = yield* PubSub.unbounded<ProjectOutboxStateChangedEvent>();

  yield* db.sql`
    CREATE TABLE IF NOT EXISTS project_hub_outbox_answer_actors (
      project_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      answer_revision INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      method TEXT NOT NULL,
      role TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (project_id, message_id)
    )
  `.pipe(
    Effect.mapError(
      (cause) => new ProjectHubStorageError({ operation: "outbox.initAnswerActors", cause }),
    ),
  );

  const attachAnswerActors = Effect.fn("ProjectOutboxService.attachAnswerActors")(function* (
    projectId: ProjectId,
    messages: ReadonlyArray<ProjectOutboxMessage>,
  ) {
    const answeredIds = messages
      .filter((message) => message.answer !== null && message.answer !== undefined)
      .map((message) => message.id);
    if (answeredIds.length === 0) return messages;
    const actorRows = yield* db.sql<OutboxAnswerActorRow>`
      SELECT message_id, answer_revision, session_id, subject, method, role
      FROM project_hub_outbox_answer_actors
      WHERE project_id = ${projectId}
        AND ${db.sql.in("message_id", answeredIds)}
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.readAnswerActors", cause }),
      ),
    );
    if (actorRows.length === 0) return messages;
    const byMessageId = new Map<string, OutboxAnswerActorRow>();
    for (const actorRow of actorRows) {
      byMessageId.set(actorRow.message_id, actorRow);
    }
    return messages.map((message) => {
      if (message.answer === null || message.answer === undefined) return message;
      const actorRow = byMessageId.get(message.id);
      if (actorRow === undefined || actorRow.answer_revision !== (message.answerRevision ?? 0)) {
        return message;
      }
      const parsedRole = decodeAnswerActorRole(actorRow.role);
      if (Option.isNone(parsedRole)) return message;
      return {
        ...message,
        answer: {
          ...message.answer,
          answeredBy: {
            sessionId: actorRow.session_id,
            subject: actorRow.subject,
            method: actorRow.method,
            role: parsedRole.value,
          },
        },
      };
    });
  });

  const recordOutboxAnalytics = (event: string, properties: Readonly<Record<string, unknown>>) =>
    Option.isSome(analyticsOpt)
      ? analyticsOpt.value.record(event, properties).pipe(Effect.ignoreCause, Effect.asVoid)
      : Effect.void;

  const publish: ProjectOutboxService["Service"]["publish"] = Effect.fn(
    "ProjectOutboxService.publish",
  )(function* (input) {
    const permanentProducer = input.permanentDedupe?.producer;
    if (permanentProducer !== undefined && !SYSTEM_PRODUCER_PATTERN.test(permanentProducer)) {
      return yield* new ProjectHubStorageError({
        operation: "outbox.publish",
        cause: `invalid system producer '${permanentProducer}'`,
      });
    }
    const published = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const config = yield* configService.get(input.projectId);
        const policy = config?.attentionPolicy ?? ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
        const attentionMode = policy.mode;
        const dedupeWindowMinutes = clampAttentionMinutes(
          policy.dedupeWindowMinutes,
          ProjectHubConfigService.DEFAULT_DEDUPE_WINDOW_MINUTES,
        );
        const effectiveDedupeWindowMinutes =
          input.dedupeWindowMinutes !== undefined
            ? Math.max(
                dedupeWindowMinutes,
                clampAttentionMinutes(input.dedupeWindowMinutes, dedupeWindowMinutes),
              )
            : dedupeWindowMinutes;
        const dedupeKey = input.dedupeKey ?? null;
        const systemId =
          permanentProducer === undefined || dedupeKey === null
            ? null
            : systemMessageId(permanentProducer, input.projectId, dedupeKey);

        const now = input.nowIso ?? (yield* nowIso);
        const nowMs = parseIsoEpochMs(now) ?? (yield* nowEpochMs);
        const suppression = evaluateAttentionSuppression(nowMs, policy);
        const suppressedByPolicy = suppression.suppressed;
        const quietHoursDeliverAfter =
          suppressedByPolicy && !suppression.manualDndEnabled
            ? computeQuietHoursEndIso(nowMs, policy.quietHours)
            : null;
        const id = systemId ?? (yield* nextUuid());
        const sourceRunId = input.sourceRunId ?? null;
        const replyToInboxEventId =
          input.replyToInboxEventId !== undefined && input.replyToInboxEventId !== null
            ? input.replyToInboxEventId.trim() || null
            : null;
        const slackReplyEligible = input.slackReplyEligible === true;
        const slackDeliveryStatus =
          slackReplyEligible && input.level !== "silent" ? "pending" : "skipped";
        const relatedTaskId = input.relatedTaskId ?? null;
        const relatedArtifactId = input.relatedArtifactId ?? null;
        const options =
          input.options !== undefined && input.options.length > 0 ? input.options : [];
        const optionsJson = options.length > 0 ? encodeJson(options) : null;

        return yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              // Atomic permanent dedupe returns the exact prior row regardless of age or dedupe window,
              // optionally replacing a still-pending row's title/body in place.
              if (systemId !== null) {
                const existingRows = yield* db.sql<OutboxRow>`
                  SELECT * FROM hub_outbox_messages WHERE id = ${systemId} LIMIT 1
                `;
                const existingRow = existingRows[0];
                if (existingRow !== undefined) {
                  if (
                    input.permanentDedupe?.replacePending === true &&
                    existingRow.status === "pending"
                  ) {
                    const updatedRows = yield* db.sql<OutboxRow>`
                      UPDATE hub_outbox_messages
                      SET
                        title = ${input.title},
                        body = ${input.body},
                        source_run_id = COALESCE(${sourceRunId}, source_run_id),
                        related_task_id = COALESCE(${relatedTaskId}, related_task_id),
                        related_artifact_id = COALESCE(${relatedArtifactId}, related_artifact_id)
                      WHERE id = ${systemId} AND status = 'pending'
                      RETURNING *
                    `;
                    if (updatedRows[0] !== undefined) {
                      return {
                        message: decodeRow(updatedRows[0]),
                        slackReplyEligible: updatedRows[0].slack_reply_eligible === 1,
                        inserted: false as const,
                        updated: true as const,
                      };
                    }
                  }
                  return {
                    message: decodeRow(existingRow),
                    slackReplyEligible: existingRow.slack_reply_eligible === 1,
                    inserted: false as const,
                    updated: false as const,
                  };
                }
              }

              let suppressed =
                input.level === "silent" || (attentionMode === "quiet" && input.level === "digest");

              // A system identity is its own dedupe; ordinary rows sharing its key never suppress it.
              if (!suppressed && dedupeKey !== null && systemId === null) {
                const windowStartIso = isoFromEpochMs(
                  nowMs - effectiveDedupeWindowMinutes * 60_000,
                );
                if (input.replaceUnread === true) {
                  const unreadRows = yield* db.sql<OutboxRow>`
                    SELECT * FROM hub_outbox_messages
                    WHERE project_id = ${input.projectId}
                      AND dedupe_key = ${dedupeKey}
                      AND status IN ('pending', 'delivered')
                      AND (
                        status = 'pending'
                        OR COALESCE(delivered_at, created_at) >= ${windowStartIso}
                      )
                    ORDER BY created_at DESC
                    LIMIT 1
                  `;
                  const unreadRow = unreadRows[0];
                  if (unreadRow !== undefined) {
                    const updatedRows = yield* db.sql<OutboxRow>`
                      UPDATE hub_outbox_messages
                      SET
                        level = ${input.level},
                        title = ${input.title},
                        body = ${input.body},
                        source_run_id = COALESCE(${sourceRunId}, source_run_id),
                        related_task_id = COALESCE(${relatedTaskId}, related_task_id),
                        related_artifact_id = COALESCE(${relatedArtifactId}, related_artifact_id)
                      WHERE id = ${unreadRow.id} AND status IN ('pending', 'delivered')
                      RETURNING *
                    `;
                    if (updatedRows[0] !== undefined) {
                      return {
                        message: decodeRow(updatedRows[0]),
                        slackReplyEligible: updatedRows[0].slack_reply_eligible === 1,
                        inserted: false as const,
                        updated: true as const,
                      };
                    }
                  }
                }

                if (input.coalescePending === true) {
                  const pendingRows = yield* db.sql<OutboxRow>`
                    SELECT * FROM hub_outbox_messages
                    WHERE project_id = ${input.projectId}
                      AND dedupe_key = ${dedupeKey}
                      AND status = 'pending'
                    ORDER BY created_at DESC
                    LIMIT 1
                  `;
                  const pendingRow = pendingRows[0];
                  if (pendingRow !== undefined) {
                    const coalescedBody = coalesceOutboxBody(
                      pendingRow.body,
                      input.body,
                      input.coalesceBodyMaxChars,
                    );
                    const updatedRows = yield* db.sql<OutboxRow>`
                      UPDATE hub_outbox_messages
                      SET
                        body = ${coalescedBody},
                        source_run_id = COALESCE(${sourceRunId}, source_run_id),
                        related_task_id = COALESCE(${relatedTaskId}, related_task_id),
                        related_artifact_id = COALESCE(${relatedArtifactId}, related_artifact_id),
                        created_at = ${now}
                      WHERE id = ${pendingRow.id} AND status = 'pending'
                      RETURNING *
                    `;
                    if (updatedRows[0] !== undefined) {
                      return {
                        message: decodeRow(updatedRows[0]),
                        slackReplyEligible: updatedRows[0].slack_reply_eligible === 1,
                        inserted: true as const,
                        updated: false as const,
                      };
                    }
                  }
                }

                const existing = yield* db.sql<{ readonly id: string }>`
                  SELECT id FROM hub_outbox_messages
                  WHERE project_id = ${input.projectId}
                    AND dedupe_key = ${dedupeKey}
                    AND (
                      status = 'pending'
                      OR (
                        (status IN ('delivered', 'read', 'dismissed') OR digest_batch_id IS NOT NULL)
                        AND COALESCE(read_at, delivered_at, created_at) >= ${windowStartIso}
                      )
                    )
                  LIMIT 1
                `;
                if (existing.length > 0) suppressed = true;
              }

              let status: ProjectOutboxStatus;
              let deliveredAt: string | null = null;
              let deliverAfter: string | null = null;

              if (suppressed) {
                status = "suppressed";
              } else if (input.level === "urgent") {
                status = "delivered";
                deliveredAt = now;
              } else if (input.level === "digest") {
                status = "pending";
                deliverAfter = quietHoursDeliverAfter;
              } else if (suppressedByPolicy) {
                status = "pending";
                deliverAfter = quietHoursDeliverAfter;
              } else {
                status = "delivered";
                deliveredAt = now;
              }

              yield* db.sql`
                INSERT INTO hub_outbox_messages (
                  id,
                  project_id,
                  level,
                  title,
                  body,
                  dedupe_key,
                  source_run_id,
                  reply_to_inbox_event_id,
                  slack_reply_eligible,
                  slack_delivery_status,
                  slack_sent_ts,
                  related_task_id,
                  related_artifact_id,
                  status,
                  deliver_after,
                  digest_batch_id,
                  options_json,
                  created_at,
                  delivered_at,
                  read_at
                ) VALUES (
                  ${id},
                  ${input.projectId},
                  ${input.level},
                  ${input.title},
                  ${input.body},
                  ${dedupeKey},
                  ${sourceRunId},
                  ${replyToInboxEventId},
                  ${slackReplyEligible ? 1 : 0},
                  ${slackDeliveryStatus},
                  NULL,
                  ${relatedTaskId},
                  ${relatedArtifactId},
                  ${status},
                  ${deliverAfter},
                  NULL,
                  ${optionsJson},
                  ${now},
                  ${deliveredAt},
                  NULL
                )
              `;

              return {
                message: {
                  id,
                  projectId: input.projectId,
                  level: input.level,
                  title: input.title,
                  body: input.body,
                  dedupeKey,
                  sourceRunId,
                  ...(replyToInboxEventId !== null ? { replyToInboxEventId } : {}),
                  relatedTaskId,
                  relatedArtifactId,
                  status,
                  deliverAfter,
                  digestBatchId: null,
                  ...(options.length > 0 ? { options, answer: null, answerRevision: 0 } : {}),
                  createdAt: now,
                  deliveredAt,
                  readAt: null,
                } satisfies ProjectOutboxMessage,
                slackReplyEligible,
                inserted: true as const,
                updated: false as const,
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isProjectHubStorageError(cause)
                ? cause
                : new ProjectHubStorageError({ operation: "outbox.publish", cause }),
            ),
          );
      }),
    );

    if (published.inserted || published.updated) {
      yield* configService.notifyChange({ projectId: input.projectId, area: "outbox" });
    }
    if (published.inserted) {
      yield* PubSub.publish(publishedPubSub, {
        message: published.message,
        slackReplyEligible: published.slackReplyEligible,
      });
      yield* recordOutboxAnalytics("project_hub.outbox.sent", {
        level: published.message.level,
        hasOptions: (published.message.options?.length ?? 0) > 0,
      });
    }
    return published.message;
  });

  const flushPendingDigests: ProjectOutboxService["Service"]["flushPendingDigests"] = Effect.fn(
    "ProjectOutboxService.flushPendingDigests",
  )(function* (overrideNowIso, filterProjectId, options) {
    const ignoreSuppression = options?.ignoreSuppression === true;
    const { result, changedProjectIds, promotedSlackEligible } = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const currentIso = overrideNowIso ?? (yield* nowIso);
        const nowMs = parseIsoEpochMs(currentIso) ?? (yield* nowEpochMs);

        const projectRows =
          filterProjectId !== undefined
            ? [{ project_id: filterProjectId }]
            : yield* db.sql<{ readonly project_id: string }>`
                SELECT DISTINCT project_id FROM hub_outbox_messages
                WHERE status = 'pending'
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "outbox.flush.projects", cause }),
                ),
              );

        const deliveredMessages: Array<ProjectOutboxMessage> = [];
        const changedProjects: Array<ProjectId> = [];
        const promotedForSlack: Array<{
          readonly message: ProjectOutboxMessage;
          readonly slackReplyEligible: boolean;
        }> = [];
        let deliveredAttentionCount = 0;
        let deliveredDigestBatches = 0;
        let rolledUpDigestItems = 0;

        for (const projectRow of projectRows) {
          const projectId = projectRow.project_id as ProjectId;
          const config = yield* configService.get(projectId);
          if (config !== null && !config.enabled) continue;
          const policy =
            config?.attentionPolicy ?? ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
          if (!ignoreSuppression && evaluateAttentionSuppression(nowMs, policy).suppressed)
            continue;

          const intervalMs =
            clampAttentionMinutes(
              policy.digestIntervalMinutes,
              ProjectHubConfigService.DEFAULT_ATTENTION_POLICY.digestIntervalMinutes,
            ) * 60_000;

          const projectOutcome = yield* db.sql
            .withTransaction(
              Effect.gen(function* () {
                const projectDelivered: Array<ProjectOutboxMessage> = [];
                let projectAttentionCount = 0;
                let projectDigestBatches = 0;
                let projectRolledUpItems = 0;
                let changed = false;

                // 1. Deliver quiet-hours-deferred attention (and any pending urgent) items.
                const promotedAttention = yield* db.sql<OutboxRow>`
                  UPDATE hub_outbox_messages
                  SET status = 'delivered', delivered_at = ${currentIso}, deliver_after = NULL
                  WHERE project_id = ${projectId}
                    AND status = 'pending'
                    AND level IN ('attention', 'urgent')
                  RETURNING *
                `;

                if (promotedAttention.length > 0) {
                  changed = true;
                  projectAttentionCount += promotedAttention.length;
                  for (const row of promotedAttention) {
                    const decoded = decodeRow(row);
                    projectDelivered.push(decoded);
                    if (row.slack_reply_eligible === 1) {
                      promotedForSlack.push({ message: decoded, slackReplyEligible: true });
                    }
                  }
                }

                // 2. Roll up pending digest items once digestIntervalMinutes has elapsed.
                const pendingDigests = yield* db.sql<OutboxRow>`
                  SELECT * FROM hub_outbox_messages
                  WHERE project_id = ${projectId}
                    AND status = 'pending'
                    AND level = 'digest'
                  ORDER BY created_at ASC
                `;

                if (pendingDigests.length > 0) {
                  if (policy.mode === "quiet") {
                    const suppressedRows = yield* db.sql<{ readonly id: string }>`
                      UPDATE hub_outbox_messages
                      SET status = 'suppressed', deliver_after = NULL
                      WHERE project_id = ${projectId}
                        AND status = 'pending'
                        AND level = 'digest'
                      RETURNING id
                    `;
                    if (suppressedRows.length > 0) {
                      changed = true;
                    }
                  } else {
                    const oldestPending = pendingDigests[0]!;
                    const oldestPendingMs = parseIsoEpochMs(oldestPending.created_at) ?? nowMs;
                    const lastDeliveredRows = yield* db.sql<{
                      readonly delivered_at: string | null;
                    }>`
                      SELECT delivered_at FROM hub_outbox_messages
                      WHERE project_id = ${projectId}
                        AND level = 'digest'
                        AND status IN ('delivered', 'read', 'dismissed')
                        AND delivered_at IS NOT NULL
                      ORDER BY delivered_at DESC
                      LIMIT 1
                    `;
                    const lastDeliveredAt = lastDeliveredRows[0]?.delivered_at ?? null;
                    const lastDeliveredMs =
                      lastDeliveredAt === null ? null : parseIsoEpochMs(lastDeliveredAt);
                    const waitedSinceOldest = nowMs - oldestPendingMs >= intervalMs;
                    const waitedSinceLast =
                      lastDeliveredMs === null || nowMs - lastDeliveredMs >= intervalMs;

                    if (waitedSinceOldest && waitedSinceLast) {
                      if (pendingDigests.length === 1) {
                        const promotedSingle = yield* db.sql<OutboxRow>`
                          UPDATE hub_outbox_messages
                          SET status = 'delivered', delivered_at = ${currentIso}, deliver_after = NULL
                          WHERE id = ${oldestPending.id} AND status = 'pending'
                          RETURNING *
                        `;
                        const singleRow = promotedSingle[0];
                        if (singleRow !== undefined) {
                          changed = true;
                          projectDigestBatches += 1;
                          projectRolledUpItems += 1;
                          projectDelivered.push(decodeRow(singleRow));
                        }
                      } else {
                        const summaryId = yield* nextUuid();
                        const updatedChildren: Array<OutboxRow> = [];
                        for (const child of pendingDigests) {
                          const updated = yield* db.sql<OutboxRow>`
                            UPDATE hub_outbox_messages
                            SET status = 'suppressed',
                                digest_batch_id = ${summaryId},
                                deliver_after = NULL,
                                delivered_at = ${currentIso}
                            WHERE id = ${child.id} AND status = 'pending'
                            RETURNING *
                          `;
                          if (updated[0] !== undefined) {
                            updatedChildren.push(updated[0]);
                          }
                        }

                        if (updatedChildren.length > 0) {
                          const summaryTitle = `Project digest (${updatedChildren.length} updates)`;
                          const summaryBody = formatDigestSummaryBody(updatedChildren);
                          const inserted = yield* db.sql<OutboxRow>`
                            INSERT INTO hub_outbox_messages (
                              id,
                              project_id,
                              level,
                              title,
                              body,
                              dedupe_key,
                              source_run_id,
                              related_task_id,
                              related_artifact_id,
                              status,
                              deliver_after,
                              digest_batch_id,
                              created_at,
                              delivered_at,
                              read_at
                            ) VALUES (
                              ${summaryId},
                              ${projectId},
                              'digest',
                              ${summaryTitle},
                              ${summaryBody},
                              NULL,
                              NULL,
                              NULL,
                              NULL,
                              'delivered',
                              NULL,
                              NULL,
                              ${currentIso},
                              ${currentIso},
                              NULL
                            )
                            RETURNING *
                          `;
                          const summaryRow = inserted[0];
                          if (summaryRow !== undefined) {
                            changed = true;
                            projectDigestBatches += 1;
                            projectRolledUpItems += updatedChildren.length;
                            projectDelivered.push(decodeRow(summaryRow));
                          }
                        }
                      }
                    }
                  }
                }

                return {
                  changed,
                  projectDelivered,
                  projectAttentionCount,
                  projectDigestBatches,
                  projectRolledUpItems,
                };
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isProjectHubStorageError(cause)
                  ? cause
                  : new ProjectHubStorageError({ operation: "outbox.flush.project", cause }),
              ),
            );

          if (projectOutcome.changed) {
            changedProjects.push(projectId);
          }
          deliveredAttentionCount += projectOutcome.projectAttentionCount;
          deliveredDigestBatches += projectOutcome.projectDigestBatches;
          rolledUpDigestItems += projectOutcome.projectRolledUpItems;
          for (const msg of projectOutcome.projectDelivered) {
            deliveredMessages.push(msg);
          }
        }

        return {
          result: {
            deliveredMessages,
            deliveredAttentionCount,
            deliveredDigestBatches,
            rolledUpDigestItems,
          } satisfies OutboxFlushResult,
          changedProjectIds: changedProjects,
          promotedSlackEligible: promotedForSlack,
        };
      }),
    );

    for (const projectId of changedProjectIds) {
      yield* configService.notifyChange({ projectId, area: "outbox" });
    }
    for (const promoted of promotedSlackEligible) {
      yield* PubSub.publish(stateChangedPubSub, {
        kind: "promoted",
        message: promoted.message,
        slackReplyEligible: promoted.slackReplyEligible,
      });
    }

    return result;
  });

  const counts: ProjectOutboxService["Service"]["counts"] = Effect.fn(
    "ProjectOutboxService.counts",
  )(function* (projectId) {
    const rows = yield* db.sql<{
      readonly total: number;
      readonly unread: number | null;
      readonly urgent_unread: number | null;
      readonly pending: number | null;
      readonly delivered: number | null;
      readonly read: number | null;
      readonly dismissed: number | null;
      readonly suppressed: number | null;
    }>`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'delivered' AND level IN ('digest', 'attention', 'urgent') THEN 1 ELSE 0 END) AS unread,
        SUM(CASE WHEN status = 'delivered' AND level = 'urgent' THEN 1 ELSE 0 END) AS urgent_unread,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
        SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) AS read,
        SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed,
        SUM(CASE WHEN status = 'suppressed' THEN 1 ELSE 0 END) AS suppressed
      FROM hub_outbox_messages
      WHERE project_id = ${projectId}
    `.pipe(
      Effect.mapError((cause) => new ProjectHubStorageError({ operation: "outbox.counts", cause })),
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      unread: Number(row?.unread ?? 0),
      urgentUnread: Number(row?.urgent_unread ?? 0),
      pending: Number(row?.pending ?? 0),
      delivered: Number(row?.delivered ?? 0),
      read: Number(row?.read ?? 0),
      dismissed: Number(row?.dismissed ?? 0),
      suppressed: Number(row?.suppressed ?? 0),
    };
  });

  const listPage: ProjectOutboxService["Service"]["listPage"] = Effect.fn(
    "ProjectOutboxService.listPage",
  )(function* (projectId, options) {
    const cursorScope = {
      projectId,
      messageId: options?.messageId ?? null,
      status: options?.status ?? null,
      level: options?.level ?? null,
      unreadOnly: options?.unreadOnly === true,
      urgentOnly: options?.urgentOnly === true,
    };
    const parsedCursor =
      options?.cursor !== undefined ? decodeOutboxCursor(options.cursor, cursorScope) : null;
    if (options?.cursor !== undefined && parsedCursor === null) {
      return yield* new ProjectHubValidationError({
        field: "cursor",
        reason: "invalid pagination cursor",
      });
    }

    const projectCounts = yield* counts(projectId);

    const baseConditions = [
      db.sql`project_id = ${projectId}`,
      ...(options?.messageId !== undefined ? [db.sql`id = ${options.messageId}`] : []),
      ...(options?.status !== undefined ? [db.sql`status = ${options.status}`] : []),
      ...(options?.level !== undefined ? [db.sql`level = ${options.level}`] : []),
      ...(options?.unreadOnly === true
        ? [db.sql`status = 'delivered'`, db.sql`level IN ('digest', 'attention', 'urgent')`]
        : []),
      ...(options?.urgentOnly === true
        ? [db.sql`level = 'urgent'`, db.sql`status NOT IN ('suppressed', 'dismissed')`]
        : []),
    ];

    if (options?.messageId !== undefined) {
      const rows = yield* db.sql<OutboxRow>`
        SELECT * FROM hub_outbox_messages
        WHERE ${db.sql.and(baseConditions)}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new ProjectHubStorageError({ operation: "outbox.listPage.message", cause }),
        ),
      );
      const messages = yield* attachAnswerActors(projectId, rows.map(decodeRow));
      return {
        messages,
        nextCursor: null,
        hasMore: false,
        totalCount: messages.length,
        unreadCount: projectCounts.unread,
        urgentUnreadCount: projectCounts.urgentUnread,
      };
    }

    const safeLimit = Math.max(1, Math.min(Math.trunc(options?.limit ?? 30), 200));
    const fetchLimit = safeLimit + 1;
    const pageConditions =
      parsedCursor === null
        ? baseConditions
        : [
            ...baseConditions,
            db.sql`(
              (
                unixepoch(${parsedCursor.createdAt}, 'subsec') IS NOT NULL
                AND (
                  unixepoch(created_at, 'subsec') < unixepoch(${parsedCursor.createdAt}, 'subsec')
                  OR unixepoch(created_at, 'subsec') IS NULL
                  OR (
                    unixepoch(created_at, 'subsec') = unixepoch(${parsedCursor.createdAt}, 'subsec')
                    AND id < ${parsedCursor.id}
                  )
                )
              )
              OR (
                unixepoch(${parsedCursor.createdAt}, 'subsec') IS NULL
                AND unixepoch(created_at, 'subsec') IS NULL
                AND id < ${parsedCursor.id}
              )
            )`,
          ];

    const [rows, countRows] = yield* Effect.all([
      db.sql<OutboxRow>`
        SELECT * FROM hub_outbox_messages
        WHERE ${db.sql.and(pageConditions)}
        ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
        LIMIT ${fetchLimit}
      `,
      db.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM hub_outbox_messages
        WHERE ${db.sql.and(baseConditions)}
      `,
    ]).pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.listPage", cause }),
      ),
    );
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const oldestRow = pageRows[pageRows.length - 1];
    const messages = yield* attachAnswerActors(projectId, pageRows.map(decodeRow));
    return {
      messages,
      nextCursor:
        hasMore && oldestRow !== undefined
          ? encodeOutboxCursor(oldestRow.created_at, oldestRow.id, cursorScope)
          : null,
      hasMore,
      totalCount: Number(countRows[0]?.count ?? 0),
      unreadCount: projectCounts.unread,
      urgentUnreadCount: projectCounts.urgentUnread,
    };
  });

  const list: ProjectOutboxService["Service"]["list"] = Effect.fn("ProjectOutboxService.list")(
    function* (projectId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 200));
      const rows = yield* db.sql<OutboxRow>`
        SELECT * FROM hub_outbox_messages
        WHERE project_id = ${projectId}
        ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
        LIMIT ${safeLimit}
      `.pipe(
        Effect.mapError((cause) => new ProjectHubStorageError({ operation: "outbox.list", cause })),
      );
      return yield* attachAnswerActors(projectId, rows.map(decodeRow));
    },
  );

  const listUnansweredQuestions: ProjectOutboxService["Service"]["listUnansweredQuestions"] =
    Effect.fn("ProjectOutboxService.listUnansweredQuestions")(function* (projectId, limit = 10) {
      const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));
      const rows = yield* db.sql<OutboxRow>`
        SELECT * FROM hub_outbox_messages
        WHERE project_id = ${projectId}
          AND status IN ('pending', 'delivered', 'read')
          AND options_json IS NOT NULL
          AND answered_at IS NULL
        ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
        LIMIT ${safeLimit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectHubStorageError({ operation: "outbox.listUnansweredQuestions", cause }),
        ),
      );
      return rows
        .map(decodeRow)
        .filter(
          (msg) => msg.options !== undefined && msg.options.length > 0 && msg.answer === null,
        );
    });

  const listForSnapshot: ProjectOutboxService["Service"]["listForSnapshot"] = Effect.fn(
    "ProjectOutboxService.listForSnapshot",
  )(function* (projectId, limit = 50) {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = yield* db.sql<OutboxRow>`
      SELECT * FROM (
        SELECT * FROM (
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
            AND status = 'delivered'
            AND level = 'urgent'
          ORDER BY unixepoch(COALESCE(delivered_at, created_at), 'subsec') DESC NULLS LAST, id DESC
          LIMIT 200
        )
        UNION
        SELECT * FROM (
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
            AND status = 'delivered'
            AND level IN ('attention', 'digest')
          ORDER BY unixepoch(COALESCE(delivered_at, created_at), 'subsec') DESC NULLS LAST, id DESC
          LIMIT 100
        )
        UNION
        SELECT * FROM (
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
          ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
          LIMIT ${safeLimit}
        )
        UNION
        SELECT * FROM (
          -- Questions and replied notices stay revisable under All after answering moves them out of the windows above.
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
            AND (options_json IS NOT NULL OR answered_at IS NOT NULL)
            AND status != 'dismissed'
          ORDER BY unixepoch(COALESCE(answered_at, created_at), 'subsec') DESC NULLS LAST, id DESC
          LIMIT ${safeLimit}
        )
        UNION
        SELECT * FROM (
          -- The oldest open questions, which lead the Coordinator's push, so a tap can find them.
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
            AND status = 'delivered'
            AND level IN ('attention', 'urgent')
            AND options_json IS NOT NULL
            AND answered_at IS NULL
          ORDER BY unixepoch(COALESCE(delivered_at, created_at), 'subsec') ASC NULLS LAST, id ASC
          LIMIT ${safeLimit}
        )
        UNION
        SELECT * FROM (
          -- A push keeps its question after it is marked read, so a tap can still find it.
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${projectId}
            AND status = 'read'
            AND level IN ('attention', 'urgent')
            AND options_json IS NOT NULL
            AND answered_at IS NULL
          ORDER BY unixepoch(read_at, 'subsec') DESC NULLS LAST, id ASC
          LIMIT ${safeLimit}
        )
      )
      ORDER BY unixepoch(created_at, 'subsec') DESC NULLS LAST, id DESC
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.listForSnapshot", cause }),
      ),
    );
    return yield* attachAnswerActors(projectId, rows.map(decodeRow));
  });

  const markRead: ProjectOutboxService["Service"]["markRead"] = Effect.fn(
    "ProjectOutboxService.markRead",
  )(function* (projectId, messageId, overrideNowIso) {
    const row = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = overrideNowIso ?? (yield* nowIso);
        const rows = yield* db.sql<OutboxRow>`
          UPDATE hub_outbox_messages
          SET status = 'read', read_at = ${now}
          WHERE project_id = ${projectId} AND id = ${messageId}
          RETURNING *
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "outbox.markRead", cause }),
          ),
        );
        const updated = rows[0];
        if (updated === undefined) {
          return yield* new ProjectHubNotFoundError({ entity: "OutboxMessage", id: messageId });
        }
        return updated;
      }),
    );
    const decoded = decodeRow(row);
    yield* configService.notifyChange({ projectId, area: "outbox" });
    yield* PubSub.publish(stateChangedPubSub, { kind: "dismissed", message: decoded });
    return decoded;
  });

  const markAllRead: ProjectOutboxService["Service"]["markAllRead"] = Effect.fn(
    "ProjectOutboxService.markAllRead",
  )(function* (projectId, overrideNowIso) {
    const updatedRows = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = overrideNowIso ?? (yield* nowIso);
        return yield* db.sql<OutboxRow>`
          UPDATE hub_outbox_messages
          SET status = 'read', read_at = ${now}
          WHERE project_id = ${projectId}
            AND status = 'delivered'
            AND level IN ('digest', 'attention', 'urgent')
          RETURNING *
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "outbox.markAllRead", cause }),
          ),
        );
      }),
    );
    if (updatedRows.length === 0) {
      return { markedCount: 0 };
    }
    const decoded = updatedRows.map(decodeRow);
    yield* configService.notifyChange({ projectId, area: "outbox" });
    for (const message of decoded) {
      yield* PubSub.publish(stateChangedPubSub, { kind: "dismissed", message });
    }
    return { markedCount: decoded.length };
  });

  const dismiss: ProjectOutboxService["Service"]["dismiss"] = Effect.fn(
    "ProjectOutboxService.dismiss",
  )(function* (projectId, messageId) {
    const row = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<OutboxRow>`
          UPDATE hub_outbox_messages
          SET status = 'dismissed'
          WHERE project_id = ${projectId} AND id = ${messageId}
          RETURNING *
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "outbox.dismiss", cause }),
          ),
        );
        const updated = rows[0];
        if (updated === undefined) {
          return yield* new ProjectHubNotFoundError({ entity: "OutboxMessage", id: messageId });
        }
        return updated;
      }),
    );
    const decoded = decodeRow(row);
    yield* configService.notifyChange({ projectId, area: "outbox" });
    yield* PubSub.publish(stateChangedPubSub, { kind: "dismissed", message: decoded });
    return decoded;
  });

  const answer: ProjectOutboxService["Service"]["answer"] = Effect.fn(
    "ProjectOutboxService.answer",
  )(function* (input) {
    const result = yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<OutboxRow>`
          SELECT * FROM hub_outbox_messages
          WHERE project_id = ${input.projectId} AND id = ${input.messageId}
            AND (${input.expectedRevision === undefined ? 1 : 0} OR (
              status IN ('pending', 'delivered', 'read') AND EXISTS (
                SELECT 1 FROM hub_projects WHERE project_id = ${input.projectId}
                  AND enabled = 1 AND handoff_tombstone_json IS NULL
              )
            ))
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectHubStorageError({ operation: "outbox.answer.read", cause }),
          ),
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* new ProjectHubNotFoundError({
            entity: "OutboxMessage",
            id: input.messageId,
          });
        }
        const options = decodeOutboxOptions(row.options_json);
        const requiresMaintainer = isProjectHubMaintainerReviewOutboxMessage({
          id: row.id,
          dedupeKey: row.dedupe_key,
          options,
        });
        if (requiresMaintainer && !isAuthorizedProjectHubMaintainerActor(input.actor)) {
          return yield* new ProjectHubValidationError({
            field: "actor",
            reason:
              "answering a maintainer-review Outbox request requires an authenticated owner or maintainer session",
          });
        }
        let chosen: { readonly id: string; readonly label: string; readonly isCustom: boolean };
        let storedAnswerOptionId: string;
        const matchedOption =
          input.customText === undefined
            ? options.find((option) => option.id === input.optionId)
            : undefined;
        if (matchedOption !== undefined) {
          chosen = { id: matchedOption.id, label: matchedOption.label, isCustom: false };
          storedAnswerOptionId = matchedOption.id;
        } else if (input.optionId === PROJECT_OUTBOX_OTHER_OPTION_ID) {
          const trimmedCustom = input.customText?.trim() ?? "";
          if (trimmedCustom.length === 0) {
            return yield* new ProjectHubValidationError({
              field: "customText",
              reason: "customText is required when choosing 'Other'",
            });
          }
          if (trimmedCustom.length > MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS) {
            return yield* new ProjectHubValidationError({
              field: "customText",
              reason: `customText must be at most ${MAX_PROJECT_OUTBOX_CUSTOM_ANSWER_CHARS} characters`,
            });
          }
          chosen = { id: PROJECT_OUTBOX_OTHER_OPTION_ID, label: trimmedCustom, isCustom: true };
          storedAnswerOptionId = encodeStoredCustomAnswer(trimmedCustom);
        } else {
          if (input.customText !== undefined) {
            return yield* new ProjectHubValidationError({
              field: "customText",
              reason: `customText is only allowed when optionId is '${PROJECT_OUTBOX_OTHER_OPTION_ID}'`,
            });
          }
          if (options.length === 0) {
            return yield* new ProjectHubValidationError({
              field: "optionId",
              reason: "this message has no options to choose from",
            });
          }
          return yield* new ProjectHubValidationError({
            field: "optionId",
            reason: `'${input.optionId}' is not one of this message's options`,
          });
        }
        const previous = decodeStoredAnswerChoice(options, row.answer_option_id);
        const previousRevision = row.answer_revision ?? 0;
        if (
          previous !== undefined &&
          previous.isCustom === chosen.isCustom &&
          previous.id === chosen.id &&
          previous.label === chosen.label
        ) {
          if (input.actor !== undefined) {
            const currentRevision = previousRevision;
            const existingActorRows = yield* db.sql<{
              readonly answer_revision: number;
              readonly role: string;
            }>`
              SELECT answer_revision, role
              FROM project_hub_outbox_answer_actors
              WHERE project_id = ${input.projectId} AND message_id = ${row.id}
              LIMIT 1
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectHubStorageError({ operation: "outbox.answer.readActor", cause }),
              ),
            );
            const existingActor = existingActorRows[0];
            const hasValidActor =
              existingActor !== undefined &&
              existingActor.answer_revision === currentRevision &&
              Option.isSome(decodeAnswerActorRole(existingActor.role));
            if (!hasValidActor) {
              // Actor repair mutates persisted authorization state, so enforce expectedRevision
              // before stamping the actor row on a legacy actorless answer.
              if (
                input.expectedRevision !== undefined &&
                input.expectedRevision !== currentRevision
              ) {
                return yield* new ProjectHubConflictError({
                  entity: "OutboxMessage",
                  id: row.id,
                  reason: "this question was already answered",
                });
              }
              const now = yield* nowIso;
              yield* db.sql`
                INSERT OR REPLACE INTO project_hub_outbox_answer_actors (
                  project_id,
                  message_id,
                  answer_revision,
                  session_id,
                  subject,
                  method,
                  role,
                  recorded_at
                ) VALUES (
                  ${input.projectId},
                  ${row.id},
                  ${currentRevision},
                  ${input.actor.sessionId},
                  ${input.actor.subject},
                  ${input.actor.method},
                  ${input.actor.role},
                  ${now}
                )
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectHubStorageError({ operation: "outbox.answer.repairActor", cause }),
                ),
              );
              return { row, answered: false as const, actorRecorded: true as const };
            }
          }
          return { row, answered: false as const, actorRecorded: false as const };
        }
        if (input.expectedRevision !== undefined && input.expectedRevision !== previousRevision) {
          return yield* new ProjectHubConflictError({
            entity: "OutboxMessage",
            id: row.id,
            reason: "this question was already answered",
          });
        }
        const revision = previousRevision + 1;
        const now = yield* nowIso;
        const detail = row.body.trim();
        // The choice leads and the question text is bounded, so the batch prompt never clips it.
        const outboxAnswer = {
          messageId: row.id,
          revision,
          optionId: chosen.id,
          label: chosen.label,
          isCustom: chosen.isCustom,
          ...(input.answerChannel === "slack" ? { answerChannel: "slack" as const } : {}),
          ...(input.actor === undefined ? {} : { answeredBy: input.actor }),
          ...(previous === undefined
            ? {}
            : {
                previousOptionId: previous.id,
                previousLabel: previous.label,
                previousIsCustom: previous.isCustom,
              }),
          question: clip(row.title, OUTBOX_ANSWER_QUESTION_CHARS),
          ...(detail.length === 0 ? {} : { detail: clip(detail, OUTBOX_ANSWER_DETAIL_CHARS) }),
        };
        let updated: OutboxRow | undefined;
        const event = yield* inbox.enqueueIfUnseen({
          projectId: input.projectId,
          kind: "user_message",
          sourceType: "user",
          sourceId: row.id,
          // Every revision is its own event; A → B → A can land on one clock tick.
          dedupeKey: `outbox-answer:${row.id}:${yield* nextUuid()}`,
          priority: 0,
          payload: { outboxAnswer },
          onInTransaction: () =>
            db.sql<OutboxRow>`
              UPDATE hub_outbox_messages
              SET
                answer_option_id = ${storedAnswerOptionId},
                answered_at = ${now},
                answer_revision = ${revision},
                status = CASE WHEN status IN ('pending', 'delivered') THEN 'read' ELSE status END,
                read_at = COALESCE(read_at, ${now})
              WHERE project_id = ${input.projectId}
                AND id = ${row.id}
                AND COALESCE(answer_revision, 0) = ${previousRevision}
              RETURNING *
            `.pipe(
              Effect.mapError(
                (cause) => new ProjectHubStorageError({ operation: "outbox.answer", cause }),
              ),
              // A concurrent revision would reuse this number; fail so the event rolls back too.
              Effect.flatMap((updatedRows) =>
                updatedRows[0] === undefined
                  ? Effect.fail(
                      new ProjectHubStorageError({
                        operation: "outbox.answer",
                        cause: "the answer changed concurrently",
                      }),
                    )
                  : Effect.sync(() => {
                      updated = updatedRows[0];
                    }).pipe(
                      Effect.andThen(
                        input.actor === undefined
                          ? Effect.void
                          : db.sql`
                              INSERT OR REPLACE INTO project_hub_outbox_answer_actors (
                                project_id,
                                message_id,
                                answer_revision,
                                session_id,
                                subject,
                                method,
                                role,
                                recorded_at
                              ) VALUES (
                                ${input.projectId},
                                ${row.id},
                                ${revision},
                                ${input.actor.sessionId},
                                ${input.actor.subject},
                                ${input.actor.method},
                                ${input.actor.role},
                                ${now}
                              )
                            `.pipe(
                              Effect.mapError(
                                (cause) =>
                                  new ProjectHubStorageError({
                                    operation: "outbox.answer.actor",
                                    cause,
                                  }),
                              ),
                              Effect.asVoid,
                            ),
                      ),
                    ),
              ),
            ),
        });
        if (event === null || updated === undefined) {
          return yield* new ProjectHubStorageError({
            operation: "outbox.answer",
            cause: "the answer was not recorded",
          });
        }
        return {
          row: updated,
          answered: true as const,
          actorRecorded: false as const,
          isCustom: chosen.isCustom,
          isRevision: previous !== undefined,
        };
      }),
    );
    const [decoded] = yield* attachAnswerActors(input.projectId, [decodeRow(result.row)]);
    const hydrated = decoded ?? decodeRow(result.row);
    if (result.answered) {
      yield* PubSub.publish(stateChangedPubSub, { kind: "answered", message: hydrated });
      yield* recordOutboxAnalytics("project_hub.outbox.answered", {
        level: hydrated.level,
        answerChannel: input.answerChannel ?? "in_app",
        isCustom: result.isCustom,
        isRevision: result.isRevision,
      });
    } else if (result.actorRecorded) {
      yield* configService.notifyChange({ projectId: input.projectId, area: "outbox" });
    }
    // The inbox enqueue already signalled this commit, so subscribers get one snapshot per answer.
    return hydrated;
  });

  const unreadCount: ProjectOutboxService["Service"]["unreadCount"] = Effect.fn(
    "ProjectOutboxService.unreadCount",
  )(function* (projectId) {
    const rows = yield* db.sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM hub_outbox_messages
      WHERE project_id = ${projectId}
        AND status = 'delivered'
        AND level IN ('digest', 'attention', 'urgent')
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.unreadCount", cause }),
      ),
    );
    return Number(rows[0]?.count ?? 0);
  });

  const unreadAttentionLead: ProjectOutboxService["Service"]["unreadAttentionLead"] = Effect.fn(
    "ProjectOutboxService.unreadAttentionLead",
  )(function* (projectId, { idPrefix, dedupeKeyPrefix }) {
    const rows = yield* db.sql<{
      readonly id: string;
      readonly title: string;
      readonly body: string;
      readonly failure: number;
      readonly sent_at: string;
      readonly options_json: string | null;
      readonly answered_at: string | null;
      readonly answer_revision: number | null;
    }>`
      SELECT id, title, body, options_json, answered_at, answer_revision,
        COALESCE(delivered_at, created_at) AS sent_at,
        (substr(id, 1, ${idPrefix.length}) = ${idPrefix}
          OR substr(COALESCE(dedupe_key, ''), 1, ${dedupeKeyPrefix.length}) = ${dedupeKeyPrefix})
          AS failure
      FROM hub_outbox_messages
      WHERE project_id = ${projectId}
        AND status = 'delivered'
        AND level IN ('attention', 'urgent')
      ORDER BY failure DESC, (options_json IS NOT NULL AND answered_at IS NULL) DESC,
        sent_at ASC, id ASC
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.unreadAttentionLead", cause }),
      ),
    );
    const row = rows[0];
    if (row === undefined) return null;
    const options = decodeOutboxOptions(row.options_json);
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      failure: Number(row.failure) === 1,
      sentAt: row.sent_at,
      question:
        options.length > 0 && row.answered_at === null
          ? { options, revision: row.answer_revision ?? 0 }
          : null,
    };
  });

  const urgentUnreadCount: ProjectOutboxService["Service"]["urgentUnreadCount"] = Effect.fn(
    "ProjectOutboxService.urgentUnreadCount",
  )(function* (projectId) {
    const rows = yield* db.sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM hub_outbox_messages
      WHERE project_id = ${projectId}
        AND status = 'delivered'
        AND level = 'urgent'
    `.pipe(
      Effect.mapError(
        (cause) => new ProjectHubStorageError({ operation: "outbox.urgentUnreadCount", cause }),
      ),
    );
    return Number(rows[0]?.count ?? 0);
  });

  return ProjectOutboxService.of({
    publish,
    flushPendingDigests,
    list,
    listPage,
    listForSnapshot,
    listUnansweredQuestions,
    counts,
    markRead,
    markAllRead,
    dismiss,
    answer,
    unreadCount,
    unreadAttentionLead,
    urgentUnreadCount,
    subscribePublished: Stream.fromPubSub(publishedPubSub),
    subscribeStateChanged: Stream.fromPubSub(stateChangedPubSub),
  });
});

export const layer = Layer.effect(ProjectOutboxService, make);
