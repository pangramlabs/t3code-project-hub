import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RelayAgentActivityState as RelayAgentActivityStateSchema } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { PLAN_SEPARATELY } from "../persistence/planSeparately.ts";
import { relayAgentActivityRows, relayEnvironmentLinks } from "../persistence/schema.ts";
import { MAX_AGENT_ACTIVITY_ROW_TTL_MS } from "./agentActivityPayloads.ts";

export class AgentActivityRowUpsertPersistenceError extends Schema.TaggedError<AgentActivityRowUpsertPersistenceError>()(
  "AgentActivityRowUpsertPersistenceError",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist agent activity state for environment ${this.environmentId}, thread ${this.threadId}.`;
  }
}

export class AgentActivityRowPrunePersistenceError extends Schema.TaggedError<AgentActivityRowPrunePersistenceError>()(
  "AgentActivityRowPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune finished and expired agent activity rows.";
  }
}

const TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES = 30;

// A row remembers a proof for one to two windows. A window must outlast a proof, which the relay
// accepts for up to seven minutes: five plus a minute of clock tolerance each way.
const PROOF_WINDOW_SECONDS = 10 * 60;

export class AgentActivityRowListPersistenceError extends Schema.TaggedError<AgentActivityRowListPersistenceError>()(
  "AgentActivityRowListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list agent activity state for user ${this.userId}.`;
  }
}

export interface QueuedAttentionAlert {
  readonly episodeKey: string;
  readonly waitingRequestIds: ReadonlyArray<string>;
}

export type QueuedAttentionAlertsByRecipient = Readonly<Record<string, QueuedAttentionAlert>>;

const QueuedAttentionAlertSchema = Schema.Struct({
  episodeKey: Schema.String,
  waitingRequestIds: Schema.Array(Schema.String),
});

const QueuedAttentionAlertsByRecipientSchema = Schema.Record(
  Schema.String,
  QueuedAttentionAlertSchema,
);

const decodeQueuedAttentionAlerts = Schema.decodeUnknownOption(
  QueuedAttentionAlertsByRecipientSchema,
);

const encodeQueuedAttentionAlertsJson = Schema.encodeEffect(
  Schema.fromJsonString(QueuedAttentionAlertsByRecipientSchema),
);

const MAX_RECORDED_WAITING_IDS = 32;
const MAX_RECORDED_ATTENTION_RECIPIENTS = 64;

export class AgentActivityRows extends Context.Service<
  AgentActivityRows,
  {
    /**
     * Stores a published state, or a tombstone for `null`. False when the proof was already
     * applied to the thread, in which case nothing is written.
     */
    readonly write: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti: string;
    }) => Effect.Effect<boolean, AgentActivityRowUpsertPersistenceError>;
    /** Deletes finished rows after a short grace and any row the read side already treats as expired. */
    readonly prune: Effect.Effect<void, AgentActivityRowPrunePersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      AgentActivityRowListPersistenceError
    >;
    readonly getForUserThread: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly threadId: string;
    }) => Effect.Effect<RelayAgentActivityState | null, AgentActivityRowListPersistenceError>;
    readonly getQueuedAttentionAlerts: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
    }) => Effect.Effect<QueuedAttentionAlertsByRecipient, AgentActivityRowListPersistenceError>;
    readonly recordQueuedAttentionAlerts: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly expectedPhase: "waiting_for_approval" | "waiting_for_input";
      readonly expectedUpdatedAt: string;
      readonly alerts: QueuedAttentionAlertsByRecipient;
    }) => Effect.Effect<void, AgentActivityRowUpsertPersistenceError>;
  }
>()("t3code-relay/agentActivity/AgentActivityRows") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityStateJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentActivityStateSchema),
);

const decodeRelayAgentActivityState = Schema.decodeUnknownOption(RelayAgentActivityStateSchema);

