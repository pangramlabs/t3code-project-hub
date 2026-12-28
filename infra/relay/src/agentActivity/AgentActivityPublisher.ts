import {
  makeAggregateState,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "./agentActivityAggregate.ts";
import type {
  RelayAgentActivityState,
  RelayDeliveryResult,
  RelayPublishResponse,
} from "@t3tools/contracts/relay";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isTerminalPhase } from "./agentActivityPayloads.ts";

export { isExpiredAgentActivityState } from "./agentActivityPayloads.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";

/** Every owner that would receive this environment's activity is outside the relay allowlist. */
export class AgentActivityPublishUserNotAllowed extends Schema.TaggedError<AgentActivityPublishUserNotAllowed>()(
  "AgentActivityPublishUserNotAllowed",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `No owner of environment ${this.environmentId} is allowed on this relay.`;
  }
}

/** At least one linked owner's admission status could not be verified due to an upstream outage. */
export class AgentActivityPublishAdmissionUnavailable extends Schema.TaggedError<AgentActivityPublishAdmissionUnavailable>()(
  "AgentActivityPublishAdmissionUnavailable",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Could not verify relay admission for environment ${this.environmentId}.`;
  }
}

export type AgentActivityPublishError =
  | FcmDeliveries.FcmDeliveryError
  | AgentActivityRows.AgentActivityRowUpsertPersistenceError
  | AgentActivityPublishReplayed
  | AgentActivityRows.AgentActivityRowListPersistenceError
  | EnvironmentLinks.EnvironmentLinkUserListPersistenceError
  | LiveActivities.LiveActivityEnvironmentTargetListPersistenceError
  | LiveActivities.LiveActivityTargetListPersistenceError
  | ApnsDeliveries.ApnsDeliveryError;

// Per environment. Normal hosts stay under ~50 publishes a minute (p99); this sheds retry storms
// before they reach Postgres. Hosts retry rejected publishes with backoff, so state still converges.
export const AGENT_ACTIVITY_PUBLISH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

export class AgentActivityPublishRateLimiter extends Context.Service<
  AgentActivityPublishRateLimiter,
  { readonly allow: (environmentId: string) => Effect.Effect<boolean> }
>()("t3code-relay/agentActivity/AgentActivityPublisher/AgentActivityPublishRateLimiter") {}

export class AgentActivityPublishRateLimited extends Schema.TaggedError<AgentActivityPublishRateLimited>()(
  "AgentActivityPublishRateLimited",
  {},
) {
  override get message(): string {
    return "Too many agent activity publishes for this environment";
  }
}

/** The proof was already applied to the thread. */
export class AgentActivityPublishReplayed extends Schema.TaggedError<AgentActivityPublishReplayed>()(
  "AgentActivityPublishReplayed",
  { environmentId: Schema.String, threadId: Schema.String },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' replayed a publish for thread '${this.threadId}'`;
  }
}

export class AgentActivityPublisher extends Context.Service<
  AgentActivityPublisher,
  {
    readonly publish: (input: {
      /** The environment the caller's relay credential authenticated. */
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti: string;
    }) => Effect.Effect<
      RelayPublishResponse,
      | AgentActivityPublishError
      | AgentActivityPublishUserNotAllowed
      | AgentActivityPublishAdmissionUnavailable
    >;
    readonly replayForLiveActivityRegistration: (input: {
      readonly userId: string;
      readonly deviceId: string;
    }) => Effect.Effect<RelayDeliveryResult | null, AgentActivityPublishError>;
    readonly endIdleLiveActivities: Effect.Effect<
      void,
      LiveActivities.LiveActivityIdleTargetListPersistenceError
    >;
  }
>()("t3code-relay/agentActivity/AgentActivityPublisher") {}

const MAX_RECORDED_WAITING_IDS = 32;

function isAttentionPhase(phase: RelayAgentActivityState["phase"]): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function attentionEpisodeKey(state: RelayAgentActivityState): string {
  return JSON.stringify([state.phase, state.updatedAt, state.headline]);
}

function waitingChildKeys(state: RelayAgentActivityState): ReadonlyArray<string> {
  const children = state.children;
  if (children === undefined || children.waitingCount < 1) {
    return [];
  }
  const ids = children.waitingRequestIds ?? [];
  if (ids.length === 0) {
    return [`waiting:${children.waitingCount}`];
  }
  // When more workers are waiting than the bounded ID list holds, include the count so an
  // additional waiting worker sorting past the cap still triggers an alert.
  return children.waitingCount > ids.length ? [...ids, `waiting:${children.waitingCount}`] : ids;
}

function attentionRecipientKey(userId: string, deviceId: string): string {
  // Printable ASCII key: PostgreSQL JSONB rejects NUL (\u0000) with SQLSTATE 22P05.
  return `${encodeURIComponent(userId)}:${encodeURIComponent(deviceId)}`;
}

