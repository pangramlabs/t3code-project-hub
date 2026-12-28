import type { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  evaluateAttentionSuppression,
  type ProjectHubSlackReauthReason,
  type ProjectOutboxMessage,
} from "@t3tools/contracts/projectHub";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { CLOUD_LINK_REVOKED, readRelayConnection } from "../../cloud/config.ts";
import * as StateOwnership from "../../environment/StateOwnership.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProjectHubConfigService from "../ProjectHubConfigService.ts";
import * as ProjectHubDb from "../ProjectHubDb.ts";
import * as ProjectOutboxService from "../ProjectOutboxService.ts";
import { encodeJson, isoFromEpochMs, nowEpochMs, nowIso } from "../projectHubUtils.ts";
import {
  appendLinkedTaskId,
  formatSlackOutboxAnswerActorLabel,
  isSlackInteractiveOutboxFenced,
  parseLinkedTaskIds,
  renderSlackOutboxCard,
  type SlackArtifactLinkInfo,
  type SlackOutboxCardState,
  type StoredSlackActionHandles,
} from "./SlackBlocks.ts";
import * as SlackClient from "./SlackClient.ts";
import { sanitizeSlackPersonaEmoji, sanitizeSlackPersonaName } from "./SlackRouting.ts";

export const SLACK_BOT_TOKEN_SECRET_NAME = "project-hub-slack-bot-token";
const RECONCILE_INTERVAL_MS = 30_000;
const MESSAGE_RETENTION_DAYS = 90;
const OUTBOX_RECOVERY_WINDOW_HOURS = 24;
const DEFINITIVE_CHAT_UPDATE_ERRORS = new Set([
  "message_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
]);

interface WorkspaceRow {
  readonly team_id: string;
  readonly bot_user_id: string;
  readonly enabled: number;
  readonly transport_mode: string;
  readonly reauth_reason: string | null;
  readonly granted_scopes_json: string | null;
}

const parseGrantedScopeSet = (raw: string | null | undefined): ReadonlySet<string> | null => {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const scopes = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.trim().length > 0) {
        scopes.add(item.trim());
      }
    }
    return scopes;
  } catch {
    return null;
  }
};

const normalizeRelayReauthReason = (
  raw: string | null | undefined,
): ProjectHubSlackReauthReason => {
  if (raw === "relay_unlinked") return "relay_unlinked";
  if (raw === "app_uninstalled") return "app_uninstalled";
  return "tokens_revoked";
};

interface InboundMessageKey {
  readonly team_id: string;
  readonly channel_id: string;
  readonly ts: string;
}

interface OutboundDestinationRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly thread_ts: string;
}

const parseTaskOriginThread = (raw: string | null | undefined): OutboundDestinationRow | null => {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const teamId = typeof rec.teamId === "string" ? rec.teamId.trim() : "";
    const channelId = typeof rec.channelId === "string" ? rec.channelId.trim() : "";
    const threadTs = typeof rec.threadTs === "string" ? rec.threadTs.trim() : "";
    if (teamId.length === 0 || channelId.length === 0 || threadTs.length === 0) return null;
    return { team_id: teamId, channel_id: channelId, thread_ts: threadTs };
  } catch {
    return null;
  }
};

interface SlackHubMirrorRow {
  readonly hub_enabled: number;
  readonly slack_enabled: number;
  readonly home_channel_id: string | null;
  readonly mirror_outbox_mode: string;
  readonly persona_name: string | null;
  readonly persona_emoji: string | null;
}

interface OutboxSlackStateRow {
  readonly slack_reply_eligible: number;
  readonly slack_delivery_status: string;
  readonly slack_sent_ts: string | null;
}

interface PendingOutboxRecoveryRow {
  readonly id: string;
  readonly project_id: string;
  readonly level: ProjectOutboxMessage["level"];
  readonly title: string;
  readonly body: string;
  readonly source_run_id: string | null;
  readonly reply_to_inbox_event_id: string | null;
  readonly answer_revision: number | null;
}

interface MirroredOutboxMessageRow {
  readonly team_id: string;
  readonly channel_id: string;
  readonly ts: string;
  readonly outbox_revision: number | null;
  readonly delivery_state: string;
}

export interface SlackBoundThreadNotification {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly projectId: ProjectId;
}

export type SlackOutboundDeliveryOutcome =
  | {
      readonly delivered: true;
      readonly channelId: string;
      readonly threadTs: string;
      readonly ts: string;
    }
  | {
      readonly delivered: false;
      readonly reason:
        | "copied_state"
        | "policy_denied"
        | "workspace_disabled"
        | "missing_token"
        | "silent"
        | "not_slack_eligible"
        | "skipped"
        | "hub_disabled"
        | "already_sent"
        | "reply_target_not_found"
        | "no_slack_origin"
        | "multi_destination_refused"
        | "no_correlation"
        | "quiet_hours_suppressed"
        | "team_mismatch"
        | "send_failed";
    };

export type SlackOutboxSyncOutcome =
  | { readonly updated: true; readonly updatedCount: number }
  | {
      readonly updated: false;
      readonly reason:
        | "copied_state"
        | "policy_denied"
        | "workspace_disabled"
        | "missing_token"
        | "hub_disabled"
        | "not_mirrored"
        | "not_found"
        | "still_open"
        | "already_synced"
        | "update_failed";
    };

type ResolvedOutboundDestination =
  | {
      readonly kind: "thread";
      readonly teamId: string;
      readonly channelId: string;
      readonly threadTs: string;
    }
  | {
      readonly kind: "home_channel";
      readonly teamId: string;
      readonly channelId: string;
    }
  | { readonly kind: "deferred"; readonly reason: "quiet_hours_suppressed" }
  | {
      readonly kind: "none";
      readonly reason:
        | "reply_target_not_found"
        | "no_slack_origin"
        | "multi_destination_refused"
        | "no_correlation";
    };