// Takes its table's name, so callers select from `relayAgentActivityRows`. Narrow by thread here:
// Postgres cannot push an outer filter into a separately planned subquery.
const rowsOfLinkedEnvironment = (threadId?: string) =>
  new QueryBuilder()
    .select()
    .from(relayAgentActivityRows)
    .where(
      and(
        eq(relayAgentActivityRows.environmentId, relayEnvironmentLinks.environmentId),
        eq(relayAgentActivityRows.environmentPublicKey, relayEnvironmentLinks.environmentPublicKey),
        threadId === undefined ? undefined : eq(relayAgentActivityRows.threadId, threadId),
      ),
    )
    .offset(PLAN_SEPARATELY)
    .as("relay_agent_activity_rows");

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return AgentActivityRows.of({
    write: Effect.fn("relay.agent_activity_rows.write")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      const persistenceError = (cause: unknown) =>
        new AgentActivityRowUpsertPersistenceError({
          environmentId: input.environmentId,
          threadId: input.threadId,
          cause,
        });
      const now = yield* DateTime.now;
      const isAttention =
        input.state !== null &&
        (input.state.phase === "waiting_for_approval" || input.state.phase === "waiting_for_input");
      const stateJson =
        input.state === null
          ? sql`'null'::jsonb`
          : yield* encodeRelayAgentActivityStateJson(input.state).pipe(
              Effect.flatMap(decodeJsonString),
              Effect.map(Function.cast<unknown, RelayAgentActivityState>),
              Effect.mapError(persistenceError),
            );
      const row = relayAgentActivityRows;
      const inWindow = sql`${row.proofWindowStart} > excluded.proof_window_start - ${sql.raw(String(PROOF_WINDOW_SECONDS))}`;
      const written = yield* (
        db
          .insert(row)
          .values({
            environmentId: input.environmentId,
            environmentPublicKey: input.environmentPublicKey,
            threadId: input.threadId,
            stateJson,
            updatedAt: input.state?.updatedAt ?? DateTime.formatIso(now),
            createdAt: DateTime.formatIso(now),
            proofWindowStart: Math.floor(now.epochMilliseconds / 1_000),
            proofJtis: [input.proofJti],
          })
          // The publish replay guard: `setWhere` skips a proof the row already applied. Order does not
          // matter, because a host whose clock stepped back still signs valid proofs.
          .onConflictDoUpdate({
            target: [row.environmentId, row.environmentPublicKey, row.threadId],
            set: {
              // Preserve per-recipient queued alert dedupe across attention-episode refreshes; clear it on phase exit.
              stateJson: isAttention
                ? sql`CASE
                    WHEN ${row.stateJson} ? '_queuedAttentionAlerts'
                    THEN excluded.state_json || jsonb_build_object(
                      '_queuedAttentionAlerts',
                      ${row.stateJson} -> '_queuedAttentionAlerts'
                    )
                    ELSE excluded.state_json
                  END`
                : sql`excluded.state_json`,
              updatedAt: sql`excluded.updated_at`,
              proofWindowStart: sql`case when ${inWindow} then ${row.proofWindowStart} else excluded.proof_window_start end`,
              proofJtis: sql`case when ${inWindow} then ${row.proofJtis} || excluded.proof_jtis else excluded.proof_jtis end`,
              previousProofJtis: sql`case when ${inWindow} then ${row.previousProofJtis} else ${row.proofJtis} end`,
            },
            setWhere: sql`not coalesce(${row.proofJtis} @> excluded.proof_jtis, false) and not coalesce(${row.previousProofJtis} @> excluded.proof_jtis, false)`,
          })
          .returning({ threadId: row.threadId })
          .pipe(Effect.mapError(persistenceError))
      );
      return written.length > 0;
    }),

    prune: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const terminalCutoff = DateTime.subtract(now, {
        minutes: TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
      });
      const terminalBefore = DateTime.formatIso(terminalCutoff);
      const expiredBefore = DateTime.formatIso(
        DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS }),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity_prune.terminal_before": terminalBefore,
        "relay.agent_activity_prune.expired_before": expiredBefore,
      });
      yield* db.delete(relayAgentActivityRows).where(
        and(
          or(
            and(
              sql`(${relayAgentActivityRows.stateJson} ->> 'phase' IN ('completed', 'failed') or jsonb_typeof(${relayAgentActivityRows.stateJson}) = 'null')`,
              lt(relayAgentActivityRows.updatedAt, terminalBefore),
            ),
            lt(relayAgentActivityRows.updatedAt, expiredBefore),
          ),
          // `updatedAt` is the state's own time, so a just-published row can already look old.
          // Keep it until every proof in its window has expired, or one could be replayed.
          or(
            isNull(relayAgentActivityRows.proofWindowStart),
            lt(
              relayAgentActivityRows.proofWindowStart,
              Math.floor(terminalCutoff.epochMilliseconds / 1_000),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.mapError((cause) => new AgentActivityRowPrunePersistenceError({ cause })),
      Effect.withSpan("relay.agent_activity_rows.prune"),
    ),

    listForUser: Effect.fn("relay.agent_activity_rows.list_for_user")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment())
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => Option.toArray(decodeRelayAgentActivityState(row.stateJson))),
          ),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUserThread: Effect.fn("relay.agent_activity_rows.get_for_user_thread")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment(input.threadId))
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) => {
            for (const row of rows) {
              const decoded = decodeRelayAgentActivityState(row.stateJson);
              if (Option.isSome(decoded)) {
                return decoded.value;
              }
            }
            return null;
          }),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getQueuedAttentionAlerts: Effect.fn("relay.agent_activity_rows.get_queued_attention_alerts")(
      function* (input) {
        return yield* db
          .select({
            alerts: sql<unknown>`${relayAgentActivityRows.stateJson} -> '_queuedAttentionAlerts'`,
          })
          .from(relayAgentActivityRows)
          .where(
            and(
              eq(relayAgentActivityRows.environmentId, input.environmentId),
              eq(relayAgentActivityRows.environmentPublicKey, input.environmentPublicKey),
              eq(relayAgentActivityRows.threadId, input.threadId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.map((rows) => {
              const raw = rows[0]?.alerts;
              if (raw == null) return {} as QueuedAttentionAlertsByRecipient;
              return Option.getOrElse(
                decodeQueuedAttentionAlerts(raw),
                (): QueuedAttentionAlertsByRecipient => ({}),
              );
            }),
            Effect.mapError(
              (cause) =>
                new AgentActivityRowListPersistenceError({
                  userId: `${input.environmentId}:${input.threadId}`,
                  cause,
                }),
            ),
          );
      },
    ),

    recordQueuedAttentionAlerts: Effect.fn(
      "relay.agent_activity_rows.record_queued_attention_alerts",
    )(function* (input) {
      if (Object.keys(input.alerts).length === 0) return;
      const alertsJson = yield* encodeQueuedAttentionAlertsJson(input.alerts).pipe(
        Effect.mapError(
          (cause) =>
            new AgentActivityRowUpsertPersistenceError({
              environmentId: input.environmentId,
              threadId: input.threadId,
              cause,
            }),
        ),
      );
      // Guard on phase + updatedAt so late acks never undo phase-exit cleanup, merge per-recipient
      // request IDs atomically across concurrent publishes, and cap stored recipients per row.
      yield* db
        .update(relayAgentActivityRows)
        .set({
          stateJson: sql`jsonb_set(
            ${relayAgentActivityRows.stateJson},
            '{_queuedAttentionAlerts}'::text[],
            COALESCE(
              (
                SELECT jsonb_object_agg(k, v)
                FROM (
                  SELECT
                    k,
                    CASE
                      WHEN inc.v IS NULL THEN cur.v
                      WHEN cur.v IS NOT NULL AND cur.v ->> 'episodeKey' = inc.v ->> 'episodeKey' THEN
                        jsonb_build_object(
                          'episodeKey', inc.v ->> 'episodeKey',
                          'waitingRequestIds', COALESCE(
                            (
                              SELECT jsonb_agg(id)
                              FROM (
                                SELECT id
                                FROM (
                                  SELECT id, min(ord) AS first_ord
                                  FROM (
                                    SELECT val AS id, ord
                                    FROM jsonb_array_elements_text(COALESCE(cur.v -> 'waitingRequestIds', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord)
                                    UNION ALL
                                    SELECT val AS id, ord + 1000000
                                    FROM jsonb_array_elements_text(COALESCE(inc.v -> 'waitingRequestIds', '[]'::jsonb)) WITH ORDINALITY AS t(val, ord)
                                  ) combined
                                  GROUP BY id
                                  ORDER BY first_ord DESC
                                  LIMIT ${sql.raw(String(MAX_RECORDED_WAITING_IDS))}
                                ) latest
                                ORDER BY first_ord ASC
                              ) capped_ids
                            ),
                            '[]'::jsonb
                          )
                        )
                      ELSE inc.v
                    END AS v,
                    CASE WHEN inc.v IS NOT NULL THEN 1 ELSE 0 END AS is_incoming
                  FROM jsonb_each(COALESCE(${relayAgentActivityRows.stateJson} -> '_queuedAttentionAlerts', '{}'::jsonb)) AS cur(k, v)
                  FULL OUTER JOIN jsonb_each(${alertsJson}::jsonb) AS inc(k, v) USING (k)
                  ORDER BY is_incoming DESC, k ASC
                  LIMIT ${sql.raw(String(MAX_RECORDED_ATTENTION_RECIPIENTS))}
                ) merged
              ),
              '{}'::jsonb
            ),
            true
          )`,
        })
        .where(
          and(
            eq(relayAgentActivityRows.environmentId, input.environmentId),
            eq(relayAgentActivityRows.environmentPublicKey, input.environmentPublicKey),
            eq(relayAgentActivityRows.threadId, input.threadId),
            eq(relayAgentActivityRows.updatedAt, input.expectedUpdatedAt),
            sql`${relayAgentActivityRows.stateJson} ->> 'phase' = ${input.expectedPhase}`,
            sql`${relayAgentActivityRows.stateJson} ->> 'phase' IN ('waiting_for_approval', 'waiting_for_input')`,
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentActivityRowUpsertPersistenceError({
                environmentId: input.environmentId,
                threadId: input.threadId,
                cause,
              }),
          ),
        );
    }),
  });
});

export const layer = Layer.effect(AgentActivityRows, make);
