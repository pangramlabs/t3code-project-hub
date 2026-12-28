import { makeAggregateState } from "./agentActivityAggregate.ts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import type { SignedApnsDeliveryJob } from "./apnsDeliveryJobs.ts";

import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as AgentActivityPublisher from "./AgentActivityPublisher.ts";
import * as FcmDeliveries from "./FcmDeliveries.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";

const unrestrictedAdmissionLayer = Layer.succeed(UserAdmission.UserAdmission, {
  check: () => Effect.succeed("allowed"),
  checkMany: (userIds) =>
    Effect.succeed(new Map(userIds.map((userId) => [userId, "allowed" as const]))),
});

const layerPublisher = AgentActivityPublisher.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      unrestrictedAdmissionLayer,
      Layer.succeed(FcmDeliveries.FcmDeliveries, {
        enqueue: () => Effect.succeed(null),
        process: () => Effect.void,
      }),
    ),
  ),
);

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};

function target(deviceId: string): LiveActivities.TargetRow {
  return {
    user_id: "dev:julius",
    device_id: deviceId,
    platform: "ios",
    ios_major_version: 18,
    app_version: "1.0.0",
    bundle_id: null,
    aps_environment: null,
    push_token: null,
    push_to_start_token: "start-token",
    preferences_json: "{}",
    activity_push_token: null,
    remote_start_queued_at: null,
    remote_started_at: null,
    ended_at: null,
    last_aggregate_json: null,
    last_live_activity_delivery_at: null,
  };
}

function makeLiveActivities(
  overrides: Partial<LiveActivities.LiveActivities["Service"]> = {},
): LiveActivities.LiveActivities["Service"] {
  const deliveryUser = {
    userId: "dev:julius",
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
  } as const;
  const listTargets: LiveActivities.LiveActivities["Service"]["listTargets"] =
    overrides.listTargets ?? (() => Effect.succeed([]));
  return {
    register: () => Effect.void,
    listTargets,
    listDeliveryTargetsForEnvironment: () =>
      listTargets({ userId: deliveryUser.userId }).pipe(
        Effect.orDie,
        Effect.map((targets) => (targets.length === 0 ? [] : [{ deliveryUser, targets }])),
      ),
    listIdleArmedTargets: () => Effect.succeed([]),
    markDelivery: () => Effect.void,

    invalidateDeliveryToken: () => Effect.void,
    clearExpiredAggregates: Effect.void,
    ...overrides,
  };
}

function makeAgentActivityRows(
  overrides: Partial<AgentActivityRows.AgentActivityRows["Service"]> = {},
): AgentActivityRows.AgentActivityRows["Service"] {
  return {
    write: () => Effect.succeed(true),
    prune: Effect.void,
    listForUser: () => Effect.succeed([state]),
    getForUserThread: () => Effect.succeed(state),
    getQueuedAttentionAlerts: () => Effect.succeed({}),
    recordQueuedAttentionAlerts: () => Effect.void,
    ...overrides,
  };
}

function makeEnvironmentLinks(
  overrides: Partial<EnvironmentLinks.EnvironmentLinks["Service"]> = {},
): EnvironmentLinks.EnvironmentLinks["Service"] {
  return {
    upsert: () => Effect.void,
    listDeliveryUsersForEnvironment: () =>
      Effect.succeed([
        {
          userId: "dev:julius",
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
        },
      ]),
    listForUser: () => Effect.succeed([]),
    listDeliveryPreferences: () => Effect.succeed(new Map()),
    getForUser: () => Effect.succeed(null),
    getWithAllocationForUser: () => Effect.succeed(null),
    findActiveManagedForEnvironment: () => Effect.succeed([]),
    updateLiveActivityPreference: () => Effect.die("unexpected Live Activity preference update"),
    updateManagedEndpoint: () => Effect.succeed(false),
    setHoldWebhooksWhileOffline: () => Effect.void,
    revokeForUser: () => Effect.succeed(false),
    pruneRevokedForUser: () => Effect.void,
    pruneRevoked: Effect.succeed(0),
    ...overrides,
  };
}

