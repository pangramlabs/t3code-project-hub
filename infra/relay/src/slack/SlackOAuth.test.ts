import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { and, eq } from "drizzle-orm";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AccountDeletion from "../accounts/AccountDeletion.ts";
import * as AccountEmails from "../accounts/AccountEmails.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import {
  relayEnvironmentLinks,
  relaySlackAliasRoutes,
  relaySlackChannelRoutes,
  relaySlackInstallations,
  relaySlackOAuthStates,
  relaySlackThreadGrants,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackOAuth from "./SlackOAuth.ts";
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

describe("SlackOAuth", () => {
  it.effect(
    "completes server-initiated OAuth v2 with CSRF binding, 7 minimal scopes, encrypted xoxb-, queued oauth_completed, and completedAttemptId",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-fresh-secret-token",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  is_enterprise_install: false,
                  team: { id: "T05PNC06ZAL", name: "Pangram Labs" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (req.url.includes("/users.info?")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  user: { id: "U_BEN", profile: { display_name: "ben" } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response("unexpected", { status: 500 });
          });

          const queueLayer = Layer.succeed(SlackDeliveryQueueSender, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(queueLayer),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));

          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            userId: "user_ben",
            clientAttemptId: "attempt-123",
            returnSurface: "desktop",
          });
          // Start a second pending attempt to verify it is invalidated when the first completes.
          const staleStart = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            userId: "user_ben",
            clientAttemptId: "attempt-stale",
            returnSurface: "web",
          });
          const staleToken = new URL(staleStart.authorizeUrl).searchParams.get("t") ?? "";

          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          expect(launchToken.length).toBeGreaterThan(20);

          const auth = yield* oauth.authorize({ launchToken });
          const slackUrl = new URL(auth.redirectUrl);
          expect(slackUrl.searchParams.get("scope")).toBe(
            SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
          );
          expect(slackUrl.searchParams.get("scope")).toContain("usergroups:write");
          expect(slackUrl.searchParams.get("scope")).not.toContain("files:write");
          expect(slackUrl.searchParams.get("user_scope")).toBeNull();

          // Single-use launch ticket cannot be redeemed twice.
          const replayLaunch = yield* Effect.flip(oauth.authorize({ launchToken }));
          expect(replayLaunch._tag).toBe("SlackOAuthValidationError");

          const state = slackUrl.searchParams.get("state") ?? "";

          // Mismatched CSRF cookie is rejected without consuming valid state.
          const badCsrf = yield* Effect.flip(
            oauth.callback({
              code: "code-1",
              state,
              csrfNonce: "wrong-csrf-cookie",
              error: undefined,
            }),
          );
          expect(badCsrf._tag).toBe("SlackOAuthValidationError");

          // Valid callback succeeds, encrypts xoxb-, and queues oauth_completed without blocking on tunnel.
          const result = yield* oauth.callback({
            code: "code-1",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });
          expect(result).toEqual({
            outcome: "connected",
            teamId: "T05PNC06ZAL",
            teamName: "Pangram Labs",
            returnSurface: "desktop",
          });

          // Token is stored encrypted, never plaintext.
          const [workspace] = yield* db
            .select()
            .from(relaySlackWorkspaces)
            .where(eq(relaySlackWorkspaces.teamId, "T05PNC06ZAL"));
          expect(workspace?.botTokenCiphertext).toBeTruthy();
          expect(workspace?.botTokenCiphertext).not.toContain("xoxb-");
          expect(workspace?.status).toBe("active");

          // oauth_completed was enqueued (not direct-delivered) and status exposes completedAttemptId.
          expect(queued).toHaveLength(1);
          expect(queued[0]?.envelope.kind).toBe("oauth_completed");
          if (queued[0]?.envelope.kind === "oauth_completed") {
            expect(queued[0].envelope.clientAttemptId).toBe("attempt-123");
            expect(queued[0].envelope.slackUserDisplayName).toBe("ben");
          }

          const status = yield* oauth.getStatus({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
          });
          expect(status.connected).toBe(true);
          expect(status.installation?.completedAttemptId).toBe("attempt-123");

          // Pending OAuth attempt for the same environment was invalidated on completion.
          const staleInspect = yield* Effect.flip(
            oauth.inspectLaunchTicket({ launchToken: staleToken }),
          );
          expect(staleInspect._tag).toBe("SlackOAuthValidationError");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supersedes a prior environment for the same owner, refuses cross-owner hijack with conflict, and invalidates pending states on disconnect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-new",
            environmentPublicKey: "pub-new",
          });
          yield* seedEnvironmentLink(db, {
            userId: "user_attacker",
            environmentId: "env-attacker",
            environmentPublicKey: "pub-attacker",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-old",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-old",
            environmentPublicKey: "pub-old",
          }).pipe(Effect.provide(makeSignerLayer(config)));

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-token-2",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  team: { id: "T05PNC06ZAL", name: "Pangram Labs" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));

          // P1-1: Another B3 user cannot hijack user_ben's active (T05PNC06ZAL, U_BEN) installation.
          const attackerStart = yield* oauth.startOAuth({
            caller: { environmentId: "env-attacker", environmentPublicKey: "pub-attacker" },
            userId: "user_attacker",
            clientAttemptId: "attempt-hijack",
            returnSurface: "web",
          });
          const attackerLaunch = new URL(attackerStart.authorizeUrl).searchParams.get("t") ?? "";
          const attackerAuth = yield* oauth.authorize({ launchToken: attackerLaunch });
          const attackerState = new URL(attackerAuth.redirectUrl).searchParams.get("state") ?? "";
          const hijackErr = yield* Effect.flip(
            oauth.callback({
              code: "code-hijack",
              state: attackerState,
              csrfNonce: attackerAuth.csrfNonce,
              error: undefined,
            }),
          );
          expect(hijackErr._tag).toBe("SlackOAuthConflictError");
          // user_ben's installation remains untouched.
          const afterHijack = yield* db.select().from(relaySlackInstallations);
          expect(afterHijack).toHaveLength(1);
          expect(afterHijack[0]?.environmentId).toBe("env-old");

          // Same owner (user_ben) moving to env-new supersedes env-old cleanly.
          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-new", environmentPublicKey: "pub-new" },
            userId: "user_ben",
            clientAttemptId: "attempt-new",
            returnSurface: "web",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          yield* oauth.callback({
            code: "code-new",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });

          const installations = yield* db.select().from(relaySlackInstallations);
          expect(installations).toHaveLength(1);
          expect(installations[0]?.environmentId).toBe("env-new");
          expect(
            queued.some(
              (job) => job.envelope.kind === "superseded" && job.environmentId === "env-old",
            ),
          ).toBe(true);

          // P2-1: Disconnect invalidates pending OAuth states for that environment.
          const pendingBeforeDisconnect = yield* oauth.startOAuth({
            caller: { environmentId: "env-new", environmentPublicKey: "pub-new" },
            userId: "user_ben",
            clientAttemptId: "attempt-pending-disc",
            returnSurface: "web",
          });
          const pendingToken =
            new URL(pendingBeforeDisconnect.authorizeUrl).searchParams.get("t") ?? "";
          yield* oauth.disconnect({
            caller: { environmentId: "env-new", environmentPublicKey: "pub-new" },
          });
          const invalidated = yield* Effect.flip(
            oauth.inspectLaunchTicket({ launchToken: pendingToken }),
          );
          expect(invalidated._tag).toBe("SlackOAuthValidationError");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates returned xoxb- token and exact 7 bot scopes on oauth.v2.access (P2-2)", () =>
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

        const badOAuthResponses: Array<Record<string, unknown>> = [
          // Non-xoxb token
          {
            ok: true,
            app_id: TEST_SLACK_APP_ID,
            access_token: "xoxp-user-token-not-bot",
            scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            bot_user_id: "U_BOT_1",
            team: { id: "T1", name: "Team" },
            authed_user: { id: "U_BEN" },
          },
          // Missing scope
          {
            ok: true,
            app_id: TEST_SLACK_APP_ID,
            access_token: "xoxb-valid-prefix",
            bot_user_id: "U_BOT_1",
            team: { id: "T1", name: "Team" },
            authed_user: { id: "U_BEN" },
          },
          // Extra unexpected scope
          {
            ok: true,
            app_id: TEST_SLACK_APP_ID,
            access_token: "xoxb-valid-prefix",
            scope: `${SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(",")},files:write`,
            bot_user_id: "U_BOT_1",
            team: { id: "T1", name: "Team" },
            authed_user: { id: "U_BEN" },
          },
          // Missing required scope
          {
            ok: true,
            app_id: TEST_SLACK_APP_ID,
            access_token: "xoxb-valid-prefix",
            scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.slice(0, 6).join(","),
            bot_user_id: "U_BOT_1",
            team: { id: "T1", name: "Team" },
            authed_user: { id: "U_BEN" },
          },
        ];

        for (const [idx, payload] of badOAuthResponses.entries()) {
          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(
              makeMockHttpClientLayer(
                () =>
                  new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
              ),
            ),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );
          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const started = yield* oauth.startOAuth({
            caller: { environmentId: "env-ben", environmentPublicKey: "pub-ben" },
            userId: "user_ben",
            clientAttemptId: `attempt-bad-${idx}`,
            returnSurface: "web",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          const err = yield* Effect.flip(
            oauth.callback({
              code: "code-bad",
              state,
              csrfNonce: auth.csrfNonce,
              error: undefined,
            }),
          );
          expect(err._tag).toBe("SlackOAuthUpstreamError");
        }

        expect(yield* db.select().from(relaySlackInstallations)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "requires Slack route evidence for home channels, enforces active owner links, and prunes expired states/routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(layerAllowAllUsers),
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
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          // Rejects DM IDs.
          const dmRejected = yield* Effect.flip(
            oauth.syncHomeChannels({ caller, channelIds: ["D01234567"] }),
          );
          expect(dmRejected._tag).toBe("SlackOAuthValidationError");

          // Rejects > 50 channels.
          const tooMany = yield* Effect.flip(
            oauth.syncHomeChannels({
              caller,
              channelIds: Array.from({ length: 51 }, (_, i) => `C${String(i).padStart(8, "0")}`),
            }),
          );
          expect(tooMany._tag).toBe("SlackOAuthValidationError");

          // P1-2: Rejects channels without routed Slack event evidence for this installation.
          const unverifiedRejected = yield* Effect.flip(
            oauth.syncHomeChannels({ caller, channelIds: ["C01234567"] }),
          );
          expect(unverifiedRejected._tag).toBe("SlackOAuthForbiddenError");

          // Once Slack has routed events from C01234567 and G01234567 to inst-ben, sync succeeds.
          yield* db.insert(relaySlackThreadRoutes).values([
            {
              teamId: "T05PNC06ZAL",
              channelId: "C01234567",
              threadTs: "1700000000.000100",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1700000000.000100"],
              lastInboundAt: "2026-12-08T19:00:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2026-12-08T20:01:00.000Z",
            },
            {
              teamId: "T05PNC06ZAL",
              channelId: "G01234567",
              threadTs: "1700000000.000101",
              installationId: "inst-ben",
              environmentId: "env-ben",
              authorizedMessageTsJson: ["1700000000.000101"],
              lastInboundAt: "2026-12-08T19:00:00.000Z",
              lastOfflineNoticeAt: null,
              expiresAt: "2027-01-08T20:01:00.000Z",
            },
          ]);
          const synced = yield* oauth.syncHomeChannels({
            caller,
            channelIds: ["C01234567", "G01234567", "C01234567"],
          });
          expect(synced.channelIds).toEqual(["C01234567", "G01234567"]);

          // Seed an expired OAuth state, then prune (expires C01234567 route & OAuth state).
          yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "attempt-exp",
            returnSurface: "web",
          });
          yield* TestClock.adjust(Duration.minutes(5));
          const pruned = yield* oauth.pruneExpired;
          expect(pruned.deletedStates).toBe(1);
          expect(pruned.deletedThreadRoutes).toBe(1);

          // P1-4: Revoking owner's environment_links row (even while another user is linked to the env)
          // hides installation on getStatus and blocks syncHomeChannels & disconnect.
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
          expect(yield* oauth.getStatus({ caller })).toEqual({
            connected: false,
            installation: null,
          });
          expect(
            (yield* Effect.flip(oauth.syncHomeChannels({ caller, channelIds: [] })))._tag,
          ).toBe("SlackOAuthReauthRequiredError");
          expect((yield* Effect.flip(oauth.disconnect({ caller })))._tag).toBe(
            "SlackOAuthUnauthorizedError",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "AccountDeletion cleans up Slack OAuth states, installations (cascading thread routes), and orphan workspaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const cryptoLayer = makeSignerLayer(config);

          // Workspace 1: solo user_ben (should become orphan and be deleted).
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SOLO",
            installationId: "inst-solo",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-solo",
            environmentPublicKey: "pub-solo",
          }).pipe(Effect.provide(cryptoLayer));
          // Workspace 2: shared between user_ben and user_elyas (workspace must stay for Elyas).
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SHARED",
            installationId: "inst-ben-shared",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben-shared",
            environmentPublicKey: "pub-ben-shared",
          }).pipe(Effect.provide(cryptoLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SHARED",
            installationId: "inst-elyas-shared",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas-shared",
            environmentPublicKey: "pub-elyas-shared",
          }).pipe(Effect.provide(cryptoLayer));

          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_SOLO",
            channelId: "C01234567",
            threadTs: "1700000000.000200",
            installationId: "inst-solo",
            environmentId: "env-solo",
            lastInboundAt: "2026-12-08T20:00:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-08T20:00:00.000Z",
          });
          yield* db.insert(relaySlackOAuthStates).values({
            stateId: "state-ben",
            launchTokenHash: "hash-ben",
            stateHash: null,
            csrfNonceHash: null,
            ownerUserId: "user_ben",
            environmentId: "env-solo",
            environmentPublicKey: "pub-solo",
            clientAttemptId: "attempt-1",
            returnSurface: "web",
            launchConsumedAt: null,
            expiresAt: "2026-12-08T20:05:00.000Z",
            consumedAt: null,
            createdAt: "2026-12-08T20:00:00.000Z",
          });

          const deletionLayer = AccountDeletion.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                dbLayer,
                cryptoLayer,
                EnvironmentLinks.layer.pipe(Layer.provide(dbLayer)),
                EnvironmentCredentials.layer.pipe(
                  Layer.provide(dbLayer),
                  Layer.provide(cryptoLayer),
                ),
                ManagedEndpointAllocations.layer.pipe(Layer.provide(dbLayer)),
                Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, {
                  provision: () => Effect.die("unused"),
                  reconcileOrigin: () => Effect.die("unused"),
                  releaseWithOutcome: () => Effect.succeed("deleted" as const),
                  release: () => Effect.succeed(true),
                  prepareDeprovision: () => Effect.succeed(null),
                  deprovision: () => Effect.succeed(true),
                }),
                Layer.succeed(HookInbox.HookInbox, {
                  hold: () => Effect.die("unused"),
                  wake: () => Effect.die("unused"),
                  clear: () => Effect.void,
                }),
                Layer.succeed(AccountEmails.AccountEmails, {
                  sendDeletionNotice: () => Effect.void,
                }),
                Layer.succeed(T3ChatAccounts.T3ChatAccounts, {
                  available: false,
                  createLinkUrl: () => Effect.die("unused"),
                  getLink: () => Effect.succeed(null),
                  unlink: () => Effect.void,
                }),
              ),
            ),
          );

          const accounts = yield* AccountDeletion.AccountDeletion.pipe(
            Effect.provide(deletionLayer),
          );
          yield* accounts.deleteAccount({ userId: "user_ben" });

          expect(yield* db.select().from(relaySlackOAuthStates)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackThreadRoutes)).toHaveLength(0);
          const remainingInstallations = yield* db.select().from(relaySlackInstallations);
          expect(remainingInstallations.map((r) => r.installationId)).toEqual([
            "inst-elyas-shared",
          ]);
          const remainingWorkspaces = yield* db.select().from(relaySlackWorkspaces);
          expect(remainingWorkspaces.map((w) => w.teamId)).toEqual(["T_SHARED"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "transitions Slack installation to reauth_required on T3 Connect unlink so relink never revives it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const testLayer = Layer.mergeAll(SlackOAuth.layer, EnvironmentLinks.layer).pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(makeMockHttpClientLayer(() => new Response("{}", { status: 200 }))),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const envLinks = yield* EnvironmentLinks.EnvironmentLinks.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          const linkFor = (userId: string) =>
            envLinks.upsert({
              userId,
              request: {
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              } as never,
              proof: {
                environmentId: "env-ben",
                environmentPublicKey: "pub-ben",
                descriptor: { label: "Ben Host" },
              } as never,
              endpoint: {
                httpBaseUrl: "https://env-ben.tunnels.b3hub.dev",
                wsBaseUrl: "wss://env-ben.tunnels.b3hub.dev",
                providerKind: "cloudflare_tunnel",
              },
            });

          yield* linkFor("user_ben");
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T05PNC06ZAL",
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          }).pipe(Effect.provide(testLayer));
          yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "attempt-before-unlink",
            returnSurface: "web",
          });
          expect((yield* oauth.getStatus({ caller })).connected).toBe(true);

          // Unlinking T3 Connect invalidates the Slack installation and deletes pending OAuth states.
          expect(
            yield* envLinks.revokeForUser({ userId: "user_ben", environmentId: "env-ben" }),
          ).toBe(true);
          const [afterUnlink] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-ben"));
          expect(afterUnlink?.status).toBe("reauth_required");
          expect(yield* db.select().from(relaySlackOAuthStates)).toHaveLength(0);

          // Relinking T3 Connect must NOT silently revive the old Slack grant.
          yield* linkFor("user_ben");
          const statusAfterRelink = yield* oauth.getStatus({ caller });
          expect(statusAfterRelink.connected).toBe(false);
          expect(statusAfterRelink.installation?.status).toBe("reauth_required");

          // Account takeover via upsert also invalidates the displaced owner's active Slack grant.
          yield* db
            .update(relaySlackInstallations)
            .set({ status: "active" })
            .where(eq(relaySlackInstallations.installationId, "inst-ben"));
          yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "attempt-before-takeover",
            returnSurface: "web",
          });
          yield* linkFor("user_other");
          const [afterTakeover] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-ben"));
          expect(afterTakeover?.status).toBe("reauth_required");
          expect(yield* db.select().from(relaySlackOAuthStates)).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "aborts installation creation and returns cancelled when disconnect runs while oauth.v2.access is in flight",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T20:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });

          let markExchangeStarted!: () => void;
          const exchangeStarted = new Promise<void>((resolve) => {
            markExchangeStarted = resolve;
          });
          let releaseExchange!: () => void;
          const exchangeGate = new Promise<void>((resolve) => {
            releaseExchange = resolve;
          });

          const httpLayer = makeMockHttpClientLayer(async (req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              markExchangeStarted();
              await exchangeGate;
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-inflight-token",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  team: { id: "T_RACE", name: "Race Team" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          const started = yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "attempt-race",
            returnSurface: "desktop",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";

          const callbackFiber = yield* Effect.forkChild(
            oauth.callback({
              code: "code-race",
              state,
              csrfNonce: auth.csrfNonce,
              error: undefined,
            }),
          );
          yield* Effect.promise(() => exchangeStarted);

          // State row is already consumed_at != null while oauth.v2.access is in flight; disconnect deletes it.
          yield* oauth.disconnect({ caller });
          expect(yield* db.select().from(relaySlackOAuthStates)).toHaveLength(0);

          releaseExchange();
          const result = yield* Fiber.join(callbackFiber);
          expect(result).toEqual({
            outcome: "cancelled",
            returnSurface: "desktop",
          });
          expect(yield* db.select().from(relaySlackInstallations)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackWorkspaces)).toHaveLength(0);
          expect(queued).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supports capability-based core vs enhanced scopes without breaking 7-scope installs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();
          const queued: Array<SlackDeliveryJob> = [];

          // Pure scope validation invariants.
          expect(SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES).toHaveLength(7);
          expect(SlackOAuth.RELAY_SLACK_ENHANCED_BOT_SCOPES).toContain("files:read");
          expect(SlackOAuth.RELAY_SLACK_ENHANCED_BOT_SCOPES).toContain("usergroups:write");
          expect(
            SlackOAuth.validateGrantedBotScopes(SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(",")),
          ).toEqual([...SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES]);
          expect(
            SlackOAuth.validateGrantedBotScopes(SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(",")),
          ).toEqual([...SlackOAuth.RELAY_SLACK_BOT_SCOPES]);
          expect(
            SlackOAuth.validateGrantedBotScopes(
              `${SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(",")},chat:write.customize`,
            ),
          ).toEqual([...SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES, "chat:write.customize"]);
          expect(
            SlackOAuth.validateGrantedBotScopes(
              `${SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(",")},channels:manage`,
            ),
          ).toBeNull();
          expect(
            SlackOAuth.validateGrantedBotScopes(
              `${SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(",")},files:write`,
            ),
          ).toBeNull();
          expect(
            SlackOAuth.validateGrantedBotScopes(
              SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.slice(0, 6).join(","),
            ),
          ).toBeNull();

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
          });

          // 1. Legacy 7-scope installation remains active and reports needsScopeUpgrade: true.
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_LEGACY",
            scopes: SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(","),
            installationId: "inst-legacy",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: false,
          }).pipe(Effect.provide(makeSignerLayer(config)));

          let nextOAuthScopes = [
            ...SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES,
            "chat:write.customize",
            "channels:read",
          ].join(",");

          const httpLayer = makeMockHttpClientLayer((req) => {
            if (req.url.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-upgraded",
                  scope: nextOAuthScopes,
                  bot_user_id: "U_BOT_1",
                  team: { id: "T_LEGACY", name: "Pangram Labs" },
                  authed_user: { id: "U_BEN" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, {
                send: (job) => Effect.sync(() => void queued.push(job)),
              }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };

          const legacyStatus = yield* oauth.getStatus({ caller });
          expect(legacyStatus.connected).toBe(true);
          expect(legacyStatus.installation?.grantedScopes).toEqual([
            ...SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES,
          ]);
          expect(legacyStatus.installation?.capabilities).toEqual({
            customPersona: false,
            userGroups: false,
            userGroupsWrite: false,
            channelPicker: false,
          });
          expect(legacyStatus.installation?.needsScopeUpgrade).toBe(true);

          // 2. Partial enhanced re-auth reflects exact granted capabilities.
          const startPartial = yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "att-partial",
            returnSurface: "web",
          });
          const authPartial = yield* oauth.authorize({
            launchToken: new URL(startPartial.authorizeUrl).searchParams.get("t") ?? "",
          });
          yield* oauth.callback({
            code: "c-partial",
            state: new URL(authPartial.redirectUrl).searchParams.get("state") ?? "",
            csrfNonce: authPartial.csrfNonce,
            error: undefined,
          });
          const partialStatus = yield* oauth.getStatus({ caller });
          expect(partialStatus.installation?.capabilities).toEqual({
            customPersona: true,
            userGroups: false,
            userGroupsWrite: false,
            channelPicker: true,
          });
          expect(partialStatus.installation?.needsScopeUpgrade).toBe(true);

          // 2b. Previous 11-scope install (missing files:read) still prompts needsScopeUpgrade: true.
          nextOAuthScopes = SlackOAuth.RELAY_SLACK_BOT_SCOPES.filter(
            (scope) => scope !== "files:read",
          ).join(",");
          const startEleven = yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "att-eleven",
            returnSurface: "web",
          });
          const authEleven = yield* oauth.authorize({
            launchToken: new URL(startEleven.authorizeUrl).searchParams.get("t") ?? "",
          });
          yield* oauth.callback({
            code: "c-eleven",
            state: new URL(authEleven.redirectUrl).searchParams.get("state") ?? "",
            csrfNonce: authEleven.csrfNonce,
            error: undefined,
          });
          const elevenStatus = yield* oauth.getStatus({ caller });
          expect(elevenStatus.installation?.grantedScopes).not.toContain("files:read");
          expect(elevenStatus.installation?.needsScopeUpgrade).toBe(true);

          // 3. Full 12-scope re-auth (including files:read) sets needsScopeUpgrade: false.
          nextOAuthScopes = SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(",");
          const startFull = yield* oauth.startOAuth({
            caller,
            userId: "user_ben",
            clientAttemptId: "att-full",
            returnSurface: "web",
          });
          const authFull = yield* oauth.authorize({
            launchToken: new URL(startFull.authorizeUrl).searchParams.get("t") ?? "",
          });
          yield* oauth.callback({
            code: "c-full",
            state: new URL(authFull.redirectUrl).searchParams.get("state") ?? "",
            csrfNonce: authFull.csrfNonce,
            error: undefined,
          });
          const fullStatus = yield* oauth.getStatus({ caller });
          expect(fullStatus.installation?.grantedScopes).toContain("files:read");
          expect(fullStatus.installation?.capabilities).toEqual({
            customPersona: true,
            userGroups: true,
            userGroupsWrite: true,
            channelPicker: true,
          });
          expect(fullStatus.installation?.needsScopeUpgrade).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "syncRouting enforces exclusive channel/alias claims, private-channel user membership, and prunes expired thread grants",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          const httpLayer = makeMockHttpClientLayer((req) => {
            const url = new URL(req.url);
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
                    { id: "G0BENPRIV1", name: "ben-private", is_private: true },
                    { id: "G0ELYASPRV", name: "elyas-private", is_private: true },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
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
            teamId: "T_ROUTE",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: false,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_ROUTE",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            hasEnabledHubs: false,
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const elyasCaller = { environmentId: "env-elyas", environmentPublicKey: "pub-elyas" };

          // Ben cannot claim Elyas's private channel even though the bot is in it.
          const foreignPrivErr = yield* Effect.flip(
            oauth.syncRouting({
              caller: benCaller,
              hasEnabledHubs: true,
              homeChannelIds: ["G0ELYASPRV"],
              sharedChannelIds: [],
              subteamAliases: [],
            }),
          );
          expect(foreignPrivErr._tag).toBe("SlackOAuthForbiddenError");

          // Ben can claim public C0GROWTH01 + own private G0BENPRIV1 + subteam S0GROWTH01.
          const benSynced = yield* oauth.syncRouting({
            caller: benCaller,
            hasEnabledHubs: true,
            homeChannelIds: ["C0GROWTH01", "G0BENPRIV1"],
            sharedChannelIds: ["C0GROWTH01"],
            subteamAliases: [{ subteamId: "S0GROWTH01", projectId: ProjectId.make("proj-growth") }],
          });
          expect(benSynced.conflicts).toEqual([]);
          expect(benSynced.sharedChannelIds).toEqual(["C0GROWTH01"]);
          expect(benSynced.subteamAliases).toEqual([
            { subteamId: "S0GROWTH01", projectId: ProjectId.make("proj-growth") },
          ]);

          const benStatus = yield* oauth.getStatus({ caller: benCaller });
          expect(benStatus.installation?.hasEnabledHubs).toBe(true);
          expect(benStatus.installation?.sharedChannelIds).toEqual(["C0GROWTH01"]);
          expect(benStatus.installation?.subteamAliases).toEqual([
            { subteamId: "S0GROWTH01", projectId: ProjectId.make("proj-growth") },
          ]);

          // Elyas trying to steal C0GROWTH01 and S0GROWTH01 gets conflicts without hijacking Ben's routes,
          // while Elyas's own non-conflicting private channel and subteam still apply cleanly.
          const elyasSynced = yield* oauth.syncRouting({
            caller: elyasCaller,
            hasEnabledHubs: true,
            homeChannelIds: ["G0ELYASPRV"],
            sharedChannelIds: ["C0GROWTH01", "G0ELYASPRV"],
            subteamAliases: [
              { subteamId: "S0GROWTH01", projectId: ProjectId.make("proj-hijack") },
              { subteamId: "S0ELYAS001", projectId: ProjectId.make("proj-elyas") },
            ],
          });
          expect(elyasSynced.sharedChannelIds).toEqual(["G0ELYASPRV"]);
          expect(elyasSynced.subteamAliases).toEqual([
            { subteamId: "S0ELYAS001", projectId: ProjectId.make("proj-elyas") },
          ]);
          expect(elyasSynced.conflicts.map((c) => `${c.kind}:${c.key}`)).toEqual([
            "shared_channel:C0GROWTH01",
            "subteam_alias:S0GROWTH01",
          ]);

          // Ben's claims remain owned by inst-ben.
          const [channelRow] = yield* db
            .select()
            .from(relaySlackChannelRoutes)
            .where(eq(relaySlackChannelRoutes.channelId, "C0GROWTH01"));
          expect(channelRow?.installationId).toBe("inst-ben");
          const [aliasRow] = yield* db
            .select()
            .from(relaySlackAliasRoutes)
            .where(eq(relaySlackAliasRoutes.aliasKey, "S0GROWTH01"));
          expect(aliasRow?.installationId).toBe("inst-ben");

          // Expired thread grants are pruned cleanly alongside expired routes.
          yield* db.insert(relaySlackThreadGrants).values({
            teamId: "T_ROUTE",
            channelId: "C0GROWTH01",
            threadTs: "1800000000.0001",
            installationId: "inst-elyas",
            authorizedMessageTsJson: ["1800000000.0002"],
            lastInboundAt: "2026-12-22T18:00:00.000Z",
            expiresAt: "2026-12-22T18:30:00.000Z",
          });
          yield* oauth.pruneExpired;
          expect(yield* db.select().from(relaySlackThreadGrants)).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks thread-route bypass for private channels in /routing, clears claims on hasEnabledHubs=false, supports 3-state legacy /channels, and releases revoked claims (P1-2, P1-5, P1-6, P2-1)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:00:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          const httpLayer = makeMockHttpClientLayer((req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/users.conversations")) {
              const userParam = url.searchParams.get("user");
              const typesParam = url.searchParams.get("types") ?? "";
              if (userParam === "U_BEN") {
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "C0PRIVONLY", name: "ben-private-c", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (userParam === "U_ELYAS") {
                return new Response(JSON.stringify({ ok: true, channels: [] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }
              const botChannels = [
                ...(typesParam.includes("public_channel")
                  ? [{ id: "C0SHARED01", name: "shared-hub", is_private: false }]
                  : []),
                ...(typesParam.includes("private_channel")
                  ? [{ id: "C0PRIVONLY", name: "ben-private-c", is_private: true }]
                  : []),
              ];
              return new Response(JSON.stringify({ ok: true, channels: botChannels }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = Layer.mergeAll(SlackOAuth.layer, EnvironmentLinks.layer).pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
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
          yield* seedEnvironmentLink(db, {
            userId: "user_legacy",
            environmentId: "env-legacy",
            environmentPublicKey: "pub-legacy",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SEC",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-ben",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-ben",
            environmentPublicKey: "pub-ben",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_SEC",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-elyas",
            slackUserId: "U_ELYAS",
            ownerUserId: "user_elyas",
            environmentId: "env-elyas",
            environmentPublicKey: "pub-elyas",
            hasEnabledHubs: true,
          }).pipe(Effect.provide(testLayer));
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_LEGACY_CH",
            scopes: SlackOAuth.RELAY_SLACK_CORE_BOT_SCOPES.join(","),
            installationId: "inst-legacy",
            slackUserId: "U_LEGACY",
            ownerUserId: "user_legacy",
            environmentId: "env-legacy",
            environmentPublicKey: "pub-legacy",
            hasEnabledHubs: null,
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const envLinks = yield* EnvironmentLinks.EnvironmentLinks.pipe(Effect.provide(testLayer));
          const benCaller = { environmentId: "env-ben", environmentPublicKey: "pub-ben" };
          const elyasCaller = { environmentId: "env-elyas", environmentPublicKey: "pub-elyas" };
          const legacyCaller = { environmentId: "env-legacy", environmentPublicKey: "pub-legacy" };

          // P1-2: Even with a routed thread row in private C0PRIVONLY (e.g. from an alias mention),
          // Elyas (NOT a member of C0PRIVONLY) CANNOT claim C0PRIVONLY in /routing.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_SEC",
            channelId: "C0PRIVONLY",
            threadTs: "1800000000.0100",
            installationId: "inst-elyas",
            environmentId: "env-elyas",
            authorizedMessageTsJson: ["1800000000.0100"],
            confirmedAt: null,
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });
          const bypassAttempt = yield* Effect.flip(
            oauth.syncRouting({
              caller: elyasCaller,
              hasEnabledHubs: true,
              homeChannelIds: [],
              sharedChannelIds: ["C0PRIVONLY"],
              subteamAliases: [],
            }),
          );
          expect(bypassAttempt._tag).toBe("SlackOAuthForbiddenError");

          // P1-2: Without groups:read, private channel claiming fails closed even with thread-route history.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_LEGACY_CH",
            channelId: "G0NOGROUP1",
            threadTs: "1800000000.0101",
            installationId: "inst-legacy",
            environmentId: "env-legacy",
            authorizedMessageTsJson: ["1800000000.0101"],
            confirmedAt: "2026-12-22T18:59:00.000Z",
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });
          const noGroupsReadErr = yield* Effect.flip(
            oauth.syncRouting({
              caller: legacyCaller,
              hasEnabledHubs: true,
              homeChannelIds: [],
              sharedChannelIds: ["G0NOGROUP1"],
              subteamAliases: [],
            }),
          );
          expect(noGroupsReadErr._tag).toBe("SlackOAuthForbiddenError");

          // P1-5: Ben claims shared channel + alias, then syncRouting(hasEnabledHubs: false) clears
          // all claims even if the request still includes channel/alias entries.
          const benClaimed = yield* oauth.syncRouting({
            caller: benCaller,
            hasEnabledHubs: true,
            homeChannelIds: ["C0SHARED01"],
            sharedChannelIds: ["C0SHARED01"],
            subteamAliases: [{ subteamId: "S0SHARED01" }],
          });
          expect(benClaimed.sharedChannelIds).toEqual(["C0SHARED01"]);
          expect(benClaimed.subteamAliases).toEqual([{ subteamId: "S0SHARED01" }]);

          const benCleared = yield* oauth.syncRouting({
            caller: benCaller,
            hasEnabledHubs: false,
            homeChannelIds: [],
            sharedChannelIds: ["C0SHARED01"],
            subteamAliases: [{ subteamId: "S0SHARED01" }],
          });
          expect(benCleared.hasEnabledHubs).toBe(false);
          expect(benCleared.sharedChannelIds).toEqual([]);
          expect(benCleared.subteamAliases).toEqual([]);
          expect(yield* db.select().from(relaySlackChannelRoutes)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackAliasRoutes)).toHaveLength(0);

          // P2-1 (a): Unlinking Ben's environment marks inst-ben reauth_required and deletes claims.
          yield* oauth.syncRouting({
            caller: benCaller,
            hasEnabledHubs: true,
            homeChannelIds: ["C0SHARED01"],
            sharedChannelIds: ["C0SHARED01"],
            subteamAliases: [{ subteamId: "S0SHARED01" }],
          });
          yield* envLinks.revokeForUser({ userId: "user_ben", environmentId: "env-ben" });
          expect(yield* db.select().from(relaySlackChannelRoutes)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackAliasRoutes)).toHaveLength(0);

          // P2-1 (b): Even if a stale non-active (reauth_required) claim row exists in DB, an active
          // installation evicts it cleanly under the workspace lock with zero conflicts.
          yield* db.insert(relaySlackChannelRoutes).values({
            teamId: "T_SEC",
            channelId: "C0SHARED01",
            installationId: "inst-ben",
            environmentId: "env-ben",
            updatedAt: "2026-12-22T19:00:00.000Z",
          });
          yield* db.insert(relaySlackAliasRoutes).values({
            teamId: "T_SEC",
            aliasType: "subteam",
            aliasKey: "S0SHARED01",
            installationId: "inst-ben",
            environmentId: "env-ben",
            projectId: null,
            updatedAt: "2026-12-22T19:00:00.000Z",
          });
          const elyasTakesOver = yield* oauth.syncRouting({
            caller: elyasCaller,
            hasEnabledHubs: true,
            homeChannelIds: ["C0SHARED01"],
            sharedChannelIds: ["C0SHARED01"],
            subteamAliases: [{ subteamId: "S0SHARED01" }],
          });
          expect(elyasTakesOver.conflicts).toEqual([]);
          expect(elyasTakesOver.sharedChannelIds).toEqual(["C0SHARED01"]);
          expect(elyasTakesOver.subteamAliases).toEqual([{ subteamId: "S0SHARED01" }]);

          // P1-6: Legacy /channels sets has_enabled_hubs = true when non-empty, and resets to NULL
          // (not stuck true, not false) when subsequently cleared to empty.
          yield* db.insert(relaySlackThreadRoutes).values({
            teamId: "T_LEGACY_CH",
            channelId: "C0LEGHOME1",
            threadTs: "1800000000.0200",
            installationId: "inst-legacy",
            environmentId: "env-legacy",
            authorizedMessageTsJson: ["1800000000.0200"],
            confirmedAt: "2026-12-22T18:59:00.000Z",
            lastInboundAt: "2026-12-22T18:59:00.000Z",
            lastOfflineNoticeAt: null,
            expiresAt: "2027-01-22T19:00:00.000Z",
          });
          yield* oauth.syncHomeChannels({ caller: legacyCaller, channelIds: ["C0LEGHOME1"] });
          const [legacyNonEmpty] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-legacy"));
          expect(legacyNonEmpty?.hasEnabledHubs).toBe(true);

          yield* oauth.syncHomeChannels({ caller: legacyCaller, channelIds: [] });
          const [legacyEmpty] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-legacy"));
          expect(legacyEmpty?.hasEnabledHubs).toBeNull();
          const legacyStatus = yield* oauth.getStatus({ caller: legacyCaller });
          expect(legacyStatus.installation?.hasEnabledHubs).toBeUndefined();
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed when an OAuth callback switches installation identity while syncRouting is verifying private channels (R2 P1)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:30:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          let markVerifyStarted!: () => void;
          const verifyStarted = new Promise<void>((resolve) => {
            markVerifyStarted = resolve;
          });
          let releaseVerify!: () => void;
          const verifyGate = new Promise<void>((resolve) => {
            releaseVerify = resolve;
          });

          const httpLayer = makeMockHttpClientLayer(async (req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/oauth.v2.access")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  app_id: TEST_SLACK_APP_ID,
                  access_token: "xoxb-user-b-token",
                  scope: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
                  bot_user_id: "U_BOT_1",
                  is_enterprise_install: false,
                  team: { id: "T_RACE_ID", name: "Race Identity Workspace" },
                  authed_user: { id: "U_USER_B" },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.pathname.endsWith("/users.info")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  user: { id: "U_USER_B", profile: { display_name: "user-b" } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.pathname.endsWith("/users.conversations")) {
              const userParam = url.searchParams.get("user");
              if (userParam === "U_USER_A") {
                markVerifyStarted();
                await verifyGate;
                return new Response(
                  JSON.stringify({
                    ok: true,
                    channels: [{ id: "G0USERAPRIV", name: "user-a-private", is_private: true }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (userParam === "U_USER_B") {
                return new Response(JSON.stringify({ ok: true, channels: [] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  channels: [{ id: "G0USERAPRIV", name: "user-a-private", is_private: true }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = SlackOAuth.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_owner",
            environmentId: "env-shared",
            environmentPublicKey: "pub-shared",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_RACE_ID",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-race-id",
            slackUserId: "U_USER_A",
            ownerUserId: "user_owner",
            environmentId: "env-shared",
            environmentPublicKey: "pub-shared",
            hasEnabledHubs: null,
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-shared", environmentPublicKey: "pub-shared" };

          const syncFiber = yield* Effect.forkChild(
            Effect.flip(
              oauth.syncRouting({
                caller,
                hasEnabledHubs: true,
                homeChannelIds: ["G0USERAPRIV"],
                sharedChannelIds: ["G0USERAPRIV"],
                subteamAliases: [{ subteamId: "S0RACEID01" }],
              }),
            ),
          );
          yield* Effect.promise(() => verifyStarted);

          // Concurrently complete an OAuth callback switching inst-race-id from U_USER_A to U_USER_B (nonmember).
          const started = yield* oauth.startOAuth({
            caller,
            userId: "user_owner",
            clientAttemptId: "attempt-switch-user-b",
            returnSurface: "desktop",
          });
          const launchToken = new URL(started.authorizeUrl).searchParams.get("t") ?? "";
          const auth = yield* oauth.authorize({ launchToken });
          const state = new URL(auth.redirectUrl).searchParams.get("state") ?? "";
          const callbackResult = yield* oauth.callback({
            code: "code-user-b",
            state,
            csrfNonce: auth.csrfNonce,
            error: undefined,
          });
          expect(callbackResult.outcome).toBe("connected");

          releaseVerify();
          const syncError = yield* Fiber.join(syncFiber);
          expect(syncError._tag).toBe("SlackOAuthReauthRequiredError");

          const [inst] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-race-id"));
          expect(inst?.slackUserId).toBe("U_USER_B");
          expect(inst?.homeChannelsJson).toEqual([]);
          expect(inst?.hasEnabledHubs).toBeNull();
          expect(yield* db.select().from(relaySlackChannelRoutes)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackAliasRoutes)).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed when an installation is revoked/unlinked while syncRouting is in flight (R2 P2)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-22T19:35:00.000Z"));
          const { db, dbLayer } = yield* makeSlackTestDb;
          const config = makeTestRelayConfig();

          let markVerifyStarted!: () => void;
          const verifyStarted = new Promise<void>((resolve) => {
            markVerifyStarted = resolve;
          });
          let releaseVerify!: () => void;
          const verifyGate = new Promise<void>((resolve) => {
            releaseVerify = resolve;
          });

          const httpLayer = makeMockHttpClientLayer(async (req) => {
            const url = new URL(req.url);
            if (url.pathname.endsWith("/users.conversations")) {
              markVerifyStarted();
              await verifyGate;
              return new Response(
                JSON.stringify({
                  ok: true,
                  channels: [{ id: "C0SHAREDREV", name: "shared-rev", is_private: false }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          });

          const testLayer = Layer.mergeAll(SlackOAuth.layer, EnvironmentLinks.layer).pipe(
            Layer.provideMerge(
              Layer.succeed(SlackDeliveryQueueSender, { send: () => Effect.void }),
            ),
            Layer.provideMerge(httpLayer),
            Layer.provideMerge(layerAllowAllUsers),
            Layer.provideMerge(makeSignerLayer(config)),
            Layer.provideMerge(dbLayer),
          );

          yield* seedEnvironmentLink(db, {
            userId: "user_ben",
            environmentId: "env-rev-race",
            environmentPublicKey: "pub-rev-race",
          });
          yield* seedSlackWorkspaceAndInstallation(db, {
            teamId: "T_RACE_REV",
            scopes: SlackOAuth.RELAY_SLACK_BOT_SCOPES.join(","),
            installationId: "inst-rev-race",
            slackUserId: "U_BEN",
            ownerUserId: "user_ben",
            environmentId: "env-rev-race",
            environmentPublicKey: "pub-rev-race",
            hasEnabledHubs: null,
          }).pipe(Effect.provide(testLayer));

          const oauth = yield* SlackOAuth.SlackOAuth.pipe(Effect.provide(testLayer));
          const envLinks = yield* EnvironmentLinks.EnvironmentLinks.pipe(Effect.provide(testLayer));
          const caller = { environmentId: "env-rev-race", environmentPublicKey: "pub-rev-race" };

          const syncFiber = yield* Effect.forkChild(
            Effect.flip(
              oauth.syncRouting({
                caller,
                hasEnabledHubs: true,
                homeChannelIds: ["C0SHAREDREV"],
                sharedChannelIds: ["C0SHAREDREV"],
                subteamAliases: [{ subteamId: "S0RACEREV1" }],
              }),
            ),
          );
          yield* Effect.promise(() => verifyStarted);

          // Concurrently unlink/revoke the environment while verifyInstallationChannels is paused.
          yield* envLinks.revokeForUser({ userId: "user_ben", environmentId: "env-rev-race" });

          const [revokedBeforeRelease] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-rev-race"));
          expect(revokedBeforeRelease?.status).toBe("reauth_required");

          releaseVerify();
          const syncError = yield* Fiber.join(syncFiber);
          expect(syncError._tag).toBe("SlackOAuthReauthRequiredError");

          const [instAfter] = yield* db
            .select()
            .from(relaySlackInstallations)
            .where(eq(relaySlackInstallations.installationId, "inst-rev-race"));
          expect(instAfter?.status).toBe("reauth_required");
          expect(instAfter?.homeChannelsJson).toEqual([]);
          expect(instAfter?.hasEnabledHubs).toBeNull();
          expect(yield* db.select().from(relaySlackChannelRoutes)).toHaveLength(0);
          expect(yield* db.select().from(relaySlackAliasRoutes)).toHaveLength(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
