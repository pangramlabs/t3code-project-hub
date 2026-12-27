import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import {
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
} from "../persistence/schema.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
} from "./slackTestHelpers.ts";

describe("SlackDeliveryQueueConsumer", () => {
  it.effect(
    "posts a friendly offline notice on tunnel 530 with atomic DB-backed 5-min cooldown across isolates for threads and DMs (P2-4)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const postedNotices: Array<{ readonly url: string; readonly body: string }> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            label: "Ben Devbox",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              return new Response("Tunnel Offline", { status: 530 });
            }
            if (req.url.endsWith("/chat.postMessage")) {
              postedNotices.push({ url: req.url, body: req.bodyText });
              return new Response(JSON.stringify({ ok: true, channel: "C_ENG", ts: "1.1" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("unexpected", { status: 500 });
          });

          const buildConsumerLayer = () =>
            SlackDeliveryQueueConsumer.layer.pipe(
              Layer.provideMerge(
                Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
              ),
              Layer.provideMerge(httpLayer),
              Layer.provideMerge(makeSignerLayer(config)),
              Layer.provideMerge(dbLayer),
            );

          const layerIsolateA = buildConsumerLayer();
          const layerIsolateB = buildConsumerLayer();

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            dmChannelId: "D_BEN",
          }).pipe(Effect.provide(layerIsolateA));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T05PNC06ZAL",
            channelId: "C_ENG",
            threadTs: "1700000000.0100",
            installationId: "inst-ben",
            environmentId: "env-ben",
            authorizedMessageTsJson: ["1700000000.0100"],
            lastInboundAt: "2026-12-08T20:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-08T20:00:00.000Z",
          });

          const isolateA = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(layerIsolateA),
          );
          const isolateB = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(layerIsolateB),
          );

          const threadJob: SlackDeliveryJob = {
            deliveryId: "del-1",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            envelope: {
              kind: "events_api",
              deliveryId: "del-1",
              teamId: "T05PNC06ZAL",
              installationId: "inst-ben",
              envelope: { type: "event_callback" },
            },
            offlineReply: {
              kind: "events_api_notice",
              teamId: "T05PNC06ZAL",
              installationId: "inst-ben",
              channelId: "C_ENG",
              threadTs: "1700000000.0100",
              isDm: false,
            },
          };

          // First 530 on Isolate A posts notice and records last_offline_notice_at in Postgres.
          expect(yield* isolateA.processJob(threadJob, { isFinalAttempt: false })).toBe("ack");
          expect(postedNotices).toHaveLength(1);
          expect(postedNotices[0]?.body).toContain("Ben Devbox");
          expect(postedNotices[0]?.body).toContain("currently offline");

          // Second 530 on Isolate B (different Worker isolate!) within 5 min is rate-limited by DB.
          yield* TestClock.adjust(Duration.minutes(2));
          expect(
            yield* isolateB.processJob(
              { ...threadJob, deliveryId: "del-2" },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(1);

          // After 5 minutes total, a new offline notice is allowed.
          yield* TestClock.adjust(Duration.minutes(4));
          expect(
            yield* isolateB.processJob(
              { ...threadJob, deliveryId: "del-3" },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(2);

          // DM offline cooldown is persisted on relay_slack_installations across isolates.
          const dmJob: SlackDeliveryJob = {
            ...threadJob,
            deliveryId: "del-dm-1",
            offlineReply: {
              kind: "events_api_notice",
              teamId: "T05PNC06ZAL",
              installationId: "inst-ben",
              channelId: "D_BEN",
              threadTs: "1700000000.0200",
              isDm: true,
            },
          };
          expect(yield* isolateA.processJob(dmJob, { isFinalAttempt: false })).toBe("ack");
          expect(postedNotices).toHaveLength(3);
          expect(
            yield* isolateB.processJob(
              { ...dmJob, deliveryId: "del-dm-2" },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(3);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "posts ephemeral notice to valid Slack response_url on interactive 530 and drops non-Slack response_url",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const callbacks: Array<string> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            label: "Ben Devbox",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              return new Response("Tunnel Offline", { status: 530 });
            }
            callbacks.push(req.url);
            return new Response("ok", { status: 200 });
          });

          const testLayer = SlackDeliveryQueueConsumer.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T1",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));
          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T1",
              channelId: "C_ENG",
              threadTs: "1.1",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1.1"],
              lastInboundAt: "2026-12-08T20:00:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
            {
              teamId: "T1",
              channelId: "C_ENG",
              threadTs: "1.2",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1.2"],
              lastInboundAt: "2026-12-08T20:00:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
          ]);

          const service = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(testLayer),
          );

          // Evil non-Slack response_url is blocked by SSRF guard.
          yield* service.processJob(
            {
              deliveryId: "del-ssrf",
              ownerUserId: "user_ben",
              environmentId: "env-ben",
              environmentPublicKey: "pub-ben",
              envelope: {
                kind: "interactive",
                deliveryId: "del-ssrf",
                teamId: "T1",
                installationId: "inst-ben",
                payload: {},
              },
              offlineReply: {
                kind: "interactive_ephemeral",
                teamId: "T1",
                installationId: "inst-ben",
                channelId: "C_ENG",
                threadTs: "1.1",
                isDm: false,
                responseUrl: "https://evil.example.com/hook",
              },
            },
            { isFinalAttempt: false },
          );
          expect(callbacks).toHaveLength(0);

          // Valid hooks.slack.com response_url receives ephemeral offline notice.
          yield* service.processJob(
            {
              deliveryId: "del-ok",
              ownerUserId: "user_ben",
              environmentId: "env-ben",
              environmentPublicKey: "pub-ben",
              envelope: {
                kind: "interactive",
                deliveryId: "del-ok",
                teamId: "T1",
                installationId: "inst-ben",
                payload: {},
              },
              offlineReply: {
                kind: "interactive_ephemeral",
                teamId: "T1",
                installationId: "inst-ben",
                channelId: "C_ENG",
                threadTs: "1.2",
                isDm: false,
                responseUrl: "https://hooks.slack.com/actions/T1/123/abc",
              },
            },
            { isFinalAttempt: false },
          );
          expect(callbacks).toEqual(["https://hooks.slack.com/actions/T1/123/abc"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "silently drops content events for superseded/inactive installations while still delivering control events, and retries transient DB errors (P1-4, P1-6)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const calls: Array<string> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            calls.push(req.url);
            return new Response(null, { status: 202 });
          });

          const testLayer = SlackDeliveryQueueConsumer.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T1",
            installationId: "inst-old",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
            status: "reauth_required",
          }).pipe(Effect.provide(testLayer));

          const service = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(testLayer),
          );

          // Content event for inactive/reauth_required installation is dropped silently (zero tunnel or Slack calls).
          const dropRes = yield* service.processJob(
            {
              deliveryId: "del-drop",
              ownerUserId: "user_ben",
              environmentId: "env-old",
              environmentPublicKey: "pub-old",
              envelope: {
                kind: "events_api",
                deliveryId: "del-drop",
                teamId: "T1",
                installationId: "inst-old",
                envelope: { type: "event_callback" },
              },
              offlineReply: {
                kind: "events_api_notice",
                teamId: "T1",
                installationId: "inst-old",
                channelId: "D_BEN",
                threadTs: "1.1",
                isDm: true,
              },
            },
            { isFinalAttempt: false },
          );
          expect(dropRes).toBe("ack");
          expect(calls).toHaveLength(0);

          // Control event (`revoked` / `superseded`) IS still delivered to the active linked environment!
          yield* db
            .delete(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-old"));
          const controlRes = yield* service.processJob(
            {
              deliveryId: "del-sup",
              ownerUserId: "user_ben",
              environmentId: "env-old",
              environmentPublicKey: "pub-old",
              envelope: {
                kind: "superseded",
                deliveryId: "del-sup",
                teamId: "T1",
                installationId: "inst-old",
                supersededByEnvironmentId: "env-new",
              },
            },
            { isFinalAttempt: false },
          );
          expect(controlRes).toBe("ack");
          expect(calls).toHaveLength(1);
          expect(calls[0]).toContain("/api/project-hub/slack/relay-event");

          // P1-6: Transient DB lookup failure returns "retry" instead of permanently dropping.
          const failingDb = {
            select: () => ({
              from: () => ({
                where: () => ({
                  orderBy: () => ({
                    limit: () =>
                      Effect.fail(
                        new SlackDeliveryQueueConsumer.SlackDeliveryPersistenceError({
                          cause: "transient pg outage",
                        }),
                      ),
                  }),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"];
          const failingLayer = SlackDeliveryQueueConsumer.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(RelayDb.RelayDb, failingDb),
                Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (eff) => eff }),
              ),
            ),
          );
          const failingService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(failingLayer),
          );
          const retryRes = yield* failingService.processJob(
            {
              deliveryId: "del-retry",
              ownerUserId: "user_ben",
              environmentId: "env-old",
              environmentPublicKey: "pub-old",
              envelope: {
                kind: "events_api",
                deliveryId: "del-retry",
                teamId: "T1",
                installationId: "inst-old",
                envelope: { type: "event_callback" },
              },
            },
            { isFinalAttempt: false },
          );
          expect(retryRes).toBe("retry");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "calls message.retry() on final-attempt transient DB failure so Cloudflare Queues routes to DLQ instead of ACK",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const config = makeTestRelayConfig();
          const failingDb = {
            select: () => ({
              from: () => ({
                where: () => ({
                  orderBy: () => ({
                    limit: () =>
                      Effect.fail(
                        new SlackDeliveryQueueConsumer.SlackDeliveryPersistenceError({
                          cause: "transient pg outage",
                        }),
                      ),
                  }),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"];
          const failingLayer = SlackDeliveryQueueConsumer.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(RelayDb.RelayDb, failingDb),
                Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (eff) => eff }),
              ),
            ),
          );

          const job: SlackDeliveryJob = {
            deliveryId: "del-dlq",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            envelope: {
              kind: "events_api",
              deliveryId: "del-dlq",
              teamId: "T1",
              installationId: "inst-ben",
              envelope: { type: "event_callback" },
            },
            offlineReply: {
              kind: "events_api_notice",
              teamId: "T1",
              installationId: "inst-ben",
              channelId: "D_BEN",
              threadTs: "1.1",
              isDm: true,
            },
          };

          let acked = 0;
          let retried = 0;
          const messageTimestamp = DateTime.toDateUtc(yield* DateTime.now);
          yield* SlackDeliveryQueueConsumer.processMessage({
            id: "msg-final",
            timestamp: messageTimestamp,
            attempts: SlackDeliveryQueueConsumer.SLACK_DELIVERY_MAX_RETRIES + 1,
            body: job,
            ack: () => {
              acked += 1;
            },
            retry: () => {
              retried += 1;
            },
          }).pipe(Effect.provide(failingLayer));

          expect(retried).toBe(1);
          expect(acked).toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "posts offline notices for grant-only fanned-out installations with atomic 5-min cooldown and fails closed without an active grant (P2-6)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-27T17:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const postedNotices: Array<{ readonly url: string; readonly body: string }> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_primary",
            environmentId: "env-primary",
            environmentPublicKey: "pub-primary",
            label: "Primary Box",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_grant",
            environmentId: "env-grant",
            environmentPublicKey: "pub-grant",
            label: "Katherine Mac",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/api/project-hub/slack/relay-event")) {
              return new Response("Tunnel Offline", { status: 530 });
            }
            if (req.url.endsWith("/chat.postMessage")) {
              postedNotices.push({ url: req.url, body: req.bodyText });
              return new Response(JSON.stringify({ ok: true, channel: "C_MULTI", ts: "2.1" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("unexpected", { status: 500 });
          });

          const buildLayer = () =>
            SlackDeliveryQueueConsumer.layer.pipe(
              Layer.provideMerge(
                Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
              ),
              Layer.provideMerge(httpLayer),
              Layer.provideMerge(makeSignerLayer(config)),
              Layer.provideMerge(dbLayer),
            );
          const layerA = buildLayer();
          const layerB = buildLayer();

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_GRANT",
            installationId: "inst-primary",
            slackUserId: "U_PRIMARY",
            ownerUserId: "user_primary",
            environmentId: "env-primary",
            environmentPublicKey: "pub-primary",
          }).pipe(Effect.provide(layerA));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_GRANT",
            installationId: "inst-grant",
            slackUserId: "U_GRANT",
            ownerUserId: "user_grant",
            environmentId: "env-grant",
            environmentPublicKey: "pub-grant",
          }).pipe(Effect.provide(layerA));

          // Primary owns the thread route; grant-only installation holds an active thread grant.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_GRANT",
            channelId: "C_MULTI",
            threadTs: "1700000000.9000",
            installationId: "inst-primary",
            environmentId: "env-primary",
            authorizedMessageTsJson: ["1700000000.9000"],
            lastInboundAt: "2026-12-27T17:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-27T17:00:00.000Z",
          });
          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_GRANT",
            channelId: "C_MULTI",
            threadTs: "1700000000.9000",
            installationId: "inst-grant",
            authorizedMessageTsJson: ["1700000000.9000"],
            lastInboundAt: "2026-12-27T17:00:00.000Z",
            expiresAt: "2027-01-27T17:00:00.000Z",
          });

          const isolateA = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(layerA),
          );
          const isolateB = yield* SlackDeliveryQueueConsumer.SlackDeliveryService.pipe(
            Effect.provide(layerB),
          );

          const grantJob: SlackDeliveryJob = {
            deliveryId: "del-grant-1",
            ownerUserId: "user_grant",
            environmentId: "env-grant",
            environmentPublicKey: "pub-grant",
            envelope: {
              kind: "events_api",
              deliveryId: "del-grant-1",
              teamId: "T_GRANT",
              installationId: "inst-grant",
              envelope: { type: "event_callback" },
            },
            offlineReply: {
              kind: "events_api_notice",
              teamId: "T_GRANT",
              installationId: "inst-grant",
              channelId: "C_MULTI",
              threadTs: "1700000000.9000",
              isDm: false,
            },
          };

          // 1. Grant-only installation posts offline notice on tunnel 530.
          expect(yield* isolateA.processJob(grantJob, { isFinalAttempt: false })).toBe("ack");
          expect(postedNotices).toHaveLength(1);
          expect(postedNotices[0]?.body).toContain("Katherine Mac");

          // 2. Second 530 on another isolate within 5 minutes is suppressed by atomic cooldown.
          yield* TestClock.adjust(Duration.minutes(2));
          expect(
            yield* isolateB.processJob(
              { ...grantJob, deliveryId: "del-grant-2" },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(1);

          // 3. After 5 minutes, offline notice is allowed again.
          yield* TestClock.adjust(Duration.minutes(4));
          expect(
            yield* isolateB.processJob(
              { ...grantJob, deliveryId: "del-grant-3" },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(2);

          // 4. Thread without an active grant for inst-grant fails closed (zero notices).
          yield* TestClock.adjust(Duration.minutes(6));
          expect(
            yield* isolateA.processJob(
              {
                ...grantJob,
                deliveryId: "del-grant-unowned",
                offlineReply: { ...grantJob.offlineReply!, threadTs: "1700000000.9999" },
              },
              { isFinalAttempt: false },
            ),
          ).toBe("ack");
          expect(postedNotices).toHaveLength(2);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