export class SlackOutboundMirror extends Context.Service<
  SlackOutboundMirror,
  {
    readonly start: () => Effect.Effect<void>;
    readonly registerBoundThreadListener: (
      listener: (binding: SlackBoundThreadNotification) => void,
    ) => Effect.Effect<() => void>;
    readonly onInboundAccepted: (input: {
      readonly teamId: string;
      readonly channelId: string;
      readonly ts: string;
    }) => Effect.Effect<void>;
    readonly onCoordinatorRunSettled: (input: {
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly status: "completed" | "failed" | "cancelled" | "interrupted";
    }) => Effect.Effect<void>;
    readonly onInboxEventsFailed: (input: {
      readonly projectId: ProjectId;
      readonly inboxEventIds: ReadonlyArray<string>;
    }) => Effect.Effect<void>;
    readonly recordTaskCreatedDuringRun: (input: {
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly taskId: string;
    }) => Effect.Effect<void>;
    readonly deliverOutboxMessage: (
      message: Pick<
        ProjectOutboxMessage,
        | "id"
        | "projectId"
        | "level"
        | "title"
        | "body"
        | "sourceRunId"
        | "replyToInboxEventId"
        | "answerRevision"
      >,
    ) => Effect.Effect<SlackOutboundDeliveryOutcome>;
    readonly syncOutboxMessageState: (input: {
      readonly projectId: ProjectId;
      readonly outboxId: string;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<SlackOutboxSyncOutcome>;
    readonly reconcileNow: () => Effect.Effect<void>;
  }
>()("t3/projectHub/slack/SlackOutboundMirror") {}

const make = Effect.gen(function* () {
  const db = yield* ProjectHubDb.ProjectHubDb;
  const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
  const outboxService = yield* ProjectOutboxService.ProjectOutboxService;
  const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const stateOwnership = yield* StateOwnership.StateOwnership;
  const slackClient = yield* SlackClient.SlackClient;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);

  const deliveryMutex = Semaphore.makeUnsafe(1);
  const reactionMutex = Semaphore.makeUnsafe(1);
  const startedRef = yield* Ref.make(false);
  const fibersRef = yield* Ref.make<ReadonlyArray<Fiber.Fiber<void, never>>>([]);
  const boundThreadListeners = new Set<(binding: SlackBoundThreadNotification) => void>();

  const registerBoundThreadListener: SlackOutboundMirror["Service"]["registerBoundThreadListener"] =
    (listener) =>
      Effect.sync(() => {
        boundThreadListeners.add(listener);
        return () => {
          boundThreadListeners.delete(listener);
        };
      });

  const persistRelayReauthRequired = Effect.fn("SlackOutboundMirror.persistRelayReauthRequired")(
    function* (teamId: string, rawReason: string | undefined) {
      const reason = normalizeRelayReauthReason(rawReason);
      const updatedAt = yield* nowIso;
      yield* db.sql`
        UPDATE hub_slack_workspace
        SET reauth_reason = ${reason}, updated_at = ${updatedAt}
        WHERE team_id = ${teamId}
          AND transport_mode = 'relay'
      `.pipe(Effect.ignore);
    },
  );

  const notifyBoundThreadListeners = (binding: SlackBoundThreadNotification): void => {
    for (const listener of boundThreadListeners) {
      try {
        listener(binding);
      } catch {
        // ignore listener errors
      }
    }
  };

  const isPolicyDenied = (): boolean =>
    Option.isSome(managedPolicyOpt) &&
    ManagedPolicy.deniedBy(managedPolicyOpt.value, "webhookTasks") !== undefined;

  const readActiveWorkspaceAndBotToken = Effect.fnUntraced(function* () {
    if (stateOwnership.copiedFrom !== null) {
      return { ok: false as const, reason: "copied_state" as const };
    }
    if (isPolicyDenied()) {
      return { ok: false as const, reason: "policy_denied" as const };
    }
    const workspaceRows = yield* db.sql<WorkspaceRow>`
      SELECT team_id, bot_user_id, enabled, transport_mode, reauth_reason, granted_scopes_json
      FROM hub_slack_workspace
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<WorkspaceRow>));
    const workspace = workspaceRows[0];
    if (workspace === undefined || workspace.enabled !== 1) {
      return { ok: false as const, reason: "workspace_disabled" as const };
    }
    if (Option.isNone(secretStoreOpt)) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    const grantedScopes = parseGrantedScopeSet(workspace.granted_scopes_json);
    if (workspace.transport_mode === "relay") {
      if (workspace.reauth_reason !== null) {
        return { ok: false as const, reason: "workspace_disabled" as const };
      }
      const [connection, revokedOpt] = yield* Effect.all([
        readRelayConnection.pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, secretStoreOpt.value),
        ),
        secretStoreOpt.value
          .get(CLOUD_LINK_REVOKED)
          .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
      ]);
      if (connection === null || Option.isSome(revokedOpt)) {
        return { ok: false as const, reason: "missing_token" as const };
      }
      return {
        ok: true as const,
        teamId: workspace.team_id,
        botUserId: workspace.bot_user_id,
        transportMode: "relay" as const,
        grantedScopes,
        botToken: {
          mode: "relay" as const,
          relayBaseUrl: connection.url,
          environmentCredential: connection.environmentCredential,
        } satisfies SlackClient.SlackApiAuth,
      };
    }
    const tokenOpt = yield* secretStoreOpt.value
      .get(SLACK_BOT_TOKEN_SECRET_NAME)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(tokenOpt)) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    const botToken = new TextDecoder().decode(tokenOpt.value).trim();
    if (botToken.length === 0) {
      return { ok: false as const, reason: "missing_token" as const };
    }
    return {
      ok: true as const,
      teamId: workspace.team_id,
      botUserId: workspace.bot_user_id,
      transportMode: "socket_mode" as const,
      grantedScopes,
      botToken: botToken as SlackClient.SlackApiAuth,
    };
  });

  // Read-only lookup: NEVER auto-publish or broaden share grants from Slack.
  const resolveArtifactLink = Effect.fnUntraced(function* (
    projectId: ProjectId,
    artifactId: string | null,
  ): Effect.fn.Return<SlackArtifactLinkInfo | null> {
    if (artifactId === null || artifactId.trim().length === 0) return null;
    const rows = yield* db.sql<{
      readonly title: string;
      readonly share_url: string | null;
      readonly access_mode: string | null;
    }>`
      SELECT
        a.title,
        s.share_url,
        s.access_mode
      FROM hub_artifacts a
      LEFT JOIN hub_artifact_shares s
        ON s.artifact_id = a.id
       AND s.project_id = a.project_id
      WHERE a.project_id = ${projectId}
        AND a.id = ${artifactId}
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly title: string;
            readonly share_url: string | null;
            readonly access_mode: string | null;
          }>,
      ),
    );
    const row = rows[0];
    if (row === undefined) return null;
    const shareUrl = row.share_url?.trim() ?? "";
    if (
      shareUrl.length > 0 &&
      row.access_mode !== null &&
      row.access_mode !== "revoked" &&
      /^https?:\/\//i.test(shareUrl)
    ) {
      return { kind: "shared", title: row.title, shareUrl };
    }
    return { kind: "unshared", title: row.title };
  });

  const loadAuthoritativeOutboxMessage = Effect.fnUntraced(function* (
    projectId: ProjectId,
    outboxId: string,
  ) {
    const page = yield* outboxService
      .listPage(projectId, { messageId: outboxId })
      .pipe(Effect.orElseSucceed(() => null));
    return page?.messages[0] ?? null;
  });

  const buildOutboxCardPayload = Effect.fnUntraced(function* (authoritative: ProjectOutboxMessage) {
    const artifactLink = yield* resolveArtifactLink(
      authoritative.projectId,
      authoritative.relatedArtifactId,
    );
    const options = authoritative.options ?? [];
    const revision = authoritative.answerRevision ?? 0;

    let cardState: SlackOutboxCardState;
    let deliveryState: "sent" | "answered" | "dismissed" = "sent";
    let storedHandlesJson: string | null = null;

    if (authoritative.status === "dismissed") {
      cardState = { kind: "dismissed" };
      deliveryState = "dismissed";
    } else if (authoritative.answer !== null && authoritative.answer !== undefined) {
      cardState = {
        kind: "answered",
        chosenLabel: authoritative.answer.label,
        actorLabel: formatSlackOutboxAnswerActorLabel(authoritative.answer.answeredBy),
      };
      deliveryState = "answered";
    } else if (options.length > 0 && isSlackInteractiveOutboxFenced(authoritative)) {
      cardState = { kind: "fenced_review" };
      deliveryState = "sent";
    } else if (options.length >= 2) {
      const optionHandles = new Map<string, string>();
      const handlesRecord: Record<string, string> = {};
      for (const option of options) {
        const bytes = yield* secureRandom.randomBytes(16);
        const handle = Hex.encode(bytes);
        optionHandles.set(option.id, handle);
        handlesRecord[handle] = option.id;
      }
      const stored: StoredSlackActionHandles = { revision, handles: handlesRecord };
      storedHandlesJson = encodeJson(stored);
      cardState = { kind: "open_options", options, optionHandles };
      deliveryState = "sent";
    } else {
      cardState = { kind: "plain" };
      deliveryState = "sent";
    }

    const rendered = renderSlackOutboxCard({
      title: authoritative.title,
      body: authoritative.body,
      cardState,
      artifactLink,
    });

    return {
      rendered,
      deliveryState,
      revision,
      storedHandlesJson,
    };
  });

  // Serialize cosmetic 👀 and terminal ✅/⚠️ transitions under one mutex so fast turns never
  // leave a stale 👀 behind, and wait until all sibling fanned-out Hubs settle on the same ts.
  const applyTerminalReactionsIfAllSettled = Effect.fnUntraced(function* (
    botToken: SlackClient.SlackApiAuth,
    activeTeamId: string,
    rows: ReadonlyArray<InboundMessageKey>,
  ) {
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.team_id !== activeTeamId) continue;
      const key = `${row.team_id}:${row.channel_id}:${row.ts}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const siblingStates = yield* db.sql<{ readonly delivery_state: string }>`
        SELECT delivery_state
        FROM hub_slack_messages
        WHERE team_id = ${row.team_id}
          AND channel_id = ${row.channel_id}
          AND ts = ${row.ts}
          AND direction = 'inbound'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly delivery_state: string }>));
      if (siblingStates.some((sibling) => sibling.delivery_state === "accepted")) {
        continue;
      }
      const terminalName: "white_check_mark" | "warning" = siblingStates.some(
        (sibling) => sibling.delivery_state === "reacted_error",
      )
        ? "warning"
        : "white_check_mark";

      let reauthTriggered = false;
      yield* slackClient
        .removeReaction({
          botToken,
          channel: row.channel_id,
          timestamp: row.ts,
          name: "eyes",
        })
        .pipe(
          Effect.catchTags({
            SlackReauthRequiredError: (error) => {
              reauthTriggered = true;
              return persistRelayReauthRequired(activeTeamId, error.reason);
            },
          }),
          Effect.ignore,
        );
      if (reauthTriggered) return;
      yield* slackClient
        .addReaction({
          botToken,
          channel: row.channel_id,
          timestamp: row.ts,
          name: terminalName,
        })
        .pipe(
          Effect.catchTags({
            SlackReauthRequiredError: (error) => {
              reauthTriggered = true;
              return persistRelayReauthRequired(activeTeamId, error.reason);
            },
          }),
          Effect.catch((error) =>
            Effect.logWarning("SlackOutboundMirror failed to add terminal reaction", {
              channelId: row.channel_id,
              reactionName: terminalName,
              error: error.message,
            }),
          ),
        );
      if (reauthTriggered) return;
    }
  });

  const onInboundAccepted: SlackOutboundMirror["Service"]["onInboundAccepted"] = Effect.fn(
    "SlackOutboundMirror.onInboundAccepted",
  )(function* (input) {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok || active.teamId !== input.teamId) return;
    yield* reactionMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<{ readonly delivery_state: string }>`
          SELECT delivery_state FROM hub_slack_messages
          WHERE team_id = ${input.teamId}
            AND channel_id = ${input.channelId}
            AND ts = ${input.ts}
            AND direction = 'inbound'
            AND delivery_state = 'accepted'
          LIMIT 1
        `.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly delivery_state: string }>),
        );
        if (rows.length === 0) return;
        yield* slackClient
          .addReaction({
            botToken: active.botToken,
            channel: input.channelId,
            timestamp: input.ts,
            name: "eyes",
          })
          .pipe(
            Effect.catchTags({
              SlackReauthRequiredError: (error) =>
                persistRelayReauthRequired(active.teamId, error.reason),
            }),
            Effect.catch((error) =>
              Effect.logWarning("SlackOutboundMirror failed to add eyes reaction", {
                channelId: input.channelId,
                error: error.message,
              }),
            ),
          );
      }),
    );
  });

  const onCoordinatorRunSettled: SlackOutboundMirror["Service"]["onCoordinatorRunSettled"] =
    Effect.fn("SlackOutboundMirror.onCoordinatorRunSettled")(function* (input) {
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) return;
      const isOk = input.status === "completed";
      const deliveryState = isOk ? "reacted_ok" : "reacted_error";
      yield* reactionMutex.withPermits(1)(
        Effect.gen(function* () {
          const rows = yield* db.sql<InboundMessageKey>`
            UPDATE hub_slack_messages
            SET delivery_state = ${deliveryState}
            WHERE project_id = ${input.projectId}
              AND direction = 'inbound'
              AND delivery_state = 'accepted'
              AND inbox_event_id IN (
                SELECT id FROM hub_inbox_events
                WHERE project_id = ${input.projectId}
                  AND coordinator_run_id = ${input.runId}
              )
            RETURNING team_id, channel_id, ts
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));
          yield* applyTerminalReactionsIfAllSettled(active.botToken, active.teamId, rows);
        }),
      );
    });

  const onInboxEventsFailed: SlackOutboundMirror["Service"]["onInboxEventsFailed"] = Effect.fn(
    "SlackOutboundMirror.onInboxEventsFailed",
  )(function* (input) {
    if (input.inboxEventIds.length === 0) return;
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;
    yield* reactionMutex.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* db.sql<InboundMessageKey>`
          UPDATE hub_slack_messages
          SET delivery_state = 'reacted_error'
          WHERE project_id = ${input.projectId}
            AND direction = 'inbound'
            AND delivery_state = 'accepted'
            AND ${db.sql.in("inbox_event_id", input.inboxEventIds)}
          RETURNING team_id, channel_id, ts
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InboundMessageKey>));
        yield* applyTerminalReactionsIfAllSettled(active.botToken, active.teamId, rows);
      }),
    );
  });

  const isHubMirrorEnabled = (hubRow: SlackHubMirrorRow): boolean =>
    hubRow.hub_enabled === 1 && hubRow.slack_enabled === 1 && hubRow.mirror_outbox_mode !== "off";

  const readSlackHubMirrorRow = Effect.fnUntraced(function* (projectId: ProjectId) {
    const rows = yield* db.sql<SlackHubMirrorRow>`
      SELECT
        p.enabled AS hub_enabled,
        h.enabled AS slack_enabled,
        h.home_channel_id,
        h.mirror_outbox_mode,
        h.persona_name,
        h.persona_emoji
      FROM hub_projects p
      INNER JOIN hub_slack_hubs h ON h.project_id = p.project_id
      WHERE p.project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SlackHubMirrorRow>));
    return rows[0];
  });

  const slackOriginJoinSql = db.sql`
    (
      (m.direction = 'inbound' AND m.inbox_event_id = e.id)
      OR (
        m.direction = 'outbound'
        AND e.source_id = m.outbox_id
        AND e.kind = 'user_message'
        AND json_extract(e.payload_json, '$.outboxAnswer.messageId') = m.outbox_id
        AND (
          json_extract(e.payload_json, '$.outboxAnswer.answerChannel') = 'slack'
          OR json_extract(e.payload_json, '$.outboxAnswer.answeredBy.method') = 'slack'
        )
      )
    )
  `;

  const listSlackDestinations = Effect.fnUntraced(function* (
    projectId: ProjectId,
    scope: { readonly inboxEventId: string } | { readonly runId: RunId },
  ): Effect.fn.Return<ReadonlyArray<OutboundDestinationRow>> {
    const scopeSql =
      "inboxEventId" in scope
        ? db.sql`e.id = ${scope.inboxEventId}`
        : db.sql`e.coordinator_run_id = ${scope.runId} AND e.status IN ('processing', 'completed')`;
    return yield* db.sql<OutboundDestinationRow>`
      SELECT DISTINCT m.team_id, m.channel_id, m.thread_ts
      FROM hub_slack_messages m
      INNER JOIN hub_inbox_events e
        ON e.project_id = m.project_id
       AND ${slackOriginJoinSql}
      WHERE m.project_id = ${projectId}
        AND ${scopeSql}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboundDestinationRow>));
  });

  const recordTaskCreatedDuringRun: SlackOutboundMirror["Service"]["recordTaskCreatedDuringRun"] =
    Effect.fn("SlackOutboundMirror.recordTaskCreatedDuringRun")(function* (input) {
      if (stateOwnership.copiedFrom !== null) return;
      const destinations = yield* listSlackDestinations(input.projectId, { runId: input.runId });
      // Preserve cross-channel leak barrier: refuse linking on multi-destination runs and mark the
      // task ambiguous so later attention alerts never fall through to the public home channel.
      if (destinations.length > 1) {
        yield* db.sql`
          UPDATE hub_tasks
          SET slack_routing_ambiguous = 1
          WHERE project_id = ${input.projectId}
            AND id = ${input.taskId}
        `.pipe(Effect.ignore);
        return;
      }
      if (destinations.length !== 1) return;
      const target = destinations[0]!;
      // Environment admins own all Hubs and rely on cross-hub private-thread task links (SlackPhase2),
      // while non-admin collaborator runs must never mutate another Hub's thread binding row.
      const restrictToProjectThread = yield* db.sql<{ readonly non_admin: number }>`
        SELECT 1 AS non_admin
        FROM hub_inbox_events e
        INNER JOIN hub_slack_messages m
          ON m.project_id = e.project_id
         AND ${slackOriginJoinSql}
        WHERE e.project_id = ${input.projectId}
          AND e.coordinator_run_id = ${input.runId}
          AND e.status IN ('processing', 'completed')
          AND NOT (
            (
              json_type(e.payload_json, '$.slack.senderScope') IS NULL
              AND json_type(e.payload_json, '$.slack.senderRole') IS NULL
            )
            OR (
              json_extract(e.payload_json, '$.slack.senderScope') IS 'environment_admin'
              AND json_extract(e.payload_json, '$.slack.senderRole') IS 'admin'
            )
          )
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => true),
      );
      const isMultiTargetOrigin = yield* db.sql<{ readonly multi_target: number }>`
        SELECT 1 AS multi_target
        FROM hub_inbox_events e
        INNER JOIN hub_slack_messages m
          ON m.project_id = e.project_id
         AND ${slackOriginJoinSql}
        WHERE e.project_id = ${input.projectId}
          AND e.coordinator_run_id = ${input.runId}
          AND e.status IN ('processing', 'completed')
          AND json_extract(e.payload_json, '$.slack.multiTarget') = 1
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => false),
      );
      const updatedAt = yield* nowIso;
      yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* db.sql<{
              readonly project_id: string;
              readonly linked_task_ids_json: string;
            }>`
              SELECT project_id, linked_task_ids_json
              FROM hub_slack_threads
              WHERE team_id = ${target.team_id}
                AND channel_id = ${target.channel_id}
                AND thread_ts = ${target.thread_ts}
              LIMIT 1
            `;
            const existing = rows[0];
            if (existing === undefined) {
              if (isMultiTargetOrigin) {
                // Intentionally unbound fresh multi-target fan-out thread: persist the exact Slack
                // origin thread on this Hub's task row without creating a default thread binding.
                const originJson = encodeJson({
                  teamId: target.team_id,
                  channelId: target.channel_id,
                  threadTs: target.thread_ts,
                });
                yield* db.sql`
                  UPDATE hub_tasks
                  SET slack_origin_thread_json = ${originJson}
                  WHERE project_id = ${input.projectId}
                    AND id = ${input.taskId}
                `;
              } else {
                // Missing/orphaned thread binding on a single-target run stays fail-closed.
                yield* db.sql`
                  UPDATE hub_tasks
                  SET slack_routing_ambiguous = 1
                  WHERE project_id = ${input.projectId}
                    AND id = ${input.taskId}
                `;
              }
              return;
            }
            if (restrictToProjectThread && existing.project_id !== input.projectId) {
              yield* db.sql`
                UPDATE hub_tasks
                SET slack_routing_ambiguous = 1
                WHERE project_id = ${input.projectId}
                  AND id = ${input.taskId}
              `;
              return;
            }
            const nextIds = appendLinkedTaskId(
              parseLinkedTaskIds(existing.linked_task_ids_json),
              input.taskId,
            );
            yield* db.sql`
              UPDATE hub_slack_threads
              SET linked_task_ids_json = ${encodeJson(nextIds)}, updated_at = ${updatedAt}
              WHERE team_id = ${target.team_id}
                AND channel_id = ${target.channel_id}
                AND thread_ts = ${target.thread_ts}
            `;
          }),
        )
        .pipe(Effect.ignore);
    });

  const markOutboxDeliveryStatus = Effect.fnUntraced(function* (
    outboxId: string,
    fromStatus: "pending" | "sending",
    toStatus: "pending" | "sent" | "failed" | "skipped",
    sentTs?: string | null,
  ) {
    if (sentTs !== undefined) {
      yield* db.sql`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = ${toStatus}, slack_sent_ts = ${sentTs}
        WHERE id = ${outboxId}
          AND slack_delivery_status = ${fromStatus}
      `.pipe(Effect.ignore);
    } else {
      yield* db.sql`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = ${toStatus}
        WHERE id = ${outboxId}
          AND slack_delivery_status = ${fromStatus}
      `.pipe(Effect.ignore);
    }
  });

  const resolveOutboundDestination = Effect.fnUntraced(function* (input: {
    readonly activeTeamId: string;
    readonly authoritative: ProjectOutboxMessage;
    readonly hubRow: SlackHubMirrorRow;
  }): Effect.fn.Return<ResolvedOutboundDestination> {
    const { activeTeamId, authoritative, hubRow } = input;
    const replyToInboxEventId = authoritative.replyToInboxEventId ?? null;

    // Priority 1: Explicit replyToInboxEventId.
    if (replyToInboxEventId !== null && replyToInboxEventId.trim().length > 0) {
      const matched = yield* listSlackDestinations(authoritative.projectId, {
        inboxEventId: replyToInboxEventId,
      });
      if (matched.length === 0) {
        return { kind: "none", reason: "reply_target_not_found" };
      }
      if (matched.length > 1) {
        return { kind: "none", reason: "multi_destination_refused" };
      }
      const dest = matched[0]!;
      return {
        kind: "thread",
        teamId: dest.team_id,
        channelId: dest.channel_id,
        threadTs: dest.thread_ts,
      };
    }

    // Priority 2: Same-run sourceRunId correlation (strictly single-destination).
    let sawSourceRunWithNoSlackOrigin = false;
    let runDest: OutboundDestinationRow | null = null;
    if (authoritative.sourceRunId !== null) {
      const destinations = yield* listSlackDestinations(authoritative.projectId, {
        runId: authoritative.sourceRunId,
      });
      if (destinations.length > 1) {
        yield* Effect.logWarning(
          "SlackOutboundMirror refused auto-correlation for multi-destination coalesced run; explicit replyToInboxEventId is required",
          {
            projectId: authoritative.projectId,
            outboxId: authoritative.id,
            sourceRunId: authoritative.sourceRunId,
            destinationCount: destinations.length,
          },
        );
        return { kind: "none", reason: "multi_destination_refused" };
      }
      if (destinations.length === 1) {
        runDest = destinations[0]!;
      } else {
        sawSourceRunWithNoSlackOrigin = true;
      }
    }

    // Priority 3: Async relatedTaskId follow-up via hub_slack_threads.linked_task_ids_json
    // or per-task hub_tasks.slack_origin_thread_json (for unbound multi-target fan-out threads).
    let taskDest: OutboundDestinationRow | null = null;
    const relatedTaskId = authoritative.relatedTaskId?.trim() ?? "";
    if (relatedTaskId.length > 0) {
      const taskRoutingRows = yield* db.sql<{
        readonly slack_routing_ambiguous: number;
        readonly slack_origin_thread_json: string | null;
      }>`
        SELECT slack_routing_ambiguous, slack_origin_thread_json FROM hub_tasks
        WHERE project_id = ${authoritative.projectId} AND id = ${relatedTaskId}
        LIMIT 1
      `.pipe(
        Effect.orElseSucceed(
          () =>
            [] as ReadonlyArray<{
              readonly slack_routing_ambiguous: number;
              readonly slack_origin_thread_json: string | null;
            }>,
        ),
      );
      if (taskRoutingRows[0]?.slack_routing_ambiguous === 1) {
        return { kind: "none", reason: "multi_destination_refused" };
      }
      const linkedThreads =
        taskRoutingRows.length === 0
          ? []
          : yield* db.sql<OutboundDestinationRow>`
              SELECT t.team_id, t.channel_id, t.thread_ts
              FROM hub_slack_threads t
              WHERE EXISTS (
                SELECT 1 FROM json_each(t.linked_task_ids_json)
                WHERE value = ${relatedTaskId}
              )
            `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboundDestinationRow>));
      const directOrigin = parseTaskOriginThread(taskRoutingRows[0]?.slack_origin_thread_json);
      const uniqueTaskDests = new Map<string, OutboundDestinationRow>();
      for (const row of linkedThreads) {
        uniqueTaskDests.set(`${row.team_id}:${row.channel_id}:${row.thread_ts}`, row);
      }
      if (directOrigin !== null) {
        uniqueTaskDests.set(
          `${directOrigin.team_id}:${directOrigin.channel_id}:${directOrigin.thread_ts}`,
          directOrigin,
        );
      }
      if (uniqueTaskDests.size > 1) {
        return { kind: "none", reason: "multi_destination_refused" };
      }
      taskDest = [...uniqueTaskDests.values()][0] ?? null;
      if (
        runDest !== null &&
        taskDest !== null &&
        (runDest.team_id !== taskDest.team_id ||
          runDest.channel_id !== taskDest.channel_id ||
          runDest.thread_ts !== taskDest.thread_ts)
      ) {
        yield* Effect.logWarning(
          "SlackOutboundMirror refused conflicting sourceRunId and relatedTaskId destinations",
          {
            projectId: authoritative.projectId,
            outboxId: authoritative.id,
          },
        );
        return { kind: "none", reason: "multi_destination_refused" };
      }
    }
    const threadDest = runDest ?? taskDest;
    if (threadDest !== null) {
      return {
        kind: "thread",
        teamId: threadDest.team_id,
        channelId: threadDest.channel_id,
        threadTs: threadDest.thread_ts,
      };
    }

    // Priority 4: Proactive Hub home channel alert (attention/urgent, respecting Quiet Hours).
    const homeChannelId = hubRow.home_channel_id?.trim() ?? "";
    if (
      hubRow.mirror_outbox_mode === "attention" &&
      homeChannelId.length > 0 &&
      (authoritative.level === "attention" || authoritative.level === "urgent") &&
      authoritative.status !== "suppressed" &&
      authoritative.status !== "dismissed"
    ) {
      if (authoritative.level === "attention") {
        const hubConfig = yield* configService
          .get(authoritative.projectId)
          .pipe(Effect.orElseSucceed(() => null));
        const policy =
          hubConfig?.attentionPolicy ?? ProjectHubConfigService.DEFAULT_ATTENTION_POLICY;
        const suppression = evaluateAttentionSuppression(yield* nowEpochMs, policy);
        if (suppression.suppressed || authoritative.status === "pending") {
          return { kind: "deferred", reason: "quiet_hours_suppressed" };
        }
      }
      return {
        kind: "home_channel",
        teamId: activeTeamId,
        channelId: homeChannelId,
      };
    }

    return {
      kind: "none",
      reason: sawSourceRunWithNoSlackOrigin ? "no_slack_origin" : "no_correlation",
    };
  });

  const deliverOutboxMessageInternal = Effect.fn("SlackOutboundMirror.deliverOutboxMessage")(
    function* (
      message: Pick<
        ProjectOutboxMessage,
        | "id"
        | "projectId"
        | "level"
        | "title"
        | "body"
        | "sourceRunId"
        | "replyToInboxEventId"
        | "answerRevision"
      >,
    ): Effect.fn.Return<SlackOutboundDeliveryOutcome> {
      if (message.level === "silent") {
        return { delivered: false, reason: "silent" };
      }
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) {
        return { delivered: false, reason: active.reason };
      }

      const outboxStateRows = yield* db.sql<OutboxSlackStateRow>`
        SELECT slack_reply_eligible, slack_delivery_status, slack_sent_ts
        FROM hub_outbox_messages
        WHERE id = ${message.id}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OutboxSlackStateRow>));
      const outboxState = outboxStateRows[0];
      if (outboxState === undefined || outboxState.slack_reply_eligible !== 1) {
        return { delivered: false, reason: "not_slack_eligible" };
      }
      if (outboxState.slack_delivery_status === "sent") {
        return { delivered: false, reason: "already_sent" };
      }
      if (
        outboxState.slack_delivery_status === "sending" ||
        outboxState.slack_delivery_status === "failed"
      ) {
        return { delivered: false, reason: "send_failed" };
      }
      if (outboxState.slack_delivery_status === "skipped") {
        return { delivered: false, reason: "skipped" };
      }

      const hubRow = yield* readSlackHubMirrorRow(message.projectId);
      if (hubRow === undefined || !isHubMirrorEnabled(hubRow)) {
        if (hubRow !== undefined && hubRow.hub_enabled !== 1) {
          yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        }
        return { delivered: false, reason: "hub_disabled" };
      }

      const alreadySent = yield* db.sql<{ readonly ts: string }>`
        SELECT ts FROM hub_slack_messages
        WHERE outbox_id = ${message.id}
          AND direction = 'outbound'
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly ts: string }>));
      if (alreadySent[0] !== undefined) {
        yield* markOutboxDeliveryStatus(message.id, "pending", "sent", alreadySent[0].ts);
        return { delivered: false, reason: "already_sent" };
      }

      const authoritative = yield* loadAuthoritativeOutboxMessage(message.projectId, message.id);
      if (authoritative === null) {
        yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        return { delivered: false, reason: "skipped" };
      }

      const destination = yield* resolveOutboundDestination({
        activeTeamId: active.teamId,
        authoritative,
        hubRow,
      });

      if (destination.kind === "deferred") {
        return { delivered: false, reason: destination.reason };
      }
      if (destination.kind === "none") {
        yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        return { delivered: false, reason: destination.reason };
      }
      if (destination.teamId !== active.teamId) {
        yield* markOutboxDeliveryStatus(message.id, "pending", "skipped");
        return { delivered: false, reason: "team_mismatch" };
      }

      // Atomically claim 'pending' -> 'sending' BEFORE sending over the network so crashes or
      // post-send receipt failures never cause recovery to duplicate the Slack post.
      const claimed = yield* db.sql<{ readonly id: string }>`
        UPDATE hub_outbox_messages
        SET slack_delivery_status = 'sending'
        WHERE id = ${message.id}
          AND slack_reply_eligible = 1
          AND slack_delivery_status = 'pending'
        RETURNING id
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly id: string }>));
      if (claimed.length === 0) {
        return { delivered: false, reason: "already_sent" };
      }

      const card = yield* buildOutboxCardPayload(authoritative);
      const allowCustomPersona =
        active.transportMode === "socket_mode" ||
        active.grantedScopes?.has("chat:write.customize") === true;
      const personaUsername = allowCustomPersona
        ? sanitizeSlackPersonaName(hubRow.persona_name)
        : null;
      const personaIconEmoji = allowCustomPersona
        ? sanitizeSlackPersonaEmoji(hubRow.persona_emoji)
        : null;
      const hasPersonaFields = personaUsername !== null || personaIconEmoji !== null;
      const basePostInput = {
        botToken: active.botToken,
        channel: destination.channelId,
        ...(destination.kind === "thread" ? { threadTs: destination.threadTs } : {}),
        text: card.rendered.text,
        blocks: card.rendered.blocks,
        unfurlLinks: false,
        unfurlMedia: false,
      };
      let posted = yield* slackClient
        .chatPostMessage({
          ...basePostInput,
          ...(personaUsername !== null ? { username: personaUsername } : {}),
          ...(personaIconEmoji !== null ? { iconEmoji: personaIconEmoji } : {}),
        })
        .pipe(
          Effect.map((receipt) => ({ ok: true as const, receipt })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );

      // Existing BYO Socket Mode apps may lack chat:write.customize; retry once without persona fields.
      if (
        !posted.ok &&
        hasPersonaFields &&
        !SlackClient.isSlackReauthRequiredError(posted.error) &&
        posted.error.slackError === "missing_scope"
      ) {
        yield* Effect.logWarning(
          "SlackOutboundMirror chat.postMessage returned missing_scope with custom persona; retrying without username/icon_emoji",
          {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: destination.channelId,
          },
        );
        posted = yield* slackClient.chatPostMessage(basePostInput).pipe(
          Effect.map((receipt) => ({ ok: true as const, receipt })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );
      }

      if (!posted.ok) {
        if (SlackClient.isSlackReauthRequiredError(posted.error)) {
          yield* persistRelayReauthRequired(active.teamId, posted.error.reason);
          yield* markOutboxDeliveryStatus(message.id, "sending", "failed");
          return { delivered: false, reason: "send_failed" };
        }
        const retryable = posted.error.status === 429 || posted.error.slackError === "ratelimited";
        yield* markOutboxDeliveryStatus(message.id, "sending", retryable ? "pending" : "failed");
        yield* Effect.logWarning(
          retryable
            ? "SlackOutboundMirror rate-limited; will retry reply"
            : "SlackOutboundMirror post failed; suppressing automatic retry to prevent duplicate Slack post",
          {
            projectId: message.projectId,
            outboxId: message.id,
            channelId: destination.channelId,
            error: posted.error.message,
          },
        );
        return { delivered: false, reason: "send_failed" };
      }

      const createdAt = yield* nowIso;
      const effectiveThreadTs =
        destination.kind === "thread" ? destination.threadTs : posted.receipt.ts;
      const replyToInboxEventId = authoritative.replyToInboxEventId ?? null;

      yield* markOutboxDeliveryStatus(message.id, "sending", "sent", posted.receipt.ts);

      // For proactive home-channel alerts, bind the posted Slack thread so in-thread replies
      // route back to this Hub (including tag-free follow-ups).
      if (destination.kind === "home_channel") {
        const initialTaskIds =
          authoritative.relatedTaskId !== null && authoritative.relatedTaskId.trim().length > 0
            ? [authoritative.relatedTaskId.trim()]
            : [];
        yield* db.sql`
          INSERT INTO hub_slack_threads (
            team_id,
            channel_id,
            thread_ts,
            project_id,
            initiator_user_id,
            linked_task_ids_json,
            updated_at
          ) VALUES (
            ${destination.teamId},
            ${posted.receipt.channel},
            ${effectiveThreadTs},
            ${message.projectId},
            ${active.botUserId},
            ${encodeJson(initialTaskIds)},
            ${createdAt}
          )
          ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET
            updated_at = excluded.updated_at
        `.pipe(Effect.ignore);
        notifyBoundThreadListeners({
          teamId: destination.teamId,
          channelId: posted.receipt.channel,
          threadTs: effectiveThreadTs,
          projectId: message.projectId,
        });
      }

      yield* db.sql`
        INSERT OR IGNORE INTO hub_slack_messages (
          team_id,
          channel_id,
          ts,
          thread_ts,
          project_id,
          direction,
          inbox_event_id,
          outbox_id,
          outbox_revision,
          delivery_state,
          action_handles_json,
          created_at
        ) VALUES (
          ${destination.teamId},
          ${posted.receipt.channel},
          ${posted.receipt.ts},
          ${effectiveThreadTs},
          ${message.projectId},
          'outbound',
          ${replyToInboxEventId},
          ${message.id},
          ${card.revision},
          ${card.deliveryState},
          ${card.storedHandlesJson},
          ${createdAt}
        )
      `.pipe(Effect.ignore);

      return {
        delivered: true,
        channelId: posted.receipt.channel,
        threadTs: effectiveThreadTs,
        ts: posted.receipt.ts,
      };
    },
  );

  const deliverOutboxMessage: SlackOutboundMirror["Service"]["deliverOutboxMessage"] = (message) =>
    deliveryMutex.withPermits(1)(deliverOutboxMessageInternal(message));

  const syncOutboxMessageStateInternal = Effect.fn("SlackOutboundMirror.syncOutboxMessageState")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly outboxId: string;
      readonly force?: boolean | undefined;
    }): Effect.fn.Return<SlackOutboxSyncOutcome> {
      const active = yield* readActiveWorkspaceAndBotToken();
      if (!active.ok) {
        return { updated: false, reason: active.reason };
      }

      const hubRow = yield* readSlackHubMirrorRow(input.projectId);
      if (hubRow === undefined || !isHubMirrorEnabled(hubRow)) {
        return { updated: false, reason: "hub_disabled" };
      }

      const mirroredRows = yield* db.sql<MirroredOutboxMessageRow>`
        SELECT team_id, channel_id, ts, outbox_revision, delivery_state
        FROM hub_slack_messages
        WHERE project_id = ${input.projectId}
          AND outbox_id = ${input.outboxId}
          AND direction = 'outbound'
          AND team_id = ${active.teamId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<MirroredOutboxMessageRow>));
      if (mirroredRows.length === 0) {
        return { updated: false, reason: "not_mirrored" };
      }

      const authoritative = yield* loadAuthoritativeOutboxMessage(input.projectId, input.outboxId);
      if (authoritative === null) {
        return { updated: false, reason: "not_found" };
      }
      if (
        authoritative.status !== "dismissed" &&
        (authoritative.answer === null || authoritative.answer === undefined)
      ) {
        return { updated: false, reason: "still_open" };
      }

      const targetDeliveryState = authoritative.status === "dismissed" ? "dismissed" : "answered";
      const targetRevision = authoritative.answerRevision ?? 0;
      const rowsNeedingSync = mirroredRows.filter(
        (row) =>
          row.delivery_state !== "update_retired" &&
          (input.force === true ||
            row.delivery_state !== targetDeliveryState ||
            (row.outbox_revision ?? 0) !== targetRevision),
      );
      if (rowsNeedingSync.length === 0) {
        return { updated: false, reason: "already_synced" };
      }

      const card = yield* buildOutboxCardPayload(authoritative);
      let updatedCount = 0;
      let failed = false;
      for (const row of rowsNeedingSync) {
        const res = yield* slackClient
          .chatUpdate({
            botToken: active.botToken,
            channel: row.channel_id,
            ts: row.ts,
            text: card.rendered.text,
            blocks: card.rendered.blocks,
          })
          .pipe(
            Effect.as({ ok: true as const }),
            Effect.catchTags({
              SlackReauthRequiredError: (error) =>
                persistRelayReauthRequired(active.teamId, error.reason).pipe(
                  Effect.as({ ok: false as const, definitive: false, reauth: true as const }),
                ),
            }),
            Effect.catch((error) =>
              Effect.logWarning("SlackOutboundMirror failed to update Slack Outbox message", {
                projectId: input.projectId,
                outboxId: input.outboxId,
                channelId: row.channel_id,
                error: error.message,
              }).pipe(
                Effect.as({
                  ok: false as const,
                  definitive:
                    error.slackError !== undefined &&
                    DEFINITIVE_CHAT_UPDATE_ERRORS.has(error.slackError),
                  reauth: false as const,
                }),
              ),
            ),
          );
        if (!res.ok) {
          failed = true;
          if (res.reauth) break;
          if (!res.definitive) continue;
        } else {
          updatedCount += 1;
        }
        const nextDeliveryState = res.ok ? card.deliveryState : "update_retired";
        yield* db.sql`
          UPDATE hub_slack_messages
          SET
            delivery_state = ${nextDeliveryState},
            outbox_revision = ${card.revision},
            action_handles_json = NULL
          WHERE team_id = ${row.team_id}
            AND channel_id = ${row.channel_id}
            AND ts = ${row.ts}
            AND project_id = ${input.projectId}
        `.pipe(Effect.ignore);
      }

      if (updatedCount > 0) {
        return { updated: true, updatedCount };
      }
      return { updated: false, reason: failed ? "update_failed" : "already_synced" };
    },
  );

  const syncOutboxMessageState: SlackOutboundMirror["Service"]["syncOutboxMessageState"] = (
    input,
  ) => deliveryMutex.withPermits(1)(syncOutboxMessageStateInternal(input));

  const pruneOldMessages = Effect.fn("SlackOutboundMirror.pruneOldMessages")(function* () {
    const cutoff = isoFromEpochMs((yield* nowEpochMs) - MESSAGE_RETENTION_DAYS * 86_400_000);
    yield* db.sql`
      DELETE FROM hub_slack_messages
      WHERE created_at < ${cutoff}
    `.pipe(Effect.ignore);
  });

  const reconcileNow: SlackOutboundMirror["Service"]["reconcileNow"] = Effect.fn(
    "SlackOutboundMirror.reconcileNow",
  )(function* () {
    const active = yield* readActiveWorkspaceAndBotToken();
    if (!active.ok) return;

    // 1. Recover eligible Slack-correlated, linked-task, and proactive home-channel outbox messages.
    const cutoff = isoFromEpochMs((yield* nowEpochMs) - OUTBOX_RECOVERY_WINDOW_HOURS * 3_600_000);
    const pendingOutbox = yield* db.sql<PendingOutboxRecoveryRow>`
      SELECT
        o.id,
        o.project_id,
        o.level,
        o.title,
        o.body,
        o.source_run_id,
        o.reply_to_inbox_event_id,
        o.answer_revision
      FROM hub_outbox_messages o
      INNER JOIN hub_projects p ON p.project_id = o.project_id
      INNER JOIN hub_slack_hubs h ON h.project_id = o.project_id
      WHERE p.enabled = 1
        AND h.enabled = 1
        AND h.mirror_outbox_mode != 'off'
        AND o.level != 'silent'
        AND o.slack_reply_eligible = 1
        AND o.slack_delivery_status = 'pending'
        AND o.created_at >= ${cutoff}
        AND (
          EXISTS (
            SELECT 1
            FROM hub_slack_messages m
            INNER JOIN hub_inbox_events e
              ON e.project_id = m.project_id
             AND ${slackOriginJoinSql}
            WHERE m.project_id = o.project_id
              AND (
                (o.reply_to_inbox_event_id IS NOT NULL AND e.id = o.reply_to_inbox_event_id)
                OR (
                  o.reply_to_inbox_event_id IS NULL
                  AND o.source_run_id IS NOT NULL
                  AND e.coordinator_run_id = o.source_run_id
                  AND e.status IN ('processing', 'completed')
                )
              )
          )
          OR
          (o.reply_to_inbox_event_id IS NULL
            AND o.related_task_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM hub_tasks tk
              WHERE tk.project_id = o.project_id
                AND tk.id = o.related_task_id
                AND (
                  (
                    tk.slack_origin_thread_json IS NOT NULL
                    AND json_extract(tk.slack_origin_thread_json, '$.teamId') = ${active.teamId}
                  )
                  OR EXISTS (
                    SELECT 1 FROM hub_slack_threads t
                    WHERE t.team_id = ${active.teamId}
                      AND EXISTS (
                        SELECT 1 FROM json_each(t.linked_task_ids_json)
                        WHERE value = o.related_task_id
                      )
                  )
                )
            ))
          OR
          (
            o.reply_to_inbox_event_id IS NULL
            AND h.mirror_outbox_mode = 'attention'
            AND h.home_channel_id IS NOT NULL
            AND (
              o.level = 'urgent'
              OR (o.level = 'attention' AND o.status != 'pending')
            )
            AND o.status NOT IN ('suppressed', 'dismissed')
          )
        )
      ORDER BY o.created_at ASC
      LIMIT 25
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PendingOutboxRecoveryRow>));

    for (const row of pendingOutbox) {
      yield* deliverOutboxMessage({
        id: row.id,
        projectId: row.project_id as ProjectId,
        level: row.level,
        title: row.title,
        body: row.body,
        sourceRunId: row.source_run_id as RunId | null,
        replyToInboxEventId: row.reply_to_inbox_event_id,
        answerRevision: row.answer_revision ?? 0,
      });
    }

    // 2. Reverse-state recovery: sync any mirrored Slack cards whose outbox state changed.
    const staleCards = yield* db.sql<{ readonly project_id: string; readonly outbox_id: string }>`
      SELECT DISTINCT m.project_id, m.outbox_id
      FROM hub_slack_messages m
      INNER JOIN hub_outbox_messages o
        ON o.id = m.outbox_id
       AND o.project_id = m.project_id
      INNER JOIN hub_projects p ON p.project_id = m.project_id
      INNER JOIN hub_slack_hubs h ON h.project_id = m.project_id
      WHERE p.enabled = 1
        AND h.enabled = 1
        AND h.mirror_outbox_mode != 'off'
        AND m.direction = 'outbound'
        AND m.team_id = ${active.teamId}
        AND m.outbox_id IS NOT NULL
        AND m.delivery_state != 'update_retired'
        AND (
          (o.status = 'dismissed' AND m.delivery_state != 'dismissed')
          OR (
            o.status != 'dismissed'
            AND o.answered_at IS NOT NULL
            AND (
              m.delivery_state != 'answered'
              OR COALESCE(m.outbox_revision, 0) != COALESCE(o.answer_revision, 0)
            )
          )
        )
      LIMIT 25
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly project_id: string; readonly outbox_id: string }>,
      ),
    );

    for (const card of staleCards) {
      yield* syncOutboxMessageState({
        projectId: card.project_id as ProjectId,
        outboxId: card.outbox_id,
      });
    }

    yield* pruneOldMessages();
  });

  const start: SlackOutboundMirror["Service"]["start"] = Effect.fn("SlackOutboundMirror.start")(
    function* () {
      if (stateOwnership.copiedFrom !== null) return;
      const alreadyStarted = yield* Ref.getAndSet(startedRef, true);
      if (alreadyStarted) return;

      const outboxFiber = yield* Effect.forkDetach(
        Stream.runForEach(outboxService.subscribePublished, (published) =>
          published.slackReplyEligible
            ? deliverOutboxMessage(published.message).pipe(Effect.asVoid, Effect.ignore)
            : Effect.void,
        ).pipe(Effect.ignoreCause),
      );
      const stateSyncFiber = yield* Effect.forkDetach(
        Stream.runForEach(outboxService.subscribeStateChanged, (event) => {
          if (event.kind === "promoted") {
            return event.slackReplyEligible
              ? deliverOutboxMessage(event.message).pipe(Effect.asVoid, Effect.ignore)
              : Effect.void;
          }
          return syncOutboxMessageState({
            projectId: event.message.projectId,
            outboxId: event.message.id,
          }).pipe(Effect.asVoid, Effect.ignore);
        }).pipe(Effect.ignoreCause),
      );
      const reconcileFiber = yield* Effect.forkDetach(
        Effect.gen(function* () {
          yield* reconcileNow().pipe(Effect.ignore);
          while (true) {
            yield* Effect.sleep(Duration.millis(RECONCILE_INTERVAL_MS));
            yield* reconcileNow().pipe(Effect.ignore);
          }
        }).pipe(Effect.ignoreCause),
      );
      yield* Ref.set(fibersRef, [outboxFiber, stateSyncFiber, reconcileFiber]);
    },
  );

  yield* Effect.addFinalizer(() =>
    Ref.get(fibersRef).pipe(
      Effect.flatMap((fibers) =>
        Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
          discard: true,
        }),
      ),
    ),
  );

  return SlackOutboundMirror.of({
    start,
    registerBoundThreadListener,
    onInboundAccepted,
    onCoordinatorRunSettled,
    onInboxEventsFailed,
    recordTaskCreatedDuringRun,
    deliverOutboxMessage,
    syncOutboxMessageState,
    reconcileNow,
  });
});

export const layer = Layer.effect(SlackOutboundMirror, make);
