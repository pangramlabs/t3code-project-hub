import {
  RelayApi,
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RELAY_HTTP_ROUTER_CONFIG } from "../http/Api.ts";
import * as SlackApiProxy from "./SlackApiProxy.ts";
import { SlackDeliveryQueueSender } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";
import * as SlackWebhookIngest from "./SlackWebhookIngest.ts";
import {
  layerAllowAllUsers,
  makeMockHttpClientLayer,
  makeSignerLayer,
  makeSlackTestDb,
  makeTestRelayConfig,
  seedEnvironmentLink,
  TEST_SLACK_APP_ID,
} from "./slackTestHelpers.ts";

const layerStubHttpPlatform = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (res) => Effect.succeed(res),
  },
  fileResponse: () => Effect.die("unused"),
  fileWebResponse: () => Effect.die("unused"),
});

describe("Slack HTTP boundary", () => {
  it.effect(
    "enforces __Host-b3_slack_oauth CSRF cookie on OAuth HTTP routes and body caps on proxy/webhooks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });

          const VALID_PNG_BYTES = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
          ]);

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-http-test",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  team: { id: "T_HTTP", name: "Pangram <Labs>" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.includes("/files.info")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  file: {
                    id: "F0HTTP0001",
                    mimetype: "image/png",
                    size: VALID_PNG_BYTES.byteLength,
                    ims: ["D0HTTP0001"],
                    url_private_download:
                      "https://files.slack.com/files-pri/T_HTTP-F0HTTP0001/download/shot.png",
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.startsWith("https://files.slack.com/")) {
              return new Response(VALID_PNG_BYTES, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            if (req.url.includes("/users.list")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  members: [
                    {
                      id: "U_BEN",
                      team_id: "T_HTTP",
                      name: "ben",
                      profile: { display_name: "Ben" },
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.includes("/usergroups.list")) {
              return new Response(JSON.stringify({ ok: true, usergroups: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (req.url.includes("/users.conversations")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  channels: [{ id: "C0HTTP0001", name: "growth-general", is_private: false }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 202,
              headers: { "content-type": "application/json" },
            });
          });

          const layerSessionStub = Layer.succeed(SlackOAuth.SlackOAuthSessionVerifier, {
            verifyClerkSession: (req) => Effect.succeed(req.headers["x-test-clerk-user"] ?? null),
          });

          const layerServices = Layer.mergeAll(
            SlackOAuth.layer,
            SlackApiProxy.layer,
            SlackWebhookIngest.layer,
            layerSessionStub,
          ).pipe(
            Layer.provideMerge(SlackDeliveryQueueConsumer.layer),
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(SlackRateLimiter.layerAllowAll),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const layerEnvAuthStub = Layer.succeed(RelayEnvironmentAuth, {
            environmentBearer: (httpEffect) =>
              httpEffect.pipe(
                Effect.provideService(RelayEnvironmentPrincipal, {
                  environmentId: "env-ben",
                  environmentPublicKey: "pub-ben",
                }),
              ),
          });

          const slackTestApi = HttpApi.make("RelayApi")
            .add(RelayApi.groups.slackServer)
            .add(RelayApi.groups.slackPublic)
            .add(RelayApi.groups.slackWebhooks);

          const httpEffect = yield* HttpApiBuilder.layer(slackTestApi).pipe(
            Layer.provide(
              Layer.mergeAll(
                SlackOAuth.layerPublicApi,
                SlackApiProxy.layerServerApi,
                SlackWebhookIngest.layerApi,
              ).pipe(Layer.provideMerge(layerEnvAuthStub), Layer.provide(layerServices)),
            ),
            Layer.provide([Etag.layerWeak, layerStubHttpPlatform]),
            HttpRouter.toHttpEffect,
            Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
          );

          const send = (request: Request) =>
            Effect.gen(function* () {
              let handled!: Response;
              yield* HttpEffect.toHandled(httpEffect, (_req, response) =>
                Effect.sync(() => {
                  handled = HttpServerResponse.toWeb(response);
                }),
              ).pipe(
                Effect.provideService(
                  HttpServerRequest.HttpServerRequest,
                  HttpServerRequest.fromWeb(request),
                ),
              );
              return handled;
            });

          // 1. Start OAuth via server endpoint.
          const startRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/oauth/start", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                userId: "user_ben",
                clientAttemptId: "attempt-http-1",
                returnSurface: "desktop",
              }),
            }),
          );
          expect(startRes.status).toBe(200);
          const startJson = (yield* Effect.promise(() => startRes.json())) as {
            readonly authorizeUrl: string;
          };
          const launchToken = new URL(startJson.authorizeUrl).searchParams.get("t") ?? "";

          // 2a. Bare GET without matching Clerk session renders confirmation page (no cookie, no 302).
          const confirmRes = yield* send(new Request(startJson.authorizeUrl));
          expect(confirmRes.status).toBe(200);
          expect(confirmRes.headers.get("set-cookie")).toBeNull();
          expect(confirmRes.headers.get("x-frame-options")).toBe("DENY");
          expect(confirmRes.headers.get("referrer-policy")).toBe("same-origin");
          expect(confirmRes.headers.get("content-security-policy")).toContain(
            "form-action 'self' https://slack.com https://*.slack.com",
          );
          expect(confirmRes.headers.get("content-security-policy")).toContain(
            "frame-ancestors 'none'",
          );
          const confirmHtml = yield* Effect.promise(() => confirmRes.text());
          expect(confirmHtml).toContain("env-ben");
          expect(confirmHtml).toContain('method="POST"');

          // 2b. Cross-origin POST confirmation is rejected 403.
          const crossOriginPost = yield* send(
            new Request("https://relay.b3hub.dev/v1/slack/oauth/authorize", {
              method: "POST",
              headers: {
                origin: "https://evil.example.com",
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({ t: launchToken }).toString(),
            }),
          );
          expect(crossOriginPost.status).toBe(403);

          // 2c. Same-origin POST sets __Host-b3_slack_oauth cookie and redirects 302 to Slack.
          const authRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/slack/oauth/authorize", {
              method: "POST",
              headers: {
                origin: "https://relay.b3hub.dev",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({ t: launchToken }).toString(),
            }),
          );
          expect(authRes.status).toBe(302);
          const setCookie = authRes.headers.get("set-cookie") ?? "";
          expect(setCookie).toContain(`${SlackOAuth.SLACK_OAUTH_CSRF_COOKIE}=`);
          expect(setCookie).toContain("HttpOnly");
          expect(setCookie).toContain("Secure");
          expect(setCookie).toContain("SameSite=Lax");
          const csrfCookiePair = setCookie.split(";")[0]!;
          const state =
            new URL(authRes.headers.get("location") ?? "").searchParams.get("state") ?? "";

          // 2d. GET with a matching Clerk session auto-mints CSRF cookie and redirects 302 directly.
          const start2Res = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/oauth/start", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                userId: "user_ben",
                clientAttemptId: "attempt-http-2",
                returnSurface: "web",
              }),
            }),
          );
          const start2Json = (yield* Effect.promise(() => start2Res.json())) as {
            readonly authorizeUrl: string;
          };
          const autoAuthRes = yield* send(
            new Request(start2Json.authorizeUrl, {
              headers: { "x-test-clerk-user": "user_ben" },
            }),
          );
          expect(autoAuthRes.status).toBe(302);
          expect(autoAuthRes.headers.get("set-cookie")).toContain(
            `${SlackOAuth.SLACK_OAUTH_CSRF_COOKIE}=`,
          );

          // 3. Callback without CSRF cookie fails 400.
          const noCookieRes = yield* send(
            new Request(
              `https://relay.b3hub.dev/v1/slack/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
            ),
          );
          expect(noCookieRes.status).toBe(400);

          // 4. Callback with matching cookie succeeds, escapes HTML, clears cookie, and sets sandboxed CSP.
          const cbRes = yield* send(
            new Request(
              `https://relay.b3hub.dev/v1/slack/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
              { headers: { cookie: csrfCookiePair } },
            ),
          );
          expect(cbRes.status).toBe(200);
          expect(cbRes.headers.get("set-cookie")).toContain("Max-Age=0");
          expect(cbRes.headers.get("content-security-policy")).toContain("default-src 'none'");
          expect(cbRes.headers.get("x-frame-options")).toBe("DENY");
          const html = yield* Effect.promise(() => cbRes.text());
          expect(html).toContain("Pangram &lt;Labs&gt;");
          expect(html).toContain("projecthub://app/settings/project-hub");

          // 4b. Unverified channel registration returns 403 slack_forbidden (P1-2).
          const unverifiedChannelsRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/channels", {
              method: "PUT",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({ channelIds: ["C0UNVERIFIED"] }),
            }),
          );
          expect(unverifiedChannelsRes.status).toBe(403);
          const unverifiedJson = (yield* Effect.promise(() => unverifiedChannelsRes.json())) as {
            readonly code: string;
          };
          expect(unverifiedJson.code).toBe("slack_forbidden");

          // 4c. Cross-owner callback conflict returns HTTP 409 (P1-1).
          yield* seedEnvironmentLink(db, {
            userId: "user_attacker",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });
          const attackerStartRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/oauth/start", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                userId: "user_attacker",
                clientAttemptId: "attempt-hijack-http",
                returnSurface: "web",
              }),
            }),
          );
          const attackerStartJson = (yield* Effect.promise(() => attackerStartRes.json())) as {
            readonly authorizeUrl: string;
          };
          const attackerAuthRes = yield* send(
            new Request(attackerStartJson.authorizeUrl, {
              headers: { "x-test-clerk-user": "user_attacker" },
            }),
          );
          const attackerCookie = (attackerAuthRes.headers.get("set-cookie") ?? "").split(";")[0]!;
          const attackerState =
            new URL(attackerAuthRes.headers.get("location") ?? "").searchParams.get("state") ?? "";
          const conflictCbRes = yield* send(
            new Request(
              `https://relay.b3hub.dev/v1/slack/oauth/callback?code=c2&state=${encodeURIComponent(attackerState)}`,
              { headers: { cookie: attackerCookie } },
            ),
          );
          expect(conflictCbRes.status).toBe(409);

          // 4d. PUT /v1/server/slack/routing and GET /v1/server/slack/directory work over HTTP boundary.
          const routingRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/routing", {
              method: "PUT",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                hasEnabledHubs: true,
                homeChannelIds: ["C0HTTP0001"],
                sharedChannelIds: ["C0HTTP0001"],
                subteamAliases: [{ subteamId: "S0HTTP0001" }],
              }),
            }),
          );
          expect(routingRes.status).toBe(200);
          const routingJson = (yield* Effect.promise(() => routingRes.json())) as {
            readonly hasEnabledHubs: boolean;
            readonly sharedChannelIds: ReadonlyArray<string>;
            readonly conflicts: ReadonlyArray<unknown>;
          };
          expect(routingJson.hasEnabledHubs).toBe(true);
          expect(routingJson.sharedChannelIds).toEqual(["C0HTTP0001"]);
          expect(routingJson.conflicts).toEqual([]);

          const dirRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/directory?refresh=1", {
              method: "GET",
              headers: { authorization: "Bearer t3env_test" },
            }),
          );
          expect(dirRes.status).toBe(200);
          expect(dirRes.headers.get("cache-control")).toContain("no-store");
          const dirJson = (yield* Effect.promise(() => dirRes.json())) as {
            readonly users: ReadonlyArray<{ readonly userId: string }>;
            readonly channels: ReadonlyArray<{ readonly id: string }>;
          };
          expect(dirJson.users.map((u) => u.userId)).toEqual(["U_BEN"]);
          expect(dirJson.channels.map((c) => c.id)).toEqual(["C0HTTP0001"]);

          // 5. Proxy enforces 64 KiB body cap (413) and method allowlist (403).
          const oversizedProxyRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/api/chat.postMessage", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({ channel: "C1", text: "a".repeat(65 * 1024) }),
            }),
          );
          expect(oversizedProxyRes.status).toBe(413);

          const disallowedProxyRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/api/conversations.list", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: "{}",
            }),
          );
          expect(disallowedProxyRes.status).toBe(403);

          // 5b. POST /v1/server/slack/files/download streams verified image bytes with nosniff + no-store.
          yield* db.execute(
            sql`UPDATE relay_slack_installations SET dm_channel_id = 'D0HTTP0001' WHERE environment_id = 'env-ben'`,
          );
          const fileDownloadRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/files/download", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({ fileId: "F0HTTP0001", channelId: "D0HTTP0001" }),
            }),
          );
          expect(fileDownloadRes.status).toBe(200);
          expect(fileDownloadRes.headers.get("content-type")).toBe("image/png");
          expect(fileDownloadRes.headers.get("x-content-type-options")).toBe("nosniff");
          expect(fileDownloadRes.headers.get("cache-control")).toContain("no-store");
          const downloadedBytes = new Uint8Array(
            yield* Effect.promise(() => fileDownloadRes.arrayBuffer()),
          );
          expect(downloadedBytes).toEqual(VALID_PNG_BYTES);

          const badDownloadRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/server/slack/files/download", {
              method: "POST",
              headers: {
                authorization: "Bearer t3env_test",
                "content-type": "application/json",
              },
              body: JSON.stringify({ fileId: "invalid", channelId: "D0HTTP0001" }),
            }),
          );
          expect(badDownloadRes.status).toBe(400);

          // 6. Webhook enforces 256 KiB body cap (413).
          const oversizedWebhookRes = yield* send(
            new Request("https://relay.b3hub.dev/v1/slack/events", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "x".repeat(257 * 1024),
            }),
          );
          expect(oversizedWebhookRes.status).toBe(413);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
