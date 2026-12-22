import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { and, eq } from "drizzle-orm";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  relayEnvironmentLinks,
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import {
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
} from "./slackTestHelpers.ts";

describe("SlackApiProxy", () => {
  it.effect("strictly rejects non-allowlisted Slack API methods with 403 method_not_allowed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const testLayer = SlackApiProxy.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void })),
          Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );
        const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));

        for (const forbiddenMethod of [
          "conversations.list",
          "users.list",
          "usergroups.users.update",
          "auth.revoke",
        ]) {
          const res = yield* proxy.proxy({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            method: forbiddenMethod,
            body: {},
          });
          expect(res.status).toBe(403);
          expect(res.body).toEqual({ code: "method_not_allowed", method: forbiddenMethod });
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces DM ownership, strict typed schemas, thread/message ACLs, non-hijacking route tracking, and owner-link revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{
            readonly method: string;
            readonly url: string;
            readonly bodyText: string;
          }> = [];

          const httpLayer = makeMockHttpClientLayer((req) => {
            slackCalls.push({ method: req.method, url: req.url, bodyText: req.bodyText });
            if (req.url.endsWith("/chat.postMessage")) {
              return new Response(
                JSON.stringify({ ok: true, channel: "C_HOME", ts: "1700000000.9999" }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return new Response(JSON.stringify({ ok: true, messages: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            dmChannelId: "D_BEN",
            homeChannelIds: ["C_HOME"],
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            dmChannelId: "D_ELYAS",
            homeChannelIds: ["C_HOME"],
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T05PNC06ZAL",
              channelId: "C_ENG",
              threadTs: "1700000000.0100",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1700000000.0100", "1700000000.0150"],
              lastInboundAt: "2026-12-08T19:58:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
            {
              teamId: "T05PNC06ZAL",
              channelId: "C_HOME",
              threadTs: "1700000000.0500",
              installationId: "inst-elyas",
              environmentId: "env-elyas",
              authorizedMessageTsJson: ["1700000000.0500"],
              lastInboundAt: "2026-12-08T19:59:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:00:00.000Z",
            },
          ]);

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Cross-user DM is blocked.
          const otherDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_ELYAS", text: "nope" },
          });
          expect(otherDm.status).toBe(403);

          // Own DM is allowed, and unknown fields are stripped before forwarding.
          const ownDm = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "D_BEN", text: "hello", username: "spoofed", icon_url: "https://x" },
          });
          expect(ownDm.status).toBe(200);
          const forwardedDmBody = JSON.parse(slackCalls.at(-1)?.bodyText ?? "{}") as Record<
            string,
            unknown
          >;
          expect(forwardedDmBody).toEqual({ channel: "D_BEN", text: "hello" });

          // P1-3: Non-string ts (numeric) on conversations.replies is rejected 400 slack_invalid.
          const numericTs = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: 1700000000.01 as unknown as string, limit: 10 },
          });
          expect(numericTs.status).toBe(400);

          // conversations.replies within 5 minutes of last_inbound_at is allowed (sent via GET).
          const repliesOk = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: {
              channel: "C_ENG",
              ts: "1700000000.0100",
              limit: 10,
              unknown_extra: "dropped",
            },
          });
          expect(repliesOk.status).toBe(200);
          expect(slackCalls.at(-1)?.method).toBe("GET");
          expect(slackCalls.at(-1)?.url).toContain("/conversations.replies?");
          expect(slackCalls.at(-1)?.url).not.toContain("unknown_extra");

          // After 5 minutes have elapsed since last_inbound_at, history/replies are blocked.
          yield* TestClock.adjust(Duration.minutes(4));
          const repliesExpired = yield* proxy.proxy({
            caller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1700000000.0100", limit: 10 },
          });
          expect(repliesExpired.status).toBe(403);

          // P1-2: Threaded post in a shared home channel MUST NOT hijack another tenant's thread!
          const hijackHomeThread = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "C_HOME", thread_ts: "1700000000.0500", text: "hijack" },
          });
          expect(hijackHomeThread.status).toBe(403);
          const [elyasRoute] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1700000000.0500"));
          expect(elyasRoute?.installationId).toBe("inst-elyas");
          expect(elyasRoute?.lastInboundAt).toBe("2026-12-08T19:59:00.000Z");

          // Outbound proactive home-channel post succeeds, records route with null lastInboundAt and authorized_message_ts_json.
          const homePost = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: { channel: "C_HOME", text: "Outbox alert" },
          });
          expect(homePost.status).toBe(200);
          const routes = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1700000000.9999"));
          expect(routes).toHaveLength(1);
          expect(routes[0]?.lastInboundAt).toBeNull();
          expect(routes[0]?.authorizedMessageTsJson).toEqual(["1700000000.9999"]);

          // P1-2: chat.update & reactions.* require target ts in owned thread route (blocked for Elyas's message in C_HOME).
          const updateForeign = yield* proxy.proxy({
            caller,
            method: "chat.update",
            body: { channel: "C_HOME", ts: "1700000000.0500", text: "tampered" },
          });
          expect(updateForeign.status).toBe(403);

          const reactForeign = yield* proxy.proxy({
            caller,
            method: "reactions.add",
            body: { channel: "C_HOME", timestamp: "1700000000.0500", name: "eyes" },
          });
          expect(reactForeign.status).toBe(403);

          // Allowed on own posted message & authorized inbound thread message.
          const updateOwn = yield* proxy.proxy({
            caller,
            method: "chat.update",
            body: { channel: "C_HOME", ts: "1700000000.9999", text: "Updated alert" },
          });
          expect(updateOwn.status).toBe(200);

          const reactInbound = yield* proxy.proxy({
            caller,
            method: "reactions.add",
            body: { channel: "C_ENG", timestamp: "1700000000.0150", name: "white_check_mark" },
          });
          expect(reactInbound.status).toBe(200);

          // P1-4: Unlinking owner's environment_links row immediately cuts off proxy access (even if another user links the env).
          yield* seedEnvironmentLink(db, {
            userId: "user_other",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* db
            .update(relayEnvironmentLinks)
            .set({ revokedAt: "2026-12-08T20:05:00.000Z" })
            .where(
              and(
                eq(relayEnvironmentLinks.userId, "user_ben"),
                eq(relayEnvironmentLinks.environmentId, "env-ben"),
              ),
            );
          const afterUnlink = yield* proxy.proxy({
            caller,
            method: "users.info",
            body: { user: "U_BEN" },
          });
          expect(afterUnlink.status).toBe(401);
          expect(afterUnlink.body).toEqual({
            code: "slack_reauth_required",
            reason: "relay_unlinked",
          });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("maps Slack token_revoked to 401 slack_reauth_required and revokes workspace", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
        const { db, dbLayer } = yield* makeSlackTestDb;
        const config = makeTestRelayConfig();
        const queued: Array<SlackDeliveryJob> = [];

        const httpLayer = makeMockHttpClientLayer(
          () =>
            new Response(JSON.stringify({ ok: false, error: "token_revoked" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );

        const testLayer = SlackApiProxy.layer.pipe(
          Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
          Layer.provideMerge(
            Layer.succeed(SlackDeliveryQueueSender, {
              send: (job) => Effect.sync(() => void queued.push(job)),
            }),
          ),
          Layer.provideMerge(httpLayer),
          Layer.provideMerge(makeSignerLayer(config)),
          Layer.provideMerge(dbLayer),
        );

        yield* seedEnvironmentLink(db, {
          userId: "user_ben",
          environmentId: "env-rev",
          environmentPublicKey: "pub-rev",
        });
        yield* seedSlackWorkspaceAndInstallation(db, {
          teamId: "T_REV",
          installationId: "inst-rev",
          slackUserId: "U_BEN",
          ownerUserId: "user_ben",
          environmentId: "env-rev",
          environmentPublicKey: "pub-rev",
        }).pipe(Effect.provide(testLayer));

        const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
        const res = yield* proxy.proxy({
          caller: { environmentId: "env-rev", environmentPublicKey: "pub-rev" },
          method: "users.info",
          body: { user: "U_BEN" },
        });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ code: "slack_reauth_required", reason: "token_revoked" });

        const [workspace] = yield* db
          .select()
          .from(relaySlackWorkspaces)
          .where(eq(relaySlackWorkspaces.teamId, "T_REV"));
        expect(workspace?.status).toBe("revoked");
        expect(workspace?.botTokenCiphertext).toBeNull();
        const [installation] = yield* db
          .select()
          .from(relaySlackInstallations)
          .where(eq(relaySlackInstallations.installationId, "inst-rev"));
        expect(installation?.status).toBe("reauth_required");
        expect(queued.some((j) => j.envelope.kind === "revoked")).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "sanitizes custom persona fields gated on chat:write.customize, promotes provisional routes, and gates usergroups.users.list on usergroups:read",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          SlackApiProxy.clearSlackDirectoryCache();
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{
            readonly method: string;
            readonly url: string;
            readonly bodyText: string;
          }> = [];

          // Pure sanitization checks.
          expect(
            SlackApiProxy.sanitizeSlackPersonaUsername(`  Growth\u0000\nHub ${"x".repeat(100)}`),
          ).toHaveLength(80);
          expect(SlackApiProxy.sanitizeSlackPersonaUsername("\u0007   ")).toBeUndefined();
          expect(SlackApiProxy.sanitizeSlackPersonaIconEmoji(":chart_with_upwards_trend:")).toBe(
            ":chart_with_upwards_trend:",
          );
          expect(SlackApiProxy.sanitizeSlackPersonaIconEmoji(":UPPER:")).toBeUndefined();
          expect(SlackApiProxy.sanitizeSlackPersonaIconEmoji("not-an-emoji")).toBeUndefined();

          const httpLayer = makeMockHttpClientLayer((req) => {
            slackCalls.push({ method: req.method, url: req.url, bodyText: req.bodyText });
            if (req.url.endsWith("/chat.postMessage")) {
              return new Response(
                JSON.stringify({ ok: true, channel: "C_ENG", ts: "1800000000.2000" }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.includes("/usergroups.users.list?")) {
              return new Response(JSON.stringify({ ok: true, users: ["U_BEN", "U_ALEX"] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_core",
            environmentId: "env-core",
            environmentPublicKey: "pub-core",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_enh",
            environmentId: "env-enh",
            environmentPublicKey: "pub-enh",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_CORE",
            scopes: SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(","),
            installationId: "inst-core",
            slackUserId: "U_CORE",
            ownerUserId: "user_core",
            environmentId: "env-core",
            environmentPublicKey: "pub-core",
            dmChannelId: "D_CORE",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_ENH",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-enh",
            slackUserId: "U_ENH",
            ownerUserId: "user_enh",
            environmentId: "env-enh",
            environmentPublicKey: "pub-enh",
            dmChannelId: "D_ENH",
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_ENH",
            channelId: "C_ENG",
            threadTs: "1800000000.1000",
            installationId: "inst-enh",
            environmentId: "env-enh",
            authorizedMessageTsJson: ["1800000000.1000"],
            confirmedAt: null,
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const coreCaller = { environmentId: "env-core", environmentPublicKey: "pub-core" };
          const enhCaller = { environmentId: "env-enh", environmentPublicKey: "pub-enh" };

          // 1. Core 7-scope workspace strips username & icon_emoji cleanly and blocks usergroups.users.list.
          const corePost = yield* proxy.proxy({
            caller: coreCaller,
            method: "chat.postMessage",
            body: {
              channel: "D_CORE",
              text: "hi",
              username: "Growth Hub",
              icon_emoji: ":rocket:",
              icon_url: "https://evil.example/a.png",
            },
          });
          expect(corePost.status).toBe(200);
          expect(JSON.parse(slackCalls.at(-1)?.bodyText ?? "{}")).toEqual({
            channel: "D_CORE",
            text: "hi",
          });

          const coreUg = yield* proxy.proxy({
            caller: coreCaller,
            method: "usergroups.users.list",
            body: { usergroup: "S0GROWTH01" },
          });
          expect(coreUg.status).toBe(403);

          // 2. Enhanced workspace forwards sanitized username & valid icon_emoji, strips invalid emoji & icon_url,
          //    and promotes the provisional thread route to confirmed_at != null!
          const enhPost = yield* proxy.proxy({
            caller: enhCaller,
            method: "chat.postMessage",
            body: {
              channel: "C_ENG",
              thread_ts: "1800000000.1000",
              text: "hello from persona",
              username: "  Growth\n\u0007 Experiments  ",
              icon_emoji: ":rocket:",
              icon_url: "https://evil.example/a.png",
            },
          });
          expect(enhPost.status).toBe(200);
          expect(JSON.parse(slackCalls.at(-1)?.bodyText ?? "{}")).toEqual({
            channel: "C_ENG",
            thread_ts: "1800000000.1000",
            text: "hello from persona",
            username: "Growth Experiments",
            icon_emoji: ":rocket:",
          });
          const [promoted] = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.threadTs, "1800000000.1000"));
          expect(promoted?.confirmedAt).toBe("2026-12-22T19:00:00.000Z");

          // Invalid icon_emoji is omitted cleanly without failing the reply.
          const invalidEmojiPost = yield* proxy.proxy({
            caller: enhCaller,
            method: "chat.postMessage",
            body: {
              channel: "D_ENH",
              text: "still sends",
              icon_emoji: "NOT_VALID",
            },
          });
          expect(invalidEmojiPost.status).toBe(200);
          expect(JSON.parse(slackCalls.at(-1)?.bodyText ?? "{}")).toEqual({
            channel: "D_ENH",
            text: "still sends",
          });

          // 3. usergroups.users.list validates usergroup ID pattern (400) and succeeds (200) when granted.
          const badUg = yield* proxy.proxy({
            caller: enhCaller,
            method: "usergroups.users.list",
            body: { usergroup: "not-a-subteam" },
          });
          expect(badUg.status).toBe(400);

          const okUg = yield* proxy.proxy({
            caller: enhCaller,
            method: "usergroups.users.list",
            body: { usergroup: "S0GROWTH01" },
          });
          expect(okUg.status).toBe(200);
          expect(okUg.body).toEqual({ ok: true, users: ["U_BEN", "U_ALEX"] });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "getDirectory filters bots/deleted/strangers/foreign-team users, scopes private channels per caller, and honors 5m cache + 1/m refresh cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          SlackApiProxy.clearSlackDirectoryCache();
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          let usersListCalls = 0;

          const httpLayer = makeMockHttpClientLayer((req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/users.list")) {
              usersListCalls += 1;
              return new Response(
                JSON.stringify({
                  ok: true,
                  members: [
                    {
                      id: "U_BEN",
                      team_id: "T_DIR",
                      name: "ben",
                      real_name: "Ben G",
                      deleted: false,
                      is_bot: false,
                      is_app_user: false,
                      is_stranger: false,
                      is_restricted: false,
                      is_ultra_restricted: false,
                      profile: {
                        display_name: "Ben",
                        real_name: "Ben G",
                        image_72: "https://avatars.slack-edge.com/ben.png",
                      },
                    },
                    {
                      id: "U_GUEST",
                      team_id: "T_DIR",
                      name: "contractor",
                      real_name: "Guest User",
                      is_restricted: true,
                      profile: { display_name: "Guest User" },
                    },
                    { id: "USLACKBOT", team_id: "T_DIR", name: "slackbot" },
                    { id: "U_DEL", team_id: "T_DIR", name: "gone", deleted: true },
                    { id: "U_BOT", team_id: "T_DIR", name: "bot", is_bot: true },
                    { id: "U_APP", team_id: "T_DIR", name: "app", is_app_user: true },
                    { id: "U_STRANGER", team_id: "T_DIR", name: "ext", is_stranger: true },
                    {
                      id: "U_CONNECT",
                      team_id: "T_OTHER_ORG",
                      name: "partner",
                      is_stranger: false,
                    },
                  ],
                  response_metadata: { next_cursor: "" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.pathname.endsWith("/usergroups.list")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  usergroups: [
                    {
                      id: "S0GROWTH01",
                      handle: "hub-growth",
                      name: "Growth Hub",
                      user_count: 2,
                      date_delete: 0,
                    },
                    {
                      id: "S0DELETED1",
                      handle: "old-hub",
                      name: "Old Hub",
                      user_count: 0,
                      date_delete: 1700000000,
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.pathname.endsWith("/users.conversations")) {
              const userParam = url.searchParams.get("user");
              if (userParam === "U_BEN") {
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "G0BENPRIV1", name: "ben-private", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (userParam === "U_ELYAS") {
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "G0ELYASPRV", name: "elyas-private", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  channels: [
                    { id: "C0GROWTH01", name: "growth-general", is_private: false },
                    {
                      id: "C0EXTSHARE",
                      name: "ext-partner",
                      is_private: false,
                      is_ext_shared: true,
                    },
                    { id: "C0ARCHIVED", name: "old", is_private: false, is_archived: true },
                    { id: "G0BENPRIV1", name: "ben-private", is_private: true },
                    { id: "G0ELYASPRV", name: "elyas-private", is_private: true },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: false, error: "unexpected" }), {
              status: 500,
            });
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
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
            teamId: "T_DIR",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_DIR",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          }).pipe(Effect.provide(testLayer));

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const elyasCaller = { environmentId: "env-elyas", environmentPublicKey: "pub-elyas" };

          const benDir = yield* proxy.getDirectory({ caller: benCaller });
          expect(benDir.users).toEqual([
            {
              userId: "U_BEN",
              displayName: "Ben",
              realName: "Ben G",
              handle: "ben",
              avatarUrl: "https://avatars.slack-edge.com/ben.png",
              isGuest: false,
            },
            {
              userId: "U_GUEST",
              displayName: "Guest User",
              realName: "Guest User",
              handle: "contractor",
              avatarUrl: null,
              isGuest: true,
            },
          ]);
          expect(benDir.userGroups).toEqual([
            { id: "S0GROWTH01", handle: "hub-growth", name: "Growth Hub", userCount: 2 },
          ]);
          // Ben sees public growth-general + Ben's private channel, NEVER Elyas's private channel or ext-shared/archived.
          expect(benDir.channels.map((c) => c.id)).toEqual(["G0BENPRIV1", "C0GROWTH01"]);
          expect(usersListCalls).toBe(1);

          // Elyas shares the cached team users.list (no new users.list call) but sees ONLY Elyas's private channel!
          const elyasDir = yield* proxy.getDirectory({ caller: elyasCaller });
          expect(usersListCalls).toBe(1);
          expect(elyasDir.channels.map((c) => c.id)).toEqual(["G0ELYASPRV", "C0GROWTH01"]);

          // ?refresh=1 bypasses cache once, then is capped for 1 minute.
          yield* proxy.getDirectory({ caller: benCaller, refresh: true });
          expect(usersListCalls).toBe(2);
          yield* TestClock.adjust(Duration.seconds(30));
          yield* proxy.getDirectory({ caller: benCaller, refresh: true });
          expect(usersListCalls).toBe(2);
          yield* TestClock.adjust(Duration.seconds(35));
          yield* proxy.getDirectory({ caller: benCaller, refresh: true });
          expect(usersListCalls).toBe(3);

          // After 5 minutes, cache expires naturally.
          yield* TestClock.adjust(Duration.minutes(6));
          yield* proxy.getDirectory({ caller: benCaller });
          expect(usersListCalls).toBe(4);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "thread grants only authorize conversations.replies on exact thread_ts and never conversations.history (P1-1)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          const httpLayer = makeMockHttpClientLayer(
            () =>
              new Response(JSON.stringify({ ok: true, messages: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
          );

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_GRANT_ACL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_GRANT_ACL",
            channelId: "C_ENG",
            threadTs: "1800000000.1000",
            installationId: "inst-ben",
            authorizedMessageTsJson: ["1800000000.1050"],
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            expiresAt: "2027-01-22T19:00:00.000Z",
          });

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Exact granted thread_ts succeeds for conversations.replies.
          const allowedReplies = yield* proxy.proxy({
            caller: benCaller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1800000000.1000", limit: 20 },
          });
          expect(allowedReplies.status).toBe(200);

          // Different thread_ts in the same channel is denied (403).
          const otherThreadReplies = yield* proxy.proxy({
            caller: benCaller,
            method: "conversations.replies",
            body: { channel: "C_ENG", ts: "1800000000.9999", limit: 20 },
          });
          expect(otherThreadReplies.status).toBe(403);

          // Channel-wide conversations.history is NEVER authorized by a thread grant (403).
          const channelHistory = yield* proxy.proxy({
            caller: benCaller,
            method: "conversations.history",
            body: { channel: "C_ENG", limit: 20 },
          });
          expect(channelHistory.status).toBe(403);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "shares bounded worker-lifetime directory cache across separate layer instances while isolating private channels per caller (P2-2)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          SlackApiProxy.clearSlackDirectoryCache();
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          let usersListCalls = 0;
          let benPrivateCalls = 0;
          let elyasPrivateCalls = 0;

          const httpLayer = makeMockHttpClientLayer((req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/users.list")) {
              usersListCalls += 1;
              return new Response(
                JSON.stringify({
                  ok: true,
                  members: [
                    {
                      id: "U_BEN",
                      team_id: "T_CACHE_LIFE",
                      name: "ben",
                      profile: { display_name: "Ben" },
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.pathname.endsWith("/usergroups.list")) {
              return new Response(JSON.stringify({ ok: true, usergroups: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (url.pathname.endsWith("/users.conversations")) {
              const userParam = url.searchParams.get("user");
              if (userParam === "U_BEN") {
                benPrivateCalls += 1;
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "G0BENPRIV9", name: "ben-secret", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (userParam === "U_ELYAS") {
                elyasPrivateCalls += 1;
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "G0ELYASPR9", name: "elyas-secret", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  channels: [
                    { id: "C0PUBCACHE", name: "general", is_private: false },
                    { id: "G0BENPRIV9", name: "ben-secret", is_private: true },
                    { id: "G0ELYASPR9", name: "elyas-secret", is_private: true },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: false }), { status: 500 });
          });

          const buildPerRequestLayer = () =>
            SlackApiProxy.layer.pipe(
              Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
              Layer.provideMerge(
                Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
              ),
              Layer.provideMerge(httpLayer),
              Layer.provideMerge(makeSignerLayer(config)),
              Layer.provideMerge(dbLayer),
            );

          const layer1 = buildPerRequestLayer();
          const layer2 = buildPerRequestLayer();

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
            teamId: "T_CACHE_LIFE",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(layer1));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_CACHE_LIFE",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
          }).pipe(Effect.provide(layer1));

          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const elyasCaller = { environmentId: "env-elyas", environmentPublicKey: "pub-elyas" };

          const proxy1 = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(layer1));
          const benFirst = yield* proxy1.getDirectory({ caller: benCaller });
          expect(benFirst.channels.map((c) => c.id)).toEqual(["G0BENPRIV9", "C0PUBCACHE"]);
          expect(usersListCalls).toBe(1);
          expect(benPrivateCalls).toBe(1);

          // Second request constructs a fresh SlackApiProxy.layer instance and hits the shared cache.
          const proxy2 = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(layer2));
          const benSecond = yield* proxy2.getDirectory({ caller: benCaller });
          expect(benSecond.channels.map((c) => c.id)).toEqual(["G0BENPRIV9", "C0PUBCACHE"]);
          expect(usersListCalls).toBe(1);
          expect(benPrivateCalls).toBe(1);

          // Another caller on the fresh layer reuses the team cache while isolating private channels.
          const elyasDir = yield* proxy2.getDirectory({ caller: elyasCaller });
          expect(elyasDir.channels.map((c) => c.id)).toEqual(["G0ELYASPR9", "C0PUBCACHE"]);
          expect(usersListCalls).toBe(1);
          expect(elyasPrivateCalls).toBe(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("enforces strict SSRF host allowlists for Slack file download and redirect URLs", () => {
    expect(
      SlackApiProxy.isAllowedSlackFileDownloadUrl(
        "https://files.slack.com/files-pri/T1-F1/download/shot.png",
      ),
    ).toBe(true);
    expect(
      SlackApiProxy.isAllowedSlackFileDownloadUrl(
        "https://files.slack.com:443/files-pri/T1-F1/download/shot.png",
      ),
    ).toBe(true);
    for (const badInitial of [
      "http://files.slack.com/files-pri/T1-F1/download/shot.png",
      "https://evil.files.slack.com/files-pri/T1-F1/download/shot.png",
      "https://files.slack.com.evil.com/files-pri/T1-F1/download/shot.png",
      "https://files.slack.com:8443/files-pri/T1-F1/download/shot.png",
      "https://user:pass@files.slack.com/files-pri/T1-F1/download/shot.png",
      "https://127.0.0.1/files-pri/T1-F1/download/shot.png",
      "https://files.slack.com/",
    ]) {
      expect(SlackApiProxy.isAllowedSlackFileDownloadUrl(badInitial)).toBe(false);
    }

    for (const goodRedirect of [
      "https://files.slack.com/files-pri/T1-F1/download/shot.png",
      "https://files-origin.slack.com/signed/shot.png",
      "https://cdn.slack-edge.com/signed/shot.png",
      "https://cdn.slack-edge.com:443/signed/shot.png",
      "https://files.slack-files.com/signed/shot.png",
    ]) {
      expect(SlackApiProxy.isAllowedSlackFileRedirectUrl(goodRedirect)).toBe(true);
    }
    for (const badRedirect of [
      "http://cdn.slack-edge.com/signed/shot.png",
      "https://evil.example.com/signed/shot.png",
      "https://s3.amazonaws.com/bucket/shot.png",
      "https://evil-slack.com/signed/shot.png",
      "https://files.slack.com.evil.com/signed/shot.png",
      "https://slack.com/signed/shot.png",
      "https://slack-edge.com/signed/shot.png",
      "https://slack-files.com/signed/shot.png",
      "https://cdn.slack-edge.com/",
      "https://127.0.0.1/signed/shot.png",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/signed/shot.png",
      "https://0x7f000001/signed/shot.png",
      "https://localhost/signed/shot.png",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://printer.local/image.png",
      "https://cdn.slack-edge.com:8443/signed/shot.png",
      "https://user@cdn.slack-edge.com/signed/shot.png",
    ]) {
      expect(SlackApiProxy.isAllowedSlackFileRedirectUrl(badRedirect)).toBe(false);
    }
  });

  it("enforces fail-closed thread-scoped share membership in isSlackFileSharedInTarget", () => {
    // Non-DM channel without threadTs always fails closed.
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          channels: ["C0ENG0001"],
          shares: { public: { C0ENG0001: [{ ts: "1800000000.0100" }] } },
        },
        channelId: "C0ENG0001",
        threadTs: undefined,
        teamId: "T_DL",
      }),
    ).toBe(false);

    // Thread-scoped checks require positive file.shares match; missing/truncated shares fail closed.
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: { channels: ["C0ENG0001"] },
        channelId: "C0ENG0001",
        threadTs: "1800000000.0100",
        teamId: "T_DL",
      }),
    ).toBe(false);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          channels: ["C0ENG0001"],
          shares: { public: { C0ENG0001: [{}] } },
        },
        channelId: "C0ENG0001",
        threadTs: "1800000000.0100",
        teamId: "T_DL",
      }),
    ).toBe(false);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          channels: ["C0ENG0001"],
          shares: {
            public: {
              C0ENG0001: [{ ts: "1800000000.0100", team_id: "T_FOREIGN" }],
            },
          },
        },
        channelId: "C0ENG0001",
        threadTs: "1800000000.0100",
        teamId: "T_DL",
      }),
    ).toBe(false);

    // Root-message file ({ ts: threadTs }) and reply-message file ({ ts: replyTs, thread_ts: threadTs }) match their threadTs only.
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          shares: { public: { C0ENG0001: [{ ts: "1800000000.0100" }] } },
        },
        channelId: "C0ENG0001",
        threadTs: "1800000000.0100",
        teamId: "T_DL",
      }),
    ).toBe(true);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          shares: {
            private: {
              G0PRIV001: [{ ts: "1800000000.0550", thread_ts: "1800000000.0500" }],
            },
          },
        },
        channelId: "G0PRIV001",
        threadTs: "1800000000.0500",
        teamId: "T_DL",
      }),
    ).toBe(true);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          shares: {
            private: {
              G0PRIV001: [{ ts: "1800000000.0550", thread_ts: "1800000000.0500" }],
            },
          },
        },
        channelId: "G0PRIV001",
        threadTs: "1800000000.0550",
        teamId: "T_DL",
      }),
    ).toBe(false);

    // DM-scoped check allows omitted threadTs when file.ims or file.shares.private[dmChannelId] matches.
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: { ims: ["D0BEN0001"] },
        channelId: "D0BEN0001",
        threadTs: undefined,
        teamId: "T_DL",
      }),
    ).toBe(true);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          shares: { private: { D0BEN0001: [{ ts: "1800000000.0200" }] } },
        },
        channelId: "D0BEN0001",
        threadTs: undefined,
        teamId: "T_DL",
      }),
    ).toBe(true);
    expect(
      SlackApiProxy.isSlackFileSharedInTarget({
        file: {
          ims: ["D0BEN0001"],
          shares: {
            private: {
              D0BEN0001: [{ ts: "1800000000.0200", team_id: "T_FOREIGN" }],
            },
          },
        },
        channelId: "D0BEN0001",
        threadTs: undefined,
        teamId: "T_DL",
      }),
    ).toBe(false);
  });

  it.effect(
    "downloadFile enforces files:read scope, channel/thread/grant ACL, file-share membership, MIME/magic-bytes, 10 MiB cap, host/redirect safety, and revocation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];
          const requests: Array<{
            readonly url: string;
            readonly headers: Readonly<Record<string, string>>;
          }> = [];

          const PNG_BYTES = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
          ]);
          const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
          const WEBP_BYTES = new Uint8Array([
            0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
          ]);
          const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
          const HTML_LOGIN_BYTES = new TextEncoder().encode("<!DOCTYPE html><html>Sign in</html>");
          const SVG_BYTES = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");

          let filesInfoHandler: (fileId: string) => Response = () =>
            new Response(JSON.stringify({ ok: false, error: "file_not_found" }), { status: 200 });
          let downloadHandler: (req: {
            readonly url: string;
            readonly headers: Readonly<Record<string, string>>;
          }) => Response = () => new Response(PNG_BYTES, { status: 200 });

          const httpLayer = makeMockHttpClientLayer((req) => {
            requests.push({ url: req.url, headers: req.headers });
            const url = new URL(req.url);
            if (url.pathname.endsWith("/files.info")) {
              return filesInfoHandler(url.searchParams.get("file") ?? "");
            }
            return downloadHandler({ url: req.url, headers: req.headers });
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_legacy",
            environmentId: "env-legacy",
            environmentPublicKey: "pub-legacy",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_DL",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            dmChannelId: "D0BEN0001",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_NOSCOPE",
            scopes: SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(","),
            installationId: "inst-legacy",
            slackUserId: "U_LEGACY",
            ownerUserId: "user_legacy",
            environmentId: "env-legacy",
            environmentPublicKey: "pub-legacy",
            dmChannelId: "D0LEG0001",
          }).pipe(Effect.provide(testLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_DL",
            channelId: "C0ENG0001",
            threadTs: "1800000000.0100",
            installationId: "inst-ben",
            environmentId: "env-ben",
            authorizedMessageTsJson: ["1800000000.0100"],
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });
          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_DL",
            channelId: "C0SHARED1",
            threadTs: "1800000000.0500",
            installationId: "inst-ben",
            authorizedMessageTsJson: ["1800000000.0550"],
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            expiresAt: "2027-01-22T19:00:00.000Z",
          });

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const legacyCaller = { environmentId: "env-legacy", environmentPublicKey: "pub-legacy" };

          // 1. Missing files:read scope fails closed 403 without hitting Slack API.
          const noScopeRes = yield* proxy.downloadFile({
            caller: legacyCaller,
            body: { fileId: "F01234567", channelId: "D0LEG0001" },
          });
          expect(noScopeRes.ok).toBe(false);
          expect(noScopeRes.status).toBe(403);
          expect(JSON.stringify(!noScopeRes.ok ? noScopeRes.body : {})).toContain("missing_scope");
          expect(requests).toHaveLength(0);

          // 2. Invalid IDs fail 400.
          const badIdRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "not-a-file", channelId: "D0BEN0001" },
          });
          expect(badIdRes.status).toBe(400);

          // 3. Unauthorized DM, unauthorized channel, and non-DM channels omitting threadTs (even with an active route) fail 403.
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0OTHER01" },
            })).status,
          ).toBe(403);
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "C0UNAUTH1" },
            })).status,
          ).toBe(403);
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "C0SHARED1" },
            })).status,
          ).toBe(403);
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "C0ENG0001" },
            })).status,
          ).toBe(403);
          expect(requests).toHaveLength(0);

          // 4. File not shared in authorized channel, missing/truncated shares, or shared in wrong thread fails closed 403.
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  channels: ["C0OTHER01"],
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: {
                fileId: "F01234567",
                channelId: "C0ENG0001",
                threadTs: "1800000000.0100",
              },
            })).status,
          ).toBe(403);

          // Missing file.shares must fail closed even when file.channels lists the channel.
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  channels: ["C0ENG0001"],
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: {
                fileId: "F01234567",
                channelId: "C0ENG0001",
                threadTs: "1800000000.0100",
              },
            })).status,
          ).toBe(403);

          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  channels: ["C0ENG0001"],
                  shares: {
                    public: {
                      C0ENG0001: [{ ts: "1800000000.9999", thread_ts: "1800000000.8888" }],
                    },
                  },
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: {
                fileId: "F01234567",
                channelId: "C0ENG0001",
                threadTs: "1800000000.0100",
              },
            })).status,
          ).toBe(403);

          // 5. Foreign workspace file fails 403.
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  user_team: "T_FOREIGN",
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  ims: ["D0BEN0001"],
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(403);

          // 6. Disallowed MIME (SVG) rejected 415 without fetching download URL.
          const countBeforeSvg = requests.length;
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/svg+xml",
                  size: SVG_BYTES.byteLength,
                  ims: ["D0BEN0001"],
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.svg",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(415);
          expect(requests.length).toBe(countBeforeSvg + 1); // Only files.info, no binary fetch.

          // 7. Non-files.slack.com host rejected 403 without fetching.
          const countBeforeBadHost = requests.length;
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  ims: ["D0BEN0001"],
                  url_private_download: "https://evil.example.com/files-pri/a.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(403);
          expect(requests.length).toBe(countBeforeBadHost + 1);

          // 8. >10 MiB metadata rejected 413 before download; >10 MiB streamed bytes rejected 413.
          const countBeforeBigMeta = requests.length;
          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: 10 * 1024 * 1024 + 1,
                  ims: ["D0BEN0001"],
                  url_private_download:
                    "https://files.slack.com/files-pri/T_DL-F1/download/big.png",
                },
              }),
              { status: 200 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(413);
          expect(requests.length).toBe(countBeforeBigMeta + 1);

          filesInfoHandler = (fileId) =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: fileId,
                  mimetype: "image/png",
                  size: 100,
                  ims: ["D0BEN0001"],
                  url_private_download:
                    "https://files.slack.com/files-pri/T_DL-F1/download/lying.png",
                },
              }),
              { status: 200 },
            );
          downloadHandler = () => {
            const chunk = new Uint8Array(1024 * 1024);
            chunk.set(PNG_BYTES, 0);
            let sent = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (sent >= 11) {
                    controller.close();
                    return;
                  }
                  sent += 1;
                  controller.enqueue(chunk);
                },
              }),
              { status: 200 },
            );
          };
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(413);

          // 9. Slack 200 OK HTML login page & SVG disguised as PNG fail magic-byte verification (415).
          for (const badBytes of [HTML_LOGIN_BYTES, SVG_BYTES]) {
            downloadHandler = () =>
              new Response(badBytes, {
                status: 200,
                headers: { "content-type": "text/html" },
              });
            expect(
              (yield* proxy.downloadFile({
                caller: benCaller,
                body: { fileId: "F01234567", channelId: "D0BEN0001" },
              })).status,
            ).toBe(415);
          }

          // 10. Redirect off files.slack.com strips Authorization header; disallowed redirect targets fail 403.
          const countBeforeRedirect = requests.length;
          downloadHandler = (req) => {
            if (req.url.startsWith("https://files.slack.com/")) {
              return new Response(null, {
                status: 302,
                headers: { location: "https://cdn.slack-edge.com/signed/shot.png" },
              });
            }
            return new Response(PNG_BYTES, { status: 200 });
          };
          const redirectedRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(redirectedRes.ok).toBe(true);
          if (redirectedRes.ok) {
            expect(redirectedRes.mimeType).toBe("image/png");
            expect(redirectedRes.bytes).toEqual(PNG_BYTES);
          }
          const initialDownloadReq = requests[countBeforeRedirect + 1]!;
          const redirectDownloadReq = requests[countBeforeRedirect + 2]!;
          expect(initialDownloadReq.url).toContain("https://files.slack.com/");
          expect(initialDownloadReq.headers.authorization).toBe("Bearer xoxb-test-bot-token");
          expect(redirectDownloadReq.url).toBe("https://cdn.slack-edge.com/signed/shot.png");
          expect(redirectDownloadReq.headers.authorization).toBeUndefined();

          // Disallowed redirect targets (private IP or non-Slack public host) fail 403 without calling the redirect URL.
          for (const badLocation of [
            "https://169.254.169.254/latest/meta-data",
            "https://evil.example.com/signed/shot.png",
          ]) {
            const countBeforeEvilRedirect = requests.length;
            downloadHandler = () =>
              new Response(null, {
                status: 302,
                headers: { location: badLocation },
              });
            expect(
              (yield* proxy.downloadFile({
                caller: benCaller,
                body: { fileId: "F01234567", channelId: "D0BEN0001" },
              })).status,
            ).toBe(403);
            expect(requests.length).toBe(countBeforeEvilRedirect + 2); // files.info + files.slack.com only
          }

          // Even Slack-owned *.slack.com redirects strip Authorization.
          const countBeforeSlackRedirect = requests.length;
          downloadHandler = (req) => {
            if (req.url.startsWith("https://files.slack.com/")) {
              return new Response(null, {
                status: 302,
                headers: { location: "https://files-origin.slack.com/signed/shot.png" },
              });
            }
            return new Response(PNG_BYTES, { status: 200 });
          };
          const slackRedirectRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(slackRedirectRes.ok).toBe(true);
          expect(requests[countBeforeSlackRedirect + 2]?.url).toBe(
            "https://files-origin.slack.com/signed/shot.png",
          );
          expect(requests[countBeforeSlackRedirect + 2]?.headers.authorization).toBeUndefined();

          // Chained second redirect fails closed 502.
          downloadHandler = () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://cdn.slack-edge.com/signed/hop2.png" },
            });
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(502);

          // 11. Happy paths: PNG, JPEG, WebP, GIF across DM, owned thread route, and cross-owner thread grant!
          const formatCases = [
            {
              declaredMime: "image/jpeg",
              bytes: PNG_BYTES,
              expectedMime: "image/png",
              channelId: "D0BEN0001",
              threadTs: undefined,
              fileExtra: { ims: ["D0BEN0001"] },
            },
            {
              declaredMime: "image/jpeg",
              bytes: JPEG_BYTES,
              expectedMime: "image/jpeg",
              channelId: "C0ENG0001",
              threadTs: "1800000000.0100",
              fileExtra: {
                shares: { public: { C0ENG0001: [{ ts: "1800000000.0100" }] } },
              },
            },
            {
              declaredMime: "image/webp",
              bytes: WEBP_BYTES,
              expectedMime: "image/webp",
              channelId: "C0SHARED1",
              threadTs: "1800000000.0500",
              fileExtra: {
                shares: {
                  private: {
                    C0SHARED1: [{ ts: "1800000000.0550", thread_ts: "1800000000.0500" }],
                  },
                },
              },
            },
            {
              declaredMime: "image/gif",
              bytes: GIF_BYTES,
              expectedMime: "image/gif",
              channelId: "D0BEN0001",
              threadTs: undefined,
              fileExtra: { ims: ["D0BEN0001"] },
            },
          ] as const;

          for (const testCase of formatCases) {
            filesInfoHandler = (fileId) =>
              new Response(
                JSON.stringify({
                  ok: true,
                  file: {
                    id: fileId,
                    mimetype: testCase.declaredMime,
                    size: testCase.bytes.byteLength,
                    url_private: "https://files.slack.com/files-pri/T_DL-F1/img.bin",
                    ...testCase.fileExtra,
                  },
                }),
                { status: 200 },
              );
            downloadHandler = () => new Response(testCase.bytes, { status: 200 });
            const res = yield* proxy.downloadFile({
              caller: benCaller,
              body: {
                fileId: "F01234567",
                channelId: testCase.channelId,
                ...(testCase.threadTs !== undefined ? { threadTs: testCase.threadTs } : {}),
              },
            });
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.mimeType).toBe(testCase.expectedMime);
              expect(res.bytes).toEqual(testCase.bytes);
            }
          }

          // 12. Revoked token during files.info maps to 401 slack_reauth_required and revokes workspace.
          filesInfoHandler = () =>
            new Response(JSON.stringify({ ok: false, error: "token_revoked" }), { status: 200 });
          const revokedRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(revokedRes.ok).toBe(false);
          expect(revokedRes.status).toBe(401);
          const [ws] = yield* db
            .select()
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, "T_DL"));
          expect(ws?.status).toBe("revoked");
          const [inst] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-ben"));
          expect(inst?.status).toBe("reauth_required");
          expect(queued.some((job) => job.envelope.kind === "revoked")).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "downloadFile cancels discarded response bodies and bounds files.info body size & timeout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const PNG_BYTES = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
          ]);

          const makeTrackedBody = (onCancel: () => void) =>
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              },
              cancel() {
                onCancel();
              },
            });

          const validFilesInfoResponse = () =>
            new Response(
              JSON.stringify({
                ok: true,
                file: {
                  id: "F01234567",
                  mimetype: "image/png",
                  size: PNG_BYTES.byteLength,
                  ims: ["D0BEN0001"],
                  url_private_download: "https://files.slack.com/files-pri/T_DL-F1/download/a.png",
                },
              }),
              { status: 200 },
            );

          let filesInfoHandler: () => Response = validFilesInfoResponse;
          let downloadHandler: (url: string) => Response = () =>
            new Response(PNG_BYTES, { status: 200 });

          const httpLayer = makeMockHttpClientLayer((req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/files.info")) {
              return filesInfoHandler();
            }
            return downloadHandler(req.url);
          });

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_DL",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            dmChannelId: "D0BEN0001",
          }).pipe(Effect.provide(testLayer));

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // 1. Oversized Content-Length on image download cancels unread body and returns 413.
          let oversizedDownloadCancelled = false;
          downloadHandler = () =>
            new Response(
              makeTrackedBody(() => {
                oversizedDownloadCancelled = true;
              }),
              {
                status: 200,
                headers: { "content-length": String(10 * 1024 * 1024 + 100) },
              },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(413);
          expect(oversizedDownloadCancelled).toBe(true);

          // 2. Redirect response body is explicitly cancelled before following redirect.
          let redirectBodyCancelled = false;
          downloadHandler = (url) => {
            if (url.startsWith("https://files.slack.com/")) {
              return new Response(
                makeTrackedBody(() => {
                  redirectBodyCancelled = true;
                }),
                {
                  status: 302,
                  headers: { location: "https://cdn.slack-edge.com/signed/shot.png" },
                },
              );
            }
            return new Response(PNG_BYTES, { status: 200 });
          };
          const redirectRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(redirectRes.ok).toBe(true);
          expect(redirectBodyCancelled).toBe(true);

          // 3. Upstream 500 error body on download is cancelled and returns 502.
          let upstreamErrCancelled = false;
          downloadHandler = () =>
            new Response(
              makeTrackedBody(() => {
                upstreamErrCancelled = true;
              }),
              { status: 500 },
            );
          expect(
            (yield* proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            })).status,
          ).toBe(502);
          expect(upstreamErrCancelled).toBe(true);

          // 4. Oversized files.info (>256 KiB Content-Length and streamed) cancels body and returns 502.
          let hugeFilesInfoHeaderCancelled = false;
          filesInfoHandler = () =>
            new Response(
              makeTrackedBody(() => {
                hugeFilesInfoHeaderCancelled = true;
              }),
              {
                status: 200,
                headers: { "content-length": String(256 * 1024 + 1) },
              },
            );
          const hugeHeaderRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(hugeHeaderRes.status).toBe(502);
          expect(hugeFilesInfoHeaderCancelled).toBe(true);

          let hugeFilesInfoStreamCancelled = false;
          filesInfoHandler = () => {
            const chunk = new Uint8Array(64 * 1024).fill(0x20);
            let emitted = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  emitted += 1;
                  if (emitted > 10) {
                    controller.close();
                    return;
                  }
                  controller.enqueue(chunk);
                },
                cancel() {
                  hugeFilesInfoStreamCancelled = true;
                },
              }),
              { status: 200 },
            );
          };
          const hugeStreamRes = yield* proxy.downloadFile({
            caller: benCaller,
            body: { fileId: "F01234567", channelId: "D0BEN0001" },
          });
          expect(hugeStreamRes.status).toBe(502);
          expect(hugeFilesInfoStreamCancelled).toBe(true);

          // 5. Stalled files.info body is bounded by the 8s SLACK_PROXY_TIMEOUT and cancels its stream.
          let stalledFilesInfoCancelled = false;
          const stalledPullStarted = yield* Deferred.make<void>();
          filesInfoHandler = () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull() {
                  Deferred.doneUnsafe(stalledPullStarted, Exit.void);
                  return new Promise<void>(() => {});
                },
                cancel() {
                  stalledFilesInfoCancelled = true;
                },
              }),
              { status: 200 },
            );
          const fiber = yield* Effect.forkChild(
            proxy.downloadFile({
              caller: benCaller,
              body: { fileId: "F01234567", channelId: "D0BEN0001" },
            }),
          );
          yield* Deferred.await(stalledPullStarted);
          yield* TestClock.adjust(Duration.seconds(8));
          const stalledRes = yield* Fiber.join(fiber);
          expect(stalledRes.status).toBe(502);
          expect(stalledFilesInfoCancelled).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