function makeApnsDeliveries(
  overrides: Partial<ApnsDeliveries.ApnsDeliveries["Service"]> = {},
): ApnsDeliveries.ApnsDeliveries["Service"] {
  return {
    processBatch: () => Effect.void,
    sendForTarget: () => Effect.succeed(null),
    sendLiveActivity: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    sendPushNotification: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "push_notification",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    processSignedJob: () =>
      Effect.succeed({
        deviceId: "device",
        kind: "live_activity_start",
        ok: true,
        apnsStatus: 200,
        apnsReason: null,
        apnsId: "apns-id",
      }),
    ...overrides,
  };
}

describe("AgentActivityPublisher", () => {
  const admissionPublisher = (
    upserts: string[],
    listedUsers: string[],
    admissionLayer: Layer.Layer<UserAdmission.UserAdmission>,
  ) =>
    Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      return yield* publisher
        .publish({
          environmentId: state.environmentId,
          environmentPublicKey: "key",
          threadId: state.threadId,
          state,
          proofJti: "jti-admission",
        })
        .pipe(Effect.result);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              admissionLayer,
              Layer.succeed(FcmDeliveries.FcmDeliveries, {
                enqueue: () => Effect.succeed(null),
                process: () => Effect.void,
              }),
              Layer.succeed(
                AgentActivityRows.AgentActivityRows,
                makeAgentActivityRows({
                  write: () =>
                    Effect.sync(() => {
                      upserts.push("upsert");
                      return true;
                    }),
                }),
              ),
              Layer.succeed(
                EnvironmentLinks.EnvironmentLinks,
                makeEnvironmentLinks({
                  listDeliveryUsersForEnvironment: () =>
                    Effect.succeed([
                      {
                        userId: "user_removed",
                        notificationsEnabled: true,
                        liveActivitiesEnabled: true,
                      },
                      {
                        userId: "user_allowed",
                        notificationsEnabled: true,
                        liveActivitiesEnabled: true,
                      },
                    ]),
                }),
              ),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({
                  listDeliveryTargetsForEnvironment: () =>
                    Effect.succeed([
                      {
                        deliveryUser: {
                          userId: "user_removed",
                          notificationsEnabled: true,
                          liveActivitiesEnabled: true,
                        },
                        targets: [{ ...target("device-removed"), user_id: "user_removed" }],
                      },
                      {
                        deliveryUser: {
                          userId: "user_allowed",
                          notificationsEnabled: true,
                          liveActivitiesEnabled: true,
                        },
                        targets: [{ ...target("device-allowed"), user_id: "user_allowed" }],
                      },
                    ]),
                }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: ({ target: deliveryTarget }) =>
                    Effect.sync(() => {
                      listedUsers.push(deliveryTarget.user_id);
                      return null;
                    }),
                }),
              ),
            ),
          ),
        ),
      ),
    );

  const staticAllowlistLayer = (allowedUserIds: ReadonlySet<string>) =>
    UserAdmission.layerForPolicy({
      clerkSecretKey: Redacted.make("sk_test_secret"),
      allowedUserIds,
    }).pipe(
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected Clerk request")),
        ),
      ),
    );

  it.effect("refuses an environment whose owners are all unlisted before writing activity", () =>
    Effect.gen(function* () {
      const upserts: string[] = [];
      const listedUsers: string[] = [];
      const result = yield* admissionPublisher(
        upserts,
        listedUsers,
        staticAllowlistLayer(new Set(["user_other"])),
      );
      expect(result._tag === "Failure" && result.failure).toBeInstanceOf(
        AgentActivityPublisher.AgentActivityPublishUserNotAllowed,
      );
      expect(upserts).toEqual([]);
      expect(listedUsers).toEqual([]);
    }),
  );

  it.effect("delivers only to listed owners of a shared environment", () =>
    Effect.gen(function* () {
      const upserts: string[] = [];
      const listedUsers: string[] = [];
      const result = yield* admissionPublisher(
        upserts,
        listedUsers,
        staticAllowlistLayer(new Set(["user_allowed"])),
      );
      expect(result._tag).toBe("Success");
      expect(upserts).toEqual(["upsert"]);
      expect(listedUsers).toEqual(["user_allowed"]);
    }),
  );

  it.effect("delivers only to Clerk-approved or verified-domain owners", () =>
    Effect.gen(function* () {
      const upserts: string[] = [];
      const listedUsers: string[] = [];
      const clerkAdmissionLayer = UserAdmission.layerForPolicy({
        clerkSecretKey: Redacted.make("sk_test_secret"),
        clerkApprovalEnabled: true,
        allowedEmailDomains: new Set(["pangram.com"]),
      }).pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const userId = request.url.split("/").at(-1) ?? "";
              const body =
                userId === "user_allowed"
                  ? {
                      id: "user_allowed",
                      banned: false,
                      locked: false,
                      public_metadata: {},
                      private_metadata: {},
                      email_addresses: [
                        { email_address: "eng@pangram.com", verification: { status: "verified" } },
                      ],
                    }
                  : {
                      id: "user_removed",
                      banned: false,
                      locked: false,
                      public_metadata: { relayApproved: false },
                      private_metadata: {},
                      email_addresses: [
                        {
                          email_address: "outsider@gmail.com",
                          verification: { status: "verified" },
                        },
                      ],
                    };
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(body), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              );
            }),
          ),
        ),
      );
      const result = yield* admissionPublisher(upserts, listedUsers, clerkAdmissionLayer);
      expect(result._tag).toBe("Success");
      expect(upserts).toEqual(["upsert"]);
      expect(listedUsers).toEqual(["user_allowed"]);
    }),
  );

  it.effect(
    "fails with AgentActivityPublishAdmissionUnavailable when Clerk is unavailable for any linked owner",
    () =>
      Effect.gen(function* () {
        const upserts: string[] = [];
        const listedUsers: string[] = [];
        const clerkOutageLayer = UserAdmission.layerForPolicy({
          clerkSecretKey: Redacted.make("sk_test_secret"),
          clerkApprovalEnabled: true,
        }).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                const userId = request.url.split("/").at(-1) ?? "";
                if (userId === "user_allowed") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(
                        JSON.stringify({
                          id: "user_allowed",
                          banned: false,
                          locked: false,
                          public_metadata: { relayApproved: true },
                          private_metadata: {},
                          email_addresses: [],
                        }),
                        { status: 200, headers: { "content-type": "application/json" } },
                      ),
                    ),
                  );
                }
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(JSON.stringify({ error: "rate_limited" }), {
                      status: 429,
                      headers: { "content-type": "application/json" },
                    }),
                  ),
                );
              }),
            ),
          ),
        );
        const result = yield* admissionPublisher(upserts, listedUsers, clerkOutageLayer);
        expect(result._tag === "Failure" && result.failure).toBeInstanceOf(
          AgentActivityPublisher.AgentActivityPublishAdmissionUnavailable,
        );
        expect(upserts).toEqual([]);
        expect(listedUsers).toEqual([]);
      }),
  );

  it.effect("skips a confirmed Clerk 404 owner and delivers to remaining admitted owners", () =>
    Effect.gen(function* () {
      const upserts: string[] = [];
      const listedUsers: string[] = [];
      const clerkLayer = UserAdmission.layerForPolicy({
        clerkSecretKey: Redacted.make("sk_test_secret"),
        clerkApprovalEnabled: true,
      }).pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const userId = request.url.split("/").at(-1) ?? "";
              if (userId === "user_allowed") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify({
                        id: "user_allowed",
                        banned: false,
                        locked: false,
                        public_metadata: { relayApproved: true },
                        private_metadata: {},
                        email_addresses: [],
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  ),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ error: "not_found" }), {
                    status: 404,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              );
            }),
          ),
        ),
      );
      const result = yield* admissionPublisher(upserts, listedUsers, clerkLayer);
      expect(result._tag).toBe("Success");
      expect(upserts).toEqual(["upsert"]);
      expect(listedUsers).toEqual(["user_allowed"]);
    }),
  );

  it.effect("routes Android publication and registration replay to FCM alongside iOS", () => {
    const android = { ...target("android"), platform: "android" as const, ios_major_version: null };
    const ios = target("ios");
    const fcmCalls: Array<Parameters<FcmDeliveries.FcmDeliveries["Service"]["enqueue"]>[0]> = [];
    const appleDevices: Array<[string, string | undefined]> = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      yield* publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state,
        proofJti: "jti-replay-1",
      });
      yield* publisher.replayForLiveActivityRegistration({
        userId: android.user_id,
        deviceId: android.device_id,
      });
      expect(fcmCalls).toEqual([
        { target: android, state },
        { target: android, state: null, replay: true },
      ]);
      // Choice buttons name the environment the publish authenticated as.
      expect(appleDevices).toEqual([["ios", state.environmentId]]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              unrestrictedAdmissionLayer,
              Layer.succeed(AgentActivityRows.AgentActivityRows, makeAgentActivityRows()),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({ listTargets: () => Effect.succeed([android, ios]) }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      appleDevices.push([input.target.device_id, input.sourceEnvironmentId]);
                      return null;
                    }),
                }),
              ),
              Layer.succeed(FcmDeliveries.FcmDeliveries, {
                enqueue: (input) =>
                  Effect.sync(() => {
                    fcmCalls.push(input);
                    return null;
                  }),
                process: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    );
  });

  it.effect.each([
    {
      name: "skips the activity query without a running iOS Live Activity",
      activityToken: null,
      listCalls: 0,
    },
    {
      name: "aggregates activity for a running iOS Live Activity",
      activityToken: "activity-token",
      listCalls: 1,
    },
  ])("$name", ({ activityToken, listCalls }) => {
    const android = { ...target("android"), platform: "android" as const, ios_major_version: null };
    const ios = { ...target("ios"), activity_push_token: activityToken };
    let listed = 0;
    const hasAggregate: boolean[] = [];
    return Effect.gen(function* () {
      const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
      yield* publisher.publish({
        environmentId: state.environmentId,
        environmentPublicKey: "key",
        threadId: state.threadId,
        state,
        proofJti: "jti-aggregate-1",
      });
      expect(listed).toBe(listCalls);
      expect(hasAggregate).toEqual([listCalls > 0]);
    }).pipe(
      Effect.provide(
        AgentActivityPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              unrestrictedAdmissionLayer,
              Layer.succeed(
                AgentActivityRows.AgentActivityRows,
                makeAgentActivityRows({
                  listForUser: () =>
                    Effect.sync(() => {
                      listed += 1;
                      return [state];
                    }),
                }),
              ),
              Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
              Layer.succeed(
                LiveActivities.LiveActivities,
                makeLiveActivities({ listTargets: () => Effect.succeed([android, ios]) }),
              ),
              Layer.succeed(
                ApnsDeliveries.ApnsDeliveries,
                makeApnsDeliveries({
                  sendForTarget: (input) =>
                    Effect.sync(() => {
                      hasAggregate.push(input.aggregate !== null);
                      return null;
                    }),
                }),
              ),
              Layer.succeed(FcmDeliveries.FcmDeliveries, {
                enqueue: () => Effect.succeed(null),
                process: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    );
  });
});

describe("makeAggregateState", () => {
  it("carries optional children summaries onto aggregate rows", () => {
    const withChildren: RelayAgentActivityState = {
      ...state,
      children: {
        activeCount: 3,
        titles: ["#72 (desktop self-update)", "#65 (i18n regen)"],
        waitingCount: 1,
      },
    };
    const aggregate = makeAggregateState({
      activeStates: [withChildren],
      terminalState: null,
      nowMs: 0,
    });
    expect(aggregate?.activities[0]?.children).toEqual(withChildren.children);
  });

  it.effect(
    "suppresses duplicate notification-only push alerts when an unchanged attention row updates only its children",
    () => {
      const waiting: RelayAgentActivityState = {
        ...state,
        phase: "waiting_for_input",
        headline: "Ship it?",
      };
      const updatedWaiting: RelayAgentActivityState = {
        ...waiting,
        children: { activeCount: 1, titles: ["#72 (desktop self-update)"], waitingCount: 0 },
      };
      let storedRow: RelayAgentActivityState = waiting;
      let storedQueuedAlerts: Record<string, AgentActivityRows.QueuedAttentionAlert> = {};
      const receivedStates: Array<RelayAgentActivityState | null | undefined> = [];
      const receivedChildren: Array<RelayAgentActivityState["children"]> = [];
      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        yield* publisher.publish({
          environmentId: waiting.environmentId,
          environmentPublicKey: "env-public-key",
          threadId: waiting.threadId,
          state: waiting,
          proofJti: "jti-waiting-1",
        });
        yield* publisher.publish({
          environmentId: waiting.environmentId,
          environmentPublicKey: "env-public-key",
          threadId: waiting.threadId,
          state: updatedWaiting,
          proofJti: "jti-waiting-2",
        });
        expect(receivedStates).toEqual([waiting, null]);
        expect(receivedChildren).toEqual([undefined, updatedWaiting.children]);
      }).pipe(
        Effect.provide(
          layerPublisher.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(
                  AgentActivityRows.AgentActivityRows,
                  makeAgentActivityRows({
                    write: ({ state: next }) =>
                      Effect.sync(() => {
                        if (next !== null) storedRow = next;
                        return true;
                      }),
                    getForUserThread: () => Effect.sync(() => storedRow),
                    listForUser: () => Effect.sync(() => [storedRow]),
                    getQueuedAttentionAlerts: () => Effect.sync(() => ({ ...storedQueuedAlerts })),
                    recordQueuedAttentionAlerts: ({ alerts }) =>
                      Effect.sync(() => {
                        storedQueuedAlerts = { ...storedQueuedAlerts, ...alerts };
                      }),
                  }),
                ),
                Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
                Layer.succeed(
                  LiveActivities.LiveActivities,
                  makeLiveActivities({
                    listTargets: () =>
                      Effect.succeed([
                        {
                          ...target("device-1"),
                          push_token: "push-token",
                          activity_push_token: "activity-token",
                        },
                      ]),
                  }),
                ),
                Layer.succeed(
                  ApnsDeliveries.ApnsDeliveries,
                  makeApnsDeliveries({
                    sendForTarget: (input) => {
                      receivedStates.push(input.state);
                      receivedChildren.push(input.aggregate?.activities[0]?.children);
                      return Effect.succeed(
                        input.state === null
                          ? null
                          : {
                              deviceId: input.target.device_id,
                              kind: "push_notification",
                              ok: true,
                              queued: true,
                              apnsStatus: null,
                              apnsReason: null,
                              apnsId: null,
                            },
                      );
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );

  it.effect(
    "retries a waiting attention push cleanly after a transient APNs queue failure without losing the first alert",
    () => {
      const waiting: RelayAgentActivityState = {
        ...state,
        phase: "waiting_for_input",
        headline: "Approve deploy?",
      };
      let storedRow: RelayAgentActivityState | null = null;
      let storedQueuedAlerts: Record<string, AgentActivityRows.QueuedAttentionAlert> = {};
      let failNextQueueSend = true;
      const queuedJobs: Array<SignedApnsDeliveryJob> = [];

      const dependencies = Layer.mergeAll(
        Layer.succeed(
          AgentActivityRows.AgentActivityRows,
          makeAgentActivityRows({
            write: ({ state: next }) =>
              Effect.sync(() => {
                storedRow = next;
                if (
                  next === null ||
                  (next.phase !== "waiting_for_approval" && next.phase !== "waiting_for_input")
                ) {
                  storedQueuedAlerts = {};
                }
                return true;
              }),
            getForUserThread: () => Effect.sync(() => storedRow),
            listForUser: () => Effect.sync(() => (storedRow ? [storedRow] : [])),
            getQueuedAttentionAlerts: () => Effect.sync(() => ({ ...storedQueuedAlerts })),
            recordQueuedAttentionAlerts: ({ alerts }) =>
              Effect.sync(() => {
                storedQueuedAlerts = { ...storedQueuedAlerts, ...alerts };
              }),
          }),
        ),
        Layer.succeed(
          EnvironmentLinks.EnvironmentLinks,
          makeEnvironmentLinks({
            listDeliveryUsersForEnvironment: () =>
              Effect.succeed([
                { userId: "dev:julius", notificationsEnabled: true, liveActivitiesEnabled: false },
              ]),
          }),
        ),
        Layer.succeed(
          LiveActivities.LiveActivities,
          makeLiveActivities({
            listTargets: () =>
              Effect.succeed([
                {
                  ...target("device-1"),
                  push_token: "apns-device-token",
                  preferences_json: JSON.stringify({
                    liveActivitiesEnabled: false,
                    notificationsEnabled: true,
                    notifyOnApproval: true,
                    notifyOnInput: true,
                    notifyOnCompletion: true,
                    notifyOnFailure: true,
                  }),
                },
              ]),
          }),
        ),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (job) =>
            Effect.suspend(() => {
              if (failNextQueueSend) {
                failNextQueueSend = false;
                return Effect.fail({
                  _tag: "SendError",
                  message: "transient queue outage",
                } as never);
              }
              queuedJobs.push(job);
              return Effect.void;
            }),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: () => Effect.succeed("claimed" as const),
          completeSourceJob: () => Effect.void,
        }),
        RelayConfiguration.layer({
          relayIssuer: "https://relay.example.test",
          apns: {
            environment: "sandbox",
            teamId: "team-id",
            keyId: "key-id",
            privateKey: Redacted.make("unused-key"),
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
        }),
      );
      const deliveriesLayer = ApnsDeliveries.layer.pipe(
        Layer.provide(NodeCryptoLayer.layerMac),
        Layer.provide(
          ApnsClient.layer.pipe(
            Layer.provide(ApnsProviderTokens.layer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
      );

      return Effect.gen(function* () {
        const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
        const firstAttempt = yield* publisher
          .publish({
            environmentId: waiting.environmentId,
            environmentPublicKey: "env-public-key",
            threadId: waiting.threadId,
            state: waiting,
            proofJti: "jti-retry-1",
          })
          .pipe(Effect.result);
        expect(firstAttempt._tag).toBe("Failure");
        expect(storedRow).toEqual(waiting);
        expect(queuedJobs).toHaveLength(0);

        // Server retries with the exact same waiting state: first attention push must NOT be lost.
        const retryAttempt = yield* publisher.publish({
          environmentId: waiting.environmentId,
          environmentPublicKey: "env-public-key",
          threadId: waiting.threadId,
          state: waiting,
          proofJti: "jti-retry-2",
        });
        expect(retryAttempt.deliveries).toMatchObject([
          { deviceId: "device-1", kind: "push_notification", ok: true, queued: true },
        ]);
        expect(queuedJobs).toHaveLength(1);

        // Subsequent non-wait child summary refresh after the alert succeeded stays silent.
        const childRefresh = yield* publisher.publish({
          environmentId: waiting.environmentId,
          environmentPublicKey: "env-public-key",
          threadId: waiting.threadId,
          state: {
            ...waiting,
            children: { activeCount: 1, titles: ["Worker 1"], waitingCount: 0 },
          },
          proofJti: "jti-retry-3",
        });
        expect(childRefresh.deliveries).toEqual([]);
        expect(queuedJobs).toHaveLength(1);
      }).pipe(
        Effect.provide(
          layerPublisher.pipe(Layer.provide(deliveriesLayer), Layer.provide(dependencies)),
        ),
      );
    },
  );

  it.effect(
    "alerts notification-only devices when a worker newly enters a wait under an already-waiting coordinator while staying silent on non-wait refreshes and wait clearances",
    () => {
      const coordinatorWaiting: RelayAgentActivityState = {
        ...state,
        threadTitle: "Coordinator · Project",
        phase: "waiting_for_input",
        headline: "Ship it?",
      };
      let storedRow: RelayAgentActivityState | null = null;
      let storedQueuedAlerts: Record<string, AgentActivityRows.QueuedAttentionAlert> = {};
      const sentNotifications: Array<RelayAgentActivityState> = [];

      let publishSeq = 0;
      const publishState = (next: RelayAgentActivityState) =>
        Effect.flatMap(AgentActivityPublisher.AgentActivityPublisher, (publisher) =>
          publisher.publish({
            environmentId: next.environmentId,
            environmentPublicKey: "env-public-key",
            threadId: next.threadId,
            state: next,
            proofJti: `jti-worker-wait-${++publishSeq}`,
          }),
        );

      return Effect.gen(function* () {
        // 1. Coordinator enters wait -> alerts.
        yield* publishState(coordinatorWaiting);
        expect(sentNotifications).toHaveLength(1);

        // 2. Worker 1 starts running (not waiting) -> silent.
        yield* publishState({
          ...coordinatorWaiting,
          children: { activeCount: 1, titles: ["Worker 1"], waitingCount: 0 },
        });
        expect(sentNotifications).toHaveLength(1);

        // 3. Worker 1 newly enters wait req-1 -> alerts!
        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 1,
            titles: ["Worker 1"],
            waitingCount: 1,
            waitingRequestIds: ["req-1"],
          },
        });
        expect(sentNotifications).toHaveLength(2);

        // 4. Worker 2 starts running while Worker 1 still waits on req-1 -> silent.
        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 2,
            titles: ["Worker 1", "Worker 2"],
            waitingCount: 1,
            waitingRequestIds: ["req-1"],
          },
        });
        expect(sentNotifications).toHaveLength(2);

        // 5. Worker 1's wait clears while Coordinator is still waiting on its own question -> silent.
        yield* publishState({
          ...coordinatorWaiting,
          children: { activeCount: 2, titles: ["Worker 1", "Worker 2"], waitingCount: 0 },
        });
        expect(sentNotifications).toHaveLength(2);

        // 6. Worker 2 newly enters wait req-2 -> alerts!
        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 2,
            titles: ["Worker 2", "Worker 1"],
            waitingCount: 1,
            waitingRequestIds: ["req-2"],
          },
        });
        expect(sentNotifications).toHaveLength(3);

        // 7. 10 workers waiting (at ID cap) -> alerts; 11th worker sorting past the 10-ID cap
        // bumps waitingCount from 10 -> 11 with the same 10 IDs -> still alerts!
        const tenIds = Array.from({ length: 10 }, (_, i) => `req-${String(i).padStart(2, "0")}`);
        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 10,
            titles: ["Worker 0", "Worker 1", "Worker 2"],
            waitingCount: 10,
            waitingRequestIds: tenIds,
          },
        });
        expect(sentNotifications).toHaveLength(4);

        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 11,
            titles: ["Worker 0", "Worker 1", "Worker 2"],
            waitingCount: 11,
            waitingRequestIds: tenIds,
          },
        });
        expect(sentNotifications).toHaveLength(5);

        // Subsequent unchanged refresh with 11 waiting workers stays silent.
        yield* publishState({
          ...coordinatorWaiting,
          children: {
            activeCount: 12,
            titles: ["Worker 0", "Worker 1", "Worker 2"],
            waitingCount: 11,
            waitingRequestIds: tenIds,
          },
        });
        expect(sentNotifications).toHaveLength(5);

        // Recipient keys must be JSONB-safe (never contain NUL bytes that trigger PostgreSQL 22P05).
        expect(Object.keys(storedQueuedAlerts).length).toBeGreaterThan(0);
        for (const key of Object.keys(storedQueuedAlerts)) {
          expect(key).not.toContain("\u0000");
        }
      }).pipe(
        Effect.provide(
          layerPublisher.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(
                  AgentActivityRows.AgentActivityRows,
                  makeAgentActivityRows({
                    write: ({ state: next }) =>
                      Effect.sync(() => {
                        storedRow = next;
                        if (
                          next === null ||
                          (next.phase !== "waiting_for_approval" &&
                            next.phase !== "waiting_for_input")
                        ) {
                          storedQueuedAlerts = {};
                        }
                        return true;
                      }),
                    getForUserThread: () => Effect.sync(() => storedRow),
                    listForUser: () => Effect.sync(() => (storedRow ? [storedRow] : [])),
                    getQueuedAttentionAlerts: () => Effect.sync(() => ({ ...storedQueuedAlerts })),
                    recordQueuedAttentionAlerts: ({ expectedPhase, expectedUpdatedAt, alerts }) =>
                      Effect.sync(() => {
                        if (
                          storedRow?.phase === expectedPhase &&
                          storedRow?.updatedAt === expectedUpdatedAt
                        ) {
                          storedQueuedAlerts = { ...storedQueuedAlerts, ...alerts };
                        }
                      }),
                  }),
                ),
                Layer.succeed(EnvironmentLinks.EnvironmentLinks, makeEnvironmentLinks()),
                Layer.succeed(
                  LiveActivities.LiveActivities,
                  makeLiveActivities({
                    listTargets: () =>
                      Effect.succeed([
                        {
                          ...target("device-1"),
                          push_token: "push-token",
                          activity_push_token: null,
                        },
                      ]),
                  }),
                ),
                Layer.succeed(
                  ApnsDeliveries.ApnsDeliveries,
                  makeApnsDeliveries({
                    sendForTarget: (input) => {
                      if (input.state === null || input.state === undefined) {
                        return Effect.succeed(null);
                      }
                      sentNotifications.push(input.state);
                      return Effect.succeed({
                        deviceId: input.target.device_id,
                        kind: "push_notification",
                        ok: true,
                        queued: true,
                        apnsStatus: null,
                        apnsReason: null,
                        apnsId: null,
                      });
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
});
