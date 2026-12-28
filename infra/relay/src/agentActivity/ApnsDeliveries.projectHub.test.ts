import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makeApnsDeliveryJobPayload,
  signApnsDeliveryJob,
  type SignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import { alertForActivityRows } from "./agentActivityAlerts.ts";
import { aggregateRowForState, meaningfulActivitySummary } from "./agentActivityAggregate.ts";
import { notificationForActivity, withActivityActions } from "./agentActivityPayloads.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("not-a-private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-signing-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make("cloud-private-key"),
  cloudMintPublicKey: "cloud-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  managedEndpointConnectorTokenKey: Redacted.make("unused"),
});

const apnsSigningKeyPair = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const signingConfig = RelayConfiguration.RelayConfiguration.of({
  ...config,
  apns: {
    ...config.apns!,
    privateKey: Redacted.make(apnsSigningKeyPair.privateKey),
  },
});

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/",
};

const aggregate: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: state.updatedAt,
  activities: [
    {
      environmentId: state.environmentId,
      threadId: state.threadId,
      projectTitle: state.projectTitle,
      threadTitle: state.threadTitle,
      modelTitle: state.modelTitle,
      phase: state.phase,
      status: "Working",
      updatedAt: state.updatedAt,
      deepLink: state.deepLink,
    },
  ],
};

const enabledPreferences = JSON.stringify({
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
});

const target: LiveActivities.TargetRow = {
  user_id: "dev:julius",
  device_id: "device-1",
  platform: "ios",
  ios_major_version: 18,
  app_version: "1.0.0",
  bundle_id: null,
  aps_environment: null,
  push_token: null,
  push_to_start_token: "start-token",
  preferences_json: enabledPreferences,
  activity_push_token: "activity-token",
  remote_start_queued_at: null,
  remote_started_at: "1970-01-01T00:00:00.000Z",
  ended_at: null,
  last_aggregate_json: null,
  last_live_activity_delivery_at: null,
};

function layerFor(input: {
  readonly attempts: Array<DeliveryAttempts.DeliveryAttemptInput>;
  readonly sourceJobClaims?: ReadonlyMap<string, DeliveryAttempts.DeliverySourceJobClaimResult>;
  readonly queuedJobs?: Array<SignedApnsDeliveryJob>;
  readonly markedDeliveries?: Array<
    Parameters<LiveActivities.LiveActivities["Service"]["markDelivery"]>[0]
  >;
  readonly invalidatedTokens?: Array<
    Parameters<LiveActivities.LiveActivities["Service"]["invalidateDeliveryToken"]>[0]
  >;
  readonly currentTargets?: ReadonlyArray<LiveActivities.TargetRow>;
  readonly config?: RelayConfiguration.RelayConfiguration["Service"];
  readonly activityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly currentActivityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly activityRecheckFails?: boolean;
  readonly execute?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>;
}) {
  return ApnsDeliveries.layer.pipe(
    Layer.provideMerge(NodeCryptoLayer.layerMac),
    Layer.provide(ApnsClient.layer),
    Layer.provide(ApnsProviderTokens.layer),
    Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentActivityRows.AgentActivityRows, {
          write: () => Effect.succeed(true),
          prune: Effect.void,
          listForUser: () =>
            input.activityStates !== undefined
              ? Effect.succeed([...input.activityStates])
              : Effect.succeed([state]),
          getForUserThread: ({ userId, environmentId, threadId }) =>
            input.activityRecheckFails
              ? Effect.fail(
                  new AgentActivityRows.AgentActivityRowListPersistenceError({
                    userId,
                    cause: new Error("database unavailable"),
                  }),
                )
              : Effect.succeed(
                  (input.currentActivityStates ?? input.activityStates ?? [state]).find(
                    (current) =>
                      current.environmentId === environmentId && current.threadId === threadId,
                  ) ?? null,
                ),
          getQueuedAttentionAlerts: () => Effect.succeed({}),
          recordQueuedAttentionAlerts: () => Effect.void,
        } satisfies AgentActivityRows.AgentActivityRows["Service"]),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (body) =>
            Effect.sync(() => {
              input.queuedJobs?.push(body);
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: (attempt) =>
            Effect.sync(() => {
              const claim = input.sourceJobClaims?.get(attempt.sourceJobId);
              if (claim) {
                return claim;
              }
              input.attempts.push(attempt);
              return "claimed";
            }),
          completeSourceJob: (completion) =>
            Effect.sync(() => {
              const attempt = input.attempts.find(
                (row) => row.sourceJobId === completion.sourceJobId,
              );
              if (attempt) {
                Object.assign(attempt, completion);
              }
            }),
        }),
        Layer.succeed(LiveActivities.LiveActivities, {
          register: () => Effect.void,
          listTargets: () => Effect.succeed(input.currentTargets ?? [target]),
          listDeliveryTargetsForEnvironment: () => Effect.succeed([]),
          listIdleArmedTargets: () => Effect.succeed([]),
          markDelivery: (delivery) =>
            Effect.sync(() => {
              input.markedDeliveries?.push(delivery);
            }),
          invalidateDeliveryToken: (invalidated) =>
            Effect.sync(() => {
              input.invalidatedTokens?.push(invalidated);
            }),
          clearExpiredAggregates: Effect.void,
        }),
        RelayConfiguration.layer(input.config ?? config),
        input.execute
          ? Layer.succeed(HttpClient.HttpClient, HttpClient.make(input.execute))
          : FetchHttpClient.layer,
      ),
    ),
  );
}

