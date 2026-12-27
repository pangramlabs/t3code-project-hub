import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { and, eq } from "drizzle-orm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as RelayDb from "../db.ts";
import {
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";
import * as SlackWebhookIngest from "./SlackWebhookIngest.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
  signSlackWebhookBody,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

const NOW_SECONDS = 1_800_000_000;

const makeSignedSlackRequest = Effect.fn("test.makeSignedSlackRequest")(function* (input: {
  readonly path: "/v1/slack/events" | "/v1/slack/interactions";
  readonly rawBody: string;
  readonly contentType?: string;
  readonly timestampSeconds?: number;
  readonly signatureOverride?: string;
}) {
  const ts = input.timestampSeconds ?? NOW_SECONDS;
  const sig =
    input.signatureOverride ??
    (yield* signSlackWebhookBody({ timestampSeconds: ts, rawBody: input.rawBody }));
  return HttpServerRequest.fromWeb(
    new Request(`https://relay.b3hub.dev${input.path}`, {
      method: "POST",
      headers: {
        "content-type": input.contentType ?? "application/json",
        "x-slack-request-timestamp": String(ts),
        "x-slack-signature": sig,
      },
      body: input.rawBody,
    }),
  );
});

describe("SlackWebhookIngest", () => {
  it.effect(
    "rejects invalid signature / replay before JSON parse and verifies url_verification",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );
          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          // Bad signature on malformed JSON still returns 401 (verified BEFORE JSON parsing).
          const badSigReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: "{not-json",
            signatureOverride: "v0=" + "0".repeat(64),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(badSigReq)).status).toBe(401);

          // Stale timestamp (> 5 min) returns 401.
          const staleReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({ type: "url_verification", challenge: "chal-1" }),
            timestampSeconds: NOW_SECONDS - 301,
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(staleReq)).status).toBe(401);

          // Valid url_verification succeeds.
          const validReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({ type: "url_verification", challenge: "chal-ok" }),
          }).pipe(Effect.provide(testLayer));
          const res = yield* ingest.handleEvents(validReq);
          expect(res.status).toBe(200);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops edge-filtered events with zero Postgres queries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1_000);
      let dbQueries = 0;
      const spyDb = {
        select: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
        insert: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
        update: () => {
          dbQueries += 1;
          throw new Error("DB should not be queried for edge fast-drop");
        },
      } as unknown as RelayDb.RelayDb["Service"];
      const spyDbLayer = Layer.mergeAll(
        Layer.succeed(RelayDb.RelayDb, spyDb),
        Layer.succeed(RelayDb.RelayTransactions, {
          withTransaction: (eff) => eff,
        }),
      );
      const config = makeTestRelayConfig();
      const queued: Array<SlackDeliveryJob> = [];
      const testLayer = SlackWebhookIngest.layer.pipe(
        Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
        Layer.provideMerge(
          Layer.succeed(SlackDeliveryQueueSender, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          }),
        ),
        Layer.provideMerge(SlackRateLimiter.layerAllowAll),
        Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
        Layer.provideMerge(makeSignerLayer(config)),
        Layer.provideMerge(spyDbLayer),
      );
      const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(Effect.provide(testLayer));

      const fastDropEnvelopes = [
        // External Slack Connect channel
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          is_ext_shared_channel: true,
          event: { type: "app_mention", user: "U1", channel: "C1", ts: "1.1" },
        },
        // Enterprise Grid install (both outer flag and authorizations[].is_enterprise_install, including lifecycle)
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          is_enterprise_install: true,
          event: { type: "app_mention", user: "U1", channel: "C1", ts: "1.2" },
        },
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          authorizations: [{ is_enterprise_install: true }],
          event: { type: "app_uninstalled" },
        },
        // Bot message
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: {
            type: "message",
            bot_id: "B1",
            user: "U1",
            channel: "D1",
            channel_type: "im",
            ts: "1.3",
          },
        },
        // Unsupported subtype
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: {
            type: "message",
            subtype: "message_changed",
            user: "U1",
            channel: "D1",
            channel_type: "im",
            ts: "1.4",
          },
        },
        // Top-level non-DM channel message without thread_ts
        {
          type: "event_callback",
          team_id: "T1",
          api_app_id: TEST_SLACK_APP_ID,
          event: { type: "message", user: "U1", channel: "C1", channel_type: "channel", ts: "1.5" },
        },
      ];

      for (const envelope of fastDropEnvelopes) {
        const req = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify(envelope),
        }).pipe(Effect.provide(testLayer));
        const res = yield* ingest.handleEvents(req);
        expect(res.status).toBe(200);
      }

      expect(dbQueries).toBe(0);
      expect(queued).toHaveLength(0);
    }),
  );

  it.effect(
    "isolates multi-user same-workspace traffic: DMs by user, bound threads by thread owner (zero fan-out)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          }).pipe(Effect.provide(testLayer));

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          // 1. Elyas DM routes only to env-elyas and captures dm_channel_id.
          const dmReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ELYAS",
                channel: "D_ELYAS",
                channel_type: "im",
                ts: "1800000000.0001",
                text: "hello",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(dmReq)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-elyas");
          const [elyasRow] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-elyas"));
          expect(elyasRow?.dmChannelId).toBe("D_ELYAS");

          // 2. Ben starts a channel thread via app_mention -> binds thread to env-ben.
          const mentionReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_BEN",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0100",
                text: "<@U_BOT_1> status",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(mentionReq)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // 3. Elyas replies & mentions bot inside Ben's bound thread -> thread ownership wins (routes ONLY to env-ben!).
          const elyasInBenThreadReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0200",
                thread_ts: "1800000000.0100",
                text: "<@U_BOT_1> chiming in",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(elyasInBenThreadReq)).status).toBe(200);
          expect(queued).toHaveLength(3);
          expect(queued[2]?.environmentId).toBe("env-ben");

          // 4. Interaction button click on Ben's owned card in Ben's bound thread routes to env-ben.
          yield* db
            .update(relaySlackThreadRoutes)
            .set({
              authorizedMessageTsJson: ["1800000000.0100", "1800000000.0200", "1800000000.0150"],
            })
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.0100"));
          const interactionPayload = JSON.stringify({
            type: "block_actions",
            api_app_id: TEST_SLACK_APP_ID,
            team: { id: "T05PNC06ZAL" },
            user: { id: "U_BEN" },
            channel: { id: "C_ENG" },
            message: { ts: "1800000000.0150", thread_ts: "1800000000.0100" },
            response_url: "https://hooks.slack.com/actions/T05PNC06ZAL/123/abc",
            actions: [{ action_id: "b3_outbox_opt:0" }],
          });
          const interactionReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/interactions",
            contentType: "application/x-www-form-urlencoded",
            rawBody: new URLSearchParams({ payload: interactionPayload }).toString(),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleInteractions(interactionReq)).status).toBe(200);
          expect(queued).toHaveLength(4);
          expect(queued[3]?.environmentId).toBe("env-ben");
          expect(queued[3]?.envelope.kind).toBe("interactive");
          // P1-5: response_url is stripped from forwarded payload and kept strictly in offlineReply.
          if (queued[3]?.envelope.kind === "interactive") {
            const forwarded = queued[3].envelope.payload as Record<string, unknown>;
            expect("response_url" in forwarded).toBe(false);
          }
          expect(queued[3]?.offlineReply?.responseUrl).toBe(
            "https://hooks.slack.com/actions/T05PNC06ZAL/123/abc",
          );
          // P1-2: routed message ts values were appended to authorized_message_ts_json.
          const [benRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.0100"));
          expect(benRoute?.authorizedMessageTsJson).toEqual([
            "1800000000.0100",
            "1800000000.0200",
            "1800000000.0150",
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed with 500 on DB or queue errors and enforces the 110 KiB queue job cap (P1-6)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const config = makeTestRelayConfig();

          // 1. DB lookup failure returns HTTP 500 instead of silently degrading to null/200.
          const dbFailure = new SlackDeliveryQueueConsumer.SlackDeliveryPersistenceError({
            cause: "postgres connection lost",
          });
          const failingDb = {
            select: () => ({
              from: () => ({
                innerJoin: () => ({
                  innerJoin: () => ({
                    where: () => ({
                      limit: () => Effect.fail(dbFailure),
                    }),
                  }),
                  where: () => ({
                    limit: () => Effect.fail(dbFailure),
                  }),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"];
          const failingDbLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(RelayDb.RelayDb, failingDb),
                Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (eff) => eff }),
              ),
            ),
          );
          const failingIngest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(failingDbLayer),
          );
          const dbFailReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0200",
                thread_ts: "1800000000.0100",
                text: "<@U_BOT_1> ping",
              },
            }),
          }).pipe(Effect.provide(failingDbLayer));
          expect((yield* failingIngest.handleEvents(dbFailReq)).status).toBe(500);

          // 2. Queue send failure returns HTTP 500; oversized jobs trim blocks or fail 413.
          const { db, dbLayer } = yield* makeSlackTestDb;
          let failQueue = true;
          const queued: Array<SlackDeliveryJob> = [];
          const queueTestLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) =>
                  failQueue
                    ? Effect.fail(new Error("queue down") as never)
                    : Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(queueTestLayer));
          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(queueTestLayer),
          );

          const queueFailReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_BEN",
                channel: "D_BEN",
                channel_type: "im",
                ts: "1800000000.0001",
                text: "hello",
              },
            }),
          }).pipe(Effect.provide(queueTestLayer));
          expect((yield* ingest.handleEvents(queueFailReq)).status).toBe(500);

          // Oversized blocks get trimmed so the job fits under 110 KiB.
          failQueue = false;
          const trimmableReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_BEN",
                channel: "D_BEN",
                channel_type: "im",
                ts: "1800000000.0002",
                text: "short message",
                blocks: [
                  { type: "section", text: { type: "mrkdwn", text: "b".repeat(120 * 1024) } },
                ],
              },
            }),
          }).pipe(Effect.provide(queueTestLayer));
          expect((yield* ingest.handleEvents(trimmableReq)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(
            new TextEncoder().encode(JSON.stringify(queued[0])).byteLength,
          ).toBeLessThanOrEqual(SlackWebhookIngest.SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES);

          // Un-trimmable 130 KiB text payload is rejected 413 before queue send.
          const oversizedReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_BEN",
                channel: "D_BEN",
                channel_type: "im",
                ts: "1800000000.0003",
                text: "t".repeat(130 * 1024),
              },
            }),
          }).pipe(Effect.provide(queueTestLayer));
          expect((yield* ingest.handleEvents(oversizedReq)).status).toBe(413);
          expect(queued).toHaveLength(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("handles app_uninstalled and tokens_revoked lifecycle events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1_000);
        const { db, dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const queued: Array<SlackDeliveryJob> = [];

        const testLayer = SlackWebhookIngest.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(
            Layer.succeed(SlackDeliveryQueueSender, {
              send: (job) => Effect.sync(() => void queued.push(job)),
            }),
          ),
          Layer.provideMerge(SlackRateLimiter.layerAllowAll),
          Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );

        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_UNINST",
          botUserId: "U_BOT_UNINST",
          installationId: "inst-u1",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-u1",
          environmentPublicKey: "pub-u1",
        }).pipe(Effect.provide(testLayer));
        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_REVOKE",
          botUserId: "U_BOT_REV",
          installationId: "inst-r1",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-r1",
          environmentPublicKey: "pub-r1",
        }).pipe(Effect.provide(testLayer));

        const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(Effect.provide(testLayer));

        const uninstReq = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify({
            type: "event_callback",
            team_id: "T_UNINST",
            api_app_id: TEST_SLACK_APP_ID,
            event: { type: "app_uninstalled" },
          }),
        }).pipe(Effect.provide(testLayer));
        expect((yield* ingest.handleEvents(uninstReq)).status).toBe(200);

        const revokeReq = yield* makeSignedSlackRequest({
          path: "/v1/slack/events",
          rawBody: JSON.stringify({
            type: "event_callback",
            team_id: "T_REVOKE",
            api_app_id: TEST_SLACK_APP_ID,
            event: { type: "tokens_revoked", tokens: { bot: ["U_BOT_REV"] } },
          }),
        }).pipe(Effect.provide(testLayer));
        expect((yield* ingest.handleEvents(revokeReq)).status).toBe(200);

        const workspaces = yield* db.select().from(relaySlackWorkspaces);
        expect(
          workspaces.every((w) => w.status === "revoked" && w.botTokenCiphertext === null),
        ).toBe(true);
        const installations = yield* db.select().from(relaySlackInstallations);
        expect(installations.every((i) => i.status === "reauth_required")).toBe(true);
        expect(
          queued.map((j) => (j.envelope.kind === "revoked" ? j.envelope.reason : null)),
        ).toEqual(["app_uninstalled", "tokens_revoked"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "routes a concurrent first-mention loser to the winning thread owner instead of the losing sender",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          let injectConcurrentWinner = false;
          const racingDb = new Proxy(db, {
            get(target, prop, receiver) {
              if (prop === "insert") {
                return (table: unknown) => {
                  const builder = target.insert(table as never);
                  if (injectConcurrentWinner && table === relaySlackThreadRoutes) {
                    injectConcurrentWinner = false;
                    return {
                      values: (values: unknown) => {
                        const valBuilder = builder.values(values as never);
                        return {
                          onConflictDoNothing: (cfg: unknown) => ({
                            returning: (fields: unknown) =>
                              db
                                .insert(relaySlackThreadRoutes)
                                .values({
                                  teamId: "T05PNC06ZAL",
                                  channelId: "C_ENG",
                                  threadTs: "1800000000.0500",
                                  installationId: "inst-ben",
                                  environmentId: "env-ben",
                                  authorizedMessageTsJson: ["1800000000.0500"],
                                  lastInboundAt: "2027-01-15T08:00:00.000Z",
                                  lastOfflineNoticeAt: null,
                                  expiresAt: "2027-02-14T08:00:00.000Z",
                                })
                                .pipe(
                                  Effect.andThen(
                                    valBuilder
                                      .onConflictDoNothing(cfg as never)
                                      .returning(fields as never),
                                  ),
                                ),
                          }),
                        };
                      },
                    };
                  }
                  return builder;
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }) as RelayDb.RelayDb["Service"];

          const racingDbLayer = Layer.mergeAll(
            Layer.succeed(RelayDb.RelayDb, racingDb),
            Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (eff) => eff }),
          );

          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(racingDbLayer),
          );

          const seedLayer = Layer.mergeAll(dbLayer, makeSignerLayer(config));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(seedLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          }).pipe(Effect.provide(seedLayer));

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          injectConcurrentWinner = true;
          const elyasMentionReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T05PNC06ZAL",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                channel_type: "channel",
                ts: "1800000000.0501",
                thread_ts: "1800000000.0500",
                text: "<@U_BOT_1> concurrent mention",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(elyasMentionReq)).status).toBe(200);

          expect(queued).toHaveLength(1);
          expect(queued[0]?.ownerUserId).toBe("user_ben");
          expect(queued[0]?.environmentId).toBe("env-ben");
          expect(queued[0]?.environmentPublicKey).toBe("pub-ben");
          if (queued[0]?.envelope.kind === "events_api") {
            expect(queued[0].envelope.installationId).toBe("inst-ben");
          }

          const [route] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.0500"));
          expect(route?.installationId).toBe("inst-ben");
          expect(route?.authorizedMessageTsJson).toEqual(["1800000000.0500", "1800000000.0501"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "propagates revocation notification queue enqueue failures to HTTP 500 on app_uninstalled and tokens_revoked",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: () => Effect.fail(new Error("queue unavailable") as never),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_UNINST_FAIL",
            botUserId: "U_BOT_UNINST",
            installationId: "inst-uf1",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-uf1",
            environmentPublicKey: "pub-uf1",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_REVOKE_FAIL",
            botUserId: "U_BOT_REV",
            installationId: "inst-rf1",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-rf1",
            environmentPublicKey: "pub-rf1",
          }).pipe(Effect.provide(testLayer));

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          const uninstReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNINST_FAIL",
              api_app_id: TEST_SLACK_APP_ID,
              event: { type: "app_uninstalled" },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(uninstReq)).status).toBe(500);

          const revokeReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_REVOKE_FAIL",
              api_app_id: TEST_SLACK_APP_ID,
              event: { type: "tokens_revoked", tokens: { bot: ["U_BOT_REV"] } },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(revokeReq)).status).toBe(500);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not poison thread routes on 0-Hub installations (#335) and allows provisional takeover after 60s vs confirmed lock",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = Layer.mergeAll(SlackWebhookIngest.layer, SlackApiProxy.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(
              makeMockHttpClientLayer(
                () =>
                  new Response(JSON.stringify({ ok: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              ),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_335",
            installationId: "inst-alex",
            slackUserId: "U_ALEX",
            ownerUserId: "user_alex",
            environmentId: "env-alex",
            environmentPublicKey: "pub-alex",
            hasEnabledHubs: false,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_335",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_335",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );
          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

          // 1. Alex (0 enabled Hubs) mentions @B3 Hub -> dropped, ZERO thread route created!
          const alexMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ALEX",
                channel: "C_GENERAL",
                ts: "1800000000.0001",
                text: "<@U_BOT_1> hello",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(alexMention)).status).toBe(200);
          expect(queued).toHaveLength(0);
          expect(yield* db.select().from(relaySlackThreadRoutes)).toHaveLength(0);

          // 2. Elyas (has_enabled_hubs = true) mentions @B3 Hub in the same thread -> provisional route (confirmed_at = NULL).
          const elyasMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_GENERAL",
                ts: "1800000000.0002",
                thread_ts: "1800000000.0001",
                text: "<@U_BOT_1> checking",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(elyasMention)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-elyas");
          const [provisional] = yield* db.select().from(relaySlackThreadRoutes);
          expect(provisional?.installationId).toBe("inst-elyas");
          expect(provisional?.confirmedAt).toBeNull();

          // Plain threaded message on an unconfirmed provisional route is dropped.
          const unconfirmedFollowup = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ELYAS",
                channel: "C_GENERAL",
                ts: "1800000000.0003",
                thread_ts: "1800000000.0001",
                text: "anyone there?",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(unconfirmedFollowup)).status).toBe(200);
          expect(queued).toHaveLength(1);

          // 3. After 61s with no confirmation from Elyas, Ben takes over the stale provisional route cleanly!
          yield* TestClock.adjust(Duration.seconds(61));
          const benTakeover = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            timestampSeconds: NOW_SECONDS + 61,
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_BEN",
                channel: "C_GENERAL",
                ts: "1800000061.0004",
                thread_ts: "1800000000.0001",
                text: "<@U_BOT_1> growth: take over",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(benTakeover)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // 4. Ben confirms the route via reactions.add (:eyes:) -> locks the thread to Ben.
          const reactRes = yield* proxy.proxy({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            method: "reactions.add",
            body: { channel: "C_GENERAL", timestamp: "1800000061.0004", name: "eyes" },
          });
          expect(reactRes.status).toBe(200);
          const [confirmed] = yield* db.select().from(relaySlackThreadRoutes);
          expect(confirmed?.installationId).toBe("inst-ben");
          expect(confirmed?.confirmedAt).not.toBeNull();

          // 5. Even 120s later, Elyas's plain app_mention AND plain threaded message stay pinned to confirmed Ben!
          yield* TestClock.adjust(Duration.seconds(120));
          const elyasLaterMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            timestampSeconds: NOW_SECONDS + 181,
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_GENERAL",
                ts: "1800000181.0005",
                thread_ts: "1800000000.0001",
                text: "<@U_BOT_1> follow up",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(elyasLaterMention)).status).toBe(200);
          expect(queued).toHaveLength(3);
          expect(queued[2]?.environmentId).toBe("env-ben");

          const plainThreadedMsg = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            timestampSeconds: NOW_SECONDS + 181,
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_335",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ALEX",
                channel: "C_GENERAL",
                ts: "1800000181.0006",
                thread_ts: "1800000000.0001",
                text: "following up in confirmed thread",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(plainThreadedMsg)).status).toBe(200);
          expect(queued).toHaveLength(4);
          expect(queued[3]?.environmentId).toBe("env-ben");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "routes subteam aliases, Shared Hub Channels, leading <#C...> tags, and authorizes cross-owner conversations.replies & replies without hijacking confirmed threads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          // Pure token extraction checks.
          expect(
            SlackWebhookIngest.extractSubteamIds(
              "<!subteam^S0GROWTH1|@hub-growth> and <!subteam^S0ENG0001> and <!subteam^S0GROWTH1>",
            ),
          ).toEqual(["S0GROWTH1", "S0ENG0001"]);
          expect(
            SlackWebhookIngest.extractLeadingChannelTagId("<@U_BOT_1> <#C0GROWTH1|growth> hi"),
          ).toBe("C0GROWTH1");
          expect(SlackWebhookIngest.extractLeadingChannelTagId("<@U_BOT_1> <#C0GROWTH1|> hi")).toBe(
            "C0GROWTH1",
          );
          expect(SlackWebhookIngest.extractLeadingChannelTagId("<@U_BOT_1> <#C0GROWTH1> hi")).toBe(
            "C0GROWTH1",
          );
          expect(
            SlackWebhookIngest.extractLeadingChannelTagId("<@U_BOT_1> see <#C0GROWTH1|growth>"),
          ).toBeNull();

          const testLayer = Layer.mergeAll(SlackWebhookIngest.layer, SlackApiProxy.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                if (req.url.endsWith("/chat.postMessage")) {
                  return new Response(
                    JSON.stringify({ ok: true, channel: "C_ENG", ts: "1800000010.9000" }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                return new Response(JSON.stringify({ ok: true, messages: [] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_UNIFIED",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_UNIFIED",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));

          // Claim Shared Hub Channel C0GROWTH1 and subteam alias S0GROWTH1 for inst-ben.
          yield* db.insert(relaySlackChannelRoutes).values({
            teamId: "T_UNIFIED",
            channelId: "C0GROWTH1",
            installationId: "inst-ben",
            environmentId: "env-ben",
            updatedAt: "2026-12-22T19:00:00.000Z",
          });
          yield* db.insert(relaySlackAliasRoutes).values({
            teamId: "T_UNIFIED",
            aliasType: "subteam",
            aliasKey: "S0GROWTH1",
            installationId: "inst-ben",
            environmentId: "env-ben",
            projectId: "proj-growth",
            updatedAt: "2026-12-22T19:00:00.000Z",
          });

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );
          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

          // 1. Top-level message mentioning unknown human subteam @engineering drops silently.
          const unknownSubteamReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNIFIED",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_ENG",
                ts: "1800000000.0010",
                text: "cc <!subteam^S0ENG9999|@engineering> deploy green",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(unknownSubteamReq)).status).toBe(200);
          expect(queued).toHaveLength(0);

          // 2. Top-level message mentioning bound subteam <!subteam^S0GROWTH1> routes directly to inst-ben!
          const subteamReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNIFIED",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_ENG",
                ts: "1800000000.0020",
                text: "<!subteam^S0GROWTH1|@hub-growth> summarize onboarding metrics",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(subteamReq)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-ben");

          // 3. app_mention from an unlinked teammate inside Shared Hub Channel C0GROWTH1 routes to inst-ben!
          const sharedChanReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNIFIED",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_UNLINKED",
                channel: "C0GROWTH1",
                ts: "1800000000.0030",
                text: "<@U_BOT_1> what did we decide?",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(sharedChanReq)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // 4. Cross-channel leading <#C0GROWTH1|> app_mention from #C_ENG routes to inst-ben!
          const crossChanReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNIFIED",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_UNLINKED",
                channel: "C_ENG",
                ts: "1800000000.0040",
                text: "<@U_BOT_1> <#C0GROWTH1|> check this chart",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(crossChanReq)).status).toBe(200);
          expect(queued).toHaveLength(3);
          expect(queued[2]?.environmentId).toBe("env-ben");

          // 5. Cross-owner full-thread read authorization (Ben's explicit requirement):
          // Seed a CONFIRMED thread owned by inst-elyas in #C_ENG.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_UNIFIED",
            channelId: "C_ENG",
            threadTs: "1800000000.1000",
            installationId: "inst-elyas",
            environmentId: "env-elyas",
            authorizedMessageTsJson: ["1800000000.1000"],
            confirmedAt: "2026-12-22T18:59:00.000Z",
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-02-15T00:00:00.000Z",
          });

          // Ben tags Ben's Hub inside Elyas's confirmed thread via leading <#C0GROWTH1|growth>.
          const crossOwnerTagReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_UNIFIED",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_BEN",
                channel: "C_ENG",
                ts: "1800000000.1050",
                thread_ts: "1800000000.1000",
                text: "<@U_BOT_1> <#C0GROWTH1|growth> weigh in on this thread",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(crossOwnerTagReq)).status).toBe(200);
          expect(queued).toHaveLength(4);
          expect(queued[3]?.environmentId).toBe("env-ben");

          // Elyas's confirmed thread route is preserved untouched.
          const [elyasConfirmed] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.1000"));
          expect(elyasConfirmed?.installationId).toBe("inst-elyas");

          // Ben's installation now has a thread grant and can read full thread, react to tagging msg, and post reply!
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const repliesRes = yield* proxy.proxy({
            caller: benCaller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1800000000.1000", limit: 50 },
          });
          expect(repliesRes.status).toBe(200);

          const reactTagRes = yield* proxy.proxy({
            caller: benCaller,
            method: "reactions.add",
            body: { channel: "C_ENG", timestamp: "1800000000.1050", name: "eyes" },
          });
          expect(reactTagRes.status).toBe(200);

          // Ben still CANNOT react to or edit Elyas's original message (fail-closed!).
          const reactForeignRes = yield* proxy.proxy({
            caller: benCaller,
            method: "reactions.add",
            body: { channel: "C_ENG", timestamp: "1800000000.1000", name: "eyes" },
          });
          expect(reactForeignRes.status).toBe(403);

          const postReplyRes = yield* proxy.proxy({
            caller: benCaller,
            method: "chat.postMessage",
            body: {
              channel: "C_ENG",
              thread_ts: "1800000000.1000",
              text: "Growth Hub perspective",
            },
          });
          expect(postReplyRes.status).toBe(200);

          // Grant now tracks Ben's posted message ts, so Ben can update own card & button clicks route to Ben!
          const [grantRow] = yield* db
            .select()
            .from(relaySlackThreadGrants)
            .where(
              and(
                eq(relaySlackThreadGrants.threadTs, "1800000000.1000"),
                eq(relaySlackThreadGrants.installationId, "inst-ben"),
              ),
            );
          expect(grantRow?.authorizedMessageTsJson).toEqual(["1800000000.1050", "1800000010.9000"]);

          const cardClickReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/interactions",
            contentType: "application/x-www-form-urlencoded",
            rawBody: new URLSearchParams({
              payload: JSON.stringify({
                type: "block_actions",
                api_app_id: TEST_SLACK_APP_ID,
                team: { id: "T_UNIFIED" },
                user: { id: "U_BEN" },
                channel: { id: "C_ENG" },
                message: { ts: "1800000010.9000", thread_ts: "1800000000.1000" },
                actions: [{ action_id: "b3_outbox_opt:0" }],
              }),
            }).toString(),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleInteractions(cardClickReq)).status).toBe(200);
          expect(queued).toHaveLength(5);
          expect(queued[4]?.environmentId).toBe("env-ben");

          // After 5-minute window expires, Ben's conversations.replies fails closed (403).
          yield* TestClock.adjust(Duration.minutes(6));
          const expiredReplies = yield* proxy.proxy({
            caller: benCaller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1800000000.1000", limit: 50 },
          });
          expect(expiredReplies.status).toBe(403);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces interactive messageTs ownership (P1-3), single delivery on bot-addressed threaded messages (P1-4), 0-Hub lookup exclusion + legacy null routing (P1-5, P1-6), and interactive identity isolation (P1-7)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = Layer.mergeAll(SlackWebhookIngest.layer, SlackApiProxy.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(
              makeMockHttpClientLayer(
                () =>
                  new Response(JSON.stringify({ ok: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              ),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_R1",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_R1",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_R1",
            installationId: "inst-zero",
            slackUserId: "U_ZERO",
            ownerUserId: "user_zero",
            environmentId: "env-zero",
            environmentPublicKey: "pub-zero",
            hasEnabledHubs: false,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_R1",
            installationId: "inst-legacy",
            slackUserId: "U_LEGACY",
            ownerUserId: "user_legacy",
            environmentId: "env-legacy",
            environmentPublicKey: "pub-legacy",
            hasEnabledHubs: null,
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackChannelRoutes).values([
            {
              teamId: "T_R1",
              channelId: "C0GROWTH1",
              installationId: "inst-ben",
              environmentId: "env-ben",
              updatedAt: "2026-12-22T19:00:00.000Z",
            },
            {
              teamId: "T_R1",
              channelId: "C0ZEROCH1",
              installationId: "inst-zero",
              environmentId: "env-zero",
              updatedAt: "2026-12-22T19:00:00.000Z",
            },
          ]);
          yield* db.insert(relaySlackAliasRoutes).values([
            {
              teamId: "T_R1",
              aliasType: "subteam",
              aliasKey: "S0GROWTH1",
              installationId: "inst-ben",
              environmentId: "env-ben",
              projectId: "proj-growth",
              updatedAt: "2026-12-22T19:00:00.000Z",
            },
            {
              teamId: "T_R1",
              aliasType: "subteam",
              aliasKey: "S0ZEROAL1",
              installationId: "inst-zero",
              environmentId: "env-zero",
              projectId: "proj-zero",
              updatedAt: "2026-12-22T19:00:00.000Z",
            },
          ]);
          // Elyas owns confirmed thread 1800000000.2000 in C_ENG.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_R1",
            channelId: "C_ENG",
            threadTs: "1800000000.2000",
            installationId: "inst-elyas",
            environmentId: "env-elyas",
            authorizedMessageTsJson: ["1800000000.2000"],
            confirmedAt: "2026-12-22T18:55:00.000Z",
            lastInboundAt: "2026-12-22T18:55:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-02-15T00:00:00.000Z",
          });
          // Ben previously posted card 1800000000.2050 via a grant that has now expired.
          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_R1",
            channelId: "C_ENG",
            threadTs: "1800000000.2000",
            installationId: "inst-ben",
            authorizedMessageTsJson: ["1800000000.2050"],
            lastInboundAt: "2026-12-22T18:00:00.000Z",
            expiresAt: "2026-12-22T18:30:00.000Z",
          });

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );
          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

          // P1-3: Clicking Ben's expired grant card inside Elyas's confirmed thread drops cleanly (200),
          // delivers 0 events to Elyas, and does NOT authorize Elyas for chat.update on Ben's card.
          const expiredCardClick = yield* makeSignedSlackRequest({
            path: "/v1/slack/interactions",
            contentType: "application/x-www-form-urlencoded",
            rawBody: new URLSearchParams({
              payload: JSON.stringify({
                type: "block_actions",
                api_app_id: TEST_SLACK_APP_ID,
                team: { id: "T_R1" },
                user: { id: "U_ELYAS", team_id: "T_R1" },
                channel: { id: "C_ENG" },
                message: { ts: "1800000000.2050", thread_ts: "1800000000.2000" },
                actions: [{ action_id: "b3_outbox_opt:0" }],
              }),
            }).toString(),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleInteractions(expiredCardClick)).status).toBe(200);
          expect(queued).toHaveLength(0);

          const elyasUpdateRes = yield* proxy.proxy({
            caller: { environmentId: "env-elyas", environmentPublicKey: "pub-elyas" },
            method: "chat.update",
            body: { channel: "C_ENG", ts: "1800000000.2050", text: "hijacked" },
          });
          expect(elyasUpdateRes.status).toBe(403);

          // P1-7: Foreign user.team_id, is_stranger, is_bot, and deleted interactions drop cleanly
          // without delivering or mutating Elyas's route lastInboundAt.
          const [routeBeforeInvalidClicks] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.2000"));
          for (const badUser of [
            { id: "U_EXT", team_id: "T_OTHER" },
            { id: "U_STR", team_id: "T_R1", is_stranger: true },
            { id: "U_BOTX", team_id: "T_R1", is_bot: true },
            { id: "U_GONE", team_id: "T_R1", deleted: true },
          ]) {
            const badInteraction = yield* makeSignedSlackRequest({
              path: "/v1/slack/interactions",
              contentType: "application/x-www-form-urlencoded",
              rawBody: new URLSearchParams({
                payload: JSON.stringify({
                  type: "block_actions",
                  api_app_id: TEST_SLACK_APP_ID,
                  team: { id: "T_R1" },
                  user: badUser,
                  channel: { id: "C_ENG" },
                  message: { ts: "1800000000.2000", thread_ts: "1800000000.2000" },
                  actions: [{ action_id: "b3_outbox_opt:0" }],
                }),
              }).toString(),
            }).pipe(Effect.provide(testLayer));
            expect((yield* ingest.handleInteractions(badInteraction)).status).toBe(200);
          }
          expect(queued).toHaveLength(0);
          const [routeAfterInvalidClicks] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.2000"));
          expect(routeAfterInvalidClicks?.lastInboundAt).toBe(
            routeBeforeInvalidClicks?.lastInboundAt,
          );

          // P1-4: `@B3 Hub #growth` inside Elyas's confirmed thread emits BOTH `message` and
          // `app_mention` from Slack — ONLY Ben receives 1 event; Elyas receives 0!
          const threadedBotMsg = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_R1",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ELYAS",
                channel: "C_ENG",
                ts: "1800000000.2100",
                thread_ts: "1800000000.2000",
                text: "<@U_BOT_1> <#C0GROWTH1|growth> weigh in",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          const pairedAppMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_R1",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                ts: "1800000000.2100",
                thread_ts: "1800000000.2000",
                text: "<@U_BOT_1> <#C0GROWTH1|growth> weigh in",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(threadedBotMsg)).status).toBe(200);
          expect((yield* ingest.handleEvents(pairedAppMention)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-ben");

          // Combined `<@U_BOT_1> <!subteam^S0GROWTH1>` (`message` + `app_mention`) also delivers ONCE to Ben.
          const bothMsg = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_R1",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_ELYAS",
                channel: "C_ENG",
                ts: "1800000000.2110",
                text: "<@U_BOT_1> <!subteam^S0GROWTH1|@hub-growth> ping",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          const bothMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_R1",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_ELYAS",
                channel: "C_ENG",
                ts: "1800000000.2110",
                text: "<@U_BOT_1> <!subteam^S0GROWTH1|@hub-growth> ping",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(bothMsg)).status).toBe(200);
          expect((yield* ingest.handleEvents(bothMention)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // P1-5: Installations with has_enabled_hubs = false are excluded across alias, channel, and sender lookups.
          for (const zeroEvent of [
            {
              type: "message",
              user: "U_UNLINKED",
              channel: "C_ENG",
              ts: "1800000000.2200",
              text: "<!subteam^S0ZEROAL1|@zero-hub> hi",
            },
            {
              type: "app_mention",
              user: "U_UNLINKED",
              channel: "C0ZEROCH1",
              ts: "1800000000.2201",
              text: "<@U_BOT_1> hi",
            },
            {
              type: "app_mention",
              user: "U_ZERO",
              channel: "C_GENERAL",
              ts: "1800000000.2202",
              text: "<@U_BOT_1> hi",
            },
          ]) {
            const req = yield* makeSignedSlackRequest({
              path: "/v1/slack/events",
              rawBody: JSON.stringify({
                type: "event_callback",
                team_id: "T_R1",
                api_app_id: TEST_SLACK_APP_ID,
                event: zeroEvent,
              }),
            }).pipe(Effect.provide(testLayer));
            expect((yield* ingest.handleEvents(req)).status).toBe(200);
          }
          expect(queued).toHaveLength(2);

          // P1-6: Legacy .44-.50 install (has_enabled_hubs = NULL) still routes first @B3 Hub mention provisionally.
          const legacyMention = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_R1",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_LEGACY",
                channel: "C_GENERAL",
                ts: "1800000000.2300",
                text: "<@U_BOT_1> legacy first mention",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(legacyMention)).status).toBe(200);
          expect(queued).toHaveLength(3);
          expect(queued[2]?.environmentId).toBe("env-legacy");
          const [legacyRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.2300"));
          expect(legacyRoute?.installationId).toBe("inst-legacy");
          expect(legacyRoute?.confirmedAt).toBeNull();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "accepts file_share events with/without text, rejects other subtypes, and preserves compact file stubs when trimming",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = SlackWebhookIngest.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_FILES",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            dmChannelId: "D0BEN0001",
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_FILES",
            channelId: "C0ENG0001",
            threadTs: "1800000000.0100",
            installationId: "inst-ben",
            environmentId: "env-ben",
            authorizedMessageTsJson: ["1800000000.0100"],
            confirmedAt: "2026-12-22T19:00:00.000Z",
            lastInboundAt: "2026-12-22T19:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });

          yield* db.insert(relaySlackAliasRoutes).values({
            teamId: "T_FILES",
            aliasType: "subteam",
            aliasKey: "S0GROWTH1",
            installationId: "inst-ben",
            environmentId: "env-ben",
            projectId: "proj-growth",
            updatedAt: "2026-12-22T19:00:00.000Z",
          });

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );

          // 1. Captionless file_share in DM is delivered.
          const dmImageReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FILES",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                subtype: "file_share",
                user: "U_BEN",
                channel: "D0BEN0001",
                channel_type: "im",
                ts: "1800000000.0200",
                text: "",
                files: [
                  {
                    id: "F01234567",
                    name: "shot.png",
                    mimetype: "image/png",
                    filetype: "png",
                    size: 1024,
                    mode: "hosted",
                  },
                ],
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(dmImageReq)).status).toBe(200);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.environmentId).toBe("env-ben");

          // 2. Captionless file_share in a confirmed bound thread is delivered.
          const threadImageReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FILES",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                subtype: "file_share",
                user: "U_OTHER",
                channel: "C0ENG0001",
                channel_type: "channel",
                thread_ts: "1800000000.0100",
                ts: "1800000000.0201",
                files: [{ id: "F01234568", name: "bug.png", mimetype: "image/png" }],
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(threadImageReq)).status).toBe(200);
          expect(queued).toHaveLength(2);
          expect(queued[1]?.environmentId).toBe("env-ben");

          // 3. Top-level channel file_share with <!subteam^S...> alias routes properly.
          const subteamImageReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FILES",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                subtype: "file_share",
                user: "U_OTHER",
                channel: "C0UNBOUND",
                channel_type: "channel",
                ts: "1800000000.0202",
                text: "<!subteam^S0GROWTH1|@hub-growth> check this",
                files: [{ id: "F01234569", name: "chart.png", mimetype: "image/png" }],
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(subteamImageReq)).status).toBe(200);
          expect(queued).toHaveLength(3);

          // 4. Dropped cases: unbound channel file_share, unbound thread file_share, empty file_share, other subtypes.
          for (const droppedEvent of [
            {
              type: "message",
              subtype: "file_share",
              user: "U_BEN",
              channel: "C0UNBOUND",
              channel_type: "channel",
              ts: "1800000000.0300",
              text: "",
              files: [{ id: "F01234570", name: "nope.png", mimetype: "image/png" }],
            },
            {
              type: "message",
              subtype: "file_share",
              user: "U_BEN",
              channel: "C0UNBOUND",
              channel_type: "channel",
              thread_ts: "1800000000.9999",
              ts: "1800000000.0301",
              text: "",
              files: [{ id: "F01234571", name: "nope.png", mimetype: "image/png" }],
            },
            {
              type: "message",
              subtype: "file_share",
              user: "U_BEN",
              channel: "D0BEN0001",
              channel_type: "im",
              ts: "1800000000.0302",
              text: "",
              files: [],
            },
            {
              type: "message",
              subtype: "thread_broadcast",
              user: "U_BEN",
              channel: "D0BEN0001",
              channel_type: "im",
              ts: "1800000000.0303",
              text: "broadcast",
              files: [{ id: "F01234572", name: "nope.png", mimetype: "image/png" }],
            },
            {
              type: "message",
              subtype: "bot_message",
              user: "U_BEN",
              channel: "D0BEN0001",
              channel_type: "im",
              ts: "1800000000.0304",
              text: "bot",
              files: [{ id: "F01234573", name: "nope.png", mimetype: "image/png" }],
            },
            {
              type: "message",
              subtype: "message_changed",
              user: "U_BEN",
              channel: "D0BEN0001",
              channel_type: "im",
              ts: "1800000000.0305",
              text: "edited",
            },
            {
              type: "message",
              subtype: "message_deleted",
              user: "U_BEN",
              channel: "D0BEN0001",
              channel_type: "im",
              ts: "1800000000.0306",
            },
          ]) {
            const req = yield* makeSignedSlackRequest({
              path: "/v1/slack/events",
              rawBody: JSON.stringify({
                type: "event_callback",
                team_id: "T_FILES",
                api_app_id: TEST_SLACK_APP_ID,
                event: droppedEvent,
              }),
            }).pipe(Effect.provide(testLayer));
            expect((yield* ingest.handleEvents(req)).status).toBe(200);
          }
          expect(queued).toHaveLength(3);

          // 5. Oversized payload trims verbose thumbnails/previews and caps files to 8 allowlisted stubs.
          const verboseFiles = Array.from({ length: 10 }, (_, idx) => ({
            id: `F0COMPACT${idx}`,
            name: `img-${idx}.png`,
            mimetype: "image/png",
            filetype: "png",
            size: 1024 + idx,
            mode: "hosted",
            thumb_1024: `https://files.slack.com/t/${"x".repeat(12 * 1024)}`,
            preview_highlight: "<div>" + "h".repeat(2048) + "</div>",
          }));
          const compactableReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FILES",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                subtype: "file_share",
                user: "U_BEN",
                channel: "D0BEN0001",
                channel_type: "im",
                ts: "1800000000.0400",
                text: "screenshots",
                files: verboseFiles,
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(compactableReq)).status).toBe(200);
          expect(queued).toHaveLength(4);
          const compactedJob = queued[3]!;
          expect(
            new TextEncoder().encode(JSON.stringify(compactedJob)).byteLength,
          ).toBeLessThanOrEqual(SlackWebhookIngest.SLACK_DELIVERY_QUEUE_MAX_JOB_BYTES);
          const compactedEvent = (
            compactedJob.envelope as { readonly envelope: Record<string, unknown> }
          ).envelope.event as Record<string, unknown>;
          const compactedFiles = compactedEvent.files as ReadonlyArray<Record<string, unknown>>;
          expect(compactedFiles).toHaveLength(8);
          expect(compactedFiles[0]).toEqual({
            id: "F0COMPACT0",
            name: "img-0.png",
            mimetype: "image/png",
            filetype: "png",
            size: 1024,
            mode: "hosted",
          });
          expect(compactedFiles[0]?.thumb_1024).toBeUndefined();
          expect(compactedFiles[0]?.preview_highlight).toBeUndefined();

          // 6. When even compact file stubs push the payload over 110 KiB, files are dropped completely.
          const fallbackDropReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FILES",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                subtype: "file_share",
                user: "U_BEN",
                channel: "D0BEN0001",
                channel_type: "im",
                ts: "1800000000.0401",
                text: "t".repeat(109 * 1024),
                files: [
                  {
                    id: "F0OVERFLOW",
                    name: "n".repeat(4 * 1024),
                    mimetype: "image/png",
                    filetype: "png",
                    size: 1024,
                    mode: "hosted",
                  },
                ],
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(fallbackDropReq)).status).toBe(200);
          expect(queued).toHaveLength(5);
          const strippedEvent = (
            queued[4]!.envelope as { readonly envelope: Record<string, unknown> }
          ).envelope.event as Record<string, unknown>;
          expect(strippedEvent.files).toBeUndefined();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fans out explicit multi-installation subteam and combined @B3 Hub tags up to MAX_SLACK_FANOUT_TARGETS while preserving confirmed thread isolation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          const testLayer = Layer.mergeAll(SlackWebhookIngest.layer, SlackApiProxy.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(
              makeMockHttpClientLayer(
                () =>
                  new Response(
                    JSON.stringify({
                      ok: true,
                      channel: "C_MULTI",
                      ts: "1800000099.0001",
                      messages: [],
                    }),
                    {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    },
                  ),
              ),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          // Seed 6 active installations in the same workspace (T_FANOUT).
          for (let i = 1; i <= 6; i += 1) {
            yield* seedEnvironmentLink(db, {
              userId: `user_${i}`,
              environmentId: `env-${i}`,
              environmentPublicKey: `pub-${i}`,
            });
            yield* seedSlackWorkspaceAndInstallation(db, {
              teamId: "T_FANOUT",
              installationId: `inst-${i}`,
              slackUserId: `U_OWNER_${i}`,
              ownerUserId: `user_${i}`,
              environmentId: `env-${i}`,
              environmentPublicKey: `pub-${i}`,
              hasEnabledHubs: true,
            }).pipe(Effect.provide(testLayer));
          }

          yield* db.insert(relaySlackAliasRoutes).values([
            ...Array.from({ length: 6 }, (_, idx) => ({
              teamId: "T_FANOUT",
              aliasType: "subteam" as const,
              aliasKey: `S0INST${idx + 1}`,
              installationId: `inst-${idx + 1}`,
              environmentId: `env-${idx + 1}`,
              projectId: `proj-${idx + 1}`,
              updatedAt: "2026-12-27T12:00:00.000Z",
            })),
            // Second subteam belonging to inst-1 (tests per-installation deduplication).
            {
              teamId: "T_FANOUT",
              aliasType: "subteam",
              aliasKey: "S0INST1B",
              installationId: "inst-1",
              environmentId: "env-1",
              projectId: "proj-1b",
              updatedAt: "2026-12-27T12:00:00.000Z",
            },
          ]);
          yield* db.insert(relaySlackChannelRoutes).values({
            teamId: "T_FANOUT",
            channelId: "C0INST2",
            installationId: "inst-2",
            environmentId: "env-2",
            updatedAt: "2026-12-27T12:00:00.000Z",
          });
          // Seed a confirmed thread owned by inst-1.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_FANOUT",
            channelId: "C_MULTI",
            threadTs: "1800000000.5000",
            installationId: "inst-1",
            environmentId: "env-1",
            authorizedMessageTsJson: ["1800000000.5000"],
            confirmedAt: "2026-12-27T11:55:00.000Z",
            lastInboundAt: "2026-12-27T11:55:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-02-15T00:00:00.000Z",
          });

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );
          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

          // 1. Two distinct installations' subteams in one message -> fans out 2 jobs + grants both thread access.
          const twoSubteamsReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_MULTI",
                ts: "1800000000.6001",
                text: "<!subteam^S0INST1|@kat-hub> <!subteam^S0INST2|@pangram-next> compare notes",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(twoSubteamsReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-1", "env-2"]);

          // Both installations can read the thread, react to the message, and post replies.
          for (const caller of [
            { environmentId: "env-1", environmentPublicKey: "pub-1" },
            { environmentId: "env-2", environmentPublicKey: "pub-2" },
          ]) {
            expect(
              (yield* proxy.proxy({
                caller,
                method: "conversations.replies",
                body: { channel: "C_MULTI", ts: "1800000000.6001", limit: 20 },
              })).status,
            ).toBe(200);
            expect(
              (yield* proxy.proxy({
                caller,
                method: "chat.postMessage",
                body: {
                  channel: "C_MULTI",
                  thread_ts: "1800000000.6001",
                  text: `reply from ${caller.environmentId}`,
                },
              })).status,
            ).toBe(200);
          }

          // 2. Two subteams belonging to the SAME installation deduplicate to 1 delivery job.
          queued.length = 0;
          const sameInstReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_MULTI",
                ts: "1800000000.6002",
                text: "<!subteam^S0INST1> <!subteam^S0INST1B> both on inst-1",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(sameInstReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-1"]);

          // 3. Fan-out is strictly capped at MAX_SLACK_FANOUT_TARGETS (5) in order of appearance.
          queued.length = 0;
          const sixSubteamsReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_MULTI",
                ts: "1800000000.6003",
                text: "<!subteam^S0INST1> <!subteam^S0INST2> <!subteam^S0INST3> <!subteam^S0INST4> <!subteam^S0INST5> <!subteam^S0INST6> all",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(sixSubteamsReq)).status).toBe(200);
          expect(queued).toHaveLength(SlackWebhookIngest.MAX_SLACK_FANOUT_TARGETS);
          expect(queued.map((j) => j.environmentId)).toEqual([
            "env-1",
            "env-2",
            "env-3",
            "env-4",
            "env-5",
          ]);

          // 4. Combined subteam (inst-3) + leading <#C0INST2> channel tag (inst-2) fans out to both.
          queued.length = 0;
          const subteamPlusChannelTagReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_UNLINKED",
                channel: "C_MULTI",
                ts: "1800000000.6004",
                text: "<!subteam^S0INST3> <@U_BOT_1> <#C0INST2|inst2> weigh in together",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(subteamPlusChannelTagReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-3", "env-2"]);

          // 5. Combined subteam (inst-2) + @B3 Hub <hub> inside inst-1's confirmed thread fans out
          // to BOTH without clobbering inst-1's confirmed route.
          queued.length = 0;
          const combinedInConfirmedReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_OWNER_1",
                channel: "C_MULTI",
                ts: "1800000000.5010",
                thread_ts: "1800000000.5000",
                text: "<!subteam^S0INST2> <@U_BOT_1> pangram-next what do you both think?",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(combinedInConfirmedReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-2", "env-1"]);

          const [confirmedRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.5000"));
          expect(confirmedRoute?.installationId).toBe("inst-1");

          // 6. Untagged follow-up in the confirmed thread still routes ONLY to inst-1 (zero fan-out).
          queued.length = 0;
          const untaggedFollowUpReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_FANOUT",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "message",
                user: "U_UNLINKED",
                channel: "C_MULTI",
                ts: "1800000000.5020",
                thread_ts: "1800000000.5000",
                text: "thanks, can you clarify part 2?",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(untaggedFollowUpReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-1"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the full multi-installation recipient set across Slack webhook retries after a partial queue failure (P1-3)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_SECONDS * 1_000);
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];
          let sendCount = 0;

          const testLayer = Layer.mergeAll(SlackWebhookIngest.layer, SlackApiProxy.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => {
                  sendCount += 1;
                  // Fail the 2nd send of Attempt 1 so Slack retries the webhook after provisional route creation.
                  if (sendCount === 2) {
                    return Effect.die("transient queue outage");
                  }
                  return Effect.sync(() => void queued.push(job));
                },
              }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(
              makeMockHttpClientLayer(
                () =>
                  new Response(JSON.stringify({ ok: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              ),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          for (const entry of [
            { idx: 1, slackUserId: "U_OWNER_1" },
            { idx: 2, slackUserId: "U_OWNER_2" },
          ]) {
            yield* seedEnvironmentLink(db, {
              userId: `user_${entry.idx}`,
              environmentId: `env-${entry.idx}`,
              environmentPublicKey: `pub-${entry.idx}`,
            });
            yield* seedSlackWorkspaceAndInstallation(db, {
              teamId: "T_RETRY",
              installationId: `inst-${entry.idx}`,
              slackUserId: entry.slackUserId,
              ownerUserId: `user_${entry.idx}`,
              environmentId: `env-${entry.idx}`,
              environmentPublicKey: `pub-${entry.idx}`,
              hasEnabledHubs: true,
            }).pipe(Effect.provide(testLayer));
          }
          yield* db.insert(relaySlackAliasRoutes).values({
            teamId: "T_RETRY",
            aliasType: "subteam",
            aliasKey: "S0INST1",
            installationId: "inst-1",
            environmentId: "env-1",
            projectId: "proj-1",
            updatedAt: "2026-12-27T12:00:00.000Z",
          });

          const ingest = yield* SlackWebhookIngest.SlackWebhookIngest.pipe(
            Effect.provide(testLayer),
          );
          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const rawBody = JSON.stringify({
            type: "event_callback",
            team_id: "T_RETRY",
            api_app_id: TEST_SLACK_APP_ID,
            event: {
              type: "app_mention",
              user: "U_OWNER_2",
              channel: "C_FRESH",
              ts: "1800000000.7001",
              text: "<!subteam^S0INST1|@kat-hub> <@U_BOT_1> pangram-next compare",
            },
          });

          // Attempt 1 fails mid-fan-out after inst-1 claimed the fresh provisional thread route.
          const attempt1 = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody,
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(attempt1)).status).toBe(500);

          // Before Slack retries, inst-1 adds :eyes:, promoting confirmed_at from NULL to non-NULL!
          const eyesRes = yield* proxy.proxy({
            caller: { environmentId: "env-1", environmentPublicKey: "pub-1" },
            method: "reactions.add",
            body: { channel: "C_FRESH", timestamp: "1800000000.7001", name: "eyes" },
          });
          expect(eyesRes.status).toBe(200);
          const [promotedRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.7001"));
          expect(promotedRoute?.confirmedAt).not.toBeNull();

          // Attempt 2 (Slack retry) must still enqueue BOTH inst-1 and owner inst-2 even after route promotion.
          queued.length = 0;
          const attempt2 = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody,
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(attempt2)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-1", "env-2"]);

          // Reversed mention order: `@B3 @KatAlias pangram-next compare` also fans out to BOTH inst-1 and owner inst-2 (P1-2).
          queued.length = 0;
          const reversedReq = yield* makeSignedSlackRequest({
            path: "/v1/slack/events",
            rawBody: JSON.stringify({
              type: "event_callback",
              team_id: "T_RETRY",
              api_app_id: TEST_SLACK_APP_ID,
              event: {
                type: "app_mention",
                user: "U_OWNER_2",
                channel: "C_FRESH",
                ts: "1800000000.7002",
                text: "<@U_BOT_1> <!subteam^S0INST1|@kat-hub> pangram-next compare",
              },
            }),
          }).pipe(Effect.provide(testLayer));
          expect((yield* ingest.handleEvents(reversedReq)).status).toBe(200);
          expect(queued.map((j) => j.environmentId)).toEqual(["env-1", "env-2"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
