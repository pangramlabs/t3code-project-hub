import {
  RelayApi,
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RELAY_HTTP_ROUTER_CONFIG } from "../http/Api.ts";
import {
  relaySlackInstallations,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
} from "../persistence/schema.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";
import {
  layerAllowAllUsers,
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  seedSlackWorkspaceAndInstallation,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

describe("R-81 Relay Slack usergroups.create & routing fixes", () => {
  it.effect(
    "strictly blocks usergroup mutation/delete methods and enforces usergroups:write scope + input validation on usergroups.create",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{ readonly url: string; readonly bodyText: string }> = [];

          const cache = SlackApiProxy.makeSlackDirectoryCache();
          const testLayer = SlackApiProxy.layerWithCache(cache).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                slackCalls.push({ url: req.url, bodyText: req.bodyText });
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
          // Seed installation WITHOUT usergroups:write scope.
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_NOGROUPWRITE",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            scopes: [...SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES, "usergroups:read"].join(","),
          }).pipe(Effect.provide(testLayer));

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Least privilege: mutation/disable/enable/member-update methods are NEVER allowed.
          for (const method of [
            "usergroups.update",
            "usergroups.disable",
            "usergroups.enable",
            "usergroups.users.update",
          ]) {
            const res = yield* proxy.proxy({ caller, method, body: {} });
            expect(res.status).toBe(403);
            expect(res.body).toEqual({ code: "method_not_allowed", method });
          }

          // Missing usergroups:write returns 403 missing_scope without touching Slack API.
          const missingScopeRes = yield* proxy.proxy({
            caller,
            method: "usergroups.create",
            body: { name: "T3 Code", handle: "t3code" },
          });
          expect(missingScopeRes.status).toBe(403);
          expect(missingScopeRes.body).toMatchObject({
            code: "slack_forbidden",
            error: "missing_scope",
          });

          // Validation rejects reserved handles, uppercase, >21 chars, control chars, and smuggled users/channels.
          const invalidBodies: ReadonlyArray<Record<string, unknown>> = [
            { name: "Here", handle: "here" },
            { name: "Channel", handle: "channel" },
            { name: "Everyone", handle: "everyone" },
            { name: "Slackbot", handle: "slackbot" },
            { name: "Upper", handle: "T3Code" },
            { name: "Too Long", handle: "a".repeat(22) },
            { name: "Bad\nName", handle: "valid-handle" },
            { name: "Valid", handle: "valid-handle", description: "bad\u0007desc" },
            { name: "Valid", handle: "valid-handle", users: "U_VICTIM" },
            { name: "Valid", handle: "valid-handle", channels: "C01234567" },
          ];
          for (const body of invalidBodies) {
            const res = yield* proxy.proxy({ caller, method: "usergroups.create", body });
            expect(res.status).toBe(400);
          }
          expect(slackCalls).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates 0-member user group, invalidates directory cache on success, and maps Slack errors cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T20:05:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const slackCalls: Array<{ readonly url: string; readonly bodyText: string }> = [];
          let nextCreateResponse: Record<string, unknown> = {
            ok: true,
            usergroup: {
              id: "S09NEWGRP1",
              handle: "t3code",
              name: "T3 Code",
              description: "Project Hub trigger",
              user_count: "0",
            },
          };
          let usergroupsListCount = 0;

          const cache = SlackApiProxy.makeSlackDirectoryCache();
          const testLayer = SlackApiProxy.layerWithCache(cache).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                slackCalls.push({ url: req.url, bodyText: req.bodyText });
                if (req.url.includes("/users.list")) {
                  return new Response(JSON.stringify({ ok: true, members: [] }), { status: 200 });
                }
                if (req.url.includes("/usergroups.list")) {
                  usergroupsListCount += 1;
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      usergroups:
                        usergroupsListCount > 1
                          ? [{ id: "S09NEWGRP1", handle: "t3code", name: "T3 Code", user_count: 0 }]
                          : [],
                    }),
                    { status: 200 },
                  );
                }
                if (req.url.includes("/users.conversations")) {
                  return new Response(JSON.stringify({ ok: true, channels: [] }), { status: 200 });
                }
                if (req.url.endsWith("/usergroups.create")) {
                  return new Response(JSON.stringify(nextCreateResponse), { status: 200 });
                }
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_CREATE_OK",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
          }).pipe(Effect.provide(testLayer));

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Prime directory cache (empty userGroups).
          const dirBefore = yield* proxy.getDirectory({ caller });
          expect(dirBefore.userGroups).toEqual([]);
          expect(usergroupsListCount).toBe(1);

          // Create 0-member user group -> forwards only name, handle, description (no users/channels) and invalidates cache.
          const created = yield* proxy.proxy({
            caller,
            method: "usergroups.create",
            body: { name: "T3 Code", handle: "t3code", description: "Project Hub trigger" },
          });
          expect(created.status).toBe(200);
          expect(created.body).toEqual({
            ok: true,
            usergroup: {
              id: "S09NEWGRP1",
              handle: "t3code",
              name: "T3 Code",
              description: "Project Hub trigger",
            },
          });
          const createCall = slackCalls.find((c) => c.url.endsWith("/usergroups.create"));
          expect(JSON.parse(createCall!.bodyText)).toEqual({
            name: "T3 Code",
            handle: "t3code",
            description: "Project Hub trigger",
          });

          // Subsequent directory fetch hits Slack immediately because cache was invalidated.
          const dirAfter = yield* proxy.getDirectory({ caller });
          expect(usergroupsListCount).toBe(2);
          expect(dirAfter.userGroups).toEqual([
            { id: "S09NEWGRP1", handle: "t3code", name: "T3 Code", userCount: 0 },
          ]);

          // Error mappings stay structured and never leak raw upstream data.
          for (const [slackErr, expectedErr] of [
            ["paid_teams_only", "paid_teams_only"],
            ["permission_denied", "permission_denied"],
            ["no_permission", "permission_denied"],
            ["handle_already_exists", "handle_already_exists"],
            ["name_already_exists", "name_already_exists"],
            ["not_allowed_token_type", "not_allowed_token_type"],
            ["invalid_arguments", "invalid_arguments"],
          ] as const) {
            nextCreateResponse = { ok: false, error: slackErr };
            const res = yield* proxy.proxy({
              caller,
              method: "usergroups.create",
              body: { name: "T3 Code", handle: "t3code" },
            });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ ok: false, error: expectedErr });
          }

          // Strict response validation (P2-1): reject missing ok: true, handle mismatch, or non-zero members
          // without invalidating the directory cache.
          const countBeforeInvalid = usergroupsListCount;
          const invalidUpstreamResponses: ReadonlyArray<Record<string, unknown>> = [
            { usergroup: { id: "S09NEWGRP2", handle: "t3code", name: "T3 Code" } },
            { ok: true, usergroup: { id: "S09NEWGRP2", handle: "other-handle", name: "T3 Code" } },
            {
              ok: true,
              usergroup: { id: "S09NEWGRP2", handle: "t3code", name: "T3 Code", user_count: 2 },
            },
            {
              ok: true,
              usergroup: { id: "S09NEWGRP2", handle: "t3code", name: "T3 Code", user_count: "1" },
            },
            {
              ok: true,
              usergroup: {
                id: "S09NEWGRP2",
                handle: "t3code",
                name: "T3 Code",
                users: ["U_VICTIM"],
              },
            },
          ];
          for (const badResponse of invalidUpstreamResponses) {
            nextCreateResponse = badResponse;
            const res = yield* proxy.proxy({
              caller,
              method: "usergroups.create",
              body: { name: "T3 Code", handle: "t3code" },
            });
            expect(res.status).toBe(502);
            expect(res.body).toEqual({
              code: "slack_upstream_error",
              reason: "invalid_usergroup_response",
            });
          }
          // Directory cache was NOT invalidated by rejected responses.
          yield* proxy.getDirectory({ caller });
          expect(usergroupsListCount).toBe(countBeforeInvalid);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "confirmThreadRoute: false prevents stateless hint replies from confirming relay_slack_thread_routes and is stripped before forwarding to Slack",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T20:10:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const postedBodies: Array<Record<string, unknown>> = [];

          const testLayer = SlackApiProxy.layer.pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                if (req.url.endsWith("/chat.postMessage")) {
                  postedBodies.push(JSON.parse(req.bodyText) as Record<string, unknown>);
                  return new Response(
                    JSON.stringify({ ok: true, channel: "C01KATH001", ts: "1700000000.0002" }),
                    { status: 200 },
                  );
                }
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_b",
            environmentId: "env-b",
            environmentPublicKey: "pub-b",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_HINT_TEST",
            installationId: "inst-b",
            slackUserId: "U_B",
            ownerUserId: "user_b",
            environmentId: "env-b",
            environmentPublicKey: "pub-b",
          }).pipe(Effect.provide(testLayer));

          // Seed a provisional (unconfirmed) thread route for inst-b.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_HINT_TEST",
            channelId: "C01KATH001",
            threadTs: "1700000000.0001",
            installationId: "inst-b",
            environmentId: "env-b",
            authorizedMessageTsJson: ["1700000000.0001"],
            confirmedAt: null,
            lastInboundAt: "2026-12-29T20:10:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-28T20:10:00.000Z",
          });

          const proxy = yield* SlackApiProxy.SlackApiProxy.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-b", environmentPublicKey: "pub-b" };

          // 1. Stateless hint with confirmThreadRoute: false must NOT set confirmedAt and strips the flag.
          const hintRes = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: {
              channel: "C01KATH001",
              thread_ts: "1700000000.0001",
              text: "No enabled Hub matches that tag.",
              confirmThreadRoute: false,
            },
          });
          expect(hintRes.status).toBe(200);
          expect(postedBodies[0]).not.toHaveProperty("confirmThreadRoute");

          const afterHint = yield* db
            .select({ confirmedAt: relaySlackThreadRoutes.confirmedAt })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, "T_HINT_TEST"),
                eq(relaySlackThreadRoutes.channelId, "C01KATH001"),
                eq(relaySlackThreadRoutes.threadTs, "1700000000.0001"),
              ),
            );
          expect(afterHint[0]?.confirmedAt).toBeNull();

          // 2. Normal reply (omitted confirmThreadRoute) confirms the thread route as before.
          const replyRes = yield* proxy.proxy({
            caller,
            method: "chat.postMessage",
            body: {
              channel: "C01KATH001",
              thread_ts: "1700000000.0001",
              text: "Working on it!",
            },
          });
          expect(replyRes.status).toBe(200);

          const afterReply = yield* db
            .select({ confirmedAt: relaySlackThreadRoutes.confirmedAt })
            .from(relaySlackThreadRoutes)
            .where(
              and(
                eq(relaySlackThreadRoutes.teamId, "T_HINT_TEST"),
                eq(relaySlackThreadRoutes.channelId, "C01KATH001"),
                eq(relaySlackThreadRoutes.threadTs, "1700000000.0001"),
              ),
            );
          expect(afterReply[0]?.confirmedAt).not.toBeNull();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "completeOAuth re-parents same-owner unexpired thread routes and grants across environment re-link without extending TTL or touching expired/other-owner rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T20:15:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                if (req.url.endsWith("/oauth.v2.access")) {
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      app_id: TEST_SLACK_APP_ID,
                      access_token: "xoxb-relinked-token",
                      scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                      bot_user_id: "U_BOT_1",
                      is_enterprise_install: false,
                      team: { id: "T_REPARENT", name: "Pangram Labs" },
                      authed_user: { id: "U_BEN" },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                if (req.url.includes("/users.info?")) {
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      user: { id: "U_BEN", profile: { display_name: "Ben" } },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                return new Response("{}", { status: 200 });
              }),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben-old",
            environmentPublicKey: "pub-ben-old",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben-new",
            environmentPublicKey: "pub-ben-new",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_other",
            environmentId: "env-other",
            environmentPublicKey: "pub-other",
          });

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_REPARENT",
            installationId: "inst-ben-old",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben-old",
            environmentPublicKey: "pub-ben-old",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_REPARENT",
            installationId: "inst-other",
            slackUserId: "U_OTHER",
            ownerUserId: "user_other",
            environmentId: "env-other",
            environmentPublicKey: "pub-other",
          }).pipe(Effect.provide(testLayer));

          // Seed 3 thread routes: Ben's unexpired, Ben's expired, and Other's unexpired.
          const originalExpiresAt = "2027-01-15T12:00:00.000Z";
          const originalConfirmedAt = "2026-12-20T12:00:00.000Z";
          const originalLastInboundAt = "2026-12-28T12:00:00.000Z";
          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0001",
              installationId: "inst-ben-old",
              environmentId: "env-ben-old",
              authorizedMessageTsJson: ["1700000000.0001"],
              confirmedAt: originalConfirmedAt,
              lastInboundAt: originalLastInboundAt,
              lastOfflineNoticeAt: null,
              expiresAt: originalExpiresAt,
            },
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0002",
              installationId: "inst-ben-old",
              environmentId: "env-ben-old",
              authorizedMessageTsJson: ["1700000000.0002"],
              confirmedAt: "2026-11-01T00:00:00.000Z",
              lastInboundAt: "2026-11-01T00:00:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2026-12-01T00:00:00.000Z", // expired
            },
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0003",
              installationId: "inst-other",
              environmentId: "env-other",
              authorizedMessageTsJson: ["1700000000.0003"],
              confirmedAt: originalConfirmedAt,
              lastInboundAt: originalLastInboundAt,
              lastOfflineNoticeAt: null,
              expiresAt: originalExpiresAt,
            },
          ]);
          // Seed Ben's unexpired & expired thread grants + Other's grant.
          yield* db.insert(relaySlackThreadGrants).values([
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0009",
              installationId: "inst-ben-old",
              authorizedMessageTsJson: ["1700000000.0009"],
              lastInboundAt: originalLastInboundAt,
              expiresAt: originalExpiresAt,
            },
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0010",
              installationId: "inst-ben-old",
              authorizedMessageTsJson: ["1700000000.0010"],
              lastInboundAt: "2026-11-01T00:00:00.000Z",
              expiresAt: "2026-12-01T00:00:00.000Z", // expired
            },
            {
              teamId: "T_REPARENT",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0009",
              installationId: "inst-other",
              authorizedMessageTsJson: ["1700000000.0009"],
              lastInboundAt: originalLastInboundAt,
              expiresAt: originalExpiresAt,
            },
          ]);

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben-new", environmentPublicKey: "pub-ben-new" },
            userId: "user_ben",
            clientAttemptId: "attempt-relink",
            returnSurface: "web",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          const completed = yield* oauth.callback({
            code: "code-relink",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });
          expect(completed.outcome).toBe("connected");

          const newStatus = yield* oauth.getStatus({
            caller: { environmentId: "env-ben-new", environmentPublicKey: "pub-ben-new" },
          });
          const newInstId = newStatus.installation?.installationId;
          expect(newInstId).toBeDefined();
          expect(newInstId).not.toBe("inst-ben-old");

          const routes = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.teamId, "T_REPARENT"));
          const routeByTs = new Map(routes.map((row) => [row.threadTs, row]));

          // Ben's unexpired route was re-parented with timestamps preserved (TTL NOT extended).
          const reparented = routeByTs.get("1700000000.0001");
          expect(reparented?.installationId).toBe(newInstId);
          expect(reparented?.environmentId).toBe("env-ben-new");
          expect(reparented?.expiresAt).toBe(originalExpiresAt);
          expect(reparented?.confirmedAt).toBe(originalConfirmedAt);
          expect(reparented?.lastInboundAt).toBe(originalLastInboundAt);

          // Ben's expired route was NOT re-parented (cascade deleted with superseded installation).
          expect(routeByTs.get("1700000000.0002")).toBeUndefined();

          // Other owner's route is completely untouched.
          const otherRoute = routeByTs.get("1700000000.0003");
          expect(otherRoute?.installationId).toBe("inst-other");
          expect(otherRoute?.environmentId).toBe("env-other");

          // Unexpired grant was re-parented; expired grant dropped; other owner's grant untouched.
          const grants = yield* db
            .select()
            .from(relaySlackThreadGrants)
            .where(eq(relaySlackThreadGrants.teamId, "T_REPARENT"));
          expect(grants.some((g) => g.threadTs === "1700000000.0010")).toBe(false);
          const benGrant = grants.find(
            (g) => g.threadTs === "1700000000.0009" && g.installationId === newInstId,
          );
          expect(benGrant?.lastInboundAt).toBe(originalLastInboundAt);
          expect(benGrant?.expiresAt).toBe(originalExpiresAt);
          const otherGrant = grants.find(
            (g) => g.threadTs === "1700000000.0009" && g.installationId === "inst-other",
          );
          expect(otherGrant?.expiresAt).toBe(originalExpiresAt);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "completeOAuth transfers unexpired thread routes and grants from reauth_required same-owner predecessors after unlink-first host migration",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-29T20:20:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const sentJobs: Array<{ readonly kind: string; readonly environmentId: string }> = [];

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) =>
                  Effect.sync(() => {
                    sentJobs.push({ kind: job.envelope.kind, environmentId: job.environmentId });
                  }),
              }),
            ),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(
              makeMockHttpClientLayer((req) => {
                if (req.url.endsWith("/oauth.v2.access")) {
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      app_id: TEST_SLACK_APP_ID,
                      access_token: "xoxb-relinked-after-unlink",
                      scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                      bot_user_id: "U_BOT_1",
                      is_enterprise_install: false,
                      team: { id: "T_UNLINK", name: "Pangram Labs" },
                      authed_user: { id: "U_BEN" },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                if (req.url.includes("/users.info?")) {
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      user: { id: "U_BEN", profile: { display_name: "Ben" } },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }
                return new Response("{}", { status: 200 });
              }),
            ),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben-old",
            environmentPublicKey: "pub-ben-old",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben-new",
            environmentPublicKey: "pub-ben-new",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_other",
            environmentId: "env-other",
            environmentPublicKey: "pub-other",
          });

          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_UNLINK",
            installationId: "inst-ben-old",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben-old",
            environmentPublicKey: "pub-ben-old",
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_UNLINK",
            installationId: "inst-other-inactive",
            slackUserId: "U_BEN",
            ownerUserId: "user_other",
            environmentId: "env-other",
            environmentPublicKey: "pub-other",
            status: "reauth_required",
          }).pipe(Effect.provide(testLayer));

          // Simulate EnvironmentLinks.revokeForUser marking Ben's old installation reauth_required.
          yield* db
            .update(relaySlackInstallations)
            .set({ status: "reauth_required" })
            .where(eq(relaySlackInstallations.installationId, "inst-ben-old"));

          const originalExpiresAt = "2027-01-18T12:00:00.000Z";
          const originalLastInboundAt = "2026-12-28T12:00:00.000Z";
          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T_UNLINK",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0051",
              installationId: "inst-ben-old",
              environmentId: "env-ben-old",
              authorizedMessageTsJson: ["1700000000.0051"],
              confirmedAt: originalLastInboundAt,
              lastInboundAt: originalLastInboundAt,
              lastOfflineNoticeAt: null,
              expiresAt: originalExpiresAt,
            },
            {
              teamId: "T_UNLINK",
              channelId: "C01TEAM001",
              threadTs: "1700000000.0052",
              installationId: "inst-other-inactive",
              environmentId: "env-other",
              authorizedMessageTsJson: ["1700000000.0052"],
              confirmedAt: originalLastInboundAt,
              lastInboundAt: originalLastInboundAt,
              lastOfflineNoticeAt: null,
              expiresAt: originalExpiresAt,
            },
          ]);
          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_UNLINK",
            channelId: "C01TEAM001",
            threadTs: "1700000000.0059",
            installationId: "inst-ben-old",
            authorizedMessageTsJson: ["1700000000.0059"],
            lastInboundAt: originalLastInboundAt,
            expiresAt: originalExpiresAt,
          });

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben-new", environmentPublicKey: "pub-ben-new" },
            userId: "user_ben",
            clientAttemptId: "attempt-after-unlink",
            returnSurface: "web",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          const completed = yield* oauth.callback({
            code: "code-after-unlink",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });
          expect(completed.outcome).toBe("connected");

          const newStatus = yield* oauth.getStatus({
            caller: { environmentId: "env-ben-new", environmentPublicKey: "pub-ben-new" },
          });
          const newInstId = newStatus.installation?.installationId;
          expect(newInstId).toBeDefined();

          const routes = yield* db
            .select()
            .from(relaySlackThreadRoutes)
            .where(eq(relaySlackThreadRoutes.teamId, "T_UNLINK"));
          const byTs = new Map(routes.map((row) => [row.threadTs, row]));
          expect(byTs.get("1700000000.0051")?.installationId).toBe(newInstId);
          expect(byTs.get("1700000000.0051")?.environmentId).toBe("env-ben-new");
          expect(byTs.get("1700000000.0051")?.expiresAt).toBe(originalExpiresAt);
          // Other owner's inactive row is NEVER transferred.
          expect(byTs.get("1700000000.0052")?.installationId).toBe("inst-other-inactive");

          const grants = yield* db
            .select()
            .from(relaySlackThreadGrants)
            .where(eq(relaySlackThreadGrants.teamId, "T_UNLINK"));
          expect(grants).toHaveLength(1);
          expect(grants[0]?.installationId).toBe(newInstId);
          expect(grants[0]?.expiresAt).toBe(originalExpiresAt);

          // Already-inactive predecessor does not receive a redundant superseded webhook.
          expect(sentJobs.some((job) => job.kind === "superseded")).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces dedicated per-environment rate limiting on POST /v1/server/slack/api/usergroups.create",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const oauthLimitKeys: Array<string> = [];

          const rateLimiterLayer = Layer.succeed(SlackRateLimiter.SlackRateLimiter, {
            allowOAuth: (key) =>
              Effect.sync(() => {
                oauthLimitKeys.push(key);
                return false;
              }),
            allowWebhookIp: () => Effect.succeed(true),
            allowWebhookTeam: () => Effect.succeed(true),
            allowApiProxy: () => Effect.succeed(true),
          });

          const envAuthLayer = Layer.succeed(RelayEnvironmentAuth, {
            environmentBearer: (effect) =>
              Effect.provideService(effect, RelayEnvironmentPrincipal, {
                environmentId: "env-ben",
                environmentPublicKey: "pub-ben",
              }),
          });

          const layerServices = Layer.mergeAll(SlackApiProxy.layer, SlackOAuth.layer).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(rateLimiterLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const slackServerApi = HttpApi.make("RelayApi").add(RelayApi.groups.slackServer);
          const httpEffect = yield* HttpApiBuilder.layer(slackServerApi).pipe(
            Layer.provide(
              SlackApiProxy.layerServerApi.pipe(
                Layer.provideMerge(envAuthLayer),
                Layer.provide(layerServices),
              ),
            ),
            Layer.provide([Etag.layerWeak, NodeHttpPlatform.layer]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          );

          let response!: Response;
          yield* HttpEffect.toHandled(httpEffect, (_req, res) =>
            Effect.sync(() => {
              response = HttpServerResponse.toWeb(res);
            }),
          ).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request("https://relay.example.com/v1/server/slack/api/usergroups.create", {
                  method: "POST",
                  headers: {
                    authorization: "Bearer env-cred",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ name: "T3 Code", handle: "t3code" }),
                }),
              ),
            ),
          );

          expect(response.status).toBe(429);
          expect(response.headers.get("retry-after")).toBe(
            String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
          );
          expect(oauthLimitKeys).toEqual(["slack-usergroup-create:env-ben"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