describe("Outbox choice pushes", () => {
  const choiceState: RelayAgentActivityState = {
    ...state,
    phase: "waiting_for_input",
    headline: "Ship the release today?",
    actions: [
      { id: "yes", label: "Yes, ship it" },
      { id: "wait", label: "Wait for review" },
      { id: "no", label: "No" },
    ],
    actionTarget: {
      projectId: ProjectId.make("project-1"),
      outboxId: "outbox-1",
      revision: 0,
    },
  };
  const waitingAggregate: RelayAgentActivityAggregateState = {
    ...aggregate,
    activities: [{ ...aggregate.activities[0]!, phase: "waiting_for_input", status: "Input" }],
  };
  const notificationOnlyTarget = {
    ...target,
    push_token: "apns-device-token",
    push_to_start_token: null,
    activity_push_token: null,
    remote_started_at: null,
  };

  it.effect("letters the options in the body of a notification-only push", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: notificationOnlyTarget,
        aggregate: waitingAggregate,
        state: choiceState,
        sourceEnvironmentId: choiceState.environmentId,
        nowMs: 5_000,
      });

      expect(queuedJobs).toHaveLength(1);
      expect(queuedJobs[0]?.payload).toMatchObject({
        kind: "push_notification",
        notification: {
          body: "Ship the release today?\nA. Yes, ship it\nB. Wait for review\nC. No",
          actionIds: ["yes", "wait", "no"],
          actionTarget: { ...choiceState.actionTarget, environmentId: choiceState.environmentId },
        },
      });
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect.each([
    { case: "no authenticated source", sourceEnvironmentId: undefined },
    { case: "a different authenticated source", sourceEnvironmentId: "other-environment" },
  ])("sends a plain alert for a choice row with $case", ({ sourceEnvironmentId }) => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: notificationOnlyTarget,
        aggregate: waitingAggregate,
        state: choiceState,
        sourceEnvironmentId,
        nowMs: 5_000,
      });

      const notification = queuedJobs[0]?.payload.notification;
      expect(notification?.body).toBe("Input · Project · Ship the release today?");
      expect(notification?.actionIds).toBeUndefined();
      expect(notification?.actionTarget).toBeUndefined();
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect("sends a plain alert when the lettered push would exceed 4 KB", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    // Each control character is one character but six bytes once JSON escapes it.
    const escaped = (index: number) => `${index}${"\u0001".repeat(199)}`;
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: notificationOnlyTarget,
        aggregate: waitingAggregate,
        state: {
          ...choiceState,
          headline: "\u0001".repeat(200),
          actions: [0, 1, 2, 3].map((index) => ({
            id: `${"\u0002".repeat(63)}${index}`,
            label: escaped(index),
          })),
          actionTarget: { ...choiceState.actionTarget!, outboxId: "\u0003".repeat(128) },
        },
        sourceEnvironmentId: choiceState.environmentId,
        nowMs: 5_000,
      });

      expect(queuedJobs).toHaveLength(1);
      const notification = queuedJobs[0]?.payload.notification;
      expect(notification?.actionIds).toBeUndefined();
      expect(notification?.body).toBe("Input: Project");
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect("sends a plain alert when shortened options would read the same", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const prefix = "Deploy the release candidate after the migration finishes to ";
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: notificationOnlyTarget,
        aggregate: waitingAggregate,
        state: {
          ...choiceState,
          actions: [
            { id: "prod", label: `${prefix}production` },
            { id: "staging", label: `${prefix}staging` },
          ],
        },
        sourceEnvironmentId: choiceState.environmentId,
        nowMs: 5_000,
      });

      expect(queuedJobs[0]?.payload.notification?.actionIds).toBeUndefined();
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect("keeps the single card alert on a Live Activity device for a choice question", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: {
          ...target,
          push_token: "apns-device-token",
          last_aggregate_json: JSON.stringify(aggregate),
        },
        aggregate: waitingAggregate,
        state: choiceState,
        sourceEnvironmentId: choiceState.environmentId,
        nowMs: 5_000,
      });

      expect(queuedJobs.map((job) => job.payload.kind)).toEqual(["live_activity_update"]);
      expect(queuedJobs[0]?.payload.alert).toEqual({ title: "Thread", body: "Input: Project" });
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect("keeps the card alert for rows without actions, as older servers publish", () => {
    const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
    const queuedJobs: Array<SignedApnsDeliveryJob> = [];
    const { actions: _actions, actionTarget: _actionTarget, ...plainState } = choiceState;
    return Effect.gen(function* () {
      const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
      yield* deliveries.sendForTarget({
        target: {
          ...target,
          push_token: "apns-device-token",
          last_aggregate_json: JSON.stringify(aggregate),
        },
        aggregate: waitingAggregate,
        state: plainState,
        nowMs: 5_000,
      });

      expect(queuedJobs.map((job) => job.payload.kind)).toEqual(["live_activity_update"]);
      expect(queuedJobs[0]?.payload.alert).toEqual({ title: "Thread", body: "Input: Project" });
    }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
  });

  it.effect(
    "updates the Live Activity immediately when row children change within the throttle window",
    () => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const withChildren: RelayAgentActivityAggregateState = {
        ...aggregate,
        activities: [
          {
            ...aggregate.activities[0]!,
            children: {
              activeCount: 2,
              titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
              waitingCount: 0,
            },
          },
        ],
      };
      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        yield* deliveries.sendForTarget({
          target: {
            ...target,
            last_aggregate_json: JSON.stringify(aggregate),
            last_live_activity_delivery_at: "1970-01-01T00:00:00.000Z",
          },
          aggregate: withChildren,
          state: { ...state, children: withChildren.activities[0]!.children },
          nowMs: 2_000,
        });

        expect(queuedJobs).toHaveLength(1);
        expect(queuedJobs[0]?.payload.kind).toBe("live_activity_update");
        expect(queuedJobs[0]?.payload.aggregate?.activities[0]?.children).toEqual({
          activeCount: 2,
          titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
          waitingCount: 0,
        });
      }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
    },
  );

  it.effect(
    "delivers mixed-version APNs jobs in both producer-consumer directions through freshness checks while rejecting stale new-producer jobs",
    () => {
      const envACoord: RelayAgentActivityState = {
        ...state,
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("coord-a"),
        threadTitle: "Coordinator · A",
        children: {
          activeCount: 2,
          titles: ["Worker 1", "Worker 2"],
          waitingCount: 0,
        },
      };
      const envBThread: RelayAgentActivityState = {
        ...state,
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("thread-b"),
        threadTitle: "Feature B",
      };
      const mixedAggregateWithChildren: RelayAgentActivityAggregateState = {
        title: "T3 Code",
        subtitle: "Agent work in progress",
        activeCount: 2,
        updatedAt: state.updatedAt,
        activities: [
          {
            environmentId: envACoord.environmentId,
            threadId: envACoord.threadId,
            projectTitle: envACoord.projectTitle,
            threadTitle: envACoord.threadTitle,
            modelTitle: envACoord.modelTitle,
            phase: envACoord.phase,
            status: "Working",
            updatedAt: envACoord.updatedAt,
            deepLink: envACoord.deepLink,
            children: envACoord.children,
          },
          {
            environmentId: envBThread.environmentId,
            threadId: envBThread.threadId,
            projectTitle: envBThread.projectTitle,
            threadTitle: envBThread.threadTitle,
            modelTitle: envBThread.modelTitle,
            phase: envBThread.phase,
            status: "Working",
            updatedAt: envBThread.updatedAt,
            deepLink: envBThread.deepLink,
          },
        ],
      };
      const strippedAggregate: RelayAgentActivityAggregateState = {
        ...mixedAggregateWithChildren,
        activities: mixedAggregateWithChildren.activities.map(
          ({ children: _children, ...row }) => row,
        ),
      };

      return Effect.gen(function* () {
        // Direction 1: Legacy producer (omits children and childrenSignature) -> New consumer (storage has children on env-a).
        const legacyProducerPayload = makeApnsDeliveryJobPayload({
          kind: "live_activity_update",
          userId: target.user_id,
          deviceId: target.device_id,
          token: target.activity_push_token!,
          aggregate: strippedAggregate,
          createdAt: "1970-01-01T00:00:00.000Z",
          expiresAt: "1970-01-01T00:10:00.000Z",
          jobId: "job-legacy-producer-mixed",
        });
        const signedLegacyBasis = yield* signApnsDeliveryJob({
          secret: signingConfig.apnsDeliveryJobSigningSecret,
          payload: legacyProducerPayload,
        });
        const { childrenSignature: _omittedByLegacyProducer, ...legacyProducerJob } =
          signedLegacyBasis;

        let legacyToNewRequests = 0;
        const legacyToNewResult = yield* Effect.flatMap(
          ApnsDeliveries.ApnsDeliveries,
          (deliveries) => deliveries.processSignedJob(legacyProducerJob),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts: [],
              config: signingConfig,
              activityStates: [envACoord, envBThread],
              execute: (request) =>
                Effect.sync(() => {
                  legacyToNewRequests += 1;
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
                }),
            }),
          ),
        );
        expect(legacyToNewResult.ok).toBe(true);
        expect(legacyToNewRequests).toBe(1);

        // Direction 2: New producer (includes children + childrenSignature) -> Legacy consumer (strips children + childrenSignature before verifying & checking baseline freshness).
        const newProducerPayload = makeApnsDeliveryJobPayload({
          kind: "live_activity_update",
          userId: target.user_id,
          deviceId: target.device_id,
          token: target.activity_push_token!,
          aggregate: mixedAggregateWithChildren,
          createdAt: "1970-01-01T00:00:00.000Z",
          expiresAt: "1970-01-01T00:10:00.000Z",
          jobId: "job-new-producer-mixed",
        });
        const newProducerJob = yield* signApnsDeliveryJob({
          secret: signingConfig.apnsDeliveryJobSigningSecret,
          payload: newProducerPayload,
        });
        expect(newProducerJob.childrenSignature).toBeDefined();
        const legacyConsumerDecodedJob = {
          algorithm: newProducerJob.algorithm,
          payload: {
            ...newProducerJob.payload,
            aggregate: strippedAggregate,
          },
          signature: newProducerJob.signature,
        };
        let newToLegacyRequests = 0;
        const newToLegacyResult = yield* Effect.flatMap(
          ApnsDeliveries.ApnsDeliveries,
          (deliveries) => deliveries.processSignedJob(legacyConsumerDecodedJob),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts: [],
              config: signingConfig,
              activityStates: [envACoord, envBThread],
              execute: (request) =>
                Effect.sync(() => {
                  newToLegacyRequests += 1;
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
                }),
            }),
          ),
        );
        expect(newToLegacyResult.ok).toBe(true);
        expect(newToLegacyRequests).toBe(1);

        // Control: New producer with childrenSignature IS still rejected when storage's children diverged.
        let staleNewProducerRequests = 0;
        const staleNewResult = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processSignedJob(signedLegacyBasis),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts: [],
              config: signingConfig,
              activityStates: [envACoord, envBThread],
              execute: (request) =>
                Effect.sync(() => {
                  staleNewProducerRequests += 1;
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
                }),
            }),
          ),
        );
        expect(staleNewResult.apnsReason).toBe("Stale APNs delivery job skipped.");
        expect(staleNewProducerRequests).toBe(0);

        // Direction 3 & 4: R1 <-> R2 compatibility when storage carries waitingRequestIds.
        const envACoordWaiting: RelayAgentActivityState = {
          ...envACoord,
          phase: "waiting_for_input",
          children: {
            activeCount: 2,
            titles: ["Worker 1", "Worker 2"],
            waitingCount: 1,
            waitingRequestIds: ["req-1"],
          },
        };
        const r2Aggregate: RelayAgentActivityAggregateState = {
          ...mixedAggregateWithChildren,
          activities: [
            {
              ...mixedAggregateWithChildren.activities[0]!,
              phase: envACoordWaiting.phase,
              children: envACoordWaiting.children,
            },
            mixedAggregateWithChildren.activities[1]!,
          ],
        };
        const r2SignedJob = yield* signApnsDeliveryJob({
          secret: signingConfig.apnsDeliveryJobSigningSecret,
          payload: makeApnsDeliveryJobPayload({
            kind: "live_activity_update",
            userId: target.user_id,
            deviceId: target.device_id,
            token: target.activity_push_token!,
            aggregate: r2Aggregate,
            createdAt: "1970-01-01T00:00:00.000Z",
            expiresAt: "1970-01-01T00:10:00.000Z",
            jobId: "job-r2-with-waiting-ids",
          }),
        });
        // R2 strips internal waitingRequestIds before signing so R1 consumers verify childrenSignature cleanly.
        expect(
          r2SignedJob.payload.aggregate?.activities[0]?.children?.waitingRequestIds,
        ).toBeUndefined();
        let r1ToR2Requests = 0;
        const r1ToR2Result = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processSignedJob(r2SignedJob),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts: [],
              config: signingConfig,
              activityStates: [envACoordWaiting, envBThread],
              execute: (request) =>
                Effect.sync(() => {
                  r1ToR2Requests += 1;
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
                }),
            }),
          ),
        );
        expect(r1ToR2Result.ok).toBe(true);
        expect(r1ToR2Requests).toBe(1);
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac));
    },
  );

  it.effect(
    "attaches a Live Activity alert when a worker newly enters a wait under an already-waiting coordinator",
    () => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const prevWaiting: RelayAgentActivityAggregateState = {
        ...aggregate,
        activities: [
          {
            ...aggregate.activities[0]!,
            phase: "waiting_for_input",
            status: "Input",
            children: { activeCount: 2, titles: ["Worker 1", "Worker 2"], waitingCount: 0 },
          },
        ],
      };
      const nextChildWaiting: RelayAgentActivityAggregateState = {
        ...prevWaiting,
        activities: [
          {
            ...prevWaiting.activities[0]!,
            children: {
              activeCount: 2,
              titles: ["Worker 1", "Worker 2"],
              waitingCount: 1,
              waitingRequestIds: ["req-worker-1"],
            },
          },
        ],
      };
      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        yield* deliveries.sendForTarget({
          target: {
            ...target,
            last_aggregate_json: JSON.stringify(prevWaiting),
            last_live_activity_delivery_at: "1970-01-01T00:00:00.000Z",
          },
          aggregate: nextChildWaiting,
          state: {
            ...state,
            phase: "waiting_for_input",
            children: nextChildWaiting.activities[0]!.children,
          },
          nowMs: 2_000,
        });
        expect(queuedJobs).toHaveLength(1);
        expect(queuedJobs[0]?.payload.alert).toEqual({ title: "Thread", body: "Input: Project" });
      }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
    },
  );

  it("filters generic boilerplate and formats rich single-row notifications while preserving choice buttons", () => {
    // Boilerplate states produce no summary and keep legacy "${status}: ${projectTitle}" copy.
    const genericCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      headline: "Agent finished",
      detail: "Review the completed task.",
    };
    expect(meaningfulActivitySummary(genericCompleted)).toBeUndefined();
    const genericRow = aggregateRowForState(genericCompleted);
    expect(genericRow.summary).toBeUndefined();
    expect(notificationForActivity(genericRow).body).toBe("Done: Project");
    expect(alertForActivityRows([genericRow])).toEqual({ title: "Thread", body: "Done: Project" });

    // Regular thread with explicit/fallback completion summary formats cleanly with project name.
    const richCompleted: RelayAgentActivityState = {
      ...state,
      threadTitle: "Refactor auth",
      projectTitle: "T3 Code",
      phase: "completed",
      headline: "Agent finished",
      detail: "Auth middleware refactored; 14/14 tests pass",
    };
    const richRow = aggregateRowForState(richCompleted);
    expect(richRow.summary).toBe("Auth middleware refactored; 14/14 tests pass");
    expect(notificationForActivity(richRow).body).toBe(
      "T3 Code · Auth middleware refactored; 14/14 tests pass",
    );
    expect(alertForActivityRows([richRow])).toEqual({
      title: "Refactor auth",
      body: "T3 Code · Auth middleware refactored; 14/14 tests pass",
    });

    // Coordinator Outbox non-option alert combines headline + detail without repeating project name.
    const coordinatorOutbox: RelayAgentActivityState = {
      ...state,
      threadTitle: "Coordinator · T3 Code",
      projectTitle: "T3 Code",
      phase: "waiting_for_input",
      headline: "Release .33 ready",
      detail: "All 9 checks passed on fork/main.",
    };
    const outboxRow = aggregateRowForState(coordinatorOutbox);
    expect(outboxRow.summary).toBe("Release .33 ready: All 9 checks passed on fork/main.");
    expect(notificationForActivity(outboxRow).body).toBe(
      "Release .33 ready: All 9 checks passed on fork/main.",
    );

    // Coordinator completed with explicit t3_thread_notify includes Done status without duplicating project name.
    const coordinatorDone = aggregateRowForState({
      ...coordinatorOutbox,
      phase: "completed",
      headline: "Agent finished",
      detail: "Deployed release .33",
    });
    expect(notificationForActivity(coordinatorDone).body).toBe("Done · Deployed release .33");

    // 1-tap choice button body matching stays 100% unchanged even when state.detail is present.
    const choiceWithDetail: RelayAgentActivityState = {
      ...choiceState,
      detail: "Extra context from Outbox body",
    };
    const plain = notificationForActivity(aggregateRowForState(choiceWithDetail));
    const actionable = withActivityActions(plain, choiceWithDetail, choiceState.environmentId);
    expect(actionable.body).toBe(
      "Ship the release today?\nA. Yes, ship it\nB. Wait for review\nC. No",
    );
  });

  it.effect(
    "updates Live Activity immediately when row summary changes within the 15-second throttle window",
    () => {
      const attempts: Array<DeliveryAttempts.DeliveryAttemptInput> = [];
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];
      const withSummary: RelayAgentActivityAggregateState = {
        ...aggregate,
        activities: [
          {
            ...aggregate.activities[0]!,
            summary: "Migrating 42k rows; step 2/4",
          },
        ],
      };
      return Effect.gen(function* () {
        const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
        yield* deliveries.sendForTarget({
          target: {
            ...target,
            last_aggregate_json: JSON.stringify(aggregate),
            last_live_activity_delivery_at: "1970-01-01T00:00:00.000Z",
          },
          aggregate: withSummary,
          state: { ...state, detail: "Migrating 42k rows; step 2/4" },
          nowMs: 2_000,
        });
        expect(queuedJobs).toHaveLength(1);
        expect(queuedJobs[0]?.payload.aggregate?.activities[0]?.summary).toBe(
          "Migrating 42k rows; step 2/4",
        );
      }).pipe(Effect.provide(layerFor({ attempts, queuedJobs })));
    },
  );
});