function shouldNotifyAttentionTarget(
  recorded: AgentActivityRows.QueuedAttentionAlert | undefined,
  state: RelayAgentActivityState,
): boolean {
  const episodeKey = attentionEpisodeKey(state);
  if (recorded === undefined || recorded.episodeKey !== episodeKey) {
    return true;
  }
  const seen = new Set(recorded.waitingRequestIds);
  return waitingChildKeys(state).some((key) => !seen.has(key));
}

function mergedQueuedAttentionAlert(
  recorded: AgentActivityRows.QueuedAttentionAlert | undefined,
  state: RelayAgentActivityState,
): AgentActivityRows.QueuedAttentionAlert {
  const episodeKey = attentionEpisodeKey(state);
  const previousIds = recorded?.episodeKey === episodeKey ? recorded.waitingRequestIds : [];
  const merged = [...new Set([...previousIds, ...waitingChildKeys(state)])].slice(
    -MAX_RECORDED_WAITING_IDS,
  );
  return { episodeKey, waitingRequestIds: merged };
}

const make = Effect.gen(function* () {
  const rows = yield* AgentActivityRows.AgentActivityRows;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const liveActivities = yield* LiveActivities.LiveActivities;
  const apnsDeliveries = yield* ApnsDeliveries.ApnsDeliveries;
  const fcmDeliveries = yield* FcmDeliveries.FcmDeliveries;
  const userAdmission = yield* UserAdmission.UserAdmission;

  const publishForDeliveryUser = Effect.fnUntraced(function* (input: {
    readonly deliveryUser: EnvironmentLinks.AgentAwarenessDeliveryUserRecord;
    readonly environmentId: string;
    readonly targets: ReadonlyArray<LiveActivities.TargetRow>;
    readonly state: RelayAgentActivityState | null;
    readonly queuedAttentionAlerts: AgentActivityRows.QueuedAttentionAlertsByRecipient;
    readonly newlyQueuedAttentionAlerts: Record<string, AgentActivityRows.QueuedAttentionAlert>;
    readonly nowMs: number;
  }) {
    const { targets } = input;
    // Only iOS targets with a running Live Activity read the aggregate, and few users have one,
    // so skip the per-user activity query otherwise.
    const liveActivityAggregate =
      input.deliveryUser.liveActivitiesEnabled &&
      targets.some((target) => target.platform !== "android" && target.activity_push_token)
        ? makeAggregateState({
            activeStates: yield* rows.listForUser({ userId: input.deliveryUser.userId }),
            terminalState: input.state && isTerminalPhase(input.state) ? input.state : null,
            nowMs: input.nowMs,
          })
        : null;
    const isAttentionState = input.state !== null && isAttentionPhase(input.state.phase);
    return yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* (target) {
        if (target.platform === "android") {
          return yield* fcmDeliveries.enqueue({ target, state: input.state });
        }
        const recipientKey = attentionRecipientKey(input.deliveryUser.userId, target.device_id);
        const allowNotification =
          input.deliveryUser.notificationsEnabled &&
          (!isAttentionState ||
            shouldNotifyAttentionTarget(input.queuedAttentionAlerts[recipientKey], input.state!));
        const delivery = yield* apnsDeliveries.sendForTarget({
          target,
          aggregate: liveActivityAggregate,
          state: allowNotification ? input.state : null,
          sourceEnvironmentId: input.environmentId,
          nowMs: input.nowMs,
        });
        if (
          isAttentionState &&
          delivery?.kind === "push_notification" &&
          delivery.ok &&
          delivery.queued === true
        ) {
          input.newlyQueuedAttentionAlerts[recipientKey] = mergedQueuedAttentionAlert(
            input.queuedAttentionAlerts[recipientKey],
            input.state!,
          );
        }
        return delivery;
      }),
      { concurrency: 4 },
    );
  });

  return AgentActivityPublisher.of({
    replayForLiveActivityRegistration: Effect.fn(
      "relay.agent_activity_publisher.replay_for_live_activity_registration",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.mobile.device_id": input.deviceId,
        "relay.operation": "replayForLiveActivityRegistration",
      });
      const { activeStates, targets } = yield* Effect.all(
        {
          activeStates: rows.listForUser({ userId: input.userId }),
          targets: liveActivities.listTargets({ userId: input.userId }),
        },
        { concurrency: 2 },
      );
      const target = targets.find((row) => row.device_id === input.deviceId) ?? null;
      if (target === null) {
        return null;
      }
      if (target.platform === "android") {
        return yield* fcmDeliveries.enqueue({ target, state: null, replay: true });
      }
      const now = yield* DateTime.now;
      const aggregate = makeAggregateState({
        activeStates,
        terminalState: null,
        nowMs: now.epochMilliseconds,
      });
      return yield* apnsDeliveries.sendForTarget({
        target,
        aggregate,
        nowMs: now.epochMilliseconds,
        replay: true,
      });
    }),
    // An idle card receives no more publishes to clear its expired finished rows.
    endIdleLiveActivities: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const idleTargets = yield* liveActivities.listIdleArmedTargets({
        deliveredBefore: DateTime.formatIso(
          DateTime.subtract(now, { milliseconds: TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS }),
        ),
      });
      yield* Effect.annotateCurrentSpan({ "relay.live_activities.idle_count": idleTargets.length });
      yield* Effect.forEach(
        Object.entries(Arr.groupBy(idleTargets, (target) => target.user_id)),
        ([userId, candidates]) =>
          Effect.gen(function* () {
            const activeStates = yield* rows.listForUser({ userId });
            const aggregate = makeAggregateState({
              activeStates,
              terminalState: null,
              nowMs: now.epochMilliseconds,
            });
            if (aggregate !== null) return;
            const targets = yield* liveActivities.listTargets({ userId });
            const idleDeviceIds = new Set(candidates.map((target) => target.device_id));
            yield* Effect.forEach(
              targets.filter((target) => idleDeviceIds.has(target.device_id)),
              (target) =>
                apnsDeliveries
                  .sendForTarget({
                    target,
                    aggregate: null,
                    nowMs: now.epochMilliseconds,
                    replay: true,
                  })
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Failed to end idle Live Activity", {
                        deviceId: target.device_id,
                        error,
                      }),
                    ),
                  ),
              { discard: true },
            );
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to list idle Live Activity content or targets", {
                userId,
                error,
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    }).pipe(Effect.withSpan("relay.agent_activity_publisher.end_idle_live_activities")),
    publish: Effect.fn("relay.agent_activity_publisher.publish")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
        "relay.agent_activity.phase": input.state?.phase ?? "deleted",
      });
      const linkedUsers = yield* links.listDeliveryUsersForEnvironment({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
      });
      const admissionDecisions = yield* userAdmission.checkMany(
        linkedUsers.map((deliveryUser) => deliveryUser.userId),
      );
      if (
        linkedUsers.some(
          (deliveryUser) => admissionDecisions.get(deliveryUser.userId) === "unavailable",
        )
      ) {
        return yield* new AgentActivityPublishAdmissionUnavailable({
          environmentId: input.environmentId,
        });
      }
      const deliveryUsers = linkedUsers.filter(
        (deliveryUser) => admissionDecisions.get(deliveryUser.userId) === "allowed",
      );
      if (linkedUsers.length > 0 && deliveryUsers.length === 0) {
        return yield* new AgentActivityPublishUserNotAllowed({
          environmentId: input.environmentId,
        });
      }
      // Retain terminal rows until cron pruning so completed threads remain visible alongside active ones.
      const applied = yield* rows.write(input);
      if (!applied) {
        return yield* new AgentActivityPublishReplayed({
          environmentId: input.environmentId,
          threadId: input.threadId,
        });
      }

      // Deduplicate notification-only attention pushes against alerts that were actually queued,
      // so transient queue failures retry cleanly while unchanged child refreshes stay silent.
      const attentionState =
        input.state !== null &&
        (input.state.phase === "waiting_for_approval" || input.state.phase === "waiting_for_input")
          ? { phase: input.state.phase, updatedAt: input.state.updatedAt }
          : null;
      const queuedAttentionAlerts =
        attentionState !== null && deliveryUsers.length > 0
          ? yield* rows.getQueuedAttentionAlerts({
              environmentId: input.environmentId,
              environmentPublicKey: input.environmentPublicKey,
              threadId: input.threadId,
            })
          : {};
      const newlyQueuedAttentionAlerts: Record<string, AgentActivityRows.QueuedAttentionAlert> = {};
      const persistQueuedAlerts = Effect.suspend(() =>
        attentionState === null || Object.keys(newlyQueuedAttentionAlerts).length === 0
          ? Effect.void
          : rows
              .recordQueuedAttentionAlerts({
                environmentId: input.environmentId,
                environmentPublicKey: input.environmentPublicKey,
                threadId: input.threadId,
                expectedPhase: attentionState.phase,
                expectedUpdatedAt: attentionState.updatedAt,
                alerts: newlyQueuedAttentionAlerts,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Failed to record queued attention alerts", {
                    environmentId: input.environmentId,
                    threadId: input.threadId,
                    error,
                  }),
                ),
              ),
      );

      const allowedUserIds = new Set(deliveryUsers.map((deliveryUser) => deliveryUser.userId));
      const deliveryTargets = (yield* liveActivities.listDeliveryTargetsForEnvironment({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
      })).filter(({ deliveryUser }) => allowedUserIds.has(deliveryUser.userId));
      const now = yield* DateTime.now;
      const deliveriesByUser = yield* Effect.forEach(
        deliveryTargets,
        ({ deliveryUser, targets }) =>
          publishForDeliveryUser({
            deliveryUser,
            environmentId: input.environmentId,
            targets,
            state: input.state,
            queuedAttentionAlerts,
            newlyQueuedAttentionAlerts,
            nowMs: now.epochMilliseconds,
          }),
        { concurrency: 4 },
      ).pipe(Effect.ensuring(persistQueuedAlerts));
      const deliveries = deliveriesByUser.flat();
      return {
        ok: true,
        deliveries: deliveries.filter(
          (delivery): delivery is RelayDeliveryResult => delivery !== null,
        ),
      };
    }),
  });
});

export const layer = Layer.effect(AgentActivityPublisher, make);
